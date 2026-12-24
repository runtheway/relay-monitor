// 按渠道开始算利润、停止算利润（K2c，k-plan 第七节）。
//
// 用户看到的是「渠道」：这个渠道在算利润 / 没算利润，按钮是「开始算利润」「停止算利润」；「绑定」只是这里面的叫法
// （一条绑定 = 一组渠道 + 一个上游账号，K-1）。这个模块只做编排，不另写一套建绑定、归档的实现（一个概念一处实现）：
//   - 认出每个渠道现在用的是哪把 Key：server/key-agent-identify.js（K2a）；
//   - 开始：同一个自营站点里用同一把 Key 的渠道连成一组（3.3），每组走接入向导已有的「预览 + 确认」（server/channel-onboarding.js
//     的 probeBatch / connectBatch，它自己按 canonical key 合并同一把 Key 的渠道、建或追加绑定、核对预览依据）；
//   - 停止：只有选中的渠道记入 reconciliation_channel_optout，其他渠道沿用原 Key。
// 没装读取服务、或者渠道的 Key 认不出（不在已加的上游里、打码撞了又没有 api_key:reveal 权限），不能开始（K-9），没有「指定 Key」。
import { selectOwnStation } from "./stations.js";
import { ambiguousKeyChannels, channelKeyRef } from "../lib/channel-key-binding.js";
import { randomUUID } from "node:crypto";
import { keyAgentConfigOf } from "./key-agent.js";
import { identifyChannelsCached } from "./key-agent-identify.js";
import { normalizeCoverageDeclaration } from "../lib/channel-onboarding.js";
import { dayKeyInTz, shiftDayLabel } from "../lib/business-time.js";
import { BINDABLE_UPSTREAM_TYPES, hostOf } from "../lib/channel-binding.js";
import { reconciliationAccountingStart } from "../lib/reconciliation-contract.js";
import { matchCostStations } from "./own-helpers.js";

const BILLING_TYPES = new Set(BINDABLE_UPSTREAM_TYPES);

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

const groupKeyOf = (upstreamStationId, tokenId) => `${upstreamStationId}:${tokenId}`;

// 自动开始失败（预览依据变了、账单能力没验证……）以后多久再试：10 分钟起，每次翻倍，最多 1 小时——不能每轮轮询都把这一组再预览一遍
// 默认每把 Key 只给用户站上的渠道用：上游没设 accountUse 时按 only_mine 处理（自动开始照常，也不问「这把 Key 还给别处用吗」）；用户明确设过别的值的照旧
const onlyMine = (upstream) => !upstream?.accountUse || upstream.accountUse === "only_mine";
const AUTO_START_RETRY_MIN_MS = 10 * 60 * 1000, AUTO_START_RETRY_MAX_MS = 60 * 60 * 1000, AUTO_START_MAX_GROUPS = 3;

export function createChannelProfitModule(rt, { identify = identifyChannelsCached, randomId = randomUUID, now = () => Date.now() } = {}) {
  const onboarding = () => rt.channelOnboarding || rt.onboardingSource;
  const reconciliation = () => rt.reconciliation;
  // 同一个自营站点的开始 / 停止一个一个来（同时点两次开始、开始和停止同时点：后一个看到前一个已经提交的结果，不会停止说停了、渠道却还在算）
  const queues = new Map();
  const serialized = (ownStationId, task) => {
    const previous = queues.get(ownStationId) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    queues.set(ownStationId, next);
    next.catch(() => {}).finally(() => { if (queues.get(ownStationId) === next) queues.delete(ownStationId); });
    return next;
  };

  function ownStationOf(ownStationId) {
    const { station, conflict } = selectOwnStation(rt);
    if (conflict) throw Object.assign(new Error(conflict.error), conflict);
    if (!station || station.id !== ownStationId) throw codedError("OWN_STATION_UNSET", "还没设置自营站点");
    return station;
  }

  // 每个渠道现在的样子。state：running 在算 / startable 认出了 Key、可以开始 / blocked 不能开始（reason 说为什么）；
  // optedOut：用户停过（以后不自动开始，点「开始算利润」才开始）。groups：能开始的渠道按 Key 连成的组，一组一个勾、一起算或一起不算（3.3）
  async function status(ownStationId, { fresh = false, cacheOnly = false, requiredChannelIds = [] } = {}) {
    const own = ownStationOf(ownStationId);
    if (!keyAgentConfigOf(own)) return { ok: false, code: "KEY_AGENT_NOT_CONFIGURED" };
    const catalogue = onboarding()?.getSourceCatalogue?.();
    if (catalogue?.ownSource?.stationId !== ownStationId || catalogue.stale) return { ok: false, code: "CHANNEL_CATALOGUE_STALE" };
    const identified = await identify(rt, own, { fresh, cacheOnly, requiredChannelIds });
    if (!identified.ok) return { ok: false, code: identified.code || "KEY_AGENT_UNAVAILABLE" };
    if (!identified.channels || identified.stale) return { ok: false, code: "KEY_AGENT_UNAVAILABLE" };
    const [rules, optouts] = await Promise.all([reconciliation().listRules(), reconciliation().listChannelOptouts(ownStationId)]);
    const running = new Map(), runningUpstream = new Map();
    for (const rule of rules) if (rule.enabled && !rule.archivedAt && rule.ownStationId === ownStationId) {
      for (const channel of rule.channels) { running.set(Number(channel.channelId), rule.id); runningUpstream.set(Number(channel.channelId), rule.upstreamStationId); }
    }
    const optedOut = new Set(optouts.map((row) => row.channelId));
    const identifiedById = new Map(identified.channels.map((entry) => [Number(entry.channelId), entry]));
    const revealDenied = new Map((identified.revealIssues || []).flatMap((issue) => (issue.channelIds || []).map((id) => [Number(id), issue.upstreamStationId])));
    const channels = catalogue.channels.filter((channel) => !channel.missing).map((channel) => {
      const channelId = Number(channel.id);
      const base = { channelId, name: channel.name, revision: channel.revision, optedOut: optedOut.has(channelId) };
      if (running.has(channelId) && channelKeyRef(identifiedById.get(channelId))) {
        // 在算的渠道，现在认出的 Key 在另一个已经加了的上游里：这一版不算它（对账那边已经记成 KEY_IN_OTHER_UPSTREAM），页面提示用
        const slots = identifiedById.get(channelId)?.slots || [], match = slots.length === 1 && slots[0].state === "identified" && slots[0].matches?.length === 1 ? slots[0].matches[0] : null;
        const ownUpstream = runningUpstream.get(channelId);
        return { ...base, state: "running", ruleId: running.get(channelId), ...(match && ownUpstream && match.stationId !== ownUpstream ? { movedToUpstreamId: match.stationId } : {}) };
      }
      const entry = identifiedById.get(channelId);
      if (!entry) return { ...base, state: "blocked", reason: "NOT_IDENTIFIED" };
      if (entry.keyless) return { ...base, state: "blocked", reason: "KEYLESS" }; // 这类渠道的 Key 系统认不了（Vertex 账号文件、AWS ak|sk……）
      const slots = entry.slots || [];
      if (slots.length !== 1) return { ...base, state: "blocked", reason: "MULTI_KEY" }; // 多 Key 渠道这一版不能开始
      const [slot] = slots;
      if (slot.state === "identified" && slot.matches?.length === 1) {
        const match = slot.matches[0], upstream = rt.store.get(match.stationId);
        if (upstream?.archivedAt) return { ...base, state: "blocked", reason: "CHANNEL_KEY_UNMATCHED" }; // 删了的上游（识别缓存最多 4 分钟，还会认）和不在已加的上游里一样
        if (!upstream || !BILLING_TYPES.has(upstream.type)) return { ...base, state: "blocked", reason: "UPSTREAM_UNSUPPORTED" };
        return { ...base, state: "startable", upstreamStationId: match.stationId, tokenId: Number(match.tokenId), tokenName: match.tokenName ?? null,
          groupKey: groupKeyOf(match.stationId, match.tokenId) };
      }
      if (slot.state === "not_found") return { ...base, state: "blocked", reason: "CHANNEL_KEY_UNMATCHED" }; // 不在已加的上游里：加上游（用语规范 §5.2 的码）
      // 打码撞了、读完整 Key 又没有权限（revealIssues 里有这个渠道）才是少权限；reveal 只是暂时失败（限流、网络）的不是，会自己好
      if (slot.state === "ambiguous" && revealDenied.has(channelId)) return { ...base, state: "blocked", reason: "KEY_REVEAL_DENIED", upstreamStationId: revealDenied.get(channelId) ?? null };
      // 同一把 Key 在两个上游里都有：这一版不算（只提示）
      if (slot.state === "ambiguous" && new Set((slot.matches || []).map((match) => match.stationId)).size > 1) {
        return { ...base, state: "blocked", reason: "KEY_IN_OTHER_UPSTREAM", upstreamStationIds: [...new Set(slot.matches.map((match) => match.stationId))] };
      }
      return { ...base, state: "blocked", reason: "KEY_UNRESOLVED" }; // 上游这一轮读不到、reveal 暂时失败，会自己好
    });
    // 几把 Key 的渠道也在用的 Key（它的某个 slot 认出来是这把）：这把 Key 的钱有一部分是那个渠道的，分不到每个渠道，算到这一组头上会把成本压到这几个渠道上、
    // 绑定还被标成全覆盖。这一版多 Key 渠道本来就不能开始，和它共用 Key 的组也先挡住，等多 Key 渠道放开时一起解（k-plan 3.1、3.3：用同一把 Key 的渠道连成一组）
    const multiKeyUse = ambiguousKeyChannels(identified.channels);
    for (const [index, channel] of channels.entries()) {
      const ref = channelKeyRef(identifiedById.get(channel.channelId));
      const key = ref && groupKeyOf(ref.stationId, ref.tokenId);
      if (key && multiKeyUse.has(key)) {
        channels[index] = { ...channel, state: "blocked", reason: "KEY_SHARED_WITH_MULTI_KEY",
          sharedWithChannelIds: [...multiKeyUse.get(key)], upstreamStationId: ref.stationId };
      }
    }
    const incompleteKeys = new Set(channels.filter((channel) => channel.optedOut || channel.state === "startable")
      .map((channel) => channelKeyRef(identifiedById.get(channel.channelId))).filter(Boolean).map((ref) => groupKeyOf(ref.stationId, ref.tokenId)));
    for (const [index, channel] of channels.entries()) {
      if (channel.state !== "running") continue;
      const ref = channelKeyRef(identifiedById.get(channel.channelId));
      if (ref && incompleteKeys.has(groupKeyOf(ref.stationId, ref.tokenId))) {
        channels[index] = { ...channel, state: "blocked", reason: "COST_COVERAGE_UNKNOWN", upstreamStationId: ref.stationId,
          tokenId: Number(ref.tokenId), tokenName: ref.tokenName, groupKey: groupKeyOf(ref.stationId, ref.tokenId) };
      }
    }
    const groups = new Map();
    for (const channel of channels) if (channel.state === "startable" || channel.reason === "COST_COVERAGE_UNKNOWN" && channel.groupKey) {
      const group = groups.get(channel.groupKey) || { groupKey: channel.groupKey, upstreamStationId: channel.upstreamStationId, tokenId: channel.tokenId,
        tokenName: channel.tokenName, channelIds: [] };
      group.channelIds.push(channel.channelId);
      groups.set(channel.groupKey, group);
    }
    return { ok: true, stale: identified.stale ?? false, channels, groups: [...groups.values()] };
  }

  // 建绑定：每组 { groupKey, upstreamStationId, tokenId, channelIds, declaration }，走接入向导已有的「预览 + 确认」（核算起点是今天 0 点）。
  // 开始算利润（读取服务认出的 Key）和手动选 Key 共用这一处
  async function connectGroups(ownStationId, ready, revisionOf) {
    const started = [], failed = [];
    const stationIds = [...new Set(ready.map((group) => group.upstreamStationId))];
    const input = { requestId: randomId(), ownStationId,
      selections: stationIds.map((stationId) => ({ selectionId: `s-${stationId}`, stationId, monitor: false })),
      groups: ready.map((group, index) => ({ groupId: `g-${index}`, selectionId: `s-${group.upstreamStationId}`,
        channels: group.channelIds.map((channelId) => ({ channelId, channelRevision: revisionOf(channelId) })),
        reconciliation: { tokenId: group.tokenId, coverageDeclaration: group.declaration } })) };
    const probe = await onboarding().probeBatch(input);
    const connected = await onboarding().connectBatch({ ...input, previewId: probe.previewId });
    for (const [index, group] of ready.entries()) {
      const result = connected.groups.find((item) => (item.requestedGroupIds || [item.groupId]).includes(`g-${index}`));
      if (result?.reconciliation?.status === "configured") started.push({ groupKey: group.groupKey, ruleId: result.reconciliation.ruleId, channelIds: group.channelIds });
      else failed.push({ groupKey: group.groupKey, channelIds: group.channelIds, code: result?.code || result?.reconciliation?.code || "ONBOARDING_FAILED",
        reason: result?.reason || result?.reconciliation?.reason || null });
    }
    return { started, failed };
  }

  // 这个自营站点上现在在算的绑定，和渠道 → 绑定的对应（每个渠道最多一条）：渠道绑定的抽屉、小窗口和模型供需页共用这一份
  async function channelRules(ownStationId) {
    const rules = (await reconciliation().listRules()).filter((rule) => rule.enabled && !rule.archivedAt && rule.ownStationId === ownStationId);
    const ruleOf = new Map();
    for (const rule of rules) for (const channel of rule.channels) ruleOf.set(Number(channel.channelId), rule);
    return { rules, ruleOf };
  }

  async function options(ownStationId, { force = false } = {}) {
    ownStationOf(ownStationId);
    const catalogue = onboarding()?.getSourceCatalogue?.();
    if (catalogue?.ownSource?.stationId !== ownStationId || catalogue.stale) return { ok: false, code: "CHANNEL_CATALOGUE_STALE" };
    const { rules, ruleOf } = await channelRules(ownStationId);
    const [allRules, optouts, cachedIdentified] = await Promise.all([
      reconciliation().listRules({ includeArchived: true }).catch(() => rules),
      reconciliation().listChannelOptouts?.(ownStationId).catch(() => []) ?? Promise.resolve([]),
      keyAgentConfigOf(ownStationOf(ownStationId)) ? identify(rt, ownStationOf(ownStationId), { cacheOnly: true }).catch(() => null) : Promise.resolve(null),
    ]);
    const optedOutSet = new Set((optouts || []).map((row) => Number(row.channelId)));
    const stoppedRotationOf = new Map();
    for (const rule of allRules || []) {
      if (!rule.archivedAt || rule.rotationEndMs != null || rule.ownStationId !== ownStationId || rule.keyIssue?.code !== "KEY_ROTATION_TIME_REQUIRED") continue;
      for (const ch of rule.channels || []) {
        const cid = Number(ch.channelId);
        if (!ruleOf.has(cid) && !stoppedRotationOf.has(cid)) {
          stoppedRotationOf.set(cid, { ruleId: rule.id, upstreamStationId: rule.upstreamStationId, tokenName: rule.tokenName ?? null });
        }
      }
    }
    const identifiedById = new Map((cachedIdentified?.ok && Array.isArray(cachedIdentified.channels) ? cachedIdentified.channels : []).map((entry) => [Number(entry.channelId), entry]));
    const upstreams = rt.store.list({ includeUnmonitored: true }).filter((station) => !station.isOwn && !station.archivedAt && BILLING_TYPES.has(station.type));
    const upstreamNameOf = new Map(upstreams.map((station) => [station.id, station.name]));
    // 抽屉要的：每个渠道绑在哪个上游、哪把 Key（名、分组）、从哪天绑的；还没绑的渠道带它自己的地址和地址对得上的上游。
    // Key 和当前倍率共用现有的 5 分钟目录缓存；顶部手动刷新时才跳过缓存，每个上游只读一次。
    const tokensOf = new Map();
    await Promise.all([...new Set(rules.map((rule) => rule.upstreamStationId))].map(async (id) => tokensOf.set(id, await reconciliation().upstreamTokens(id, { force }))));
    const channels = catalogue.channels.filter((channel) => !channel.missing).map((channel) => {
      const channelId = Number(channel.id);
      const rule = ruleOf.get(channelId);
      const start = rule ? reconciliationAccountingStart(rule) : null;
      const token = tokensOf.get(rule?.upstreamStationId)?.find((token) => Number(token.id) === Number(rule?.tokenId));
      const issue = rule?.keyIssue;
      const rotation = issue?.code === "KEY_ROTATION_TIME_REQUIRED" && Number(issue.channelId) === channelId
        ? { upstreamStationId: issue.upstreamStationId, tokenId: issue.tokenId, lastConfirmedAtMs: issue.lastConfirmedAtMs ?? null, observedByMs: issue.observedByMs ?? null, ...(issue.multipleChanges ? { multipleChanges: true } : {}) } : null;
      const stoppedRotation = !rule ? stoppedRotationOf.get(channelId) ?? null : null;
      const entry = identifiedById.get(channelId);
      let identified = null;
      if (entry) {
        if (entry.keyless) identified = { state: "keyless" };
        else if ((entry.slots || []).length > 1) identified = { state: "multi_key" };
        else if (entry.slots?.[0]) {
          const slot = entry.slots[0];
          const match = slot.state === "identified" && slot.matches?.length === 1 ? slot.matches[0] : null;
          identified = match
            ? { state: "identified", upstreamStationId: match.stationId, upstreamName: upstreamNameOf.get(match.stationId) || null, tokenId: Number(match.tokenId), tokenName: match.tokenName ?? null }
            : { state: slot.state };
        }
      }
      return { channelId, name: channel.name, address: hostOf(channel.baseUrl), enabled: Number(channel.status) === 1, ruleId: rule?.id ?? null, upstreamStationId: rule?.upstreamStationId ?? null,
        ...(rotation && { rotation }),
        ...(stoppedRotation && { stoppedRotation }),
        ...(identified && { identified }),
        ...(optedOutSet.has(channelId) && { optedOut: true }),
        tokenId: rule?.tokenId ?? null, tokenName: rule?.tokenName ?? null,
        tokenGroup: token?.group || null, tokenRatio: token?.currentRatio ?? null, tokenRatioReadAt: token?.ratioReadAt ?? null,
        sinceDay: start != null ? dayKeyInTz(start, rule.timezone) : null,
        suggestedUpstreamId: rule ? null : ((identified?.state === "identified" && identified.upstreamStationId) || matchCostStations(upstreams, channel.baseUrl)[0]?.id || null) };
    });
    return { ok: true, channels, upstreams: upstreams.map((station) => ({ id: station.id, name: station.name })) };
  }

  function selectKey(input) { return serialized(input?.ownStationId, () => selectKeyNow(input)); }
  async function selectKeyNow({ ownStationId, channelId, upstreamStationId = null, tokenId, changeMode, expectedRuleId, effectiveAtMs }) {
    ownStationOf(ownStationId);
    const id = Number(channelId), token = Number(tokenId);
    if (!Number.isSafeInteger(id) || id <= 0 || (changeMode !== "release" && (!Number.isSafeInteger(token) || token <= 0))) throw codedError("INVALID_REQUEST", "请选一把 Key");
    const catalogue = onboarding()?.getSourceCatalogue?.();
    const channel = catalogue?.channels?.find((item) => Number(item.id) === id && !item.missing);
    if (catalogue?.ownSource?.stationId !== ownStationId || catalogue.stale || !channel) throw codedError("CHANNEL_SOURCE_CHANGED", "选的渠道在自营站点里找不到了，请刷新后重新选");
    if (changeMode === "release") return reconciliation().releaseStoppedKeyIssue({ ownStationId, channelId: id, expectedRuleId, namespace: catalogue.ownSource.namespaceKey });
    return reconciliation().rebindCurrentKey({ ownStationId, channelId: id, upstreamStationId, tokenId: token, changeMode, expectedRuleId, effectiveAtMs });
  }

  // 开始算利润。channelIds 是用户勾的渠道；同一把 Key 的其他渠道自动带上（一个勾，不会把整把 Key 的成本压到其中一个渠道上）。
  // coverage：每组 { [groupKey]: 回答 }——上游答了「只给我的渠道用」（accountUse = only_mine）的不用回答，别的每把 Key 要答一次
  // （附录 2，沿用现有的 coverageDeclaration）。返回 { started, alreadyRunning, blocked, failed }，没做成的写清楚为什么。
  function start(input) { return serialized(input?.ownStationId, () => startNow(input)); }
  async function startNow({ ownStationId, channelIds, coverage = {}, source = "user" }) {
    const ids = [...new Set((Array.isArray(channelIds) ? channelIds : []).map(Number))];
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw codedError("CHANNEL_REQUIRED", "请至少选一个渠道");
    const state = await status(ownStationId, { fresh: true, requiredChannelIds: ids });
    if (!state.ok) {
      throw codedError(state.code, state.code === "KEY_AGENT_NOT_CONFIGURED" ? "装好渠道 Key 读取服务才能开始算利润"
        : state.code === "CHANNEL_CATALOGUE_STALE" ? "你站的渠道列表还没读到，稍后再试"
        : state.code === "HISTORY_UNAVAILABLE" ? "今天停掉的绑定暂时读不到，稍后再试" : "渠道 Key 暂时读不到，稍后再试");
    }
    const byId = new Map(state.channels.map((channel) => [channel.channelId, channel]));
    if (ids.some((id) => !byId.has(id))) throw codedError("CHANNEL_SOURCE_CHANGED", "选的渠道在自营站点里找不到了，请刷新渠道列表后重新选");
    const started = [], alreadyRunning = [], blocked = [], failed = [], wanted = new Map();
    for (const id of ids) {
      const channel = byId.get(id);
      if (channel.state === "running") alreadyRunning.push({ channelId: id, ruleId: channel.ruleId });
      else if (channel.state === "blocked" && !(source === "user" && channel.reason === "COST_COVERAGE_UNKNOWN" && channel.groupKey)) blocked.push({ channelId: id, code: channel.reason, ...(channel.upstreamStationId ? { upstreamStationId: channel.upstreamStationId } : {}),
        ...(channel.stoppedAtMs != null ? { stoppedAtMs: channel.stoppedAtMs, tokenName: channel.tokenName ?? null } : {}) });
      else wanted.set(channel.groupKey, state.groups.find((group) => group.groupKey === channel.groupKey));
    }
    const ready = [];
    const skipped = [];
    for (const group of wanted.values()) {
      const upstream = rt.store.get(group.upstreamStationId);
      // 自动开始：用 fresh 识别的这一组再判断一遍——上游答了「只给我的渠道用」才开；这一组里只要有一个渠道是用户停过的，整组不自动开始（不是失败，也不退避）
      if (source === "auto" && (!onlyMine(upstream) || state.channels.some((channel) => channel.groupKey === group.groupKey && channel.optedOut))) {
        skipped.push({ groupKey: group.groupKey, channelIds: group.channelIds });
        continue;
      }
      let declaration = null;
      if (onlyMine(upstream)) declaration = normalizeCoverageDeclaration({ answer: "none" });
      else if (coverage?.[group.groupKey] != null) { try { declaration = normalizeCoverageDeclaration(coverage[group.groupKey]); } catch { declaration = null; } } // 格式不对只算这一组没答
      if (!declaration) {
        for (const channelId of group.channelIds.filter((id) => ids.includes(id))) blocked.push({ channelId, code: "COVERAGE_ANSWER_REQUIRED", groupKey: group.groupKey });
        continue;
      }
      ready.push({ ...group, declaration });
    }
    if (!ready.length) return { started, alreadyRunning, blocked, failed, skipped };

    const connected = await connectGroups(ownStationId, ready, (channelId) => byId.get(channelId).revision);
    started.push(...connected.started);
    failed.push(...connected.failed);
    // 用户点了「开始算利润」：删掉这些渠道的「用户停的」记号（只对真的开始了的）；自动开始（source: "auto"）不碰这些记号
    if (started.length && source !== "auto") await reconciliation().removeChannelOptouts(ownStationId, started.flatMap((item) => item.channelIds));
    return { started, alreadyRunning, blocked, failed, skipped };
  }

  // 自动开始：上游答了「只给我的渠道用」（accountUse = only_mine），读取服务认出一个新渠道用了它的 Key，就自动建绑定
  // （和用户点「开始算利润」同一条路：预览 + 确认，核算起点也一样是今天 0 点）。轮询每轮调一次。
  // 不自动开始的：用户停过的渠道（reconciliation_channel_optout，只有用户点「开始算利润」才开始）、别处也在用/没回答的上游（要先回答每把 Key）、
  // 认不出的渠道；同一把 Key 的几个渠道里只要有一个是用户停过的，这一组整组不自动开始。已经有绑定的渠道沿用原来那条，不会再建。失败的组按 groupKey 退避
  async function autoStart(ownStationId) {
    const state = await status(ownStationId);
    if (!state.ok) return { started: [], skipped: "NOT_READY" };
    const backoff = (rt._autoStartBackoff ||= new Map());
    const at = now();
    const liveKeys = new Set(state.groups.map((group) => `${ownStationId}:${group.groupKey}`));
    for (const key of backoff.keys()) if (key.startsWith(`${ownStationId}:`) && !liveKeys.has(key)) backoff.delete(key); // 退避表不会只涨不缩
    // 每轮每个自营站点最多 AUTO_START_MAX_GROUPS 组，合成一次 start()：不会一轮对自营站点和上游发几十次预览；剩下的下一轮接着来
    const candidates = [];
    for (const group of state.groups) {
      if (candidates.length >= AUTO_START_MAX_GROUPS) break;
      if (!onlyMine(rt.store.get(group.upstreamStationId))) continue;
      if (group.channelIds.some((id) => state.channels.find((channel) => channel.channelId === id)?.optedOut)) continue;
      if ((backoff.get(`${ownStationId}:${group.groupKey}`)?.nextAt ?? 0) > at) continue;
      candidates.push(group);
    }
    if (!candidates.length) return { started: [] };
    const fail = (key) => {
      const previous = backoff.get(key)?.delayMs ?? AUTO_START_RETRY_MIN_MS / 2;
      const delayMs = Math.min(AUTO_START_RETRY_MAX_MS, previous * 2);
      backoff.set(key, { nextAt: at + delayMs, delayMs });
    };
    const result = await start({ ownStationId, channelIds: candidates.flatMap((group) => group.channelIds), source: "auto" })
      .catch((error) => ({ started: [], failed: candidates.map((group) => ({ groupKey: group.groupKey, code: error?.code || "AUTO_START_FAILED" })), blocked: [] }));
    const startedKeys = new Set(result.started.map((item) => item.groupKey));
    for (const group of candidates) {
      const key = `${ownStationId}:${group.groupKey}`;
      if (startedKeys.has(group.groupKey)) backoff.delete(key);
      else if ((result.skipped || []).some((item) => item.groupKey === group.groupKey)) continue; // fresh 识别里又不该自动开始了：不算失败
      else fail(key);
    }
    return { started: result.started };
  }

  function stop(input) { return serialized(input?.ownStationId, () => stopNow(input)); }
  const MAX_STOP_CHANNELS = 1000;
  async function stopNow({ ownStationId, channelIds, expectedRuleId }) {
    ownStationOf(ownStationId);
    const ids = [...new Set((Array.isArray(channelIds) ? channelIds : []).map(Number))];
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw codedError("CHANNEL_REQUIRED", "请至少选一个渠道");
    if (ids.length > MAX_STOP_CHANNELS) throw codedError("INVALID_REQUEST", "一次选的渠道太多了");
    const rules = (await reconciliation().listRules()).filter((rule) => rule.enabled && !rule.archivedAt && rule.ownStationId === ownStationId);
    // 只认你站渠道目录里的渠道和在算的绑定里的渠道，别的编号不往「用户不要算」里写
    const known = new Set(rules.flatMap((rule) => rule.channels.map((channel) => Number(channel.channelId))));
    const catalogue = onboarding()?.getSourceCatalogue?.();
    if (catalogue?.ownSource?.stationId === ownStationId) {
      for (const channel of catalogue.channels) known.add(Number(channel.id));
    }
    if (ids.some((id) => !known.has(id))) throw codedError("CHANNEL_SOURCE_CHANGED", "选的渠道在自营站点里找不到了，请刷新渠道列表后重新选");
    const covered = new Set(), stopped = [];
    if (expectedRuleId != null && (ids.length !== 1 || !rules.some((rule) => rule.id === expectedRuleId
      && rule.channels.some((channel) => Number(channel.channelId) === ids[0])))) {
      throw codedError("STALE_SCOPE", "渠道绑定已变化，请刷新后重新确认");
    }
    for (const rule of rules) {
      const selected = rule.channels.map((channel) => Number(channel.channelId)).filter((id) => ids.includes(id));
      if (!selected.length) continue;
      try {
        await reconciliation().archiveRule(rule.id, { optout: true, channelIds: selected });
      } catch (error) {
        if (error?.code !== "RULE_NOT_FOUND") throw error;
      }
      for (const id of selected) covered.add(id);
      stopped.push({ ruleId: rule.id, channelIds: selected });
    }
    const optedOut = ids.filter((id) => !covered.has(id));
    if (optedOut.length) await reconciliation().addChannelOptouts(ownStationId, optedOut, Date.now());
    return { stopped, optedOut };
  }

  return { status, start, stop, autoStart, options, selectKey, channelRules };
}
