import { selectOwnStation } from "../../../server/stations.js";
import {
  CHANNEL_HEALTH_ACTION_ID, CHANNEL_HEALTH_DAY_MS, CHANNEL_HEALTH_MAX_MODELS, CHANNEL_HEALTH_MODEL_MAX, CHANNEL_HEALTH_STATE_GROUPS, CHANNEL_HEALTH_STATES,
  HEARTBEAT_STEP_MS,
} from "../../../lib/channel-health.js";
import { balanceProbes, balanceWriteEpoch } from "../../../server/channel-health-actions.js";
import { approved, CHANNEL_HEALTH_RECORD_LIMIT } from "../../../server/channel-health-store.js";
import { actionFailure } from "./actions/handler.js";
import {
  aggregateChannelHealth, channelHealthAvailability, channelHealthHeartbeat, channelHealthMonitoring, channelHealthSlots,
  channelSummary, confirmedChannelAttribution,
} from "../../../server/channel-health-view.js";

const PAGE_SIZE = 32;
const LIST_BYTE_LIMIT = 256 * 1024;
const SUPPORTED_MODELS_LIMIT = 256;
const stationIdPattern = /^[A-Za-z0-9_-]{1,32}$/;
const channelIdPattern = /^[1-9][0-9]{0,9}$/;
const idOf = (value) => channelIdPattern.test(value) && Number(value) <= 2147483647 ? Number(value) : null;
const rankOf = (item) => CHANNEL_HEALTH_STATES.indexOf(item.healthState);
const modelName = (value) => typeof value === "string" && value.length > 0 && value.length <= CHANNEL_HEALTH_MODEL_MAX;
const invalid = () => Response.json({ error: "渠道健康请求无效", code: "INVALID_REQUEST" }, { status: 400 });
const notFound = () => Response.json({ error: "找不到该站点、渠道或任务", code: "NOT_FOUND" }, { status: 404 });

export async function handleChannelHealth(request, rt, operation, params, actor) {
  const service = rt.channelHealth;
  if (!service) return Response.json({ error: "系统还没准备好，请稍后刷新", code: "NOT_READY" }, { status: 503 });
  const query = new URL(request.url).searchParams;
  const ownStationId = query.get("ownStationId") || "";
  if (!stationIdPattern.test(ownStationId)) return invalid();
  const { station, conflict } = selectOwnStation(rt);
  if (conflict) return Response.json(conflict, { status: 409 });
  if (station?.id !== ownStationId) return notFound();
  const ctx = service.context(ownStationId);
  const configBody = operation === "config" && await request.json().catch(() => null);
  if (configBody && typeof configBody === "object" && ["balanceEnabled", "allowLastRoute", "expectedVersion"].some((k) => k in configBody)) {
    const id = idOf(params.id);
    const { balanceEnabled, allowLastRoute, expectedVersion } = configBody;
    if (!id || typeof balanceEnabled !== "boolean" || typeof allowLastRoute !== "boolean" || allowLastRoute && !balanceEnabled
        || typeof expectedVersion !== "string" || !/^(0|[1-9]\d{0,19})$/.test(expectedVersion)
        || BigInt(expectedVersion) > 18446744073709551615n || Object.keys(configBody).length !== 3) return invalid();
    if (!actor || actor !== rt.store.auth.username) return actionFailure({ code: "BALANCE_DUTY_DENIED", status: 403 });
    try {
      const source = ctx ?? (!balanceEnabled && { station, sourceId: await service.store.originalSource(ownStationId, id) });
      if (!source) return actionFailure({ code: "CATALOGUE_UNVERIFIED" });
      if (balanceEnabled && !source.channels.has(id)) return notFound();
      return Response.json({ channelId: id, ...await service.actions.configure(source, id, configBody, actor) });
    } catch (error) {
      return actionFailure(error);
    }
  }
  if (!ctx) return Response.json({ error: "自营站点的渠道目录待同步", code: "CATALOGUE_UNVERIFIED" }, { status: 409 });

  if (operation === "candidates") {
    const [states, attribution] = await Promise.all([service.store.states(ctx.sourceId), confirmedChannelAttribution(rt, ctx)]);
    const items = [...ctx.channels.values()].map((channel) => {
      const saved = states.get(channel.id);
      return {
        channelId: channel.id, name: String(channel.name).slice(0, 160), channelStatus: channel.status,
        upstream: attribution.get(channel.id)?.upstream ?? null, modelCount: channel.models?.length ?? 0,
        customModelCount: saved?.testModels?.length ?? 0, monitored: saved?.monitored === true,
      };
    }).sort((a, b) => Number(b.monitored) - Number(a.monitored) || a.channelStatus - b.channelStatus || a.channelId - b.channelId);
    return Response.json({ asOf: service.now(), catalogueSyncedAt: ctx.catalogue.syncedAt, items });
  }

  if (operation === "selection") {
    const body = await request.json().catch(() => null);
    const ids = body?.channelIds;
    if (!Array.isArray(ids) || ids.length > ctx.channels.size || ids.some((id) => !ctx.channels.has(id))) return invalid();
    const { monitoredIds, removed } = await service.store.setMonitored(ctx.sourceId, [...new Set(ids)]);
    service.wake(ctx.sourceId, removed);
    return Response.json({ monitoredIds, monitoredCount: monitoredIds.length });
  }

  if (operation === "list") {
    const state = query.get("state"), upstreamId = query.get("upstreamId");
    const stateGroup = Object.hasOwn(CHANNEL_HEALTH_STATE_GROUPS, state) ? CHANNEL_HEALTH_STATE_GROUPS[state] : null;
    const q = (query.get("q") || "").trim().toLowerCase(), cursor = query.get("cursor");
    const cursorParts = cursor === null ? null : /^(\d):(.+)$/.exec(cursor);
    const cursorRank = cursorParts ? Number(cursorParts[1]) : -1;
    const cursorId = cursorParts ? idOf(cursorParts[2]) : null;
    if (state != null && !stateGroup && !CHANNEL_HEALTH_STATES.includes(state)
        || upstreamId != null && !stationIdPattern.test(upstreamId)
        || q.length > 160 || cursor != null && (!cursorId || cursorRank >= CHANNEL_HEALTH_STATES.length)) return invalid();

    const asOf = service.now();
    const heartbeatStartMs = Math.floor(asOf / HEARTBEAT_STEP_MS) * HEARTBEAT_STEP_MS - 47 * HEARTBEAT_STEP_MS;
    const startMs = heartbeatStartMs;
    const [states, attribution] = await Promise.all([
      service.store.states(ctx.sourceId), confirmedChannelAttribution(rt, ctx),
    ]);
    const ownership = await service.actions.ownership(ctx, states);
    const monitoringByChannel = new Map();
    const items = [];
    let drainableCount = 0;
    for (const channel of ctx.channels.values()) {
      const saved = states.get(channel.id);
      if (!saved?.monitored) continue;
      const monitoring = channelHealthMonitoring(channel, saved);
      monitoringByChannel.set(channel.id, monitoring);
      const summary = channelSummary(channel, saved, attribution.get(channel.id), monitoring);
      if (channel.status === 1 && summary.healthState === "failing") drainableCount++;
      const restoreActionId = ownership.get(channel.id) ?? null;
      items.push({ ...summary, consoleDrained: restoreActionId !== null, restoreActionId });
    }
    const upstreams = [...new Map(items.filter(({ upstream }) => upstream).map(({ upstream }) => [upstream.id, upstream])).values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const summary = { total: items.length, ...Object.fromEntries(CHANNEL_HEALTH_STATES.map((key) => [key, 0])) };
    for (const item of items) summary[item.healthState]++;
    const incidents = ["auto_disabled", "failing"].flatMap((healthState) =>
      aggregateChannelHealth(items.filter((item) => item.healthState === healthState))
        .filter(({ level }) => level !== "channel")
        .map(({ id, level, items: affected }) => ({
          id: `${healthState}:${id}`, level, healthState, channelCount: affected.length,
          channelIds: affected.slice(0, 8).map((item) => item.channelId), upstream: affected[0].upstream,
        }))).sort((a, b) => b.channelCount - a.channelCount || a.id.localeCompare(b.id)).slice(0, 16);
    const matches = items.filter((item) => {
      const rank = rankOf(item);
      return (rank > cursorRank || rank === cursorRank && item.channelId > cursorId)
        && (stateGroup ? stateGroup.includes(item.healthState) : !state || item.healthState === state)
        && (!upstreamId || item.upstream?.id === upstreamId)
        && (!q || String(item.channelId) === q
          || [item.name, ...item.effectiveModels, item.upstream?.name].some((value) => value?.toLowerCase().includes(q)));
    }).sort((a, b) => rankOf(a) - rankOf(b) || a.channelId - b.channelId);
    const page = matches.slice(0, PAGE_SIZE), byChannel = new Map();
    const rows = await service.store.observations(ctx.sourceId, page.map((item) => item.channelId), startMs, asOf + 1);
    for (const row of rows) {
      if (!byChannel.has(row.channelId)) byChannel.set(row.channelId, []);
      byChannel.get(row.channelId).push(row);
    }
    const payload = {
      asOf, catalogueSyncedAt: ctx.catalogue.syncedAt, heartbeatStartMs, heartbeatStepMs: HEARTBEAT_STEP_MS, summary, incidents, upstreams,
      monitoredCount: items.length, totalCandidateCount: ctx.channels.size, items: [],
      actionsSummary: { drainableCount, restorableCount: ownership.size },
      nextCursor: null,
    };
    // 模型名可含多字节字符。为最长游标预留空间，按实际字节缩短长字段的页。
    let pageBytes = Buffer.byteLength(JSON.stringify({ ...payload, nextCursor: "0:2147483647" }));
    for (const { reasonDetail, ...item } of page) {
      const history = byChannel.get(item.channelId) || [];
      const slots = channelHealthSlots(history.filter((row) => item.effectiveModels.includes(row.model)));
      const monitoring = monitoringByChannel.get(item.channelId);
      const models = monitoring.modelStates.map(({ lastSuccessAt, reasonDetail, ...state }) => {
        const modelSlots = channelHealthSlots(history.filter((row) => row.model === state.model));
        return { ...state, availability24h: channelHealthAvailability(modelSlots).availability, heartbeat: channelHealthHeartbeat(modelSlots, heartbeatStartMs) };
      });
      const row = { ...item, models, availability24h: channelHealthAvailability(slots).availability, heartbeat: channelHealthHeartbeat(slots, heartbeatStartMs) };
      pageBytes += Buffer.byteLength(JSON.stringify(row)) + Number(payload.items.length > 0);
      if (payload.items.length && pageBytes >= LIST_BYTE_LIMIT) break;
      payload.items.push(row);
    }
    const lastItem = payload.items.at(-1);
    if (matches.length > payload.items.length) payload.nextCursor = `${rankOf(lastItem)}:${lastItem.channelId}`;
    return Response.json(payload);
  }

  const channelId = idOf(params.id);
  if (!channelId) return invalid();
  const channel = ctx.channels.get(channelId);

  if (operation === "submit") {
    if (!channel && !request.body) return notFound();
    const body = request.body ? await request.json().catch(() => null) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
    const { model, restoreActionId } = body;
    if (Object.keys(body).some((k) => !["model", "restoreActionId"].includes(k))) return invalid();
    if (model !== undefined && !modelName(model) || restoreActionId !== undefined
      && (model !== undefined || typeof restoreActionId !== "string" || !CHANNEL_HEALTH_ACTION_ID.test(restoreActionId))) return invalid();
    if (!channel && !restoreActionId) return notFound();
    const submission = restoreActionId
      ? await service.submit(ctx, channel ?? { id: channelId }, model, restoreActionId).catch(actionFailure)
      : await service.submit(ctx, channel, model);
    if (submission instanceof Response) return submission;
    const { status, ...result } = submission;
    if (result.jobId) return Response.json(result, { status: 202 });
    return Response.json({ ...result, code: result.reasonCode }, { status: status ?? (result.retryAt == null ? 409 : 429) });
  }

  if (operation === "job") {
    const jobId = query.get("jobId");
    if (!jobId || jobId.length > 64) return invalid();
    const job = await service.getJob(ctx, channelId, jobId);
    return job ? Response.json(job) : notFound();
  }

  if (!channel) return notFound();

  if (operation === "config") {
    const body = configBody;
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
    const { autoEnabled, testModels, monitored } = body;
    if (Object.keys(body).some((k) => !["autoEnabled", "testModels", "monitored"].includes(k))) return invalid();
    if (autoEnabled === undefined && testModels === undefined && monitored === undefined
        || autoEnabled !== undefined && typeof autoEnabled !== "boolean" || monitored !== undefined && typeof monitored !== "boolean"
        || testModels != null && (!Array.isArray(testModels) || testModels.some((model) => !modelName(model) || !channel.models?.includes(model)))) return invalid();
    const unique = testModels == null ? testModels : [...new Set(testModels)];
    if (unique?.length > CHANNEL_HEALTH_MAX_MODELS) return invalid();
    const updated = await service.store.updateConfig(ctx.sourceId, channelId, { autoEnabled, testModels: unique?.length === 0 ? null : unique, monitored }).catch(actionFailure);
    if (updated instanceof Response) return updated;
    const { wasMonitored, ...config } = updated;
    if (monitored !== undefined) service.wake(ctx.sourceId, monitored === false && wasMonitored ? [channelId] : []);
    return Response.json({ channelId, autoEnabled: config.autoEnabled, customTestModels: config.testModels ?? [], monitored: config.monitored });
  }

  const range = query.get("range") ?? "24h", cursor = query.get("cursor"), model = query.get("model");
  if (range !== "24h" && range !== "7d" || model != null && !modelName(model)) return invalid();
  const recordCursor = cursor == null ? null : /^(\d{1,15}):([01]):([12]):([A-Za-z0-9_-]{1,512})$/.exec(cursor);
  if (cursor != null && !recordCursor) return invalid();
  const before = recordCursor && {
    slotMs: Number(recordCursor[1]), triggerKind: Number(recordCursor[2]), attemptNo: Number(recordCursor[3]),
    model: Buffer.from(recordCursor[4], "base64url").toString("utf8"),
  };
  if (before && (!modelName(before.model) || model != null && before.model !== model)) return invalid();
  const asOf = service.now(), startMs = asOf - (range === "24h" ? 1 : 7) * CHANNEL_HEALTH_DAY_MS;
  const [states, attribution, rows, records] = await Promise.all([
    service.store.states(ctx.sourceId, channelId), confirmedChannelAttribution(rt, ctx),
    service.store.observations(ctx.sourceId, [channelId], startMs, asOf + 1),
    service.store.records(ctx.sourceId, channelId, startMs, before, model),
  ]);
  const saved = states.get(channelId), monitoring = channelHealthMonitoring(channel, saved);
  const slots = channelHealthSlots(rows.filter((row) => model == null ? monitoring.effectiveModels.includes(row.model) : row.model === model));
  const grant = saved?.grant;
  const row = saved?.actionId ? await service.store.getAction(ctx.sourceId, saved.actionId) : null;
  const item = row?.items.find((i) => i.channelId === channelId);
  const ownership = channel.status === 2
    ? await service.actions.ownership(ctx, states, channel, row)
    : new Map();
  const blockedCode = !grant?.models || !approved(grant) ? "BALANCE_APPROVAL_REQUIRED"
    : ["sending", "unconfirmed"].includes(item?.state) ? "CHANNEL_ACTION_BUSY"
    : !grant.enabled ? null : !balanceWriteEpoch() ? "BALANCE_WRITE_DISABLED"
    : saved.actionId && (!item || item.version !== saved.balanceVersion) ? "RESTORE_NOT_OWNED"
    : channel.status === 1 ? null : !ownership.has(channelId) || !item?.requiredModels?.length ? "RESTORE_NOT_OWNED"
    : balanceProbes(item, saved, asOf).length !== item.requiredModels.length ? "RESTORE_RETEST_REQUIRED" : null;
  const page = records.slice(0, CHANNEL_HEALTH_RECORD_LIMIT), last = page.at(-1);
  return Response.json({
    asOf, range, startMs,
    summary: { ...channelSummary(channel, saved, attribution.get(channelId), monitoring),
      monitored: saved?.monitored === true,
      balanceEnabled: grant?.enabled === true, allowLastRoute: grant?.allowLastRoute === true,
      balanceVersion: saved?.balanceVersion ?? "0", blockedCode, canRestore: ownership.has(channelId) && !blockedCode,
      consoleDrained: ownership.has(channelId), restoreActionId: ownership.get(channelId) ?? null },
    supportedModels: (channel.models || []).filter(modelName).slice(0, SUPPORTED_MODELS_LIMIT), maxModels: CHANNEL_HEALTH_MAX_MODELS,
    modelSummaries: monitoring.modelStates.map(({ lastSuccessAt, ...state }) => ({
      ...state, availability: channelHealthAvailability(channelHealthSlots(rows.filter((row) => row.model === state.model))).availability,
    })),
    series: slots.map(({ slotMs, observedAtMs, latencyMs, outcome, reasonCode, reasonDetail }) => ({ slotMs, observedAtMs, latencyMs, outcome, reasonCode, reasonDetail })),
    ...channelHealthAvailability(slots), records: page,
    nextCursor: records.length > CHANNEL_HEALTH_RECORD_LIMIT
      ? `${last.slotMs}:${last.triggerKind}:${last.attemptNo}:${Buffer.from(last.model).toString("base64url")}` : null,
  });
}
