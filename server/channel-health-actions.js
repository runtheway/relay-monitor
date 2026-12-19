import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { approved, balanceError as actionError } from "./channel-health-store.js";
import { onboardingBaseUrl } from "../lib/channel-onboarding.js";
import { redactDiagnostic } from "../lib/connection-test.js";
import { notifyBalance } from "./channel-health-alerts.js";
import { stationBusinessVersion } from "../db/store.js";
import { validAccessTokenScope } from "../lib/access-token-scopes.js";
import { CHANNEL_HEALTH_FAILURE_CODES, CHANNEL_HEALTH_MAX_MODELS, CHANNEL_HEALTH_MODEL_MAX, CHANNEL_HEALTH_OUTCOME, channelHealthModelState } from "../lib/channel-health.js";
import { endpointKey } from "../lib/endpoint.js";
import { readBalanceEvidence, verifyBalanceAdmin, ownChannelConfigHash, queryOwnChannels, readOwnChannelById, updateOwnChannelStatus } from "../lib/providers.js";
import { effectiveTestModels, channelHealthMonitoring, channelSummary, confirmedChannelAttribution, aggregateChannelHealth } from "./channel-health-view.js";
import { channelRevisionOf } from "./channel-onboarding.js";
import { balancePool, readBalanceDirectory, identifiedKeysByChannel } from "./key-agent-identify.js";

export const CHANNEL_ACTION_MAX = 8;
export const CHANNEL_ACTION_BYTE_LIMIT = 256 * 1024;
const PREVIEW_TTL = 120_000;
const VERIFIED_AGE = 60 * 60_000;
const RESTORE_AGE = 10 * 60_000;
const REJECTED = new Set(["ACCESS_TOKEN_SCOPE_DENIED", "ACCESS_TOKEN_LEGACY_RETIRED", "ADMIN_AUTH_DENIED", "CHANNEL_STATUS_REJECTED"]);
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const pairOf = (group, model) => JSON.stringify([group, model]);
const byChannelId = (a, b) => a - b;

export function balanceWriteEpoch() {
  const path = process.env.BALANCE_WRITE_DISABLED;
  if (!path) return null;
  let fd;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd, { bigint: true });
    if (stat.isFile() && stat.size <= 16n && readFileSync(fd, "utf8").trim() === "0") return `${stat.ino}:${stat.ctimeNs}`;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return null;
}

function writable(epoch) {
  if (!epoch || epoch !== balanceWriteEpoch()) throw actionError("BALANCE_WRITE_DISABLED", 503);
}

export function balanceTestModels(channel, saved) {
  const { effectiveModels } = effectiveTestModels(channel, saved);
  const faults = Object.entries(saved?.state.models ?? {}).filter(([, value]) => value.fault && value.configHash === channel.configHash
    && value.channelRevision === channel.revision).map(([model, fact]) => ({ model, reason: fact.faultReason ?? fact.reasonCode,
      attempt: fact.faultAttempt, observedAtMs: fact.observedAtMs, restoreActionId: fact.restoreActionId }));
  const requiredModels = [...new Set([...effectiveModels, ...faults.map((f) => f.model)])].sort();
  const valid = requiredModels.length > 0 && requiredModels.length <= CHANNEL_HEALTH_MAX_MODELS
    && !(channel.testModel?.length > CHANNEL_HEALTH_MODEL_MAX) && !(saved?.testModels?.length > CHANNEL_HEALTH_MAX_MODELS)
    && (!saved.testModels || saved.testModels.every((model) => effectiveModels.includes(model)))
    && requiredModels.every((model) => model.trim() && model.length <= CHANNEL_HEALTH_MODEL_MAX && saved.grant.models.includes(model));
  return { faults, requiredModels, valid };
}

export function balanceProbes(item, saved, time) {
  if (Object.values(saved.state.models ?? {}).some((fact) => fact.fault && fact.channelRevision === item.revision
      && fact.configHash === item.configHash)) return [];
  return item.requiredModels.flatMap((model) => {
    const test = item.retests?.findLast((attempt) => attempt.model === model);
    const state = channelHealthModelState(saved.state, model);
    if (!test?.success || ![test.startedAtMs, test.finishedAtMs, item.confirmedAtMs].every(Number.isSafeInteger)
        || test.startedAtMs <= item.confirmedAtMs || test.startedAtMs > test.finishedAtMs
        || test.finishedAtMs > time || time - test.finishedAtMs > RESTORE_AGE || state?.fault
        || test.version !== saved.balanceVersion || test.bindingHash !== item.bindingHash || test.configHash !== item.balanceConfig
        || state?.restoreActionId !== saved.actionId || state.observedAtMs !== test.finishedAtMs || state.channelStatus !== 2) return [];
    return [{ model, observedAtMs: test.finishedAtMs, outcome: state.outcome, slotMs: test.slotMs, attemptNo: test.attemptNo }];
  });
}

export function allowsCoverage(grant, plannedGaps, faults) {
  return plannedGaps.length > 0 && plannedGaps.every((p) => p.level === "verified" || grant.allowLastRoute && !faults.length
    && grant.combinations.some((g) => g.group === p.group && g.model === p.model));
}

function configuration(channel, saved, models) {
  return hash([channel.configHash, channel.rawGroup, channel.rawModels, channel.testModel, channel.autoBan, channel.singleKey,
    saved.testModels, effectiveTestModels(channel, saved).effectiveModels, saved.grant.models, models]);
}

function matchesGrantConfig(channel, saved) {
  return channel?.singleKey && configuration(channel, saved, []) === saved.grant.configHash;
}

export function frozenConfiguration(channel, saved, item) {
  return channel.singleKey && channel.revision === item.revision && saved?.grant?.models
    && configuration(channel, saved, item.requiredModels) === item.balanceConfig;
}

function currentGrant(saved, item) {
  return saved?.grant?.enabled && approved(saved.grant) && saved.balanceVersion === item.version
    && saved.grant.bindingHash === item.bindingHash;
}

function balanceOwner(channel, saved, entry) {
  if (entry?.item.source !== "balance") return !saved?.grant?.enabled && (!saved?.actionId || saved.actionId === entry?.row.id);
  return saved?.actionId === entry.row.id && saved.balanceVersion === entry.item.version && saved.grant?.enabled
    && approved(saved.grant) && saved.grant.bindingHash === entry.item.bindingHash && entry.item.configHash === channel.configHash;
}


// 清站等待正在执行的动作，执行请求则立即返回忙，避免另一次确认排队后自行发出。
export async function withChannelHealthActionLock(rt, stationId, run, failIfBusy = false) {
  const locks = (rt._channelHealthActionLocks ??= new Map());
  const prior = locks.get(stationId);
  if (prior && failIfBusy) throw actionError("CHANNEL_ACTION_BUSY");
  const pending = (prior ?? Promise.resolve()).catch(() => {}).then(run);
  locks.set(stationId, pending);
  try {
    return await pending;
  } finally {
    if (locks.get(stationId) === pending) locks.delete(stationId);
  }
}

const statusVersion = (rt, stationId) => rt._channelStatusVersions?.get(stationId) ?? 0;

function advanceStatus(rt, stationId) {
  (rt._channelStatusVersions ??= new Map()).set(stationId, statusVersion(rt, stationId) + 1);
}

export async function withCurrentCoverage(rt, stationId, prepare, dispatch) {
  for (;;) {
    const version = statusVersion(rt, stationId);
    const plan = await prepare();
    const result = await withChannelHealthActionLock(rt, stationId, async () => {
      if (version !== statusVersion(rt, stationId)) return null;
      advanceStatus(rt, stationId);
      return { issued: await dispatch(plan) };
    });
    if (result) return result.issued;
  }
}

function latestActions(rows) {
  const latest = new Map();
  for (const row of rows) {
    for (const item of row.items) {
      if (!latest.has(item.channelId) && ["confirmed", "sending", "unconfirmed", "resolved"].includes(item.state)) {
        latest.set(item.channelId, { row, item });
      }
    }
  }
  return latest;
}

export const stopDigest = channel => hash([channel.statusTime ?? null, channel.statusReason ?? null]);

export function sameChannelStop(channel, item) {
  if (item.stopDigest) return item.stopDigest === stopDigest(channel);
  return (channel.statusTime ?? null) === (item.statusTime ?? null) && (channel.statusReason ?? null) === (item.statusReason ?? null);
}

function ownedDrain(channel, latest) {
  const entry = latest.get(channel.id);
  return channel.status === 2 && entry?.row.action === "drain" && entry.item.state === "confirmed"
    && channel.revision === entry.item.revision && sameChannelStop(channel, entry.item) ? entry : null;
}

export function actionRecord(row) {
  const { id, stationId, action, actor, sourceActionId, status, createdAtMs, updatedAtMs } = row;
  return {
    id, ownStationId: stationId, action, actor, sourceActionId, status, createdAtMs, updatedAtMs,
    items: row.items.map(({ channelId, name, fromStatus, toStatus, observedStatus, state, ack, code, scope, requiredModels, probes, coverageCounts,
      source, reason, confirmedAtMs, plannedGaps, actualGaps, retests, resolution, planId, blockedCode }) => ({
      channelId, name, fromStatus, toStatus, observedStatus, state, ack, code, scope: scope ?? null, requiredModels, probes, coverageCounts,
      source: source ?? "health", reason: reason ?? null, confirmedAtMs: confirmedAtMs ?? null, planId: planId ?? null,
      plannedGaps: plannedGaps ?? [], actualGaps: actualGaps ?? [], blockedCode: blockedCode ?? code ?? null, resolution: resolution ?? null,
      retests: (retests ?? []).filter((r) => r.finishedAtMs != null).map(({ model, success, startedAtMs, finishedAtMs, errorCode }) =>
        ({ model, success, startedAtMs, finishedAtMs, errorCode: errorCode ?? null })),
    })),
  };
}

function drainFailureModels(channel, saved, summary) {
  if (channel.status !== 1 || !saved?.monitored || summary.healthState !== "failing") return [];
  return summary.failedModels.filter((model) => {
    const fact = channelHealthModelState(saved.state, model);
    return CHANNEL_HEALTH_FAILURE_CODES.has(fact.faultReason ?? fact.reasonCode)
      && (fact.channelRevision == null || fact.channelRevision === channel.revision)
      && (fact.configHash == null || fact.configHash === channel.configHash);
  });
}

function passedProbe(fact, channel, now, maxAge) {
  return fact && !fact.fault && (fact.outcome === CHANNEL_HEALTH_OUTCOME.healthy || fact.outcome === CHANNEL_HEALTH_OUTCOME.slow)
    && fact.channelRevision === channel.revision && fact.configHash === channel.configHash
    && fact.observedAtMs <= now && fact.observedAtMs >= now - maxAge;
}

export function drainPlan(ids, { channels, states, domains, summaries, time, includeCoverage = true, balance = false, unavailable = new Set() }) {
  const items = new Map(), pairs = new Map(), selected = new Set(ids);
  const faultAddresses = new Set(), faultAccounts = new Set(), faultKeys = new Set(), faultFingerprints = new Set();
  let unknownFault = false;
  for (const id of ids) {
    const channel = channels.get(id);
    const failedModels = channel ? drainFailureModels(channel, states.get(id), summaries.get(id)) : [];
    const code = !channel || channel.status !== 1 ? "CHANNEL_STATUS_CHANGED"
      : channel.routingAmbiguous ? "ROUTING_UNVERIFIED" : !balance && !failedModels.length ? "CHANNEL_NOT_FAILING" : null;
    items.set(id, { channelId: id, name: channel?.name.slice(0, 160) ?? "", channelStatus: channel?.status ?? null,
      eligible: !code, code, sourceActionId: null,
      requiredModels: failedModels, passedModels: [] });
    const domain = domains.get(id);
    if (domain) {
      faultAccounts.add(domain.accountId);
      if (domain.keyId) faultKeys.add(domain.keyId);
      for (const address of domain.addresses) faultAddresses.add(address);
      for (const fingerprint of domain.fingerprints) faultFingerprints.add(fingerprint);
    } else unknownFault = true;
    if (code) continue;
    for (const group of channel.groups) {
      for (const model of channel.models) {
        const key = pairOf(group, model);
        if (!pairs.has(key)) pairs.set(key, { group, model, affectedChannelIds: [], backupChannelIds: [], level: "uncovered" });
        pairs.get(key).affectedChannelIds.push(id);
      }
    }
  }
  const backupFacts = new Map();
  for (const channel of unknownFault || !pairs.size ? [] : channels.values()) {
    if (selected.has(channel.id) || channel.status !== 1 || summaries.get(channel.id).failedModels.length) continue;
    const saved = states.get(channel.id), domain = domains.get(channel.id);
    if (balance && (!domain || channel.routingAmbiguous || unavailable.has(channel.id))) {
      for (const pair of pairs.values()) {
        if (channel.routingAmbiguous || channel.groups.includes(pair.group) && channel.models.includes(pair.model)) pair.unknown = true;
      }
      continue;
    }
    if (channel.routingAmbiguous || !domain || faultAccounts.has(domain.accountId) || faultKeys.has(domain.keyId)
        || domain.addresses.some((address) => faultAddresses.has(address))
        || domain.fingerprints.some((fingerprint) => faultFingerprints.has(fingerprint))) continue;
    for (const group of channel.groups) {
      for (const model of channel.models) {
        const pair = pairs.get(pairOf(group, model));
        if (!pair || pair.affectedChannelIds.some((id) => {
          const affected = channels.get(id);
          return balance && affected.type !== channel.type || affected.responsesWebSocket && !channel.responsesWebSocket || affected.tag && affected.tag !== channel.tag;
        })) continue;
        const fact = channelHealthModelState(saved?.state, model);
        if (fact?.fault || fact?.outcome === CHANNEL_HEALTH_OUTCOME.failing) continue;
        if (includeCoverage) pair.backupChannelIds.push(channel.id);
        // rc.51 的目录和指定渠道测活都不提供客户请求的原生路由资格。
        if (includeCoverage && !balance && passedProbe(fact, channel, time, VERIFIED_AGE)) pair.level = "covered_verified";
        else if (pair.level === "uncovered") pair.level = "covered_unprobed";
        if (includeCoverage) backupFacts.set(channel.id, [channel.id, channel.revision, channel.configHash, domain.accountId, domain.keyId]);
      }
    }
  }
  const counts = new Map(ids.map((id) => [id, { covered_verified: 0, covered_unprobed: 0, uncovered: 0 }]));
  for (const pair of pairs.values()) {
    for (const id of pair.affectedChannelIds) {
      if (includeCoverage) counts.get(id)[pair.level]++;
      if (pair.level === "uncovered") Object.assign(items.get(id), { eligible: false, code: "CHANNEL_UNCOVERED" });
    }
  }
  const coverage = includeCoverage ? [...pairs.values()].sort((a, b) => a.group.localeCompare(b.group) || a.model.localeCompare(b.model)) : [];
  if (balance) for (const pair of coverage) {
    pair.level = unknownFault || pair.unknown || pair.level === "covered_unprobed" ? "unknown" : "none";
  }
  return { items: [...items.values()], coverage, counts, backupFacts: [...backupFacts.values()] };
}

export function beginBalanceObservation(rt, station, startedAtMs) {
  const pool = balancePool(station);
  if (!pool) return null;
  const observations = rt._balanceObservations ??= new Map();
  const observation = { pool, stationId: station.id, version: stationBusinessVersion(station), startedAtMs,
    sequence: (observations.get(pool)?.sequence ?? 0) + 1, epoch: balanceWriteEpoch() };
  observations.set(pool, observation);
  return observation;
}

export function currentBalanceObservation(latest, obs, station, time) {
  const age = time - obs.startedAtMs;
  return latest === obs && stationBusinessVersion(station) === obs.version
    && balancePool(station) === obs.pool && !station.archivedAt && station.monitorEnabled !== false && age >= 0 && age <= 30000;
}

function finalStatus(items) {
  const confirmed = items.filter(({ state }) => state === "confirmed").length;
  if (items.some((i) => i.state === "resolved") && !items.some((i) => i.state === "unconfirmed")) return "resolved";
  if (confirmed === items.length) return "confirmed";
  if (confirmed) return "partial";
  return items.some(({ state }) => state === "unconfirmed") ? "unconfirmed" : "failed";
}

export function createChannelHealthActions(rt, {
  context, store, now, notify, queryChannels = queryOwnChannels, readChannel = readOwnChannelById, writeStatus = updateOwnChannelStatus,
}) {
  const liveChannel = (ctx, channel) => ({
    ...channel, revision: channelRevisionOf(ctx.namespace, channel), configHash: channel.configHash ?? ownChannelConfigHash(channel),
  });
  const sign = (payload) => createHmac("sha256", rt.sessions.secret).update(`channel-health-actions:${payload}`).digest();

  async function read(ctx, channelId) {
    const current = await readChannel(ctx.station, channelId);
    return current ? liveChannel(ctx, current) : null;
  }

  function currentObservation(obs) {
    return currentBalanceObservation(rt._balanceObservations.get(obs.pool), obs, rt.store.get(obs.stationId), now());
  }

  async function fresh(station, epoch, positive) {
    writable(epoch);
    const obs = beginBalanceObservation(rt, station, now());
    const amount = obs && await readBalanceEvidence(station);
    if (!amount || !currentObservation(obs) || positive != null && (amount.sign > 0) !== positive) throw actionError("BALANCE_UNVERIFIED");
    return Object.assign(obs, amount);
  }

  async function admin(ctx, grant) {
    const baseUrl = onboardingBaseUrl(process.env.BALANCE_ADMIN_BASE_URL);
    const userId = process.env.BALANCE_ADMIN_USER_ID, accessToken = process.env.BALANCE_ADMIN_TOKEN?.trim();
    const probeId = rt.store.settings.channelHealthProbeUserId;
    const tokens = [accessToken, ctx.station.accessToken, rt.store.channelHealthProbeToken].map((t) => t?.trim().replace(/^Bearer\s+/i, ""));
    if (!approved(grant) || !baseUrl.startsWith("https://") || baseUrl !== onboardingBaseUrl(ctx.station.baseUrl)
        || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || !/^\d+$/.test(userId) || !probeId || tokens.some((t) => !t)
        || new Set(tokens).size !== 3 || new Set([userId, String(probeId), String(ctx.catalogue.ownSource.accountId)]).size !== 3
        || hash([baseUrl, userId, tokens[0]]) !== grant.adminIdentity) throw actionError("ADMIN_AUTH_DENIED", 403);
    const connection = { baseUrl, userId, accessToken };
    await verifyBalanceAdmin(connection);
    return connection;
  }

  async function invalidateLocked(ctx, id, saved) {
    if (saved?.grant && !saved.grant.invalidated) {
      await store.invalidate(ctx.sourceId, id, saved.grant.approvalRef);
    }
  }

  const invalidate = (ctx, id, saved) =>
    withChannelHealthActionLock(rt, ctx.station.id, () => invalidateLocked(ctx, id, saved));

  const catalogueHash = (channel) => hash([channel.revision, channel.configHash, channel.testModel, channel.autoBan]);
  async function inspect(ctx, states) {
    if (ctx.catalogue.stale || rt._channelHealthActionLocks?.has(ctx.station.id)) return;
    const enabled = [...states].filter(([, saved]) => saved.grant?.enabled);
    const rows = enabled.some(([, saved]) => saved.actionId) ? await store.currentActions(ctx.sourceId) : [];
    const active = new Map(rows.map((row) => [row.id, row]));
    for (const [id, saved] of enabled) {
      const c = ctx.channels.get(id);
      const row = active.get(saved.actionId);
      if (row?.status === "pending") continue;
      const item = row?.items?.find((i) => i.channelId === id);
      if (!c || saved.grant.catalogueHash !== catalogueHash(c) || balancePool(rt.store.get(saved.grant.upstreamStationId)) !== saved.grant.pool
          || item?.state === "confirmed" && ctx.catalogue.syncedAt > item.confirmedAtMs && (c.status !== 2 || !sameChannelStop(c, item))) {
        await invalidate(ctx, id, saved);
      }
    }
  }

  async function directory(ctx, pool, targetIds) {
    const observed = [];
    const facts = await readBalanceDirectory(rt, ctx, pool, liveChannel, targetIds, observed).catch(async (error) => {
      if (observed.length || error.changedIds?.length) {
        const states = await store.states(ctx.sourceId);
        const changed = new Set(error.changedIds);
        for (const channel of observed) {
          const saved = states.get(channel.id);
          if (saved?.grant?.models && !matchesGrantConfig(channel, saved)) changed.add(channel.id);
        }
        await Promise.all([...changed].map(id => {
          const saved = states.get(id);
          if (saved?.grant?.pool === pool) return invalidate(ctx, id, saved);
        }));
      }
      throw error;
    });
    const [states, rows] = await Promise.all([store.states(ctx.sourceId), store.currentActions(ctx.sourceId)]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const latest = new Map(), unavailable = new Set(), summaries = new Map();
    for (const [id, channel] of facts.channels) {
      const saved = states.get(id), row = byId.get(saved?.actionId);
      const item = row?.items.find((i) => i.channelId === id);
      if (item) latest.set(id, { row, item });
      if (saved?.actionId && (!item || ["sending", "unconfirmed"].includes(item.state))) unavailable.add(id);
      summaries.set(id, channelSummary(channel, saved));
    }
    const changes = [];
    for (const [id, saved] of states) {
      const g = saved.grant;
      if (g?.pool !== pool || !g.models || g.invalidated) continue;
      const channel = facts.channels.get(id), domain = facts.domains.get(id);
      if (!matchesGrantConfig(channel, saved) || g.bindingHash !== domain?.bindingHash || !facts.members.includes(id)
          || balancePool(rt.store.get(g.upstreamStationId)) !== pool) {
        changes.push(invalidate(ctx, id, saved));
      }
    }
    if (changes.length) {
      await Promise.all(changes);
      throw actionError("CHANNEL_CONFIG_CHANGED");
    }
    return { ...facts, states, latest, unavailable, summaries, balance: true, time: now() };
  }

  async function configure(ctx, id, input, actor) {
    const { balanceEnabled, allowLastRoute, expectedVersion } = input;
    let liveHash, evidence, facts;
    const epoch = balanceWriteEpoch();
    if (balanceEnabled) {
      const saved = (await store.states(ctx.sourceId, id)).get(id);
      if (!saved?.grant?.models || !approved(saved.grant)) throw actionError("BALANCE_APPROVAL_REQUIRED", 403);
      if (saved.balanceVersion !== expectedVersion) throw actionError("BALANCE_VERSION_CONFLICT");
      const upstream = rt.store.get(saved.grant.upstreamStationId);
      if (!upstream || upstream.type.startsWith("sub2api") && !saved.grant.meProof) throw actionError("BALANCE_UNVERIFIED");
      writable(epoch);
      await store.executor();
      await admin(ctx, saved.grant);
      facts = await directory(ctx, saved.grant.pool, [id]);
      evidence = await fresh(upstream, epoch, null);
      const channel = facts.channels.get(id);
      if (!facts.current() || !context(ctx.station.id)?.sourceId.equals(ctx.sourceId) || channel?.status !== 1
          || channel.routingAmbiguous || facts.unavailable.has(id) || !balanceTestModels(channel, saved).valid) throw actionError("CHANNEL_STATUS_CHANGED");
      liveHash = catalogueHash(channel);
      if (liveHash !== catalogueHash(ctx.channels.get(id))) throw actionError("CHANNEL_CONFIG_CHANGED");
    }
    return withChannelHealthActionLock(rt, ctx.station.id, () => {
      if (balanceEnabled) ensureOwner(ctx, epoch, facts, evidence);
      return store.configure(ctx.sourceId, id, expectedVersion, balanceEnabled, allowLastRoute, actor, liveHash);
    }, balanceEnabled);
  }

  function actualGaps(item, observedStatus, facts) {
    const id = item.channelId, current = facts?.channels.get(id);
    if (current && facts.current() && current.status === observedStatus && !current.routingAmbiguous && facts.domains.has(id)) {
      return observedStatus === 1 ? [] : coverageOf(facts, [id]).get(id);
    }
    return item.plannedGaps.map(gap => ({ ...gap, level: "unknown" }));
  }

  async function resolve(ctx, input, actor) {
    const { channelId, observedStatus, dutyOperator } = input;
    const check = (saved, item) => {
      if (!saved?.actionId) throw actionError("NOT_FOUND", 404);
      if (saved.actionId !== input.actionId || item?.state !== "unconfirmed") throw actionError("CHANNEL_ACTION_BUSY");
      if (item.source === "balance" && !saved.grant?.dutyOperators?.includes(dutyOperator)) throw actionError("BALANCE_DUTY_DENIED", 403);
    };
    const saved = (await store.states(ctx.sourceId, channelId)).get(channelId);
    const previous = saved?.actionId && await store.getAction(ctx.sourceId, saved.actionId);
    const item = previous?.items.find(i => i.channelId === channelId);
    check(saved, item);
    const version = statusVersion(rt, ctx.station.id);
    const facts = item.source === "balance" && ctx.catalogue
      ? await directory(ctx, saved.grant.pool, [channelId]).catch(() => null) : null;
    const row = await withChannelHealthActionLock(rt, ctx.station.id, async () => {
      const target = item.source === "balance" ? await readChannel(ctx.station, channelId).catch(() => null) : null;
      return store.transition(ctx.sourceId, channelId, (saved) => {
        check(saved, saved.item);
        if (saved.item.source === "balance") {
          const fresh = version === statusVersion(rt, ctx.station.id) && facts?.current() ? facts : null;
          const status = target?.status ?? fresh?.channels.get(channelId)?.status;
          if (status != null && status !== observedStatus) throw actionError("CHANNEL_STATUS_CHANGED");
          saved.item.actualGaps = actualGaps(saved.item, observedStatus, fresh);
        }
        const disposition = redactDiagnostic(input.disposition, [ctx.station, { accessToken: process.env.BALANCE_ADMIN_TOKEN },
          { accessToken: rt.store.channelHealthProbeToken }]);
        Object.assign(saved.item, { state: "resolved", observedStatus, code: null, resolution: {
          observedStatus, disposition, dutyOperator, sessionActor: actor, resolvedAtMs: now(),
        } });
        saved.action.status = finalStatus(saved.action.items);
        saved.action.updatedAtMs = now();
        return { row: saved.action, reference: null, revoke: true };
      });
    }, true);
    const resolved = row.items.find(i => i.channelId === channelId);
    if (resolved.source === "balance") await notifyBalance(rt, notify, [resolved], resolved.planId);
    return { action: actionRecord(row) };
  }

  async function ownership(ctx, states, channel, row) {
    const stopped = channel ? [channel] : [...ctx.channels.values()].filter(({ status }) => status === 2);
    if (!stopped.length) return new Map();
    const saved = channel && states.get(channel.id);
    if (!row && (saved?.actionId || saved?.grant?.enabled)) return new Map();
    const latest = latestActions(row ? [row] : await store.listRecentActionsForOwnership(ctx.sourceId));
    return new Map(stopped.flatMap((channel) => {
      const drain = ownedDrain(channel, latest);
      return drain && balanceOwner(channel, states.get(channel.id), drain) ? [[channel.id, drain.row.id]] : [];
    }));
  }

  async function verifyFrozen(ctx, channel, saved, item) {
    if (frozenConfiguration(channel, saved, item)) return;
    await invalidate(ctx, item.channelId, saved);
    throw actionError("CHANNEL_CONFIG_CHANGED");
  }

  async function restoreProbe(ctx, channelId, sourceActionId) {
    const [current, rows] = await Promise.all([read(ctx, channelId), store.listRecentActionsForOwnership(ctx.sourceId)]);
    const drain = current && ownedDrain(current, latestActions(rows));
    const saved = (await store.states(ctx.sourceId, channelId)).get(channelId);
    if (!drain || drain.row.id !== sourceActionId) {
      if (!drain && current && saved?.grant?.enabled && saved.actionId === sourceActionId
          && rows.find((row) => row.id === sourceActionId)?.items.some((i) => i.channelId === channelId && i.state === "confirmed")) {
        await invalidate(ctx, channelId, saved);
      }
      throw actionError("RESTORE_NOT_OWNED");
    }
    if (drain.item.source === "balance" && saved?.actionId === sourceActionId) await verifyFrozen(ctx, current, saved, drain.item);
    if (!balanceOwner(current, saved, drain)) throw actionError("RESTORE_NOT_OWNED");
    if (current.configHash !== drain.item.configHash) throw actionError("CHANNEL_CONFIG_CHANGED");
    return { id: drain.row.id, item: drain.item, epoch: balanceWriteEpoch() };
  }

  async function plan(ctx, { action, channelIds, incidentId }) {
    function finalize(selectedChannelIds, items, channels, { coverage = [], counts = new Map(), backupFacts = [],
      sourceActionId = null, probes = [], candidateCount = selectedChannelIds.length } = {}) {
      const selectedItems = items.filter(({ channelId }) => selectedChannelIds.includes(channelId));
      const blockedCode = selectedItems.find(({ eligible }) => !eligible)?.code
        ?? (selectedChannelIds.length ? null : items[0]?.code ?? "CHANNEL_NOT_FAILING");
      const targets = selectedItems.map(({ channelId, requiredModels }) => {
        const channel = channels.get(channelId);
        return { channelId, name: channel?.name.slice(0, 160) ?? "", revision: channel?.revision ?? null,
          configHash: channel?.configHash ?? null,
          fromStatus: action === "drain" ? 1 : 2, toStatus: action === "drain" ? 2 : 1,
          statusTime: channel?.statusTime ?? null, statusReason: channel?.statusReason ?? null,
          observedStatus: null, confirmedAtMs: null, state: "not_sent", ack: null, code: null,
          requiredModels, probes, coverageCounts: counts.get(channelId) ?? null };
      });
      const digest = hash([stationBusinessVersion(ctx.station), ctx.catalogue.sourceVersion, sourceActionId, targets, backupFacts, coverage]);
      return { items, coverage, selectedChannelIds, candidateCount, blockedCode, sourceActionId, targets, digest };
    }
    if (action === "restore") {
      const [id] = channelIds;
      const [target, states, rows] = await Promise.all([
        read(ctx, id), store.states(ctx.sourceId, id), store.listRecentActionsForOwnership(ctx.sourceId),
      ]);
      const saved = states.get(id);
      const latest = latestActions(rows);
      const owner = target && ownedDrain(target, latest);
      if (!owner && target && saved?.grant?.enabled && saved.actionId === latest.get(id)?.row.id
          && latest.get(id)?.item.state === "confirmed") await invalidate(ctx, id, saved);
      if (owner?.item.source === "balance" && owner.row.id === saved?.actionId) await verifyFrozen(ctx, target, saved, owner.item);
      const drain = owner && balanceOwner(target, saved, owner) ? owner : null;
      if (drain?.item.source === "balance") {
        const { item, row } = drain;
        const probes = balanceProbes(item, saved, now());
        let code = probes.length !== item.requiredModels.length || !probes.length ? "RESTORE_RETEST_REQUIRED" : null;
        if (!code) {
          try {
            const facts = await directory(ctx, saved.grant.pool, [id]);
            await checkStopped(ctx, facts, id, item, row.id);
            await admin(ctx, saved.grant);
            writable(balanceWriteEpoch());
          } catch (error) {
            code = error.code === "BALANCE_WRITE_DISABLED" ? error.code : "BALANCE_UNVERIFIED";
          }
        }
        const result = finalize([id], [{ channelId: id, name: target.name, channelStatus: target.status, eligible: !code, code, blockedCode: code,
          sourceActionId: row.id, requiredModels: item.requiredModels, passedModels: probes.map((p) => p.model) }],
          new Map([[id, target]]), { sourceActionId: row.id, probes });
        result.balance = true;
        result.expires = Math.min(...probes.map((p) => p.observedAtMs + RESTORE_AGE));
        result.digest = hash([result.digest, saved.balanceVersion, item.bindingHash, item.balanceConfig, balanceWriteEpoch()]);
        Object.assign(result.targets[0], { source: "balance", reason: "ACCOUNT_EXHAUSTED", version: item.version,
          bindingHash: item.bindingHash, balanceConfig: item.balanceConfig, planId: item.planId, plannedGaps: item.actualGaps,
          actualGaps: [], retests: item.retests, faults: item.faults, stopDigest: item.stopDigest });
        delete result.targets[0].statusReason;
        return result;
      }
      const sourceActionId = drain?.row.id ?? null;
      const requiredModels = drain?.item.requiredModels ?? [];
      let probes = [];
      if (drain && target.configHash === drain.item.configHash) {
        const time = now();
        probes = requiredModels.flatMap((model) => {
          const fact = channelHealthModelState(states.get(id)?.state, model);
          return passedProbe(fact, target, time, RESTORE_AGE) && fact.channelStatus === 2
            && fact.observedAtMs > drain.item.confirmedAtMs && (fact.restoreActionId == null || fact.restoreActionId === sourceActionId)
            ? [{ model, observedAtMs: fact.observedAtMs, outcome: fact.outcome }] : [];
        });
      }
      const code = !drain ? "RESTORE_NOT_OWNED" : target.configHash !== drain.item.configHash ? "CHANNEL_CONFIG_CHANGED"
        : !requiredModels.length || probes.length !== requiredModels.length ? "RESTORE_RETEST_REQUIRED" : null;
      const items = [{ channelId: id, name: target?.name.slice(0, 160) ?? "", channelStatus: target?.status ?? null,
        eligible: !code, code, sourceActionId, requiredModels, passedModels: probes.map(({ model }) => model) }];
      return finalize(channelIds, items, new Map([[id, target]]), { sourceActionId, probes });
    }

    const [list, states] = await Promise.all([
      queryChannels(ctx.station, { fresh: true }), store.states(ctx.sourceId),
    ]);
    if (list.totalValidated !== true) throw actionError("CATALOGUE_UNVERIFIED");
    const channels = new Map(list.map((channel) => [channel.id, liveChannel(ctx, channel)]).sort(([a], [b]) => byChannelId(a, b)));
    const time = now();
    const [attribution, keys] = await Promise.all([confirmedChannelAttribution(rt, { ...ctx, channels }), identifiedKeysByChannel(rt, ctx.station)]);
    const domains = new Map();
    for (const [id, identity] of attribution) {
      const upstream = rt.store.get(identity.upstream.id), address = endpointKey(channels.get(id).baseUrl);
      if (!address || !upstream?.baseUrl) continue;
      const addresses = [address, ...[upstream.baseUrl, ...(upstream.costAliases ?? [])].map(endpointKey)].filter(Boolean);
      const key = keys.get(id);
      const fingerprints = key && !key.stale && !key.keyless
        ? (key.slots ?? []).map((slot) => slot.fingerprint).filter((value) => typeof value === "string" && value.length > 0) : [];
      domains.set(id, { accountId: identity.accountId, keyId: identity.keyId, addresses, fingerprints });
    }
    const summaries = new Map([...channels].map(([id, channel]) =>
      [id, channelSummary(channel, states.get(id), attribution.get(id), channelHealthMonitoring(channel, states.get(id)))]));
    const facts = { channels, states, domains, summaries, time };
    for (const [id, saved] of states) {
      if (!saved.grant?.enabled && !saved.actionId) continue;
      domains.delete(id);
      summaries.get(id)?.failedModels.splice(0);
    }
    if (!incidentId) {
      const selected = drainPlan(channelIds, facts);
      return finalize(channelIds, selected.items, channels, selected);
    }
    const incident = aggregateChannelHealth([...summaries.values()].filter(({ channelId, healthState }) =>
      healthState === "failing" && states.get(channelId)?.monitored === true))
      .find(({ id }) => incidentId === `failing:${id}`);
    const ids = incident?.items.map(({ channelId }) => channelId).sort(byChannelId) ?? [];
    const { items } = drainPlan(ids, { ...facts, includeCoverage: false });
    const selected = items.filter(({ eligible }) => eligible).slice(0, CHANNEL_ACTION_MAX).map(({ channelId }) => channelId);
    const select = (ids) => finalize(ids, items, channels, { ...drainPlan(ids, facts), candidateCount: items.length });
    return { ...select(selected), select };
  }

  async function preview(ctx, input, actor) {
    const result = await plan(ctx, input);
    const actionId = randomUUID(), expires = Math.min(now() + PREVIEW_TTL, result.expires ?? Infinity);
    function responseOf({ items, coverage, selectedChannelIds, candidateCount, blockedCode, digest }) {
      const expiresAtMs = blockedCode ? null : expires;
      let previewHash = null;
      if (!blockedCode) {
        const payload = Buffer.from(JSON.stringify({ actor, actionId, sourceId: ctx.sourceId.toString("hex"),
          action: input.action, channelIds: selectedChannelIds, expiresAtMs, digest, balance: result.balance })).toString("base64url");
        previewHash = `${payload}.${sign(payload).toString("base64url")}`;
      }
      return { action: input.action, previewHash, expiresAtMs, selectedChannelIds, candidateCount, blockedCode, items, coverage };
    }
    const fits = (response) => Buffer.byteLength(JSON.stringify(response)) <= CHANNEL_ACTION_BYTE_LIMIT;
    const initial = responseOf(result);
    if (fits(initial)) return initial;
    const blocked = { ...initial, previewHash: null, expiresAtMs: null, blockedCode: "ACTION_BATCH_TOO_LARGE", coverage: [] };
    if (fits(blocked)) {
      if (result.select) {
        for (let size = result.selectedChannelIds.length - 1; size > 0; size--) {
          const smaller = responseOf(result.select(result.selectedChannelIds.slice(0, size)));
          if (fits(smaller)) return smaller;
        }
      }
      return blocked;
    }
    // 成员列表本身超限时保留已选成员和能容纳的其他成员，candidateCount 仍反映整个事件。
    const selected = new Set(blocked.selectedChannelIds);
    blocked.items = initial.items.filter(({ channelId }) => selected.has(channelId));
    let bytes = Buffer.byteLength(JSON.stringify(blocked));
    if (bytes > CHANNEL_ACTION_BYTE_LIMIT) throw actionError("ACTION_BATCH_TOO_LARGE");
    for (const item of initial.items) {
      if (selected.has(item.channelId)) continue;
      bytes += Buffer.byteLength(JSON.stringify(item)) + Number(blocked.items.length > 0);
      if (bytes > CHANNEL_ACTION_BYTE_LIMIT) break;
      blocked.items.push(item);
    }
    blocked.items.sort((a, b) => byChannelId(a.channelId, b.channelId));
    return blocked;
  }

  async function persist(row, status = row.status, item = null) {
    row.status = status;
    row.updatedAtMs = now();
    await store.updateAction(row.id, { status, items: row.items, updatedAtMs: row.updatedAtMs, claim: item && { row, item } });
  }

  async function reconcile(ctx, rows) {
    for (const row of rows) {
      for (const item of row.items) {
        if (item.state !== "sending") continue;
        const current = await read(ctx, item.channelId).catch(() => null);
        Object.assign(item, { observedStatus: current?.status ?? null, state: "unconfirmed",
          ack: item.ack ?? "unknown", code: "CHANNEL_STATUS_UNCONFIRMED" });
      }
      row.status = finalStatus(row.items);
    }
  }

  async function history(ctx, rows) {
    if (!rt._channelHealthActionLocks?.has(ctx.station.id)) {
      await reconcile(ctx, rows.filter((r) => r.status === "pending" && r.items.every((i) => !i.source)));
    }
    return rows;
  }

  async function reconcilePending(ctx) {
    if (rt._channelHealthActionLocks?.has(ctx.station.id)) return false;
    return withChannelHealthActionLock(rt, ctx.station.id, async () => {
      const rows = await store.listPendingActions(ctx.sourceId);
      if (rows.some((row) => row.items.some((i) => i.source === "balance"))) await store.executor();
      await reconcile(ctx, rows);
      for (const row of rows) await persist(row, finalStatus(row.items));
      return true;
    }, true);
  }

  async function checkStopped(ctx, facts, id, item, actionId) {
    const channel = facts.channels.get(id), saved = facts.states.get(id);
    if (!channel || channel.status !== 2 || !sameChannelStop(channel, item) || !frozenConfiguration(channel, saved, item)) {
      await invalidate(ctx, id, saved);
      throw actionError("CHANNEL_CONFIG_CHANGED");
    }
    if (!facts.current() || saved.actionId !== actionId || saved.balanceVersion !== item.version || !saved.grant.enabled
        || !approved(saved.grant) || facts.unavailable.has(id)) throw actionError("RESTORE_NOT_OWNED");
  }

  function coverageOf(facts, ids) {
    const channels = new Map(facts.channels);
    for (const id of ids) channels.set(id, { ...channels.get(id), status: 1 });
    const { coverage } = drainPlan(ids, { ...facts, channels });
    return new Map(ids.map((id) => [id, coverage.filter((pair) => pair.affectedChannelIds.includes(id))
      .map(({ group, model, level }) => ({ group, model, level }))]));
  }

  function basis(facts, ids, gaps) {
    return hash([[...facts.channels].map(([id, channel]) => [id, ids.includes(id) ? null : channel.status,
      channel.revision, channel.configHash, channel.testModel, channel.autoBan, facts.domains.get(id)?.bindingHash,
      facts.states.get(id)?.balanceVersion, facts.unavailable.has(id)]), [...gaps]]);
  }

  function ensureOwner(ctx, epoch, facts, observation) {
    writable(epoch);
    if (!facts.current() || !currentObservation(observation) || !context(ctx.station.id)?.sourceId.equals(ctx.sourceId)
        || rt._purgingStations?.has(ctx.station.id) || rt._purgingStations?.has(observation.stationId)) throw actionError("BALANCE_UNVERIFIED");
  }

  async function send(stationId, connection, item) {
    advanceStatus(rt, stationId);
    try {
      const { changed } = await writeStatus(connection, item.channelId, item.toStatus);
      item.ack = changed ? "changed" : "unchanged";
    } catch (error) {
      item.ack = REJECTED.has(error.code) ? "rejected" : "unknown";
      if (item.ack === "rejected") {
        item.code = error.code;
        item.scope = validAccessTokenScope(error.scope) ?? null;
      }
    } finally {
      advanceStatus(rt, stationId);
    }
  }

  async function balanceDispatch(ctx, row, item, facts, connection, obs, epoch, expiresAtMs) {
    const id = item.channelId, restore = row.action === "restore";
    const before = await read(ctx, id);
    const prior = facts.states.get(id);
    if (before && !frozenConfiguration(before, prior, item)) {
      await invalidateLocked(ctx, id, prior);
      throw actionError("CHANNEL_CONFIG_CHANGED");
    }
    if (before?.status !== item.fromStatus || restore && !sameChannelStop(before, item)) throw actionError("CHANNEL_STATUS_CHANGED");
    await store.transition(ctx.sourceId, id, (saved) => {
      ensureOwner(ctx, epoch, facts, obs);
      if (!currentGrant(saved, item) || expiresAtMs <= now()) throw actionError("BALANCE_VERSION_CONFLICT");
      if (!frozenConfiguration(before, saved, item)) throw actionError("CHANNEL_CONFIG_CHANGED");
      if (!restore) {
        const tests = balanceTestModels(before, saved);
        if (!tests.valid || hash(tests.faults) !== hash(item.faults) || hash(tests.requiredModels) !== hash(item.requiredModels)) {
          throw actionError("CHANNEL_CONFIG_CHANGED");
        }
      }
      if (saved.actionId !== row.sourceActionId || restore && (saved.item?.state !== "confirmed"
          || saved.item.balanceConfig !== item.balanceConfig || saved.item.version !== item.version
          || hash(balanceProbes(saved.item, saved, now())) !== hash(item.probes))) throw actionError("CHANNEL_ACTION_BUSY");
      Object.assign(item, { state: "sending", evidence: { basis: obs.basis, sign: obs.sign,
        startedAtMs: obs.startedAtMs, sequence: obs.sequence, pool: obs.pool } });
      row.updatedAtMs = now();
      return { row, reference: row.id };
    });
    let sent = false;
    try {
      await store.executor();
      const saved = (await store.states(ctx.sourceId, id)).get(id);
      if (saved?.actionId !== row.id) throw actionError("CHANNEL_ACTION_BUSY");
      if (!currentGrant(saved, item)) throw actionError("BALANCE_VERSION_CONFLICT");
      ensureOwner(ctx, epoch, facts, obs);
      if (now() >= expiresAtMs) throw actionError("ACTION_PREVIEW_STALE");
      sent = true;
      await send(ctx.station.id, connection, item);
    } catch (error) {
      item.code = error.status ? error.code : "BALANCE_WRITE_DISABLED";
    }
    await persist(row);
    return sent;
  }

  async function settleBalance(ctx, row, item, sent) {
    const id = item.channelId, restore = row.action === "restore";
    const after = await read(ctx, id).catch(() => null);
    item.observedStatus = after?.status ?? null;
    const version = statusVersion(rt, ctx.station.id);
    const refreshed = await directory(ctx, item.evidence.pool, [id]).catch(() => null);
    const current = refreshed?.channels.get(id);
    const executor = await store.executor().then(() => true, () => false);
    const committed = await withChannelHealthActionLock(rt, ctx.station.id, () => store.transition(ctx.sourceId, id, (saved) => {
      if (saved.actionId !== row.id && !sent) {
        item.state = "failed";
        row.status = finalStatus(row.items);
        return { row, reference: saved.actionId };
      }
      if (saved.actionId !== row.id || saved.item?.state !== "sending") throw actionError("CHANNEL_ACTION_BUSY");
      const changed = [after, current].some(c => c && !frozenConfiguration(c, saved, item));
      const matches = current?.status === item.toStatus && refreshed.current()
        && after?.status === item.toStatus && refreshed.domains.get(id)?.bindingHash === item.bindingHash;
      item.actualGaps = actualGaps(item, item.observedStatus, version === statusVersion(rt, ctx.station.id) ? refreshed : null);
      const authorized = !changed && currentGrant(saved, item);
      const valid = authorized && executor && context(ctx.station.id)?.sourceId.equals(ctx.sourceId);
      let reference = row.id;
      if (item.ack === "changed" && matches && valid) {
        Object.assign(item, { state: "confirmed", confirmedAtMs: now(), statusTime: after.statusTime ?? null,
          stopDigest: stopDigest(after) });
        if (restore) reference = null;
      } else if (!sent || item.ack === "rejected") {
        item.state = "failed";
        reference = authorized ? row.sourceActionId : null;
      } else {
        Object.assign(item, { state: "unconfirmed", code: "CHANNEL_STATUS_UNCONFIRMED" });
      }
      Object.assign(saved.item, item);
      const more = item.state === "confirmed" && saved.action.items.some(i => i.state === "not_sent" && !i.blockedCode);
      if (!more) saved.action.status = finalStatus(saved.action.items);
      saved.action.updatedAtMs = now();
      return { row: saved.action, reference, revoke: changed && !saved.grant.invalidated };
    }));
    row.status = committed.status;
    row.updatedAtMs = committed.updatedAtMs;
  }

  async function observe(ctx, observation, amount, submit) {
    if (!observation || !amount || !currentObservation(observation)) return;
    const { pool, epoch } = observation;
    if (!epoch && amount.sign > 0) return;
    const selected = await store.activeGrants(ctx.sourceId, pool);
    if (!selected.length || amount.sign > 0 && !selected.some(([, saved]) => saved.actionId)) return;
    const planId = randomUUID();
    let items = selected.map(([channelId]) => ({ channelId, plannedGaps: [], actualGaps: [], state: "not_sent" }));
    let sent = false;
    try {
      if (!epoch) return;
      writable(epoch);
      await store.executor();
      const facts = await directory(ctx, pool, selected.map(([id]) => id));
      ensureOwner(ctx, epoch, facts, observation);
      for (const [id, saved] of selected) {
        if (saved.balanceVersion !== facts.states.get(id)?.balanceVersion) throw actionError("BALANCE_VERSION_CONFLICT");
        if (saved.actionId) {
          const entry = facts.latest.get(id);
          if (entry?.item.state !== "confirmed" || entry.row.id !== saved.actionId || entry.row.action !== "drain") continue;
          await checkStopped(ctx, facts, id, entry.item, entry.row.id);
          if (amount.sign > 0 && !entry.item.autoScheduled) await submit(ctx, facts.channels.get(id), undefined, entry.row.id, true);
        }
      }
      if (amount.sign > 0) return;
      const ids = facts.members.filter((id) => facts.channels.get(id).status === 1 && facts.states.get(id)?.grant?.enabled
        && approved(facts.states.get(id).grant));
      if (!ids.length) { items = []; return; }
      const gaps = coverageOf(facts, ids), original = basis(facts, ids, gaps);
      items = ids.map((id) => {
        const c = facts.channels.get(id), saved = facts.states.get(id), grant = saved.grant;
        const { faults, requiredModels, valid } = balanceTestModels(c, saved);
        const plannedGaps = gaps.get(id);
        const blockedCode = !valid ? "MODEL_CONFIG_ERROR" : saved.actionId || facts.unavailable.has(id) ? "CHANNEL_ACTION_BUSY"
          : c.routingAmbiguous || !plannedGaps.length ? "ROUTING_UNVERIFIED"
          : allowsCoverage(grant, plannedGaps, faults) ? null : "CHANNEL_UNCOVERED";
        return { channelId: id, name: c.name.slice(0, 160), source: "balance", reason: "ACCOUNT_EXHAUSTED", planId, targets: ids,
          fromStatus: 1, toStatus: 2, state: "not_sent", observedStatus: null, version: saved.balanceVersion, revision: c.revision,
          configHash: c.configHash, bindingHash: grant.bindingHash, balanceConfig: configuration(c, saved, requiredModels),
          faults, requiredModels, plannedGaps, actualGaps: [], blockedCode, retests: [], probes: [] };
      });
      let latest = observation;
      for (let offset = 0; offset < items.length; offset += CHANNEL_ACTION_MAX) {
        const time = now();
        const row = { id: randomUUID(), sourceId: ctx.sourceId, stationId: ctx.station.id, ownNamespaceKey: ctx.namespace,
          action: "drain", actor: "system", sourceActionId: null, status: "pending",
          items: items.slice(offset, offset + CHANNEL_ACTION_MAX), createdAtMs: time, updatedAtMs: time };
        await store.createAction(row);
        for (const item of row.items) {
          if (item.blockedCode) continue;
          try {
            const issued = await withCurrentCoverage(rt, ctx.station.id, async () => {
              const next = await directory(ctx, pool, [item.channelId]);
              ensureOwner(ctx, epoch, next, latest);
              if (basis(next, ids, coverageOf(next, ids)) !== original
                  || items.some((p) => next.channels.get(p.channelId)?.status !== (p.state === "confirmed" ? 2 : 1))) throw actionError("CHANNEL_STATUS_CHANGED");
              return { next, connection: await admin(ctx, next.states.get(item.channelId).grant) };
            }, async ({ next, connection }) => {
              ensureOwner(ctx, epoch, next, latest);
              latest = await fresh(rt.store.get(observation.stationId), epoch, false);
              return balanceDispatch(ctx, row, item, next, connection, latest, epoch, Infinity);
            });
            sent ||= issued;
            await settleBalance(ctx, row, item, issued);
          } catch (error) {
            if (item.state === "sending") throw error;
            item.blockedCode = error.code === "ADMIN_AUTH_DENIED" ? error.code : "BALANCE_UNVERIFIED";
          }
          if (item.state !== "confirmed") {
            if (row.status === "pending") await persist(row, finalStatus(row.items));
            return;
          }
        }
        if (row.status === "pending") await persist(row, finalStatus(row.items));
      }
    } finally {
      if (sent) await syncCatalogue();
      if (amount.sign <= 0 && items.length) await notifyBalance(rt, notify, items, planId);
    }
  }

  async function dispatch(ctx, row) {
    let sent = false;
    for (const item of row.items) {
      const saved = (await store.states(ctx.sourceId, item.channelId)).get(item.channelId);
      if (saved?.grant?.enabled || saved?.actionId && saved.actionId !== row.sourceActionId) {
        item.code = "CHANNEL_ACTION_BUSY";
        item.state = "failed";
        break;
      }
      let before;
      try {
        before = await read(ctx, item.channelId);
      } catch (error) {
        Object.assign(item, { state: "failed", code: REJECTED.has(error.code) ? error.code : "OWN_STATION_UNAVAILABLE",
          scope: validAccessTokenScope(error.scope) ?? null });
        break;
      }
      const changed = before?.status !== item.fromStatus ? "CHANNEL_STATUS_CHANGED"
        : before.revision !== item.revision || before.configHash !== item.configHash ? "CHANNEL_CONFIG_CHANGED"
          : row.action === "restore" && !sameChannelStop(before, item) ? "RESTORE_NOT_OWNED" : null;
      if (changed) {
        Object.assign(item, { observedStatus: before?.status ?? null, state: "failed", code: changed });
        break;
      }
      item.state = "sending";
      await persist(row, row.status, item);
      sent = true;
      await send(ctx.station.id, ctx.station, item);
      await persist(row);
      const after = await read(ctx, item.channelId).catch(() => null);
      item.observedStatus = after?.status ?? null;
      if (item.ack === "changed" && after?.status === item.toStatus && after.revision === item.revision && after.configHash === item.configHash) {
        Object.assign(item, { state: "confirmed", confirmedAtMs: now(),
          statusReason: after.statusReason ?? null, statusTime: after.statusTime ?? null });
      } else if (item.ack === "rejected" || item.ack === "unchanged" && after?.status === item.fromStatus) {
        Object.assign(item, { state: "failed", code: item.code ?? "CHANNEL_STATUS_UNCHANGED" });
      } else {
        Object.assign(item, { state: "unconfirmed", code: "CHANNEL_STATUS_UNCONFIRMED" });
      }
      const last = item.state !== "confirmed" || item === row.items.at(-1);
      await persist(row, last ? finalStatus(row.items) : "pending", item);
      if (last) return sent;
    }
    await persist(row, finalStatus(row.items));
    return sent;
  }

  async function syncCatalogue() {
    try {
      await rt._channelOnboardingSync?.catch(() => {});
      const refreshed = await rt.channelOnboarding.sync();
      return refreshed?.stale === false && !refreshed.error;
    } catch {
      return false;
    }
  }

  async function prepareProbe(ctx, job) {
    const { item, id, epoch } = job.restore;
    writable(epoch);
    await store.executor();
    const saved = (await store.states(ctx.sourceId, job.channelId)).get(job.channelId);
    if (saved?.actionId !== id) throw actionError("RESTORE_NOT_OWNED");
    const facts = await directory(ctx, saved.grant.pool, [job.channelId]);
    await checkStopped(ctx, facts, job.channelId, item, id);
    await admin(ctx, saved.grant);
    const obs = await fresh(rt.store.get(saved.grant.upstreamStationId), epoch, true);
    const attempt = { model: job.model, attemptNo: job.attemptNo, triggerKind: job.triggerKind, slotMs: job.slotMs,
      sourceId: ctx.sourceId.toString("hex"), channelId: job.channelId, version: item.version,
      bindingHash: item.bindingHash, configHash: item.balanceConfig, success: false };
    await store.retest(ctx.sourceId, job.channelId, id, item.version, (current) => {
      const last = current.retests.findLast((t) => t.model === job.model);
      if (!last || last.slotMs !== job.slotMs || last.attemptNo !== job.attemptNo - 1
          || job.attemptNo > 2 || last.success || last.startedAtMs && !last.finishedAtMs) throw actionError("CHANNEL_ACTION_BUSY");
      attempt.startedAtMs = now();
      if (attempt.startedAtMs <= item.confirmedAtMs) throw actionError("RESTORE_RETEST_REQUIRED");
      current.retests.push(attempt);
    });
    ensureOwner(ctx, epoch, facts, obs);
  }

  async function reserveProbes(ctx, restore, models, time, automatic) {
    writable(restore.epoch);
    await store.executor();
    const { item, id } = restore;
    await store.retest(ctx.sourceId, item.channelId, id, item.version, (current) => {
      if (automatic && current.autoScheduled) throw actionError("CHANNEL_ACTION_BUSY");
      if (automatic) current.autoScheduled = true;
      for (const model of models) {
        const last = current.retests.findLast((t) => t.model === model);
        if (last && time - last.slotMs < 30000) throw actionError("PROBE_COOLDOWN", 429);
        current.retests.push({ model, slotMs: time, attemptNo: 0, automatic, success: false });
      }
    });
  }

  async function finishProbe(ctx, job, attempt, success) {
    const { item, id } = job.restore;
    const facts = await directory(ctx, item.evidence.pool, [job.channelId]);
    await checkStopped(ctx, facts, job.channelId, item, id);
    await store.retest(ctx.sourceId, job.channelId, id, item.version, (current) => {
      const last = current.retests.findLast((t) => t.model === job.model);
      if (last?.slotMs !== job.slotMs || last.attemptNo !== attempt.attemptNo) throw actionError("RESTORE_NOT_OWNED");
      Object.assign(last, { success, finishedAtMs: attempt.observedAtMs, errorCode: attempt.reasonCode });
    });
  }

  async function execute(ctx, previewHash, actor, confirmation) {
    const encoded = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(previewHash);
    if (!encoded || !timingSafeEqual(sign(encoded[1]), Buffer.from(encoded[2], "base64url"))) throw actionError("ACTION_PREVIEW_STALE");
    const signed = JSON.parse(Buffer.from(encoded[1], "base64url").toString("utf8"));
    if (signed.actor !== actor || signed.sourceId !== ctx.sourceId.toString("hex")) throw actionError("ACTION_PREVIEW_STALE");
    const id = signed.channelIds[0];
    let grant;
    if (signed.balance) {
      if (confirmation?.intentVerified !== true || confirmation.windowVerified !== true || !confirmation.dutyOperator) {
        throw actionError("INVALID_REQUEST", 400);
      }
      grant = (await store.states(ctx.sourceId, id)).get(id)?.grant;
      if (!grant?.dutyOperators.includes(confirmation.dutyOperator)) throw actionError("BALANCE_DUTY_DENIED", 403);
    }
    const existing = await store.getAction(ctx.sourceId, signed.actionId);
    if (existing && signed.balance && existing.items[0].dutyOperator !== confirmation.dutyOperator) throw actionError("BALANCE_DUTY_DENIED", 403);
    if (existing) return { action: actionRecord(existing), catalogueRefreshed: false };
    if (signed.expiresAtMs <= now()) throw actionError("ACTION_PREVIEW_STALE");
    const version = statusVersion(rt, ctx.station.id);
    const result = await plan(ctx, signed);
    if (result.blockedCode || result.digest !== signed.digest) throw actionError("ACTION_PREVIEW_STALE");
    const epoch = balanceWriteEpoch();
    let facts, connection;
    if (signed.balance) {
      writable(epoch);
      await store.executor();
      connection = await admin(ctx, grant);
      facts = await directory(ctx, grant.pool, [id]);
      await checkStopped(ctx, facts, id, result.targets[0], result.sourceActionId);
      Object.assign(result.targets[0], { dutyOperator: confirmation.dutyOperator, intentVerified: true, windowVerified: true });
    }
    let sent = false, settle = false;
    const row = await withChannelHealthActionLock(rt, ctx.station.id, async () => {
      const current = context(ctx.station.id);
      if (!current?.sourceId.equals(ctx.sourceId) || signed.expiresAtMs <= now()) throw actionError("ACTION_PREVIEW_STALE");
      const existing = await store.getAction(ctx.sourceId, signed.actionId);
      if (existing) return existing;
      if (version !== statusVersion(rt, ctx.station.id)) throw actionError("ACTION_PREVIEW_STALE");
      advanceStatus(rt, ctx.station.id);
      const obs = signed.balance && await fresh(rt.store.get(grant.upstreamStationId), epoch, true);
      const time = now();
      const row = { id: signed.actionId, sourceId: current.sourceId, stationId: current.station.id, ownNamespaceKey: current.namespace,
        action: signed.action, actor, sourceActionId: result.sourceActionId, status: "pending", items: result.targets, createdAtMs: time, updatedAtMs: time };
      await store.createAction(row);
      if (!signed.balance) sent = await dispatch(current, row);
      else {
        try {
          sent = await balanceDispatch(current, row, row.items[0], facts, connection, obs, epoch, signed.expiresAtMs);
          settle = true;
        } catch (error) {
          if (row.items[0].state === "not_sent") await persist(row, "failed");
          throw error;
        }
      }
      return row;
    }, true);
    if (settle) await settleBalance(ctx, row, row.items[0], sent);
    return { action: actionRecord(row), catalogueRefreshed: sent && await syncCatalogue() };
  }

  return { preview, execute, read, ownership, restoreProbe, reconcilePending, history, observe,
    configure, resolve, reserveProbes, prepareProbe, finishProbe, inspect, invalidate };
}
