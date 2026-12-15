import { selectOwnStation } from "./stations.js";
import { seedOwnChannelList } from "./own-helpers.js";
import { createHash, randomUUID } from "node:crypto";
import { queryNewApiReconciliationMetadata, queryReconciliationMetadata, queryAccountIdentity, queryKeyReconciliationStat, queryOwnChannels, queryStation } from "../lib/providers.js";
import { connectionDiagnostic } from "../lib/connection-test.js";
import { describeError, errorCodeOf, errorText } from "../lib/error-copy.js";
import { onboardingBaseUrl, storedIdentity, publicOnboardingStation, onboardingConnectionPatch, normalizeBatchInput, ONBOARDING_TYPES, ACCOUNT_TYPE_VALUES,
  coalesceVerifiedBatchGroups, normalizeBatchRecoveryIntent } from "../lib/channel-onboarding.js";
import { assertOwnStationEdit, isActiveOwnStation, stationBusinessVersion } from "../db/store.js";
import { completedBillingDayWindow, canonicalBillingKey, applyScopePolicy, normalizeRuleSourceBinding, reconciliationBillingSchedule } from "../lib/reconciliation-scope-policy.js";
import { ChannelOnboardingRepository } from "./channel-onboarding-repository.js";
import { workflowAction } from "../lib/workflow-actions.js";
import { coverageNeedsAnswer, reconciliationIssue } from "../lib/reconciliation-contract.js";
import { costBasisOf } from "../lib/profit.js";
import { OWN_STATION_UNSET } from "../lib/format.js";
import { reconciliationKeyName } from "../lib/reconciliation-view.js";
import { businessTimeZone, canonicalTimeZone } from "../lib/business-time.js";
import { refreshStation } from "./refresh.js";
import { normalizeReconciliationScopeIntent, ruleTimezoneFor } from "./reconciliation.js";
import { identifiedKeysByChannel } from "./key-agent-identify.js";

export const CATALOGUE_SYNC_INTERVAL_MS = 5 * 60000;
export const CATALOGUE_STALE_MS = 10 * 60000;

// 验证后才保存。重试和同进程并发接入按上游地址 + 账号身份复用，避免重复监控同一余额。
export async function connectNewApiUpstream(rt, input, queryMetadata = queryNewApiReconciliationMetadata, queryIdentity = queryAccountIdentity) {
  const baseUrl = onboardingBaseUrl(input?.baseUrl);
  const accessToken = String(input?.accessToken || "").trim();
  if (!baseUrl) throw previewFailure("INVALID_BASE_URL", "站点地址不对，请填上游网站的根地址");
  if (!accessToken) throw previewFailure("ACCESS_TOKEN_REQUIRED", "请填访问令牌");
  const connection = { type: "newapi", baseUrl, accessToken, userId: String(input?.userId || "").trim() };
  let metadata;
  try { metadata = await queryMetadata(connection); } catch (err) {
    throw failureError(err, connection, "ONBOARDING_FAILED");
  }
  const userId = String(metadata.userId || "").trim();
  if (!userId) throw previewFailure("USER_ID_REQUIRED", "读不到上游账号，请填用户 ID 再测试读取");
  const identity = accountIdentity(connection, metadata);

  const pending = (rt._newApiOnboardingChain || Promise.resolve()).then(async () => {
    const candidates = rt.store.list().filter((station) => station.type === "newapi" && !station.isOwn && !station.archivedAt
      && onboardingBaseUrl(station.baseUrl) === baseUrl).map((station) => ({ station,
      version: authVersion(station), resourceVersion: stationBusinessVersion(station) }));
    const matches = [];
    let unknown = false;
    for (const candidate of candidates) {
      let currentIdentity = null;
      try { currentIdentity = await queryIdentity(structuredClone(candidate.station)); } catch { unknown = true; }
      if (!currentIdentity) unknown = true;
      if (!sameIdentity(currentIdentity, identity)) continue;
      if (candidate.station.verifiedIdentity && !sameIdentity(candidate.station.verifiedIdentity, currentIdentity)) {
        throw previewFailure("ACCOUNT_IDENTITY_CHANGED", "已保存的上游现在读到的是另一个上游账号，请去确认");
      }
      matches.push(candidate.station);
    }
    const assertCurrent = () => {
      for (const candidate of candidates) {
        const station = rt.store.get(candidate.station.id);
        if (authVersion(station) !== candidate.version || stationBusinessVersion(station) !== candidate.resourceVersion) {
          throw previewFailure("AUTHORIZATION_CHANGED", "已保存的上游在这期间改过，请重新预览");
        }
      }
    };
    const save = async () => {
      assertCurrent();
      if (matches.length > 1 || !matches.length && unknown) {
        throw previewFailure("IDENTITY_CONFLICT", "同一地址下有几个已保存的上游，分不清是哪个上游账号；请选定一个上游再测试读取");
      }
      const station = matches[0] || await rt.store.add({ ...connection, userId, name: String(input?.name || "").trim() || "上游账号" },
        { verifiedIdentity: identity, guard: assertCurrent });
      return { station: { id: station.id, name: station.name, type: station.type, baseUrl: station.baseUrl }, created: !matches.length };
    };
    return rt.store.withStationLocks ? rt.store.withStationLocks(candidates.map((candidate) => candidate.station.id), save) : save();
  });
  rt._newApiOnboardingChain = pending.catch(() => {});
  return pending;
}

// 类型从 lib/channel-onboarding.js 的类型表派生（§3.7）
const ACCOUNT_TYPES = ACCOUNT_TYPE_VALUES;
const TYPES = ONBOARDING_TYPES.map((item) => item.value);
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const authFields = ["type", "baseUrl", "accessToken", "userId", "apiKey", "email", "password"];
const authVersion = (station) => hash([station?.authVersion || 1, ...authFields.map((field) => station?.[field] || "")]);
const ownVersion = (station, source) => station ? hash([stationBusinessVersion(station), source?.namespaceKey || null]) : null;
export const channelRevisionOf = (namespaceKey, channel) => hash([namespaceKey, Number(channel.id), channel.type, onboardingBaseUrl(channel.baseUrl) || channel.baseUrl]);

function frozen(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

const previewFailure = (code, message) => Object.assign(new Error(message), { code });

export async function saveStationWithCatalogue(rt, input, previous = null, options = {}) {
  const editing = previous !== null;
  const before = editing ? { ...previous } : null;
  assertOwnStationEdit(before, input);
  // 即使看起来没动连接，也防止这次保存覆盖另一请求刚更新的凭证，或者在上游升为自营后绕开核验。
  const expectedResourceVersion = stationBusinessVersion(before);
  if (editing && options.expectedResourceVersion != null && options.expectedResourceVersion !== expectedResourceVersion) {
    throw previewFailure("RESOURCE_CHANGED", "站点设置已变化，请重新打开后再试");
  }
  options = { ...options, expectedResourceVersion };
  const candidate = {
    id: before?.id, type: input.type ?? before?.type,
    baseUrl: before?.isOwn ? before.baseUrl : String(("baseUrl" in input ? input.baseUrl : before?.baseUrl) ?? "").trim(),
    accessToken: String(("accessToken" in input ? input.accessToken : before?.accessToken) ?? "").trim(),
    userId: String(("userId" in input ? input.userId : before?.userId) ?? "").trim(),
    isOwn: "isOwn" in input ? !!input.isOwn : !!before?.isOwn,
    monitorEnabled: "monitorEnabled" in input ? input.monitorEnabled !== false : before?.monitorEnabled,
    archivedAt: input.archived === false ? null : before?.archivedAt,
  };
  if (input.isOwn && candidate.monitorEnabled === false) throw previewFailure("OWN_STATION_MONITOR_REQUIRED", "请开启自营站点监控");
  const needsCatalogue = isActiveOwnStation(candidate) && (!isActiveOwnStation(before)
    || candidate.accessToken !== (before.accessToken || "") || candidate.userId !== (before.userId || "")
    || ("baseUrl" in input && /[?#]/.test(before.baseUrl)));
  if (!needsCatalogue) {
    const station = editing ? await rt.store.update(before.id, input, options) : await rt.store.add(input);
    return { station, cataloguePublished: false };
  }
  if (candidate.type !== "newapi") throw previewFailure("OWN_STATION_TYPE_INVALID", "请使用 New API 类型设置自营站点");
  if (!onboardingBaseUrl(candidate.baseUrl)) throw previewFailure("INVALID_BASE_URL", "请检查自营站点地址");
  rt.store.assertOwnStationAvailable(candidate, { creating: !before?.isOwn, confirmNewOwnStation: input.confirmNewOwnStation === true });
  if (before?.accessToken && !("accessToken" in input) && onboardingBaseUrl(before.baseUrl) !== onboardingBaseUrl(candidate.baseUrl)) {
    const code = "ENDPOINT_CHANGED_SECRET_REQUIRED";
    throw previewFailure(code, errorText({ code }));
  }
  const module = rt.channelOnboarding || await startChannelOnboarding(rt).catch(() => null);
  if (!module) throw previewFailure("NOT_READY", "系统还没准备好，请稍后刷新");
  const station = await module.saveOwnStation(candidate, input, before, options);
  if (station && !isActiveOwnStation(before)) {
    void Promise.resolve().then(() => rt.userOps?.runOnce?.()).catch(() => {});
  }
  return { station, cataloguePublished: !!station };
}

function ownSourceIdentity(station, identity) {
  const baseUrl = onboardingBaseUrl(identity?.baseUrl), accountId = String(identity?.accountId || "").trim();
  if (identity?.provider !== "newapi" || !accountId || baseUrl !== onboardingBaseUrl(station.baseUrl)) {
    throw Object.assign(new Error("自营站点没有返回能确认的账号，需要超级管理员的访问令牌"), { code: "OWN_IDENTITY_UNVERIFIED" });
  }
  return { stationId: station.id, provider: "newapi", baseUrl, accountId, namespaceKey: hash(["newapi", baseUrl, accountId]) };
}

function connectionInput(input, { authorization = false } = {}) {
  if (!input || !TYPES.includes(input.type) || authorization && !ACCOUNT_TYPES.includes(input.type)) {
    throw previewFailure("UNSUPPORTED_UPSTREAM_TYPE", "请选上游类型");
  }
  const baseUrl = onboardingBaseUrl(input.baseUrl);
  if (!baseUrl) throw previewFailure("INVALID_BASE_URL", "站点地址不对，请填上游网站的根地址");
  const connection = { type: input.type, baseUrl, name: String(input.name || "上游账号").trim(), isOwn: false };
  // 要填的登录信息看类型表的 needs；密码原样保留，其余去掉首尾空格
  for (const field of ONBOARDING_TYPES.find((item) => item.value === input.type).needs) {
    connection[field] = field === "password" ? String(input[field] || "") : String(input[field] || "").trim();
  }
  for (const field of ["cnyPerUsd", "procurement", "lowBalanceUsd", "noRenewal", "includeInProfit", "costAliases"]) {
    if (field in input) connection[field] = input[field];
  }
  if (authorization) Object.assign(connection, { monitorEnabled: false, includeInProfit: false });
  return connection;
}

function accountIdentity(connection, metadata) {
  const accountId = metadata?.accountId ?? metadata?.userId;
  if (accountId == null || String(accountId).trim() === "") return null;
  return { provider: metadata.platform || (connection.type.startsWith("sub2api") ? "sub2api" : "newapi"),
    baseUrl: onboardingBaseUrl(metadata.baseUrl || connection.baseUrl), accountId: String(accountId) };
}

function sameIdentity(first, second) {
  return !!first && !!second && first.provider === second.provider && first.accountId === second.accountId
    && onboardingBaseUrl(first.baseUrl) === onboardingBaseUrl(second.baseUrl);
}

function sameCredentials(first, second) {
  const firstPatch = onboardingConnectionPatch(first), secondPatch = onboardingConnectionPatch(second);
  return first.type === second.type && onboardingBaseUrl(first.baseUrl) === onboardingBaseUrl(second.baseUrl)
    && authFields.filter((field) => !["type", "baseUrl"].includes(field)).every((field) =>
      String(firstPatch[field] || "") === String(secondPatch[field] || ""));
}

function safeTokens(tokens = []) {
  return tokens.map((token) => ({ id: token.id, name: token.name, status: token.status, group: token.group,
    crossGroupRetry: !!token.crossGroupRetry, maskedKey: /[*•]/.test(token.maskedKey || "") ? token.maskedKey : "" }));
}

function failure(error, connections = []) {
  return connectionDiagnostic(error || "操作没完成", connections);
}

// 读上游失败时的错误：原文进「查看详细原因」，码给界面归类（§8.2）。读上游的地方给了码就用它的（lib/providers.js）；
// 没码但原文看得出连不上的给 NETWORK_UNREACHABLE；其余用 fallback（兜底码，界面再按原文里的关键词分出没有权限、繁忙等）。
function failureCode(error, connections, fallback) {
  if (error?.code) return error.code;
  return errorCodeOf(error) === "NETWORK_UNREACHABLE" ? "NETWORK_UNREACHABLE" : fallback;
}

function failureError(error, connections, fallback) {
  return previewFailure(failureCode(error, connections, fallback), failure(error, connections));
}

export function createChannelOnboardingModule(rt, dependencies = {}) {
  const repository = dependencies.repository || new ChannelOnboardingRepository(rt.pool);
  const queryChannels = dependencies.queryChannels || queryOwnChannels;
  const queryMetadata = dependencies.queryMetadata || queryReconciliationMetadata;
  const queryIdentity = dependencies.queryIdentity || queryAccountIdentity;
  const queryStat = dependencies.queryStat || queryKeyReconciliationStat;
  const queryMonitor = dependencies.queryMonitor || queryStation;
  const refresh = dependencies.refresh || refreshStation;
  const now = dependencies.now || Date.now;
  let catalogue = null, links = [], syncError = null, syncErrorCode = null;
  const previews = new Map(), guardFacts = new WeakMap();
  const own = () => selectOwnStation(rt).station;
  const resources = () => rt.store.list({ includeUnmonitored: true }).filter((station) => !station.isOwn && TYPES.includes(station.type));
  const reusable = (item) => item && (item.existing || item.candidate);
  const sourceVersion = () => ownVersion(own(), catalogue?.ownSource);
  // 对账模块晚于接入模块创建，所以用到时再取它的账单能力存储；没有对账模块时只用进程内缓存。
  const capabilityStore = () => rt.reconciliation?.billingCapabilityStore || null;
  const stale = () => !catalogue?.ownSource || catalogue.ownStationId !== own()?.id || catalogue.sourceVersion !== sourceVersion()
    || !!syncError || now() - catalogue.syncedAt > CATALOGUE_STALE_MS;

  function withSourceLock(_rule, write) {
    const pending = (rt._channelSourceChain || Promise.resolve()).then(write);
    rt._channelSourceChain = pending.catch(() => {});
    return pending;
  }

  const stationLock = (ids, write) => rt.store.withStationLocks ? rt.store.withStationLocks(ids, write) : write();
  const rules = () => rt.reconciliation?.listRules?.() || Promise.resolve([]);
  const hasRemovals = (group) => group.channels.some((channel) => channel.removeMonitorStationIds?.length);
  const channelLinks = (values, ownStationId, channels) => values.filter((link) => link.ownStationId === ownStationId
    && channels.some((channel) => channel.channelId === link.channelId)).map((link) => ({ ...link }))
    .sort((a, b) => a.channelId - b.channelId || a.stationId.localeCompare(b.stationId));
  const selectionForChannel = (group, channel) => channel.selectionId || (group.selectionIds.length === 1 ? group.selectionIds[0] : null);
  const monitorsForChannels = (group, bySelection) => new Map(group.channels.map((channel) =>
    [channel.channelId, bySelection.get(selectionForChannel(group, channel)) || []]));
  function monitorChanges(group, before, byChannel = new Map()) {
    return group.channels.map((channel) => {
      const stationIds = byChannel.get(channel.channelId) || [];
      const previousStationIds = before.filter((link) => link.channelId === channel.channelId).map((link) => link.stationId).sort();
      const removedStationIds = previousStationIds.filter((id) => channel.removeMonitorStationIds?.includes(id));
      const proposedStationIds = [...new Set([...previousStationIds.filter((id) => !removedStationIds.includes(id)), ...stationIds])].sort();
      return { channelId: channel.channelId, previousStationIds, addedStationIds: stationIds.filter((id) => !previousStationIds.includes(id)).sort(),
        removedStationIds, proposedStationIds };
    });
  }

  function sourceChannel(input) {
    const station = own();
    if (!station || input.ownStationId !== station.id) throw previewFailure("OWN_STATION_CHANGED", "自营站点改过，请刷新渠道列表");
    if (stale()) throw Object.assign(new Error("渠道列表太久没刷新，请刷新后再确认"), { code: "CHANNEL_CATALOGUE_STALE" });
    const channel = catalogue.channels.find((item) => Number(item.id) === Number(input.channelId));
    if (!channel || channel.missing || channel.revision !== input.channelRevision) {
      throw Object.assign(new Error("渠道在自营站点里改过，请重新预览"), { code: "CHANNEL_SOURCE_CHANGED" });
    }
    return channel;
  }

  // 「这把 Key 还给别处用吗？」要不要回答，成本计法按上游现在的设置（costBasisOf）
  const needsCoverageAnswer = (rule) => coverageNeedsAnswer(rule, costBasisOf(rt.store.get(rule.upstreamStationId)));

  // 一个渠道上在用的绑定 → 渠道绑定里的状态（§5.6）：来源没确认、或者 Key 的用途还没答成「只给这些渠道用」就是需处理。
  // 来源没确认时另外调 onSourceUnconfirmed，渠道列表据此给「确认来源」；只是还没回答的，「去回答」由账号那一层给
  function bindingStatus(rules, inspect, onSourceUnconfirmed = () => {}) {
    if (!rules.length) return "unconfigured";
    const unconfirmed = rules.some((rule) => inspect(rule).status !== "confirmed");
    if (unconfirmed) onSourceUnconfirmed();
    return unconfirmed || rules.some(needsCoverageAnswer) ? "review_required" : "configured";
  }

  function inspectSource(rule, channelById) {
    const hasBinding = Object.keys(rule.sourceBinding || {}).length > 0;
    if (!hasBinding && !rule.ownSource) return { version: "legacy", status: "confirmed", issues: [] };
    channelById ||= new Map((catalogue?.channels || []).map((channel) => [Number(channel.id), channel]));
    const station = own();
    const entries = (rule.channels || []).map((member) => {
      const id = Number(member.channelId);
      const channel = channelById.get(id);
      return [id, rule.sourceBinding?.[id] || null, channel?.revision || null, !!channel?.missing];
    }).sort(([a], [b]) => a - b);
    const available = !!station && rule.ownStationId === station.id && catalogue?.ownStationId === station.id && !stale();
    const sameNamespace = !!rule.ownSource && rule.ownSource.namespaceKey === catalogue?.ownSource?.namespaceKey;
    // 绑定是用户按渠道 ID 和自己选的 Key 指定的：渠道的地址、类型在 New API 里改了不算「来源变了」，不再要求记下的 revision 和现在的一样；
    // 只看自营站点可用、还是同一个自营账号、渠道还在。不写库，起算日、范围指纹、已固定的日子都不动
    const confirmed = available && sameNamespace && (!hasBinding || entries.every(([, , , missing]) => !missing));
    const status = !available ? "unavailable" : confirmed ? "confirmed" : "review_required";
    return { version: hash([sourceVersion(), catalogue?.sourceVersion || null, rule.ownSource?.namespaceKey || null, entries]), status,
      issues: confirmed ? [] : [{ code: "SOURCE_BINDING_UNCONFIRMED", detail: reconciliationIssue("SOURCE_BINDING_UNCONFIRMED").detail }] };
  }

  function sourceInspectorForRead() {
    const channelById = new Map((catalogue?.channels || []).map((channel) => [Number(channel.id), channel])), states = new Map();
    return (rule) => {
      if (!states.has(rule)) states.set(rule, inspectSource(rule, channelById));
      return states.get(rule);
    };
  }

  function getSourceCatalogue({ copyChannels = true } = {}) {
    const source = catalogue?.ownSource;
    return {
      verified: !!source && catalogue.ownStationId === own()?.id && catalogue.sourceVersion === sourceVersion(),
      ownSource: source ? { stationId: source.stationId, provider: source.provider, baseUrl: source.baseUrl,
        accountId: source.accountId, namespaceKey: source.namespaceKey } : null,
      sourceVersion: sourceVersion(), syncedAt: catalogue?.syncedAt || null, stale: stale(),
      totalValidated: catalogue?.totalValidated === true, catalogueTotal: catalogue?.catalogueTotal ?? null,
      channels: !copyChannels ? catalogue?.channels || [] : (catalogue?.channels || []).map((channel) => ({ id: channel.id, name: channel.name, type: channel.type,
        status: channel.status, baseUrl: channel.baseUrl, groups: [...(channel.groups || [])],
        models: [...(channel.models || [])], testModel: channel.testModel ?? null, autoBan: channel.autoBan ?? null,
        statusTime: channel.statusTime ?? null, revision: channel.revision, missing: !!channel.missing })),
    };
  }

  async function listAccounts() {
    const [savedLinks, allRules] = await Promise.all([repository.listLinks(), rt.reconciliation?.listRules?.({ includeArchived: true }) || []]);
    const stations = rt.store.list({ includeUnmonitored: true, includeArchived: true }).filter((station) => !station.isOwn && TYPES.includes(station.type));
    const source = getSourceCatalogue(), inspect = sourceInspectorForRead(), accounts = new Map(), unverifiedResources = [], actions = [];
    const identifiedByChannel = await identifiedKeysByChannel(rt, own());
    const sourceStationId = own()?.id === source.ownSource?.stationId ? source.ownSource?.stationId : null;
    const active = (rule) => rule.enabled && !rule.archivedAt;
    const channelIds = (members) => [...new Set(members.map((member) => Number(member.channelId)))].sort((a, b) => a - b);
    for (const station of stations) {
      const identity = storedIdentity(station), baseUrl = onboardingBaseUrl(station.baseUrl);
      const resource = publicBatchStation(station, identity, allRules);
      resource.baseUrl = baseUrl;
      resource.purposes.billingRuleIds = allRules.filter((rule) => rule.upstreamStationId === station.id).map((rule) => rule.id).sort();
      if (!identity) {
        unverifiedResources.push(resource);
        const members = savedLinks.filter((link) => link.stationId === station.id && link.ownStationId === sourceStationId);
        // 没确认身份的上游：系统自己试读（server/upstream-auto-verify.js），不再让人去点「测试读取」；只有只用 Key 的上游、有渠道还没连上时才要人去连
        if (station.type === "newapi-key" && members.length) actions.push(workflowAction("connect_channels",
          { stationId: station.id, ownStationId: source.ownSource?.stationId || null, channelIds: channelIds(members) }));
        continue;
      }
      const accountKey = accountKeyOf(identity);
      if (!accounts.has(accountKey)) accounts.set(accountKey, { accountKey, siteKey: hash([identity.provider, baseUrl]), identity, resources: [], keys: [], actions: [] });
      accounts.get(accountKey).resources.push(resource);
    }
    // 与账单核算的重复归属判定同口径（reconciliation.js 的 duplicateSales 与 costOwnerFor）：收入按「本站来源 + 渠道」，
    // 未锚定来源的旧关联按当前本站来源计；成本按这把 Key 当前的实际身份，未落库实际 Key 的旧关联也算，实际 Key 已变化的不算。
    const stationById = new Map(stations.map((station) => [station.id, station]));
    const currentKeyOf = (rule) => {
      const station = stationById.get(rule.upstreamStationId), identity = storedIdentity(station);
      return identity ? canonicalBillingKey(station, identity, rule.tokenId) : null;
    };
    const salesKey = (rule, channel) => JSON.stringify([rule.ownSource?.namespaceKey
      || (source.ownSource && rule.ownStationId === source.ownSource.stationId ? source.ownSource.namespaceKey : `station:${rule.ownStationId}`),
    Number(channel.channelId)]);
    const salesOwners = new Map(), costOwners = new Map();
    for (const rule of allRules.filter(active)) {
      for (const channel of rule.channels || []) salesOwners.set(salesKey(rule, channel), [...(salesOwners.get(salesKey(rule, channel)) || []), rule.id]);
      const key = currentKeyOf(rule);
      if (key && (!rule.canonicalKey || rule.canonicalKey === key)) costOwners.set(key, [...(costOwners.get(key) || []), rule.id]);
    }
    function associationOf(item) {
      const live = active(item), key = live ? currentKeyOf(item) : null;
      const schedule = (() => { try { return reconciliationBillingSchedule(item); } catch { return null; } })();
      const others = (ids) => [...new Set(ids)].filter((id) => id !== item.id).sort();
      // 同一实际 Key 的其他有效关联（成本重复）与认领同一渠道的其他有效关联（收入重复）
      const keyConflictRuleIds = key && (!item.canonicalKey || item.canonicalKey === key) ? others(costOwners.get(key) || []) : [];
      const duplicated = live ? (item.channels || []).filter((channel) => others(salesOwners.get(salesKey(item, channel)) || []).length) : [];
      const channelConflictRuleIds = others(duplicated.flatMap((channel) => salesOwners.get(salesKey(item, channel))));
      const conflictRuleIds = others([...keyConflictRuleIds, ...channelConflictRuleIds]);
      return { ruleId: item.id, status: live ? "active" : "stopped", upstreamStationId: item.upstreamStationId,
        ownStationId: item.ownStationId, timezone: item.timezone,
        channels: (item.channels || []).map((channel) => ({ channelId: Number(channel.channelId), name: channel.name || channel.channelName || `渠道 #${channel.channelId}` }))
          .sort((a, b) => a.channelId - b.channelId),
        costCoverage: item.costCoverage === "complete" ? "complete" : "unknown",
        // 这条绑定现在要不要回答 Key 用途（coverageNeedsAnswer：固定成本、旧规则不用），页面只读这个，不自己判断
        needsCoverageAnswer: needsCoverageAnswer(item),
        coverageDeclaration: normalizeRuleSourceBinding({ version: 2, coverageDeclaration: item.coverageDeclaration }, item.costCoverage).coverageDeclaration,
        scopeVersion: item.scopeVersion || 1, billingEffectiveFromMs: Number.isFinite(item.billingEffectiveFrom) ? item.billingEffectiveFrom : null,
        accountingStartMs: schedule?.accountingStartMs ?? null, conflict: conflictRuleIds.length > 0, conflictRuleIds,
        keyConflictRuleIds, channelConflictRuleIds, duplicateChannelIds: channelIds(duplicated),
        stoppedAt: live ? null : item.archivedAt || item.updatedAt || null };
    }
    for (const account of accounts.values()) {
      const ids = new Set(account.resources.map((resource) => resource.id)), keyRules = new Map();
      for (const rule of allRules.filter((rule) => ids.has(rule.upstreamStationId))) {
        const station = rt.store.get(rule.upstreamStationId);
        if (!rule.canonicalKey || rule.canonicalKey !== canonicalBillingKey(station, account.identity, rule.tokenId)) {
          continue; // 系统自己试读后会补上，不进需处理
        }
        if (!keyRules.has(rule.canonicalKey)) keyRules.set(rule.canonicalKey, []);
        keyRules.get(rule.canonicalKey).push(rule);
      }
      for (const [canonicalKey, related] of keyRules) {
        const current = related.filter(active), ordered = [...(current.length ? current : related)]
          .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
            || (b.scopeVersion || 1) - (a.scopeVersion || 1) || a.id.localeCompare(b.id));
        const rule = ordered[0], members = new Map();
        for (const item of related) for (const channel of item.channels || []) {
          const key = JSON.stringify([item.ownSource?.namespaceKey || item.ownStationId, Number(channel.channelId)]);
          members.set(key, { ownSource: item.ownSource ? normalizeRuleSourceBinding({ version: 2, ownSource: item.ownSource }).ownSource : null,
            ownStationId: item.ownStationId, channelId: Number(channel.channelId), name: channel.name || channel.channelName || `渠道 #${channel.channelId}` });
        }
        const coverage = normalizeRuleSourceBinding({ version: 2, coverageDeclaration: rule.coverageDeclaration }, rule.costCoverage).coverageDeclaration;
        const scope = (item) => hash([item.ownSource?.namespaceKey || item.ownStationId, channelIds(item.channels || []),
          normalizeRuleSourceBinding(item.sourceBinding).sourceBinding,
          item.costCoverage, normalizeRuleSourceBinding({ version: 2, coverageDeclaration: item.coverageDeclaration }, item.costCoverage).coverageDeclaration,
          item.scopeVersion || 1, item.billingEffectiveFrom ?? null, item.timezone]);
        const ambiguous = current.length > 1 && current.some((item) => scope(item) !== scope(rule));
        const effective = Number.isFinite(rule.billingEffectiveFrom) ? rule.billingEffectiveFrom : null;
        let firstQueryableAtMs = null;
        if (effective != null) { try { firstQueryableAtMs = reconciliationBillingSchedule(rule).firstQueryableAtMs; } catch { /* Unknown legacy timezone has no trustworthy boundary. */ } }
        // 核算关联逐条列出（有效的在前，再按最近修改），上游账单在这一层编辑渠道、停止核算
        const associations = [...related].sort((a, b) => Number(active(b)) - Number(active(a))
          || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id)).map(associationOf);
        account.keys.push({ canonicalKey, tokenId: rule.tokenId, tokenName: rule.tokenName || reconciliationKeyName(rule),
          ruleIds: related.map((item) => item.id).sort(), activeRuleIds: current.map((item) => item.id).sort(), scopeAmbiguous: ambiguous, associations,
          channels: [...members.values()].sort((a, b) => a.ownStationId.localeCompare(b.ownStationId) || a.channelId - b.channelId),
          costCoverage: !ambiguous && rule.costCoverage === "complete" ? "complete" : "unknown", coverageDeclaration: ambiguous ? { answer: "unknown", otherUse: null, uncoveredOwnChannelIds: [] } : coverage,
          scopeVersion: ambiguous ? null : rule.scopeVersion || 1, billingEffectiveFromMs: ambiguous ? null : effective,
          firstQueryableAtMs: ambiguous ? null : firstQueryableAtMs });
      }
      for (const resource of account.resources) {
        if (resource.monitorEnabled) account.actions.push(workflowAction("inspect_balance", { accountKey: account.accountKey, stationId: resource.id }));
        // 读余额失败、§8.2 的下一步是「更新登录信息」时（登录信息不对或过期、没有权限、被人机验证拦下）给这个待办
        if (!resource.archivedAt && resource.balance?.ok === false
          && describeError({ code: resource.balance.code, message: resource.balance.error }).action === "update_authorization") {
          account.actions.push(workflowAction("update_authorization", { accountKey: account.accountKey }));
        }
        const members = savedLinks.filter((link) => link.stationId === resource.id);
      }
      account.actions = [...new Map(account.actions.map((item) => [item.id, item])).values()];
      account.resources.sort((a, b) => a.id.localeCompare(b.id)); account.keys.sort((a, b) => a.canonicalKey.localeCompare(b.canonicalKey));
      actions.push(...account.actions);
    }
    let sourceUnconfirmed = false;
    const channels = (sourceStationId ? source.channels : []).map((channel) => {
      const members = savedLinks.filter((link) => link.ownStationId === source.ownSource?.stationId && link.channelId === Number(channel.id) && rt.store.get(link.stationId));
      const monitored = members.filter((link) => rt.store.get(link.stationId).monitorEnabled !== false && !rt.store.get(link.stationId).archivedAt);
      const related = allRules.filter((rule) => rule.ownStationId === source.ownSource?.stationId
        && (rule.channels || []).some((member) => Number(member.channelId) === Number(channel.id)));
      return { ...channel, baseUrl: onboardingBaseUrl(channel.baseUrl), monitor: { status: channel.missing || monitored.some((link) => link.channelRevision !== channel.revision) ? "review_required" : monitored.length ? "linked" : "unlinked",
        stationIds: [...new Set(members.map((link) => link.stationId))].sort() },
        reconciliation: { status: bindingStatus(related.filter(active), inspect, () => { sourceUnconfirmed = true; }), ruleIds: related.map((rule) => rule.id).sort() },
        identifiedKey: identifiedByChannel.get(Number(channel.id)) || null };
    });
    // 归不到已核验 Key 下的有效关联仍在核算：单独列出，保留停止入口
    const placed = new Set([...accounts.values()].flatMap((account) => account.keys.flatMap((key) => key.ruleIds)));
    const unmatchedAssociations = allRules.filter((rule) => active(rule) && !placed.has(rule.id)).map((rule) => {
      const station = stationById.get(rule.upstreamStationId);
      const reason = !station ? "missing_resource" : !storedIdentity(station) ? "unverified_resource" : rule.canonicalKey ? "key_changed" : "unanchored";
      return { ...associationOf(rule), reason, tokenId: rule.tokenId, tokenName: rule.tokenName || reconciliationKeyName(rule) };
    }).sort((a, b) => a.ruleId.localeCompare(b.ruleId));
    const unlinked = channels.filter((channel) => !channel.missing && channel.reconciliation.status === "unconfigured").map((channel) => channel.id);
    if (sourceStationId && unlinked.length) actions.push(workflowAction("connect_channels", { ownStationId: source.ownSource.stationId, channelIds: unlinked }));
    if (own() && (source.stale || sourceUnconfirmed)) {
      actions.push(workflowAction("review_source", { ownStationId: own().id, channelIds: channels.map((channel) => channel.id) }));
    }
    // ownStationId：channels（渠道列表）属于哪个自营站点，前端按「自营站点 id:渠道 id」记渠道名时用（版式 PR 5，总指挥特许只加这一个字段）
    return { accounts: [...accounts.values()].sort((a, b) => a.accountKey.localeCompare(b.accountKey)),
      unverifiedResources: unverifiedResources.sort((a, b) => a.id.localeCompare(b.id)), unmatchedAssociations, channels, ownStationId: sourceStationId || null,
      actions: [...new Map(actions.map((item) => [item.id, item])).values()], generatedAt: new Date(now()).toISOString(), tz: businessTimeZone() };
  }

  async function confirmResourceIdentity(stationId, input) {
    const station = rt.store.get(stationId), expected = input?.identity;
    if (!station || station.archivedAt || station.isOwn || !ACCOUNT_TYPES.includes(station.type)) {
      throw previewFailure("INVALID_RESOURCE", "找不到这个上游：已删除、已归档，或不是上游账号");
    }
    if (typeof input?.resourceVersion !== "string" || !input.resourceVersion
        || !["newapi", "sub2api"].includes(expected?.provider) || typeof expected?.baseUrl !== "string"
        || typeof expected?.accountId !== "string" || !expected.accountId.trim()) {
      throw previewFailure("IDENTITY_UNVERIFIED", "请先测试读取，确认这个上游现在是哪个上游账号");
    }
    const version = input.resourceVersion, expectedAuthVersion = station.authVersion || 1, connection = { ...station };
    const assertCurrent = () => {
      if (stationBusinessVersion(rt.store.get(stationId)) !== version) {
        throw previewFailure("RESOURCE_CHANGED", "这个上游在这期间改过，请重新预览");
      }
    };
    assertCurrent();
    let identity;
    try { identity = await queryIdentity(connection); }
    catch (error) { throw failureError(error, [station, connection], "IDENTITY_VERIFICATION_FAILED"); }
    assertCurrent();
    if (!sameIdentity(identity, expected) || storedIdentity(station) && !sameIdentity(storedIdentity(station), identity)) {
      throw previewFailure("ACCOUNT_IDENTITY_CHANGED", "读到的上游账号和要确认的不一样，请去确认");
    }
    return stationLock([stationId], async () => {
      assertCurrent();
      const current = rt.store.get(stationId);
      const saved = sameIdentity(storedIdentity(current), identity) ? current : await rt.store.updateLocked(stationId, {}, {
        verifiedIdentity: identity, expectedAuthVersion, expectedResourceVersion: version, guard: assertCurrent,
      });
      return { stationId, identity, accountKey: accountKeyOf(identity), resourceVersion: stationBusinessVersion(saved) };
    });
  }

  function authorizationInput(accountKey, input, recovery = false) {
    const invalid = () => { throw previewFailure("INVALID_REQUEST", "请求里缺少上游账号、操作编号或要更新的上游"); };
    if (!/^[a-f0-9]{64}$/.test(accountKey || "") || !input || typeof input.requestId !== "string" || !input.requestId.trim()
      || input.requestId.length > 64 || !Array.isArray(input.targetStationIds) || !input.targetStationIds.length
      || input.targetStationIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 128)) invalid();
    const intent = { requestId: input.requestId.trim(), targetStationIds: [...new Set(input.targetStationIds.map((id) => id.trim()))] };
    if (recovery) return intent;
    if (!input.authorization && input.reuseSavedAuthorization !== true) invalid();
    let authorization = null;
    if (input.authorization) {
      try { authorization = onboardingConnectionPatch(connectionInput(input.authorization, { authorization: true })); }
      catch { invalid(); }
      authorization.accessToken = authorization.accessToken.replace(/^Bearer\s+/i, "").trim();
    }
    return { ...intent, authorization, reuseSavedAuthorization: input.reuseSavedAuthorization === true, previewId: input.previewId };
  }

  // 更新登录信息时不跟着更新的上游：码给界面归类，reason 是界面上「不跟着更新：」后面那句（design/ui-copy-spec.md 五）。
  function authorizationExcluded(station, identity = null) {
    if (!station) return { code: "INVALID_RESOURCE", reason: "找不到这个上游" };
    if (station.isOwn) return { code: "OWN_STATION_EXCLUDED", reason: "自营站点不在这里更新" };
    if (station.archivedAt) return { code: "UPSTREAM_ARCHIVED", reason: "这个上游已归档" };
    if (!ACCOUNT_TYPES.includes(station.type)) return { code: "KEY_ONLY_EXCLUDED", reason: "只用 Key 的上游不跟着更新" };
    if (identity && (onboardingBaseUrl(station.baseUrl) !== identity.baseUrl
      || station.type.startsWith("sub2api") !== (identity.provider === "sub2api")
      || storedIdentity(station) && !sameIdentity(storedIdentity(station), identity))) return { code: "ACCOUNT_MISMATCH", reason: "属于别的上游账号" };
    return null;
  }

  function savedAuthorization(accountKey, requestId) {
    const saved = rt.store.list({ includeUnmonitored: true, includeArchived: true }).filter((station) => {
      const marker = station.authorizationUpdateRef;
      return !authorizationExcluded(station) && marker?.requestId === requestId && marker.accountKey === accountKey
        && marker.authVersion === (station.authVersion || 1) && marker.authorizationType === station.type
        && accountKeyOf(storedIdentity(station)) === accountKey;
    });
    const configurations = new Set(saved.map((station) => hash(onboardingConnectionPatch(station))));
    return { saved, donor: configurations.size === 1 ? saved[0] : null, conflict: configurations.size > 1 };
  }

  async function authorizationRelations(ids) {
    const selected = new Set(ids), [savedLinks, allRules] = await Promise.all([repository.listLinks(), rt.reconciliation?.listRules?.({ includeArchived: true }) || []]);
    const relatedLinks = savedLinks.filter((link) => selected.has(link.stationId)), relatedRules = allRules.filter((rule) => selected.has(rule.upstreamStationId));
    const channels = new Map(), add = (ownStationId, channelId, name) => {
      const channel = catalogue?.ownStationId === ownStationId && catalogue.channels.find((item) => Number(item.id) === Number(channelId));
      channels.set(JSON.stringify([ownStationId, Number(channelId)]), { ownStationId, channelId: Number(channelId), name: channel?.name || name || `渠道 #${channelId}` });
    };
    for (const link of relatedLinks) add(link.ownStationId, link.channelId);
    for (const rule of relatedRules) for (const member of rule.channels || []) add(rule.ownStationId, member.channelId, member.name);
    return { version: hash([sourceVersion(), catalogue?.sourceVersion || null,
      relatedLinks.map((link) => [link.ownStationId, link.channelId, link.stationId, link.channelRevision]).sort(),
      relatedRules.map((rule) => [rule.id, rule.upstreamStationId, rule.ownStationId, rule.tokenId, rule.enabled, rule.archivedAt,
        rule.canonicalKey, rule.ownSource, rule.sourceBinding, rule.scopeVersion, rule.billingEffectiveFrom, rule.timezone,
        rule.costCoverage, rule.coverageDeclaration, (rule.channels || []).map((member) => Number(member.channelId)).sort((a, b) => a - b)]).sort()]),
      links: relatedLinks, rules: relatedRules,
      impact: { monitorStationIds: ids.filter((id) => rt.store.get(id)?.monitorEnabled !== false),
        billingRuleIds: relatedRules.map((rule) => rule.id).sort(), channels: [...channels.values()].sort((a, b) => a.ownStationId.localeCompare(b.ownStationId) || a.channelId - b.channelId) } };
  }

  async function prepareAuthorization(accountKey, input) {
    const operation = savedAuthorization(accountKey, input.requestId);
    if (operation.conflict) throw previewFailure("OPERATION_CHANGED", "这次操作已保存的登录信息前后不一样，请重新填写并预览");
    let connection = input.authorization;
    if (!connection) {
      if (!operation.donor) throw previewFailure("SAVED_AUTHORIZATION_UNAVAILABLE", "没有能沿用的已保存登录信息，请重新填写登录信息");
      connection = onboardingConnectionPatch(structuredClone(operation.donor));
    }
    const original = structuredClone(connection), identityConnection = structuredClone(connection);
    let identity;
    try { identity = await queryIdentity(identityConnection); }
    catch (error) { throw previewFailure("AUTHORIZATION_UNVERIFIED", failure(error, [original, identityConnection])); }
    if (accountKeyOf(identity) !== accountKey) throw previewFailure("AUTHORIZATION_ACCOUNT_MISMATCH", "这份登录信息是另一个上游账号的，请新增上游");
    connection = onboardingConnectionPatch({ ...connection, userId: connection.type === "newapi" ? identity.accountId : "" });
    const digest = hash(connection);
    if (operation.donor && !sameCredentials(operation.donor, connection)
      || [...previews.values()].some((record) => record.authorization?.accountKey === accountKey && record.authorization.requestId === input.requestId
        && record.expiresAtMs > now() && record.authorization.digest !== digest)) {
      throw previewFailure("OPERATION_CHANGED", "同一次操作不能换成另一份登录信息，请接着上次没做完的，或重新开始更新");
    }
    const targets = [], excluded = [], versions = {};
    for (const id of input.targetStationIds) {
      const station = rt.store.get(id), skipped = authorizationExcluded(station, identity);
      if (skipped) { excluded.push({ stationId: id, ...skipped }); continue; }
      const version = resourceVersionOf(station), copy = { ...station };
      try {
        const actual = storedIdentity(station) || await queryIdentity(copy);
        if (!sameIdentity(actual, identity) || station.verifiedIdentity && !sameIdentity(actual, station.verifiedIdentity)) {
          excluded.push({ stationId: id, code: "ACCOUNT_IDENTITY_CHANGED", reason: reconciliationIssue("SOURCE_BINDING_UNCONFIRMED").title }); continue;
        }
        if (stationBusinessVersion(rt.store.get(id)) !== version.resourceVersion) throw previewFailure("RESOURCE_CHANGED", "这个上游在这期间改过，请重新预览");
        versions[id] = version;
        targets.push({ stationId: id, ...version, currentType: station.type, newType: connection.type,
          purposes: { monitor: station.monitorEnabled !== false, billingRuleIds: [] }, monitorChannelIds: [], billingRuleIds: [], billingChannelIds: [] });
      } catch (error) {
        excluded.push({ stationId: id, code: failureCode(error, [station, copy], "IDENTITY_VERIFICATION_FAILED"), reason: failure(error, [station, copy]) });
      }
    }
    const relations = await authorizationRelations(targets.map((target) => target.stationId));
    for (const target of targets) {
      target.monitorChannelIds = [...new Set(relations.links.filter((link) => link.stationId === target.stationId).map((link) => link.channelId))].sort((a, b) => a - b);
      const related = relations.rules.filter((rule) => rule.upstreamStationId === target.stationId);
      target.billingRuleIds = related.map((rule) => rule.id).sort(); target.purposes.billingRuleIds = [...target.billingRuleIds];
      target.billingChannelIds = [...new Set(related.flatMap((rule) => (rule.channels || []).map((member) => Number(member.channelId))))].sort((a, b) => a - b);
    }
    if (targets.some((target) => stationBusinessVersion(rt.store.get(target.stationId)) !== versions[target.stationId].resourceVersion)) {
      throw previewFailure("PREVIEW_BASIS_CHANGED", "测试读取期间上游改过，请重新预览");
    }
    return { connection, identity, digest, targets, excluded, versions, relations };
  }

  async function probeAccountAuthorization(accountKey, rawInput) {
    const input = authorizationInput(accountKey, rawInput), prepared = await prepareAuthorization(accountKey, input);
    const retryInput = { requestId: input.requestId, targetStationIds: input.targetStationIds };
    const record = registerPreview([], retryInput);
    record.authorization = frozen({ accountKey, ...retryInput, identity: prepared.identity, digest: prepared.digest,
      targets: structuredClone(prepared.targets), excluded: structuredClone(prepared.excluded), versions: prepared.versions,
      relationshipVersion: prepared.relations.version, sourceVersion: sourceVersion(), impact: prepared.relations.impact });
    record.authorizationSaved = new Map();
    return { requestId: input.requestId, previewId: record.previewId, expiresAtMs: record.expiresAtMs, accountKey,
      identity: prepared.identity, targets: prepared.targets, excluded: prepared.excluded, impact: prepared.relations.impact, retryInput };
  }

  async function recoverAccountAuthorization(accountKey, rawIntent) {
    const intent = authorizationInput(accountKey, rawIntent, true), operation = savedAuthorization(accountKey, intent.requestId);
    const identity = operation.donor && storedIdentity(operation.donor)
      || rt.store.list({ includeUnmonitored: true, includeArchived: true }).map(storedIdentity).find((value) => accountKeyOf(value) === accountKey);
    const excluded = [], targets = intent.targetStationIds.map((id) => {
      const station = rt.store.get(id), skipped = authorizationExcluded(station, identity);
      if (skipped) { excluded.push({ stationId: id, ...skipped }); return { stationId: id, status: "failed", savedAuthVersion: null,
        code: "TARGET_EXCLUDED", exclusionCode: skipped.code, reason: skipped.reason, remainingActions: ["select_target"] }; }
      if (operation.donor && operation.saved.some((item) => item.id === id)) return { stationId: id, status: "already_updated", savedAuthVersion: station.authVersion || 1, remainingActions: [] };
      return { stationId: id, status: "repreview_required", savedAuthVersion: null,
        code: operation.conflict ? "OPERATION_CHANGED" : "PREVIEW_REQUIRED", reason: operation.conflict ? "已保存的登录信息前后不一样，请重新预览" : "登录信息还没更新完，请重新预览",
        remainingActions: operation.donor ? ["repreview"] : ["supply_credentials", "repreview"] };
    });
    const relations = await authorizationRelations(intent.targetStationIds.filter((id) => !excluded.some((item) => item.stationId === id)));
    return { requestId: intent.requestId, accountKey, complete: targets.every((target) => target.status === "already_updated"),
      targets, excluded, impact: relations.impact, retryInput: intent };
  }

  async function updateAccountAuthorizationNow(accountKey, rawInput) {
    const input = authorizationInput(accountKey, rawInput); expirePreviews();
    const record = previews.get(input.previewId), proof = record?.authorization;
    if (!proof) {
      const recovered = await recoverAccountAuthorization(accountKey, input);
      if (recovered.complete) await prepareAuthorization(accountKey, input);
      return recovered;
    }
    if (proof.accountKey !== accountKey || proof.requestId !== input.requestId
      || hash([...proof.targetStationIds].sort()) !== hash([...input.targetStationIds].sort())) throw previewFailure("OPERATION_CHANGED", "要更新的上游或这次操作变了，请重新预览");
    const prepared = await prepareAuthorization(accountKey, input);
    if (prepared.digest !== proof.digest) throw previewFailure("OPERATION_CHANGED", "确认时的登录信息和预览时不一样，请重新预览");
    const results = [], excluded = [...prepared.excluded], relations = await authorizationRelations(proof.targets.map((target) => target.stationId));
    const versions = { ...proof.versions, ...Object.fromEntries(record.authorizationSaved) };
    const ownStation = own(), participating = [...Object.keys(versions), ownStation?.id];
    await withSourceLock(null, () => stationLock(participating, async () => {
      const latest = await authorizationRelations(proof.targets.map((target) => target.stationId));
      const guard = () => {
        if (record.expiresAtMs <= now() || !previews.has(record.previewId)) throw previewFailure("PREVIEW_BASIS_CHANGED", "预览已过期，请接着上次没做完的，再重新预览");
        if (sourceVersion() !== proof.sourceVersion || relations.version !== proof.relationshipVersion || latest.version !== proof.relationshipVersion) {
          throw previewFailure("PREVIEW_BASIS_CHANGED", "绑定或要更新的上游变了，请重新预览");
        }
        if (Object.entries(versions).some(([id, version]) => stationBusinessVersion(rt.store.get(id)) !== version.resourceVersion)) {
          throw previewFailure("RESOURCE_CHANGED", "要更新的上游改过，请重新预览");
        }
      };
      for (const id of input.targetStationIds) {
        const target = proof.targets.find((item) => item.stationId === id), verified = prepared.targets.find((item) => item.stationId === id);
        if (!target || !verified) {
          const skipped = excluded.find((item) => item.stationId === id);
          results.push({ stationId: id, status: "failed", savedAuthVersion: null, code: "TARGET_EXCLUDED", exclusionCode: skipped?.code || "RESOURCE_CHANGED",
            reason: skipped?.reason || "预览里没有这个上游，请重新选择", remainingActions: ["verify_identity", "repreview"] }); continue;
        }
        try {
          guard(); const station = rt.store.get(id), operation = savedAuthorization(accountKey, input.requestId);
          if (operation.donor && operation.saved.some((item) => item.id === id) && sameCredentials(station, prepared.connection)) {
            results.push({ stationId: id, status: "already_updated", savedAuthVersion: station.authVersion || 1, remainingActions: [] }); continue;
          }
          const saved = await rt.store.updateLocked(id, prepared.connection, { expectedAuthVersion: versions[id].authVersion,
            expectedResourceVersion: versions[id].resourceVersion, verifiedIdentity: prepared.identity,
            authorizationUpdateRef: { requestId: input.requestId, accountKey }, guard });
          versions[id] = resourceVersionOf(saved); record.authorizationSaved.set(id, versions[id]);
          results.push({ stationId: id, status: "updated", savedAuthVersion: saved.authVersion || 1, remainingActions: [] });
        } catch (error) {
          const repreview = ["RESOURCE_CHANGED", "AUTHORIZATION_CHANGED", "PREVIEW_BASIS_CHANGED"].includes(error.code);
          results.push({ stationId: id, status: repreview ? "repreview_required" : "failed", savedAuthVersion: null,
            code: failureCode(error, [prepared.connection, rt.store.get(id)], "AUTHORIZATION_UPDATE_FAILED"), reason: failure(error, [prepared.connection, rt.store.get(id)]), remainingActions: ["repreview"] });
        }
      }
    }));
    return { requestId: input.requestId, accountKey, complete: results.every((target) => ["updated", "already_updated"].includes(target.status)),
      targets: results, excluded, impact: proof.impact, retryInput: { requestId: input.requestId, targetStationIds: input.targetStationIds } };
  }

  function updateAccountAuthorization(accountKey, input) {
    const pending = (rt._accountAuthorizationChain || Promise.resolve()).then(() => updateAccountAuthorizationNow(accountKey, input));
    rt._accountAuthorizationChain = pending.catch(() => {}); return pending;
  }

  function expirePreviews() {
    for (const [id, value] of previews) if (value.expiresAtMs <= now()) previews.delete(id);
  }

  function getPreviewGuard(previewId, groupId) {
    expirePreviews();
    const value = previews.get(previewId);
    const group = value?.groups.find((entry) => entry.requestedGroupIds.includes(groupId));
    if (!group) throw previewFailure("PREVIEW_REQUIRED", "这把 Key 绑哪些渠道还没预览，请重新预览后确认");
    return group.guard;
  }

  function assertPreviewGuard(guard, { basis, preview, postSaveResourceVersions } = {}) {
    const facts = guardFacts.get(guard);
    if (!facts || !previews.has(facts.previewId) || facts.expiresAtMs <= now()) {
      throw previewFailure("PREVIEW_REQUIRED", "预览已过期，请接着上次没做完的，再重新预览");
    }
    const changed = () => { throw previewFailure("PREVIEW_BASIS_CHANGED", "自营站点、上游或这把 Key 绑的渠道变了，请重新预览"); };
    if (!basis || !preview || stale() || sourceVersion() !== facts.basis.sourceVersion
        || catalogue.ownSource.namespaceKey !== facts.basis.ownSource.namespaceKey) changed();
    const approved = Object.fromEntries([...facts.saved].map(([id, saved]) => [id, saved.version]));
    if (postSaveResourceVersions && hash(postSaveResourceVersions) !== hash(approved)) changed();
    const versions = { ...facts.basis.resourceVersions, ...approved };
    for (const [id, version] of Object.entries(versions)) {
      const station = rt.store.get(id);
      if (!station || (station.authVersion || 1) !== version.authVersion || stationBusinessVersion(station) !== version.resourceVersion) changed();
      if (basis.resourceVersions?.[id] && hash(basis.resourceVersions[id]) !== hash(version)) changed();
    }
    for (const [id, version] of Object.entries(basis.resourceVersions || {})) {
      if (!versions[id] || hash(version) !== hash(versions[id])) changed();
    }
    const fields = ["ownSource", "sourceVersion", "channelRevisions", "accountIdentity", "canonicalKey", "tokenId", "keyVersion",
      "existingRuleId", "existingScopeVersion", "existingChannelIds", "proposedChannelIds", "timezone", "coverageDeclaration"];
    if (fields.some((field) => hash(basis[field]) !== hash(facts.basis[field]))) changed();
    if (hash(preview) !== hash(facts.preview) || basis.billingEffectiveFromMs !== facts.basis.billingEffectiveFromMs) changed();
  }

  function registerPreview(groups, retryInput = null) {
    expirePreviews();
    while (previews.size >= 100) previews.delete(previews.keys().next().value);
    const previewId = randomUUID(), expiresAtMs = now() + 10 * 60000;
    const storedGroups = structuredClone(groups);
    const value = { previewId, expiresAtMs, retryInput: structuredClone(retryInput), groups: storedGroups };
    for (const group of storedGroups) {
      const facts = { previewId, expiresAtMs, basis: frozen(structuredClone(group.basis)),
        preview: frozen(structuredClone(group.preview)), saved: new Map(), roles: group.roles,
        monitorLinks: group.monitorLinks ? frozen(structuredClone(group.monitorLinks)) : null, savedMonitorLinks: null,
        digest: group.digest, scopeIntent: frozen(structuredClone(group.scopeIntent || null)) };
      const guard = Object.freeze({ basis: facts.basis, preview: facts.preview,
        scopeIntent: facts.scopeIntent,
        requestedChannelIds: Object.freeze(group.channels.map((channel) => channel.channelId)),
        get postSaveResourceVersions() { return frozen(Object.fromEntries([...facts.saved].map(([id, saved]) => [id, { ...saved.version }]))); } });
      group.guard = guard;
      guardFacts.set(guard, facts);
    }
    previews.set(previewId, value);
    return value;
  }

  function registerBatchPreview(input, groups, retryInput) {
    return registerPreview(groups.map((group) => ({ groupId: group.groupId, requestedGroupIds: [...group.requestedGroupIds],
      selectionIds: [...group.selectionIds], channels: structuredClone(group.channels), basis: structuredClone(group.basis),
      preview: structuredClone(group.preview), roles: structuredClone(group.roles), scopeIntent: group.scopeIntent,
      monitorLinks: group.monitorLinks,
      digest: batchGroupDigest(input, group) })), retryInput);
  }

  function batchGroupDigest(input, group) {
    return hash([input.requestId, input.ownStationId,
      input.selections.filter((selection) => group.selectionIds.includes(selection.selectionId)).sort((a, b) => a.selectionId.localeCompare(b.selectionId)),
      input.groups.filter((entry) => group.requestedGroupIds.includes(entry.groupId)).sort((a, b) => a.groupId.localeCompare(b.groupId))]);
  }

  function recordBatchSave(guard, selectionId, role, item, station, credentialUpdated = false) {
    const facts = guardFacts.get(guard), target = facts?.roles.find((entry) => entry.selectionId === selectionId && entry.role === role);
    if (!target || !["primary", "dedicated"].includes(role) || facts.roles.some((entry) => entry.role === "additional" && entry.stationId === station.id)
        || target.stationId && target.stationId !== station.id || target.type !== station.type
        || !sameIdentity(target.identity, item.identity) && (target.identity || item.identity)
        || item.identity && !sameIdentity(station.verifiedIdentity, item.identity)) {
      throw previewFailure("PREVIEW_BASIS_CHANGED", "要保存的上游和预览时的上游账号或用途不一样，请重新预览");
    }
    facts.saved.set(station.id, { selectionId, role, identity: item.identity, credentialUpdated,
      version: { authVersion: station.authVersion || 1, resourceVersion: stationBusinessVersion(station) } });
  }

  async function list() {
    const station = own(), allRules = await rules(), upstreams = resources();
    const source = getSourceCatalogue(), inspect = sourceInspectorForRead();
    // 没有自营站点时两边都是 undefined，不能当成「读到的就是这个站点的渠道」
    const channels = station && catalogue && catalogue.ownStationId === station.id ? catalogue.channels : [];
    const identifiedByChannel = await identifiedKeysByChannel(rt, station);
    return {
      ownSource: source.ownSource, sourceVersion: source.sourceVersion,
      ownStation: publicOnboardingStation(station), upstreams: upstreams.map(publicOnboardingStation), rules: allRules,
      channels: channels.map((channel) => {
        const allMonitorLinks = links.filter((link) => link.ownStationId === station.id && link.channelId === Number(channel.id));
        const monitorLinks = allMonitorLinks.filter((link) =>
          rt.store.get(link.stationId) && rt.store.get(link.stationId).monitorEnabled !== false && !rt.store.get(link.stationId).archivedAt);
        const relatedRules = allRules.filter((rule) => rule.enabled && !rule.archivedAt && rule.ownStationId === station.id
          && rule.channels.some((member) => Number(member.channelId) === Number(channel.id)));
        const needsReview = channel.missing || monitorLinks.some((link) => link.channelRevision !== channel.revision);
        return { ...channel,
          candidates: upstreams.filter((candidate) => onboardingBaseUrl(candidate.baseUrl)
            && onboardingBaseUrl(candidate.baseUrl) === onboardingBaseUrl(channel.baseUrl)).map((candidate) => candidate.id),
          monitor: { status: needsReview ? "review_required" : monitorLinks.length ? "linked" : "unlinked",
            stationIds: monitorLinks.map((link) => link.stationId), links: allMonitorLinks.map((link) => {
              const resource = rt.store.get(link.stationId);
              return { ...link, paused: resource?.monitorEnabled === false, archived: !!resource?.archivedAt, missing: !resource };
            }) },
          reconciliation: { status: bindingStatus(relatedRules, inspect), ruleIds: relatedRules.map((rule) => rule.id) },
          identifiedKey: identifiedByChannel.get(Number(channel.id)) || null,
        };
      }),
      syncedAt: catalogue?.syncedAt || null, stale: stale(), error: syncError, errorCode: syncErrorCode, tz: businessTimeZone(),
    };
  }

  function catalogueContent(value) {
    if (!value) return null;
    const { syncedAt, channels, ...content } = value;
    // 测活配置和结果时间不影响对账的来源判断。
    return JSON.stringify([content, channels.map(({ models, testModel, autoBan, statusTime, statusReason, configHash, ...channel }) => channel)]);
  }

  function buildCatalogue(station, ownSource, channels, syncedAt = now()) {
    const nextChannels = channels.map((channel) => ({
      id: Number(channel.id), name: String(channel.name || ""), type: channel.type, status: channel.status,
      models: channel.models || [], testModel: channel.testModel ?? null, autoBan: channel.autoBan ?? null,
      statusTime: channel.statusTime ?? null, statusReason: channel.status === 2 ? channel.statusReason ?? null : null,
      configHash: channel.configHash ?? null,
      baseUrl: channel.baseUrl, groups: channel.groups || [], revision: channelRevisionOf(ownSource.namespaceKey, channel), missing: false,
    }));
    const previous = catalogue?.ownStationId === station.id && catalogue?.ownSource?.namespaceKey === ownSource.namespaceKey ? catalogue.channels : [];
    const ids = new Set(nextChannels.map((channel) => channel.id));
    return { ownStationId: station.id, ownSource, sourceVersion: ownVersion(station, ownSource), syncedAt,
      totalValidated: channels.totalValidated === true, catalogueTotal: channels.catalogueTotal ?? null,
      channels: [...nextChannels, ...previous.filter((channel) => !ids.has(channel.id))
        .map((channel) => channels.totalValidated === true ? { ...channel, missing: true } : channel)] };
  }

  function publishCatalogue(station, channels, value) {
    // 只比内容，不比同步时刻，定时同步不用每次清上游身份缓存。
    const changed = catalogueContent(catalogue) !== catalogueContent(value);
    catalogue = value;
    syncError = null; syncErrorCode = null;
    if (changed) {
      rt._reconciliationResultCache?.clear();
      rt.reconciliation?.invalidateSources?.();
    }
    seedOwnChannelList(rt, station, channels);
  }

  async function readOwnCandidate(connection) {
    if (connection.type !== "newapi") throw previewFailure("OWN_STATION_TYPE_INVALID", "请使用 New API 类型设置自营站点");
    const baseUrl = onboardingBaseUrl(connection.baseUrl);
    if (!baseUrl) throw previewFailure("INVALID_BASE_URL", "请检查自营站点地址");
    if (!connection.accessToken) throw previewFailure("ACCESS_TOKEN_REQUIRED", "请填访问令牌");
    const candidate = { ...connection, baseUrl };
    const identity = await queryIdentity(candidate, { redirect: "manual" }).catch((error) => {
      const code = error.code === "UPSTREAM_IDENTITY_CHANGED" ? "OWN_USER_ID_MISMATCH"
        : ["UPSTREAM_AUTH_DENIED", "AUTHENTICATION_FAILED", "ACCESS_TOKEN_SCOPE_DENIED", "ACCESS_TOKEN_LEGACY_RETIRED"].includes(error.code)
          ? "OWN_TOKEN_REJECTED" : "OWN_IDENTITY_UNAVAILABLE";
      throw Object.assign(previewFailure(code, errorText({ code })), { scope: error.scope });
    });
    const source = ownSourceIdentity(candidate, identity);
    candidate.userId ||= source.accountId;
    const channels = await queryChannels(candidate, { fresh: true }).catch((error) => {
      const code = ["ACCESS_TOKEN_SCOPE_DENIED", "UPSTREAM_AUTH_DENIED", "AUTHENTICATION_FAILED", "ACCESS_TOKEN_LEGACY_RETIRED"].includes(error.code)
        ? "OWN_CHANNEL_READ_DENIED" : "OWN_CHANNEL_CATALOGUE_UNAVAILABLE";
      throw Object.assign(previewFailure(code, errorText({ code })), { scope: error.scope });
    });
    return { candidate, source, channels };
  }

  async function assertOwnAccount(previous, candidate, source) {
    if (!previous) return;
    const identities = previous.verifiedIdentity ? [previous.verifiedIdentity] : [];
    let pricingNamespaces = [];
    if (previous.isOwn) {
      const evidence = await repository.listOwnSourceEvidence(previous.id);
      pricingNamespaces = evidence.pricingNamespaces;
      if (catalogue?.ownStationId === previous.id && catalogue.ownSource) identities.push(catalogue.ownSource);
      for (const binding of evidence.rules) {
        const { ownSource } = normalizeRuleSourceBinding(binding);
        if (ownSource) identities.push(ownSource);
      }
      if (!identities.length && !pricingNamespaces.length) {
        const savedUserId = String(previous.userId ?? "").trim();
        if (savedUserId) identities.push({ provider: "newapi", baseUrl: previous.baseUrl, accountId: savedUserId });
        else if (previous.accessToken) {
          const identity = previous.accessToken === candidate.accessToken && onboardingBaseUrl(previous.baseUrl) === candidate.baseUrl
            ? source : await queryIdentity(previous, { redirect: "manual" }).catch(() => null);
          if (identity) identities.push(identity);
        }
        if (!identities.length && (previous.accessToken || evidence.rules.length || await repository.hasOwnHistory(previous.id))) {
          const code = "OWN_SOURCE_UNCONFIRMED";
          throw previewFailure(code, errorText({ code }));
        }
      }
    }
    const knownIds = new Set(identities.map((identity) => String(identity.accountId)));
    const mismatch = identities.some((identity) => identity.provider !== source.provider || onboardingBaseUrl(identity.baseUrl) !== source.baseUrl
      || String(identity.accountId) !== source.accountId
      || (identity.namespaceKey && identity.namespaceKey !== source.namespaceKey))
      || pricingNamespaces.some((namespace) => namespace !== source.namespaceKey);
    if (mismatch) {
      const code = "OWN_ACCOUNT_MISMATCH";
      const [expectedAccountId] = knownIds;
      throw Object.assign(previewFailure(code, errorText({ code })), knownIds.size === 1 && expectedAccountId !== source.accountId
        ? { expectedAccountId, actualAccountId: source.accountId } : {});
    }
  }

  async function testOwnStation(connection, previous) {
    const { candidate, source } = await readOwnCandidate(connection);
    await assertOwnAccount(previous, candidate, source);
    return { baseUrl: candidate.baseUrl, userId: candidate.userId };
  }

  async function saveOwnStation(connection, input, previous, options) {
    const { candidate, source, channels } = await readOwnCandidate(connection);
    await assertOwnAccount(previous, candidate, source);
    const verifiedInput = { ...input, baseUrl: candidate.baseUrl, userId: candidate.userId };
    const checkedAt = now();
    const station = await withSourceLock(null, () => stationLock([previous?.id], () => {
      let value;
      const hooks = { ...options, verifiedIdentity: source,
        within(conn, next) {
          value = buildCatalogue(next, { ...source, stationId: next.id }, channels, checkedAt);
          return repository.saveCatalogue(value, conn);
        },
        onPublished(next) { publishCatalogue(next, channels, value); },
      };
      return previous ? rt.store.updateLocked(previous.id, verifiedInput, hooks) : rt.store.add(verifiedInput, hooks);
    }));
    if (station) {
      if (rt.store.settings?.channelHealthEnabled) rt.channelHealth?.wake();
      if (rt.reconciliation?.observeSoon) void rules().then((saved) => rt.reconciliation.observeSoon(saved
        .filter((rule) => rule.ownStationId === station.id && rule.enabled && !rule.archivedAt).map((rule) => rule.id))).catch(() => {});
    }
    return station;
  }

  async function sync() {
    if (rt._channelOnboardingSync) return rt._channelOnboardingSync;
    const pending = (async () => {
      const station = own();
      if (!station) { syncError = OWN_STATION_UNSET; syncErrorCode = "OWN_STATION_UNSET"; return list(); }
      const resourceVersion = stationBusinessVersion(station), connection = structuredClone(station), startingCatalogue = catalogue;
      const isCurrent = () => stationBusinessVersion(own()) === resourceVersion && catalogue === startingCatalogue;
      try {
        const ownSource = ownSourceIdentity(connection, await queryIdentity(connection, { shareOwnSelf: true }));
        connection.userId ||= ownSource.accountId;
        const channels = await queryChannels(connection);
        await withSourceLock(null, () => stationLock([station.id], async () => {
          if (!isCurrent()) return;
          const value = buildCatalogue(station, ownSource, channels);
          await repository.saveCatalogue(value);
          publishCatalogue(station, channels, value);
        }));
        if (rt.store.settings?.channelHealthEnabled) rt.channelHealth?.wake();
      } catch (error) {
        if (isCurrent()) { syncError = failure(error, [connection]); syncErrorCode = failureCode(error, [connection], "SYNC_FAILED"); }
      }
      return list();
    })().finally(() => { rt._channelOnboardingSync = null; });
    rt._channelOnboardingSync = pending;
    return pending;
  }

  async function verify(connection, existing = null, verificationReads = null) {
    if (verificationReads) {
      const readKey = hash([onboardingConnectionPatch(connection), existing ? authVersion(existing) : null,
        existing ? stationBusinessVersion(existing) : null]);
      if (!verificationReads.has(readKey)) verificationReads.set(readKey, verify(connection, existing));
      const observation = await verificationReads.get(readKey);
      return { ...observation, existing, connection: { ...structuredClone(connection),
        ...(observation.connection.s2Tokens ? { s2Tokens: observation.connection.type === "sub2api" && observation.connection.s2Tokens.refreshToken
          ? observation.connection.s2Tokens : structuredClone(observation.connection.s2Tokens) } : {}) },
        metadata: observation.metadata && structuredClone(observation.metadata),
        identity: observation.identity && structuredClone(observation.identity) };
    }
    const version = existing ? authVersion(existing) : null;
    const resourceVersion = existing ? stationBusinessVersion(existing) : null;
    const expectedAuthVersion = existing?.authVersion || 1;
    const copy = structuredClone(connection);
    if (existing?.type === "sub2api" && existing.s2Tokens?.refreshToken) copy.s2Tokens = existing.s2Tokens;
    let metadata = null, metadataError = null, identity = null;
    if (ACCOUNT_TYPES.includes(copy.type)) {
      try { identity = await queryIdentity(copy); } catch (error) {
        metadataError = failureError(error, [connection, copy], "VERIFICATION_FAILED");
      }
      if (identity && existing?.verifiedIdentity && !sameIdentity(identity, existing.verifiedIdentity)) {
        throw Object.assign(new Error("这个上游现在读到的是另一个上游账号，请去确认"), { code: "ACCOUNT_IDENTITY_CHANGED" });
      }
      try { metadata = await queryMetadata(copy); } catch (error) {
        metadataError = failureError(error, [connection, copy], "VERIFICATION_FAILED");
      }
      if (metadata && identity && !sameIdentity(identity, accountIdentity(copy, metadata))) {
        throw Object.assign(new Error("测试读取期间上游账号变了，请去确认"), { code: "ACCOUNT_IDENTITY_CHANGED" });
      }
      if (metadata && !identity) {
        metadata = null;
        metadataError = previewFailure("IDENTITY_UNVERIFIED", "还没确认是哪个上游账号，请重新测试读取");
      }
    }
    if (!metadata) {
      const previous = structuredClone(copy);
      try {
        const observation = await queryMonitor(copy);
        if (!observation.result?.ok) throw observation.result?.error ? new Error(observation.result.error) : metadataError || new Error("读不到余额");
      } catch (error) { throw failureError(error, [connection, previous, copy], "VERIFICATION_FAILED"); }
    }
    return { connection: copy, existing, version, resourceVersion, expectedAuthVersion, metadata, metadataError, identity };
  }

  async function resolveCandidate(item, purpose) {
    if (!item || item.existing) return;
    const candidates = resources().filter((candidate) => (purpose !== "monitor" || candidate.monitorEnabled !== false)
      && onboardingBaseUrl(candidate.baseUrl) === onboardingBaseUrl(item.connection.baseUrl)
      && (item.connection.type === "newapi-key" ? candidate.type === "newapi-key"
        : ACCOUNT_TYPES.includes(candidate.type) && candidate.type.startsWith("sub2api") === item.connection.type.startsWith("sub2api")));
    const matches = [];
    let unknown = candidates.length > 0 && item.connection.type !== "newapi-key" && !item.identity;
    for (const candidate of candidates) {
      const basis = { version: authVersion(candidate), resourceVersion: stationBusinessVersion(candidate),
        expectedAuthVersion: candidate.authVersion || 1 };
      let identity = null;
      if (candidate.type === "newapi-key") {
        if (!sameCredentials(candidate, item.connection)) continue;
      } else {
        try { identity = await queryIdentity({ ...candidate }); } catch { unknown = true; continue; }
        if (!item.identity || !sameIdentity(identity, item.identity)) continue;
        if (candidate.verifiedIdentity && !sameIdentity(candidate.verifiedIdentity, identity)) {
          throw Object.assign(new Error("已保存的上游现在读到的是另一个上游账号，请去确认"), { code: "ACCOUNT_IDENTITY_CHANGED" });
        }
      }
      if (authVersion(rt.store.get(candidate.id)) !== basis.version
          || stationBusinessVersion(rt.store.get(candidate.id)) !== basis.resourceVersion) {
        throw Object.assign(new Error("已保存的上游在这期间改过，请重新预览"), { code: "AUTHORIZATION_CHANGED" });
      }
      matches.push({ candidate, candidateIdentity: identity, ...basis });
    }
    if (matches.length > 1 || !matches.length && unknown) {
      throw Object.assign(new Error("同一地址下有几个已保存的上游，分不清是哪个上游账号；请选定一个上游再测试读取"), { code: "IDENTITY_CONFLICT" });
    }
    if (matches.length) Object.assign(item, matches[0]);
  }

  async function prepareBatchSelection(selection, requested, verificationReads) {
    if (selection.linkOnly) return { main: null, additional: [], billing: null, billingError: null };
    const selected = selection.stationId ? rt.store.get(selection.stationId) : null;
    if (selection.stationId && (!selected || selected.archivedAt || selected.isOwn || !TYPES.includes(selected.type)
        || selection.monitor && selected.monitorEnabled === false)) throw previewFailure("INVALID_RESOURCE", "找不到这个上游，或它没开看余额");
    const main = await verify(selected || connectionInput(selection.newStation, { authorization: !selection.monitor }), selected, verificationReads);
    const additional = [];
    for (const id of selection.additionalMonitorStationIds.filter((id) => id !== selected?.id)) {
      const station = rt.store.get(id);
      if (!station || station.archivedAt || station.isOwn || station.monitorEnabled === false || !TYPES.includes(station.type)) throw previewFailure("INVALID_RESOURCE", "找不到要一起看余额的上游");
      const item = await verify(station, station, verificationReads);
      if (main.identity && item.identity && !sameIdentity(main.identity, item.identity)) throw previewFailure("ACCOUNT_MISMATCH", "要一起看余额的上游属于别的上游账号");
      additional.push(item);
    }
    let billing = null, billingError = null;
    if (requested) {
      const authorization = selection.reconciliationAuthorization;
      try {
        if (authorization?.stationId) {
          const station = rt.store.get(authorization.stationId);
          if (!station || station.archivedAt || station.isOwn || !ACCOUNT_TYPES.includes(station.type)) throw previewFailure("INVALID_RESOURCE", "找不到读账单用的上游");
          billing = station.id === selected?.id ? main : await verify(station, station, verificationReads);
        } else if (authorization?.newAuthorization) {
          if (main.connection.type !== "newapi-key") throw previewFailure("INVALID_SELECTION", "只有只用 Key 的上游可以另填读账单用的登录信息");
          billing = await verify(connectionInput(authorization.newAuthorization, { authorization: true }), null, verificationReads);
        } else if (ACCOUNT_TYPES.includes(main.connection.type)) billing = main;
      } catch (error) { billingError = failureError(error, [authorization?.newAuthorization, rt.store.get(authorization?.stationId)], "VERIFICATION_FAILED"); }
    }
    if (main.identity && billing?.identity && !sameIdentity(main.identity, billing.identity)) throw previewFailure("MONITOR_ACCOUNT_MISMATCH", "看余额和读账单用的登录信息不是同一个上游账号");
    await resolveCandidate(main, selection.monitor ? "monitor" : "authorization");
    if (billing && billing !== main) await resolveCandidate(billing, "authorization");
    for (const item of [main, ...additional, billing].filter(Boolean)) {
      const station = reusable(item);
      if (station && stationBusinessVersion(rt.store.get(station.id)) !== item.resourceVersion) {
        throw previewFailure("PREVIEW_BASIS_CHANGED", "测试读取期间上游改过，请重新预览");
      }
    }
    return { main, additional, billing, billingError };
  }

  const resourceVersionOf = (station) => ({ authVersion: station.authVersion || 1, resourceVersion: stationBusinessVersion(station) });
  const accountKeyOf = (identity) => identity ? hash([identity.provider, onboardingBaseUrl(identity.baseUrl), String(identity.accountId)]) : null;

  function resultGroup(group) {
    return { groupId: group.groupId, requestedGroupIds: [...group.requestedGroupIds], canonicalKey: group.reconciliation?.canonicalKey || group.canonicalKey || null,
      complete: false, monitor: { status: "pending", stationIds: [] },
      reconciliation: { status: group.reconciliationRequested ? "pending" : "not_requested" },
      channels: group.channels.map((channel) => ({ ...channel, complete: false, stationIds: [], ruleId: null, remainingActions: [] })),
      saved: { stationIds: [], authorizationStationId: null, links: [], ruleId: null, scopeVersion: null, billingEffectiveFromMs: null }, remainingActions: [] };
  }

  function finishGroup(result, actions = []) {
    result.remainingActions = [...new Set(actions)];
    result.complete = !result.remainingActions.length;
    for (const channel of result.channels) {
      channel.complete = result.complete;
      const change = result.monitorChanges?.find((item) => item.channelId === channel.channelId);
      channel.stationIds = [...(change ? ["linked", "unlinked", "not_requested"].includes(result.monitor.status)
        ? change.proposedStationIds : change.previousStationIds : result.monitor.stationIds)];
      channel.ruleId = result.saved.ruleId;
      channel.remainingActions = [...result.remainingActions];
      if (result.code) channel.code = result.code;
      if (result.reason) channel.reason = result.reason;
    }
    return result;
  }

  function publicBatchStation(station, identity, allRules) {
    if (!station) return null;
    const balance = station.balance && Object.fromEntries(["ok", "remaining", "used", "total", "currency", "account", "checkedAt", "latencyMs",
      "todayUsed", "todayRequests", "todayTokens", "error", "code"].filter((field) => field in station.balance).map((field) => {
      const value = station.balance[field];
      return [field, ["currency", "account", "checkedAt", "error"].includes(field) ? typeof value === "string" ? failure(value, [station]) : null
        : field === "code" ? typeof value === "string" ? value : null
          : field === "ok" ? value === true : typeof value === "number" && Number.isFinite(value) ? value : null];
    }));
    return { id: station.id || null, name: station.name || "上游账号", type: station.type, baseUrl: station.baseUrl,
      monitorEnabled: station.monitorEnabled !== false, archivedAt: station.archivedAt || null,
      authVersion: station.authVersion || 1, resourceVersion: station.id ? stationBusinessVersion(station) : null,
      identity: identity || null, verification: identity ? "verified" : "unverified",
      purposes: { monitor: station.monitorEnabled !== false, billingRuleIds: allRules.filter((rule) => rule.enabled && !rule.archivedAt && rule.upstreamStationId === station.id).map((rule) => rule.id) },
      balance: balance || null, quote: station.quote, lowBalanceUsd: station.lowBalanceUsd ?? null, cnyPerUsd: station.cnyPerUsd ?? null,
      includeInProfit: station.includeInProfit !== false, noRenewal: !!station.noRenewal,
      hasAccessToken: !!station.accessToken, hasApiKey: !!station.apiKey, hasPassword: !!station.password };
  }

  function groupResources(group, prepared) {
    const versions = {}, roles = [];
    const source = own();
    if (source) versions[source.id] = resourceVersionOf(source);
    for (const id of group.selectionIds) {
      const value = prepared.get(id);
      if (!value?.main) continue;
      for (const [role, item] of [["primary", value.main], ["dedicated", value.billing === value.main ? null : value.billing]]) {
        if (!item) continue;
        const station = reusable(item);
        if (station) versions[station.id] = { authVersion: item.expectedAuthVersion, resourceVersion: item.resourceVersion };
        roles.push({ selectionId: id, role, stationId: station?.id || null,
          type: station && !value.selection.updateCredentials ? station.type : item.connection.type, identity: item.identity,
          credentialUpdateRequested: !!station && value.selection.updateCredentials && !sameCredentials(station, item.connection) });
      }
      for (const item of value.additional) {
        versions[item.existing.id] = { authVersion: item.expectedAuthVersion, resourceVersion: item.resourceVersion };
        roles.push({ selectionId: id, role: "additional", stationId: item.existing.id, type: item.existing.type, identity: item.identity });
      }
    }
    return { versions, roles };
  }

  function monitorGroupProof(group, source, versions) {
    const ids = group.channels.map((channel) => channel.channelId).sort((a, b) => a - b);
    return { basis: { ownSource: source.ownSource, sourceVersion: source.sourceVersion,
      channelRevisions: Object.fromEntries(group.channels.map((channel) => [channel.channelId, channel.channelRevision])),
      resourceVersions: versions, accountIdentity: null, canonicalKey: null, tokenId: null, keyVersion: null,
      existingRuleId: null, existingScopeVersion: null, existingChannelIds: [], proposedChannelIds: ids,
      timezone: group.reconciliation?.timezone || businessTimeZone(), billingEffectiveFromMs: null,
      coverageDeclaration: group.reconciliation?.coverageDeclaration || { answer: "unknown", otherUse: null, uncoveredOwnChannelIds: [] } },
    preview: { costCoverage: group.reconciliation?.coverageDeclaration.answer === "none" ? "complete" : "unknown",
      billingEffectiveFromMs: null, firstQueryableAtMs: null, scopeChanged: false } };
  }

  async function batchProbeState(input, { register = true } = {}) {
    const source = getSourceCatalogue(), sourceStationVersion = stationBusinessVersion(own());
    if (!source.ownSource) throw previewFailure("CHANNEL_CATALOGUE_STALE", "请先刷新渠道列表，确认自营站点");
    const prepared = new Map(), verificationReads = new Map(), metadataReads = new Map(), allRules = await rules();
    const currentLinks = input.groups.some(hasRemovals) ? await repository.listLinks() : links;
    const readContext = rt.reconciliation?.createPreviewReadContext?.();
    for (const selection of input.selections) {
      try {
        const value = await prepareBatchSelection(selection, input.groups.some((group) => group.selectionId === selection.selectionId && group.reconciliation), verificationReads);
        prepared.set(selection.selectionId, { ...value, selection });
      } catch (error) {
        prepared.set(selection.selectionId, { selection, error: failureError(error,
          [selection.newStation, selection.reconciliationAuthorization?.newAuthorization, rt.store.get(selection.stationId), own()], "VERIFICATION_FAILED") });
      }
    }
    const rawGroups = [];
    for (const requested of input.groups) {
      const value = prepared.get(requested.selectionId), group = { ...requested,
        channels: requested.channels.map((channel) => ({ ...channel, selectionId: requested.selectionId })), canonicalKey: null, ownNamespaceKey: source.ownSource.namespaceKey,
        authorizationIntent: null, status: requested.reconciliation ? "unavailable" : "monitor_only" };
      let billingConnection = null;
      try {
        if (value.error) throw value.error;
        for (const channel of requested.channels) sourceChannel({ ownStationId: input.ownStationId, ...channel });
        if (stationBusinessVersion(own()) !== sourceStationVersion || sourceVersion() !== source.sourceVersion) {
          throw previewFailure("PREVIEW_BASIS_CHANGED", "测试读取期间自营站点改过，请重新预览");
        }
        if (requested.reconciliation) {
          const billing = value.billing && { ...value.billing, metadata: null };
          if (value.billing?.metadata) {
            const canonicalKey = canonicalBillingKey(billing.connection, value.billing.metadata, requested.reconciliation.tokenId);
            const existing = allRules.find((rule) => rule.enabled && !rule.archivedAt && rule.canonicalKey === canonicalKey);
            const timezone = canonicalTimeZone(ruleTimezoneFor(existing, requested.reconciliation.timezone));
            group.reconciliation = { ...requested.reconciliation, timezone };
            const readKey = hash([onboardingConnectionPatch(billing.connection), billing.expectedAuthVersion, billing.resourceVersion, timezone]);
            if (!metadataReads.has(readKey)) {
              const connection = structuredClone(billing.connection);
              if (billing.connection.type === "sub2api" && billing.connection.s2Tokens?.refreshToken) connection.s2Tokens = billing.connection.s2Tokens;
              metadataReads.set(readKey, { connection, promise: queryMetadata(connection, { timezone, capabilityStore: capabilityStore() }) });
            }
            const observation = metadataReads.get(readKey);
            billingConnection = observation.connection;
            billing.metadata = structuredClone(await observation.promise);
            if (!sameIdentity(billing.identity, accountIdentity(billing.connection, billing.metadata))) {
              throw previewFailure("ACCOUNT_IDENTITY_CHANGED", "测试读取期间上游账号变了，请去确认");
            }
            group.billingMetadata = billing.metadata;
          }
          const status = billingStatus(billing, true);
          group.status = status.status;
          if (value.billingError) Object.assign(group, { code: value.billingError.code, reason: value.billingError.message });
          else if (group.status !== "ready") Object.assign(group, { code: status.code, reason: status.reason });
          const token = billing?.metadata?.tokens?.find((item) => Number(item.id) === requested.reconciliation.tokenId);
          if (token && billing.connection.type.startsWith("sub2api") && billing.metadata.capability?.state === "unverified") {
            try {
              const observation = await queryStat(structuredClone(billing.connection), { token, metadata: billing.metadata,
                capabilityStore: capabilityStore(), ...completedBillingDayWindow(group.reconciliation.timezone, now()) });
              billing.metadata.capability = observation.capability || { state: "unverified", reason: "DEPLOYMENT_NOT_VERIFIED" };
              const status = billingStatus(billing, true);
              Object.assign(group, { status: status.status, code: status.code, reason: status.reason });
            } catch (error) {
              Object.assign(group, { code: failureCode(error, [billing.connection], "VERIFICATION_FAILED"), reason: failure(error, [billing.connection]) });
            }
          }
          if (token && billing.identity) group.intentCanonicalKey = canonicalBillingKey(billing.connection, billing.metadata, token.id);
          if (group.status === "ready" && token && billing.identity) {
            group.canonicalKey = group.intentCanonicalKey;
            const authorization = value.selection.reconciliationAuthorization;
            group.authorizationIntent = authorization?.stationId || value.selection.stationId && !authorization?.newAuthorization
              ? null : hash(onboardingConnectionPatch(billing.connection));
          } else if (group.status === "ready") {
            group.status = "unavailable"; group.code = "KEY_REQUIRED"; group.reason = "请选择 Key";
          }
          for (const item of [value.main, ...value.additional, value.billing].filter(Boolean)) {
            const station = reusable(item);
            if (station && stationBusinessVersion(rt.store.get(station.id)) !== item.resourceVersion) {
              throw previewFailure("PREVIEW_BASIS_CHANGED", "测试读取期间上游改过，请重新预览");
            }
          }
        }
      } catch (error) {
        const connections = [value.main?.connection, value.billing?.connection, billingConnection, own()];
        group.status = "unavailable"; group.code = failureCode(error, connections, "VERIFICATION_FAILED");
        group.reason = failure(error, connections);
      }
      rawGroups.push(group);
    }
    const partition = new Map();
    for (const group of rawGroups) {
      const key = group.canonicalKey && `${group.ownNamespaceKey}:${group.canonicalKey}` || `group:${group.groupId}`;
      if (!partition.has(key)) partition.set(key, []);
      partition.get(key).push(group);
    }
    const groups = [];
    for (const values of partition.values()) {
      try { groups.push(...coalesceVerifiedBatchGroups(values)); }
      catch (error) { groups.push(...values.map((group) => ({ ...group, requestedGroupIds: [group.groupId], selectionIds: [group.selectionId],
        status: "unavailable", code: "GROUP_CONFLICT", reason: failure(error) }))); }
    }
    for (const group of groups) {
      const { versions, roles } = groupResources(group, prepared);
      group.roles = roles;
      Object.assign(group, monitorGroupProof(group, source, versions));
      if (group.status === "ready" && group.reconciliation) {
        try {
          const value = prepared.get(group.selectionIds[0]), billing = value.billing;
          const financial = await rt.reconciliation.previewKeyScope({ upstreamStationId: reusable(billing)?.id || null,
            tokenId: group.reconciliation.tokenId, salesChannelIds: group.channels.map((channel) => channel.channelId),
            timezone: group.reconciliation.timezone, coverageDeclaration: group.reconciliation.coverageDeclaration,
            costCoverage: group.reconciliation.coverageDeclaration.answer === "none" ? "complete" : "unknown", ownSource: source.ownSource },
          { readContext, authorization: { station: { ...structuredClone(billing.connection), id: reusable(billing)?.id || null,
            authVersion: billing.expectedAuthVersion || 1 }, metadata: structuredClone(group.billingMetadata) } });
          group.basis = { ...financial.basis, resourceVersions: { ...financial.basis.resourceVersions, ...versions } };
          group.preview = financial.preview; group.existingRule = financial.existingRule;
        } catch (error) {
          group.status = error.code === "BILLING_CAPABILITY_UNVERIFIED" ? "unverified" : "unavailable";
          const connections = [prepared.get(group.selectionIds[0])?.billing?.connection, own()];
          group.code = failureCode(error, connections, "FINANCIAL_PREVIEW_FAILED"); group.reason = failure(error, connections);
        }
      }
      if (hasRemovals(group)) group.monitorLinks = channelLinks(currentLinks, input.ownStationId, group.channels);
      const monitorBySelection = new Map(group.selectionIds.map((id) => {
        const value = prepared.get(id);
        return [id, [...new Set([value.selection.monitor && reusable(value.main)?.id, ...(value.additional || []).map((item) => item.existing.id)].filter(Boolean))]];
      }));
      const monitorByChannel = monitorsForChannels(group, monitorBySelection);
      group.monitorChanges = monitorChanges(group, channelLinks(currentLinks, input.ownStationId, group.channels), monitorByChannel);
      if (group.channels.some((channel) => channel.removeMonitorStationIds?.some((id) => monitorByChannel.get(channel.channelId).includes(id)))) {
        group.status = "unavailable"; group.code = "GROUP_CONFLICT"; group.reason = "同一个上游不能既绑定又解除，请看一下各渠道的选择";
      }
      if (group.status === "ready" && group.reconciliation) {
        group.scopeIntent = normalizeReconciliationScopeIntent("append", group.basis.existingRuleId, {
          tokenId: group.reconciliation.tokenId, salesChannelIds: group.channels.map((channel) => channel.channelId),
          timezone: group.basis.timezone, coverageDeclaration: group.basis.coverageDeclaration,
        }, { timezone: group.basis.timezone, enabled: group.existingRule?.enabled ?? true });
      }
    }
    const retryInput = { requestId: input.requestId, source: { ownStationId: input.ownStationId, ownSource: source.ownSource, sourceVersion: source.sourceVersion },
      selections: input.selections.map((selection) => {
        const value = prepared.get(selection.selectionId), main = value.main, station = reusable(main), billing = value.billing;
        return { selectionId: selection.selectionId, stationId: station?.id || selection.stationId || null,
          type: selection.linkOnly ? null : main ? station && !selection.updateCredentials ? station.type : main.connection.type : selection.newStation?.type || rt.store.get(selection.stationId)?.type || "newapi",
          baseUrl: selection.linkOnly ? null : main?.connection.baseUrl || selection.newStation?.baseUrl || rt.store.get(selection.stationId)?.baseUrl || "",
          ...(selection.linkOnly ? { linkOnly: true } : {}),
          monitor: selection.monitor, additionalMonitorStationIds: [...selection.additionalMonitorStationIds], accountIdentity: main?.identity || null,
          authorizationStationId: reusable(billing)?.id || null, authorizationIdentity: billing?.identity || null,
          credentialUpdateRequested: selection.updateCredentials && [main, billing].filter(Boolean)
            .some((item) => reusable(item) && !sameCredentials(reusable(item), item.connection)) };
      }),
      groups: groups.map((group) => ({ groupId: group.groupId, requestedGroupIds: [...group.requestedGroupIds], selectionIds: [...group.selectionIds],
        channels: structuredClone(group.channels), reconciliationRequested: !!group.reconciliation,
        reconciliation: group.intentCanonicalKey && group.reconciliation?.tokenId ? { canonicalKey: group.intentCanonicalKey,
          tokenId: group.reconciliation.tokenId, timezone: group.basis.timezone, coverageDeclaration: group.basis.coverageDeclaration,
          previewEffectiveFromMs: group.preview.billingEffectiveFromMs } : null })) };
    const record = register ? registerBatchPreview(input, groups, retryInput) : null;
    const output = { requestId: input.requestId, previewId: record?.previewId || null, expiresAtMs: record?.expiresAtMs || null,
      source: { ownSource: source.ownSource, sourceVersion: source.sourceVersion, resourceVersion: sourceStationVersion },
      selections: input.selections.map((selection) => {
        const value = prepared.get(selection.selectionId), primary = reusable(value.main), authorization = reusable(value.billing);
        const credentialUpdates = [];
        if (primary && !sameCredentials(primary, value.main.connection)) credentialUpdates.push({ role: "primary", stationId: primary.id });
        if (authorization && !sameCredentials(authorization, value.billing.connection)
            && !credentialUpdates.some((target) => target.stationId === authorization.id)) {
          credentialUpdates.push({ role: "authorization", stationId: authorization.id });
        }
        return { selectionId: selection.selectionId, station: publicBatchStation(primary || value.main?.connection, value.main?.identity, allRules),
          monitor: { status: value.error ? "unavailable" : "verified", ...(value.error ? { code: value.error.code, reason: value.error.message } : {}) },
          authorizationStationId: authorization?.id || null, accountIdentity: value.main?.identity || null, tokens: safeTokens(value.billing?.metadata?.tokens),
          credentialUpdates, credentialUpdateRequired: credentialUpdates.length > 0 };
      }),
      groups: groups.map((group) => ({ groupId: group.groupId, requestedGroupIds: [...group.requestedGroupIds], selectionIds: [...group.selectionIds],
        requestedChannelIds: group.channels.map((channel) => channel.channelId), status: group.status,
        ...(group.reason ? { reason: group.reason } : {}), ...(group.code ? { code: group.code } : {}), basis: group.basis, preview: group.preview,
        monitorChanges: group.monitorChanges })), retryInput };
    return { input, prepared, groups, record, output };
  }

  async function probeBatch(input) {
    return (await batchProbeState(normalizeBatchInput(input))).output;
  }

  async function probeRuleEdit(id, input) {
    const existing = (await rules()).find((rule) => rule.id === id && !rule.archivedAt);
    if (!existing) throw previewFailure("RULE_NOT_FOUND", "这条绑定已解除");
    const source = getSourceCatalogue(), sourceConnection = structuredClone(own());
    const upstream = structuredClone(rt.store.get(existing.upstreamStationId));
    const versions = Object.fromEntries([sourceConnection, upstream].filter(Boolean).map((station) => [station.id, stationBusinessVersion(station)]));
    const originalRule = (rule) => hash([rule.id, rule.upstreamStationId, rule.ownStationId, rule.tokenId, rule.scopeVersion,
      rule.channels.map((channel) => channel.channelId).sort((a, b) => a - b), rule.timezone, rule.enabled,
      rule.canonicalKey, rule.ownSource, rule.sourceBinding, rule.costCoverage, rule.coverageDeclaration, rule.billingEffectiveFrom]);
    try {
      const scopeIntent = normalizeReconciliationScopeIntent("replace", id, input, existing);
      const financial = await rt.reconciliation.previewKeyScope(scopeIntent.normalizedPutIntent, { replaceRuleId: id });
      const latest = (await rules()).find((rule) => rule.id === id && !rule.archivedAt);
      if (!latest || originalRule(existing) !== originalRule(financial.existingRule) || originalRule(existing) !== originalRule(latest)
          || getSourceCatalogue().stale || sourceVersion() !== source.sourceVersion
          || Object.entries(versions).some(([stationId, version]) => stationBusinessVersion(rt.store.get(stationId)) !== version)) {
        throw previewFailure("PREVIEW_BASIS_CHANGED", "测试读取期间绑定、自营站点或登录信息改过，请重新预览");
      }
      const groupId = "rule-edit";
      const record = registerPreview([{ groupId, requestedGroupIds: [groupId], selectionIds: [], roles: [],
        channels: financial.basis.proposedChannelIds.map((channelId) => ({ channelId, channelRevision: financial.basis.channelRevisions[channelId] })),
        basis: financial.basis, preview: financial.preview, scopeIntent, digest: hash(scopeIntent) }]);
      return { previewId: record.previewId, groupId, expiresAtMs: record.expiresAtMs,
        existingRule: financial.existingRule, basis: financial.basis, preview: financial.preview };
    } catch (error) {
      throw failureError(error, [sourceConnection, upstream, own(), rt.store.get(existing.upstreamStationId)], "RULE_PREVIEW_FAILED");
    }
  }

  function currentGroupContext(group, guard, latestRule) {
    const facts = guardFacts.get(guard);
    if (facts?.monitorLinks && hash(group.monitorLinks) !== hash(facts.savedMonitorLinks || facts.monitorLinks)) {
      throw previewFailure("PREVIEW_BASIS_CHANGED", "渠道看余额绑的上游变了，请重新预览");
    }
    if (group.status === "ready" && latestRule?.enabled === false) throw previewFailure("PREVIEW_BASIS_CHANGED", "这条绑定已解除，请重新预览");
    const source = getSourceCatalogue(), ids = [...new Set([...(latestRule?.channels || []).map((channel) => Number(channel.channelId)),
      ...group.channels.map((channel) => channel.channelId)])].sort((a, b) => a - b);
    const channelRevisions = {};
    for (const id of ids) {
      const channel = source.channels.find((item) => item.id === id);
      if (!channel || channel.missing) throw previewFailure("PREVIEW_BASIS_CHANGED", "绑定的渠道在自营站点里改过，请重新预览");
      channelRevisions[id] = channel.revision;
    }
    const resourceVersions = Object.fromEntries([...new Set([...Object.keys(guard.basis.resourceVersions),
      ...Object.keys(guard.postSaveResourceVersions)])].sort().map((id) => [id, resourceVersionOf(rt.store.get(id) || {})]));
    const basis = { ...group.basis, ownSource: source.ownSource, sourceVersion: source.sourceVersion, channelRevisions, resourceVersions };
    if (group.status !== "ready" || !group.reconciliation) return { basis, preview: group.preview, postSaveResourceVersions: guard.postSaveResourceVersions };
    const policy = applyScopePolicy(latestRule, { ...latestRule, channels: ids.map((channelId) => ({ channelId })), timezone: group.basis.timezone,
      tokenId: group.basis.tokenId, canonicalKey: group.basis.canonicalKey, ownSource: source.ownSource, sourceBinding: channelRevisions,
      costCoverage: group.preview.costCoverage, coverageDeclaration: group.basis.coverageDeclaration }, now(), { append: !!latestRule });
    Object.assign(basis, { existingRuleId: latestRule?.id || null, existingScopeVersion: latestRule?.scopeVersion || null,
      existingChannelIds: (latestRule?.channels || []).map((channel) => Number(channel.channelId)).sort((a, b) => a - b),
      proposedChannelIds: ids, billingEffectiveFromMs: latestRule?.billingEffectiveFrom ?? null,
      timezone: policy.timezone, coverageDeclaration: policy.coverageDeclaration });
    // 范围有变化时确认那一刻才生效，生效时间不进预览摘要（预览和确认的时刻不同）。
    return { basis, preview: { costCoverage: policy.costCoverage, billingEffectiveFromMs: policy.scopeChanged ? null : policy.billingEffectiveFrom,
      firstQueryableAtMs: policy.scopeChanged || policy.billingEffectiveFrom == null ? null : reconciliationBillingSchedule(policy).firstQueryableAtMs,
      scopeChanged: policy.scopeChanged }, postSaveResourceVersions: guard.postSaveResourceVersions };
  }

  async function persistBatchItem(item, selection, role, guard, assertCurrent) {
    let station = reusable(item), saved = false, credentialUpdated = false;
    if (station) {
      // 这两处故意不带码：connectBatchNow 对没码的错误会再查一次预览前提，变了就按「请重新预览」处理。
      if (station.archivedAt || station.isOwn || role === "primary" && selection.monitor && station.monitorEnabled === false) throw new Error("这个上游的用途改过，请重新预览");
      const protectedAdditional = guardFacts.get(guard).roles.some((entry) => entry.role === "additional" && entry.stationId === station.id);
      const options = { verifiedIdentity: item.identity, expectedAuthVersion: item.expectedAuthVersion,
        expectedResourceVersion: item.resourceVersion, guard: assertCurrent };
      if (selection.updateCredentials && !sameCredentials(station, item.connection)) {
        if (protectedAdditional) throw previewFailure("PREVIEW_BASIS_CHANGED", "一起看余额的上游不能跟着改登录信息，请重新预览");
        if (!sameIdentity(item.candidateIdentity || item.identity, item.identity)) throw new Error("新的登录信息属于别的上游账号");
        station = await rt.store.updateLocked(station.id, onboardingConnectionPatch(item.connection), options);
        saved = true; credentialUpdated = true;
      } else if (item.identity && !sameIdentity(station.verifiedIdentity, item.identity) && !protectedAdditional) {
        station = await rt.store.updateLocked(station.id, {}, options);
        saved = true;
      }
    } else {
      const monitor = role === "primary" && selection.monitor;
      station = await rt.store.add({ ...item.connection, monitorEnabled: monitor, includeInProfit: monitor && item.connection.includeInProfit !== false, isOwn: false },
        { verifiedIdentity: item.identity, guard: assertCurrent, onboardingOrigin: { requestId: selection.requestId,
          selectionId: selection.selectionId, accountKey: accountKeyOf(item.identity), type: item.connection.type, purpose: monitor ? "monitor" : "billing" } });
      saved = true;
    }
    return { station, saved, credentialUpdated, item, role, selectionId: selection.selectionId };
  }

  async function connectBatchNow(rawInput) {
    const input = normalizeBatchInput(rawInput), financialRequested = input.groups.some((group) => group.reconciliation);
    const sourceConnection = structuredClone(own());
    expirePreviews();
    const original = input.previewId && previews.get(input.previewId);
    if (original && !original.retryInput) throw previewFailure("PREVIEW_REQUIRED", "改绑定的预览不能用来绑定新渠道，请重新预览");
    const destructive = input.groups.some(hasRemovals);
    if ((financialRequested || destructive) && !original && !input.previewId) throw previewFailure("PREVIEW_REQUIRED", "算利润或解除绑定要先预览，请预览后再确认");
    const state = await batchProbeState(input, { register: !original && !financialRequested && !destructive });
    const record = original || state.record;
    if (!record) {
      const recovered = await recoverBatch(state.output.retryInput);
      if (recovered.complete) return recovered;
      for (const result of recovered.groups) if (!result.complete) {
        result.code = "PREVIEW_REQUIRED";
        finishGroup(result, [...result.remainingActions, "repreview"]);
      }
      return recovered;
    }
    const retryInput = structuredClone(record.retryInput), recovered = await recoverBatch(retryInput);
    const results = [], savedSelections = new Map(), newAccounts = new Map(), configuredRuleIds = [];
    const saveItem = async (item, selection, role, guard, assertCurrent) => {
      const key = !reusable(item) && item.identity ? hash([accountKeyOf(item.identity), role === "primary" && selection.monitor,
        item.connection.type, onboardingConnectionPatch(item.connection)]) : null;
      if (key && newAccounts.has(key)) return { ...newAccounts.get(key), item, role, selectionId: selection.selectionId };
      const saved = await persistBatchItem(item, selection, role, guard, assertCurrent);
      if (key) newAccounts.set(key, saved);
      return saved;
    };
    const noteSave = (saved) => {
      if (!saved.saved) return;
      for (const proof of record.groups) {
        const facts = guardFacts.get(proof.guard);
        for (const target of facts.roles.filter((entry) => ["primary", "dedicated"].includes(entry.role)
          && (entry.selectionId === saved.selectionId && entry.role === saved.role || entry.stationId === saved.station.id))) {
          if (!facts.roles.some((entry) => entry.role === "additional" && entry.stationId === saved.station.id)) {
            recordBatchSave(proof.guard, target.selectionId, target.role, saved.item, saved.station, saved.credentialUpdated);
          }
        }
      }
    };
    for (const group of state.groups) {
      const originalGroup = record.groups.find((entry) => entry.requestedGroupIds.includes(group.groupId)), result = resultGroup({ ...group, reconciliationRequested: !!group.reconciliation });
      result.monitorChanges = group.monitorChanges;
      const values = group.selectionIds.map((id) => state.prepared.get(id)), updatesRequested = values.some((value) => value.selection.updateCredentials
        && [value.main, value.billing].filter(Boolean).some((item) => reusable(item) && !sameCredentials(reusable(item), item.connection)));
      const recoveredGroup = recovered.groups.find((entry) => entry.requestedGroupIds.includes(group.groupId));
      if (recoveredGroup?.code === "CREDENTIAL_UPDATE_UNCONFIRMED" && originalGroup) {
        const facts = guardFacts.get(originalGroup.guard), targets = facts.roles.filter((role) => role.credentialUpdateRequested);
        if (targets.length && targets.every((target) => [...facts.saved.entries()].some(([id, saved]) => saved.credentialUpdated
            && (id === target.stationId || saved.selectionId === target.selectionId && saved.role === target.role)
            && hash(saved.version) === hash(resourceVersionOf(rt.store.get(id) || {}))))) {
          delete recoveredGroup.code; delete recoveredGroup.reason;
          finishGroup(recoveredGroup, recoveredGroup.remainingActions.filter((action) => action !== "repreview"));
        }
      }
      const linkFacts = originalGroup && guardFacts.get(originalGroup.guard);
      if (recoveredGroup?.complete && !updatesRequested && originalGroup && originalGroup.digest === batchGroupDigest(input, originalGroup)
          && (!hasRemovals(group) || linkFacts.savedMonitorLinks && hash(group.monitorLinks) === hash(linkFacts.savedMonitorLinks)
            && sourceVersion() === linkFacts.basis.sourceVersion)) {
        results.push(recoveredGroup); continue;
      }
      if (recoveredGroup && originalGroup?.digest === batchGroupDigest(input, originalGroup)) {
        result.saved = structuredClone(recoveredGroup.saved);
        result.monitor = structuredClone(recoveredGroup.monitor);
        result.reconciliation = structuredClone(recoveredGroup.reconciliation);
      }
      const actions = [];
      let authorization = null, latestRule = null, guard = originalGroup?.guard;
      try {
        if (hasRemovals(group) && recoveredGroup?.code === "PREVIEW_BASIS_CHANGED") {
          throw previewFailure("PREVIEW_BASIS_CHANGED", "自营站点变了，请重新预览");
        }
        if (!originalGroup || originalGroup.digest !== batchGroupDigest(input, originalGroup)
            || hash([...originalGroup.requestedGroupIds].sort()) !== hash([...group.requestedGroupIds].sort())) {
          throw previewFailure("PREVIEW_BASIS_CHANGED", "这次选的和预览时不一样，请重新预览");
        }
        if (values.some((value) => value.error) || group.code === "GROUP_CONFLICT") {
          throw previewFailure(group.code || values.find((value) => value.error).error.code, group.reason || "测试读取没成功");
        }
        const ids = [...new Set([...Object.keys(guard.basis.resourceVersions), ...Object.keys(guard.postSaveResourceVersions)])];
        await withSourceLock(null, () => stationLock(ids, async () => {
          const currentRules = await rules();
          latestRule = group.reconciliation && group.basis.canonicalKey
            ? currentRules.find((rule) => rule.id === group.basis.existingRuleId)
              || currentRules.find((rule) => rule.enabled && !rule.archivedAt && rule.canonicalKey === group.basis.canonicalKey) || null
            : null;
          const assertCurrent = () => assertPreviewGuard(guard, currentGroupContext(group, guard, latestRule));
          assertCurrent();
          if (values.some((value) => !value.selection.updateCredentials && [value.main, value.billing].filter(Boolean)
              .some((item) => reusable(item) && !sameCredentials(reusable(item), item.connection)))) {
            throw previewFailure("AUTHORIZATION_UPDATE_REQUIRED", "已有这个上游账号，这次填的登录信息和保存的不一样，请确认要不要更新登录信息");
          }
          const newlyCreatedIds = [];
          for (const value of values) {
            const selection = { ...value.selection, requestId: input.requestId };
            let saved = savedSelections.get(selection.selectionId);
            if (!saved) {
              const primary = value.main ? await saveItem(value.main, selection, "primary", guard, assertCurrent) : null;
              if (primary) noteSave(primary);
              saved = { primary, billing: value.billing === value.main ? primary : null };
              savedSelections.set(selection.selectionId, saved);
              if (primary && !ids.includes(primary.station.id)) newlyCreatedIds.push(primary.station.id);
            }
            if (selection.monitor && !result.saved.stationIds.includes(saved.primary.station.id)) result.saved.stationIds.push(saved.primary.station.id);
            if (group.reconciliation && value.billing && !saved.billing) {
              const billing = await saveItem(value.billing, selection, "dedicated", guard, assertCurrent);
              noteSave(billing); saved.billing = billing;
              if (!ids.includes(billing.station.id)) newlyCreatedIds.push(billing.station.id);
            }
            if (group.reconciliation && saved.billing && !authorization) authorization = saved.billing.station;
            for (const extra of value.additional) if (!result.saved.stationIds.includes(extra.existing.id)) result.saved.stationIds.push(extra.existing.id);
            if (authorization) result.saved.authorizationStationId = authorization.id;
            assertCurrent();
          }
          const monitorIds = [...result.saved.stationIds], monitorBySelection = new Map(values.map((value) => {
            const saved = savedSelections.get(value.selection.selectionId);
            return [value.selection.selectionId, [...new Set([value.selection.monitor && saved.primary.station.id,
              ...value.additional.map((item) => item.existing.id)].filter(Boolean))]];
          }));
          const monitorByChannel = monitorsForChannels(group, monitorBySelection);
          const linksToSave = group.channels.flatMap((channel) => monitorByChannel.get(channel.channelId).map((stationId) => ({ ownStationId: input.ownStationId,
            channelId: channel.channelId, stationId, channelRevision: channel.channelRevision, confirmedAt: now() })));
          const removals = group.channels.flatMap((channel) => (channel.removeMonitorStationIds || []).map((stationId) => ({ ownStationId: input.ownStationId,
            channelId: channel.channelId, stationId })));
          // Newly published IDs not held by the outer lock are locked before the link transaction.
          await stationLock(newlyCreatedIds, async () => {
            assertCurrent();
            const facts = guardFacts.get(guard), expectedLinks = facts.monitorLinks && (facts.savedMonitorLinks || facts.monitorLinks);
            const confirmed = await repository.saveLinks(linksToSave, { guard: assertCurrent, removals, expectedLinks,
              expectedSource: removals.length ? { ownStationId: input.ownStationId, sourceVersion: guard.basis.sourceVersion,
                namespaceKey: guard.basis.ownSource.namespaceKey, channels: group.channels } : null });
            const replaced = new Set(confirmed.map((link) => JSON.stringify([link.ownStationId, link.channelId, link.stationId])));
            for (const link of removals) replaced.add(JSON.stringify([link.ownStationId, link.channelId, link.stationId]));
            const before = expectedLinks || channelLinks(links, input.ownStationId, group.channels);
            const proposed = channelLinks([...before.filter((link) => !replaced.has(JSON.stringify([link.ownStationId, link.channelId, link.stationId]))), ...confirmed], input.ownStationId, group.channels);
            links = expectedLinks ? [...links.filter((link) => link.ownStationId !== input.ownStationId || !group.channels.some((channel) => channel.channelId === link.channelId)), ...proposed]
              : [...links.filter((link) => !replaced.has(JSON.stringify([link.ownStationId, link.channelId, link.stationId]))), ...confirmed];
            if (facts.monitorLinks) {
              facts.savedMonitorLinks = proposed;
              group.monitorLinks = facts.savedMonitorLinks;
            }
            result.saved.links = confirmed;
            result.monitorChanges = monitorChanges(group, facts.monitorLinks || before, monitorByChannel);
            const proposedIds = [...new Set(proposed.map((link) => link.stationId))];
            result.monitor = { status: removals.length ? proposedIds.length ? "linked" : "unlinked" : monitorIds.length ? "linked" : "not_requested",
              stationIds: removals.length ? proposedIds : monitorIds };
          });
        }));
        for (const id of result.saved.stationIds) Promise.resolve(refresh(rt, rt.store.get(id))).catch(() => {});
        if (group.reconciliation) {
          if (group.code === "KEY_REQUIRED" || !group.reconciliation.tokenId) actions.push("select_key");
          else if (group.status !== "ready" || !authorization) {
            result.reconciliation = { status: ["unverified", "unsupported", "unavailable"].includes(group.status) ? group.status : "unavailable",
              reason: group.reason, ...(group.code ? { code: group.code } : {}) };
            actions.push(["GROUP_CONFLICT", "RULE_DISABLED", "PREVIEW_BASIS_CHANGED"].includes(group.code) ? "repreview" : "verify_capability");
          } else {
            // The financial service owns its source → Store → Repository locks.
            assertPreviewGuard(guard, currentGroupContext(group, guard, latestRule));
            const confirmation = { ownSource: guard.basis.ownSource, sourceBinding: guard.basis.channelRevisions,
              coverageDeclaration: guard.basis.coverageDeclaration, costCoverage: guard.preview.costCoverage,
              timezone: guard.basis.timezone, previewEffectiveFromMs: guard.preview.billingEffectiveFromMs };
            const rule = group.basis.existingRuleId
              ? await rt.reconciliation.appendChannels(group.basis.existingRuleId, group.channels.map((channel) => channel.channelId), confirmation, { previewGuard: guard })
              : await rt.reconciliation.createRule({ upstreamStationId: authorization.id, tokenId: group.reconciliation.tokenId,
                salesChannelIds: group.channels.map((channel) => channel.channelId), ...confirmation }, { previewGuard: guard });
            result.saved.ruleId = rule.id; result.saved.scopeVersion = rule.scopeVersion; result.saved.billingEffectiveFromMs = rule.billingEffectiveFrom;
            result.saved.authorizationStationId = rule.upstreamStationId;
            result.reconciliation = { status: "configured", ruleId: rule.id, scopeVersion: rule.scopeVersion, billingEffectiveFromMs: rule.billingEffectiveFrom };
            configuredRuleIds.push(rule.id);
          }
        }
      } catch (error) {
        // 没做成都再对一次预览（读上游失败现在也带码，见 lib/providers.js）：预览后改过的，按「内容有变化」说；
        // 本来就要重新预览的报错不再对，留住它更具体的那句
        if (guard && !["PREVIEW_REQUIRED", "PREVIEW_BASIS_CHANGED", "EFFECTIVE_PREVIEW_CHANGED", "GROUP_CONFLICT"].includes(error.code)) {
          try { assertPreviewGuard(guard, currentGroupContext(group, guard, latestRule)); }
          catch (changed) { error = changed; }
        }
        const connections = [sourceConnection, own(), ...values.flatMap((value) => [value.main?.connection, value.billing?.connection])];
        result.code = failureCode(error, connections, "ONBOARDING_FAILED");
        result.reason = failure(error, connections);
        actions.push(error.code === "AUTHORIZATION_UPDATE_REQUIRED" ? "verify_identity"
          : ["PREVIEW_REQUIRED", "PREVIEW_BASIS_CHANGED", "EFFECTIVE_PREVIEW_CHANGED", "GROUP_CONFLICT"].includes(error.code) ? "repreview"
            : updatesRequested ? "repreview"
          : result.monitor.status === "linked" || result.monitor.status === "unlinked" || result.monitor.status === "not_requested" ? "retry_rule"
            : hasRemovals(group) || result.saved.stationIds.length ? "retry_links" : "supply_credentials");
        if (result.monitor.status === "pending") result.monitor.status = "unavailable";
        if (group.reconciliation && result.reconciliation.status !== "configured") {
          result.reconciliation = { ...result.reconciliation, status: result.reconciliation.status === "pending" ? "unavailable" : result.reconciliation.status,
            reason: result.reason, code: result.code };
        }
      }
      results.push(finishGroup(result, actions));
    }
    // 新接入的关联在后台一起观测今天一次，不必等下一轮轮询。
    rt.reconciliation?.observeSoon?.(configuredRuleIds);
    return { requestId: input.requestId, complete: results.every((result) => result.complete), groups: results, retryInput };
  }

  function connectBatch(input) {
    const pending = (rt._channelOnboardingConnect || Promise.resolve()).then(() => connectBatchNow(input));
    rt._channelOnboardingConnect = pending.catch(() => {});
    return pending;
  }

  async function recoverBatch(rawIntent) {
    const intent = normalizeBatchRecoveryIntent(rawIntent);
    const persistedLinks = await repository.listLinks(), allRules = await (rt.reconciliation?.listRules?.({ includeArchived: true }) || []);
    const stations = rt.store.list({ includeArchived: true, includeUnmonitored: true }), verified = new Map();
    const currentSource = getSourceCatalogue();
    let sourceMatches = !currentSource.stale && currentSource.ownSource?.namespaceKey === intent.source.ownSource.namespaceKey
      && own()?.id === intent.source.ownStationId;
    try {
      const identity = ownSourceIdentity(own(), await queryIdentity(structuredClone(own())));
      sourceMatches &&= identity.namespaceKey === intent.source.ownSource.namespaceKey;
    } catch { sourceMatches = false; }
    async function verifySaved(station) {
      if (!verified.has(station.id)) verified.set(station.id, (async () => {
        const version = stationBusinessVersion(station), copy = { ...station };
        try {
          const identity = ACCOUNT_TYPES.includes(copy.type) ? await queryIdentity(copy) : null;
          if (station.verifiedIdentity && identity && !sameIdentity(station.verifiedIdentity, identity)) return null;
          if (copy.type === "newapi-key" && !(await queryMonitor(copy)).result?.ok) return null;
          if (stationBusinessVersion(rt.store.get(station.id)) !== version) return null;
          return { station, identity, connection: copy, resourceVersion: version };
        } catch { return null; }
      })());
      return verified.get(station.id);
    }
    const recovered = new Map();
    for (const selection of intent.selections) {
      if (selection.linkOnly) { recovered.set(selection.selectionId, { primary: null, additional: [], billing: null }); continue; }
      const selectedChannels = intent.groups.flatMap((group) => group.channels.filter((channel) => selectionForChannel(group, channel) === selection.selectionId));
      async function locate(purpose, expectedIdentity, explicitId, primary = false) {
        const candidates = stations.filter((station) => !station.archivedAt && !station.isOwn
          && (purpose !== "monitor" || station.monitorEnabled !== false)
          && (primary ? (station.type === selection.type || selection.credentialUpdateRequested && explicitId
            && station.type.startsWith("sub2api") && selection.type.startsWith("sub2api"))
            && onboardingBaseUrl(station.baseUrl) === selection.baseUrl : ACCOUNT_TYPES.includes(station.type))
          && (!explicitId || station.id === explicitId));
        const matches = [];
        for (const station of candidates) {
          const item = await verifySaved(station);
          if (!item || expectedIdentity && !sameIdentity(item.identity, expectedIdentity)) continue;
          const marker = station.onboardingOrigin;
          const origin = marker?.requestId === intent.requestId && marker.selectionId === selection.selectionId
            && marker.type === station.type && marker.purpose === purpose && marker.accountKey === accountKeyOf(item.identity);
          const related = selectedChannels.length > 0 && selectedChannels.every((channel) => persistedLinks.some((link) => link.ownStationId === intent.source.ownStationId
            && link.channelId === channel.channelId && link.channelRevision === channel.channelRevision && link.stationId === station.id));
          if (station.type === "newapi-key" && !explicitId && !origin) continue;
          if (!explicitId && !origin && !related && primary && !expectedIdentity) continue;
          matches.push({ ...item, origin, related });
        }
        const original = matches.filter((item) => item.origin);
        const related = matches.filter((item) => item.related);
        const chosen = original.length ? original : related.length ? related : matches.filter((item) => explicitId || expectedIdentity || !primary);
        if (chosen.length > 1) throw previewFailure("IDENTITY_CONFLICT", "已保存的上游里有几个对得上，请选定一个再测试读取");
        return chosen[0] || null;
      }
      try {
        const primary = await locate(selection.monitor ? "monitor" : "billing", selection.accountIdentity, selection.stationId, true);
        if (primary && ACCOUNT_TYPES.includes(primary.station.type) && !selection.accountIdentity) {
          recovered.set(selection.selectionId, { error: previewFailure("LEGACY_IDENTITY_UNVERIFIED", "还没确认这把 Key 属于哪个上游账号，请测试读取") });
          continue;
        }
        const additional = [];
        for (const id of selection.additionalMonitorStationIds) {
          const station = rt.store.get(id), item = station && await verifySaved(station);
          if (!item || station.archivedAt || station.isOwn || station.monitorEnabled === false
              || selection.accountIdentity && item.identity && !sameIdentity(item.identity, selection.accountIdentity)) {
            throw previewFailure("IDENTITY_UNVERIFIED", "一起看余额的上游还没确认是哪个上游账号，请测试读取");
          }
          additional.push(item);
        }
        let billing = null;
        if (selection.authorizationIdentity) {
          billing = primary && sameIdentity(primary.identity, selection.authorizationIdentity)
            && (!selection.authorizationStationId || selection.authorizationStationId === primary.station.id) ? primary
            : await locate("billing", selection.authorizationIdentity, selection.authorizationStationId);
        }
        recovered.set(selection.selectionId, { primary, additional, billing });
      } catch (error) { recovered.set(selection.selectionId, { error }); }
    }
    const results = [];
    for (const group of intent.groups) {
      const result = resultGroup(group), actions = [], selected = group.selectionIds.map((id) => [intent.selections.find((item) => item.selectionId === id), recovered.get(id)]);
      const monitorIds = [], billing = [], monitorBySelection = new Map();
      for (const [selection, value] of selected) {
        if (value?.error) { result.code = value.error.code || "IDENTITY_UNVERIFIED"; result.reason = failure(value.error); actions.push("verify_identity"); continue; }
        if (!value?.primary && !selection.linkOnly) { actions.push(selection.type === "newapi-key" ? "verify_identity" : "supply_credentials"); continue; }
        const selectedIds = [...new Set([selection.monitor && value.primary.station.id, ...value.additional.map((item) => item.station.id)].filter(Boolean))];
        monitorBySelection.set(selection.selectionId, selectedIds); monitorIds.push(...selectedIds);
        if (value.billing) billing.push(value.billing);
      }
      const ids = [...new Set(monitorIds)];
      const mapped = group.channels.every((channel) => selectionForChannel(group, channel));
      if (!mapped) {
        result.code = "PREVIEW_BASIS_CHANGED"; result.reason = "上次提交没记下每个渠道选的上游，请重新预览"; actions.push("repreview");
      }
      const monitorByChannel = monitorsForChannels(group, monitorBySelection);
      result.saved.stationIds = ids;
      const expectedMonitor = selected.some(([selection]) => selection.monitor || selection.additionalMonitorStationIds.length);
      const sourceValid = sourceMatches && group.channels.every((member) => currentSource.channels.some((channel) => channel.id === member.channelId
        && !channel.missing && channel.revision === member.channelRevision));
      if (!sourceValid) { result.code = "PREVIEW_BASIS_CHANGED"; actions.push("repreview"); }
      const related = persistedLinks.filter((link) => link.ownStationId === intent.source.ownStationId && monitorByChannel.get(link.channelId)?.includes(link.stationId)
        && group.channels.some((channel) => channel.channelId === link.channelId && channel.channelRevision === link.channelRevision));
      result.saved.links = related;
      const linked = mapped && !actions.includes("verify_identity") && !actions.includes("supply_credentials") && group.channels.every((channel) =>
        monitorByChannel.get(channel.channelId).every((id) => related.some((link) => link.channelId === channel.channelId && link.stationId === id)));
      result.monitor = { status: !expectedMonitor ? "not_requested" : linked && ids.length ? "linked" : "pending", stationIds: ids };
      if (expectedMonitor && !linked && ids.length) actions.push("retry_links");
      const before = channelLinks(persistedLinks, intent.source.ownStationId, group.channels);
      result.monitorChanges = monitorChanges(group, before, monitorByChannel);
      if (hasRemovals(group)) {
        const pending = before.some((link) => group.channels.some((channel) => channel.channelId === link.channelId && channel.removeMonitorStationIds?.includes(link.stationId)));
        if (pending) actions.push("retry_links");
        if (!pending && linked && sourceValid) {
          const actualIds = [...new Set(before.map((link) => link.stationId))];
          result.monitor = { status: actualIds.length ? "linked" : "unlinked", stationIds: actualIds };
        } else result.monitor.status = "pending";
      }
      if (billing.length) result.saved.authorizationStationId = billing[0].station.id;
      if (group.reconciliationRequested) {
        if (!group.reconciliation) actions.push("select_key");
        else if (!billing.length) actions.push("supply_credentials");
        else {
          const bill = group.reconciliation;
          try {
            const owner = billing[0], metadata = await queryMetadata(structuredClone(owner.connection));
            if (!sameIdentity(owner.identity, accountIdentity(owner.connection, metadata)) || !metadata.tokens.some((token) => Number(token.id) === bill.tokenId)
                || canonicalBillingKey(owner.station, metadata, bill.tokenId) !== bill.canonicalKey) throw previewFailure("IDENTITY_UNVERIFIED", "还没确认这把 Key 属于哪个上游账号");
            const matches = allRules.filter((rule) => !rule.archivedAt && rule.enabled && rule.canonicalKey === bill.canonicalKey
              && rule.ownStationId === intent.source.ownStationId && rule.ownSource?.namespaceKey === intent.source.ownSource.namespaceKey
               && rule.tokenId === bill.tokenId && rule.timezone === bill.timezone && inspectSource(rule).status === "confirmed"
              && hash(rule.coverageDeclaration) === hash(bill.coverageDeclaration)
              && group.channels.every((channel) => rule.channels.some((member) => Number(member.channelId) === channel.channelId)
                && rule.sourceBinding?.[channel.channelId] === channel.channelRevision));
            if (matches.length === 1 && sourceValid) {
              const rule = matches[0], actual = rt.store.get(rule.upstreamStationId), actualIdentity = actual && await verifySaved(actual);
              if (!actualIdentity || !sameIdentity(actualIdentity.identity, owner.identity)) throw previewFailure("IDENTITY_UNVERIFIED", "绑定用的上游还没确认是哪个上游账号");
              result.saved.ruleId = rule.id; result.saved.scopeVersion = rule.scopeVersion;
              result.saved.billingEffectiveFromMs = rule.billingEffectiveFrom;
              result.reconciliation = { status: "configured", ruleId: rule.id, scopeVersion: rule.scopeVersion, billingEffectiveFromMs: rule.billingEffectiveFrom };
              result.saved.authorizationStationId = actual.id;
            } else actions.push("retry_rule");
          } catch { actions.push("verify_capability"); result.reconciliation.status = "unavailable"; }
        }
      }
      if (selected.some(([selection]) => selection.credentialUpdateRequested)) {
        result.code = "CREDENTIAL_UPDATE_UNCONFIRMED";
        result.reason = "已保存；登录信息有没有更新好还没确认，请重新预览";
        actions.push("repreview");
      }
      results.push(finishGroup(result, actions));
    }
    // 远程检查可能要几秒。检查完再按刚读出的已保存绑定给出恢复结果，这期间本地对渠道和上游的写入先等着
    const checked = [...recovered.values()].flatMap((value) => [value.primary, ...(value.additional || []), value.billing]).filter(Boolean);
    return withSourceLock(null, () => stationLock(checked.map((item) => item.station.id), async () => {
      const [persistedSource, latestRules] = await Promise.all([repository.getCatalogue(), rt.reconciliation?.listRules?.({ includeArchived: true }) || []]);
      const latestLinks = await repository.listLinks();
      const latestSource = getSourceCatalogue();
      for (const [index, group] of intent.groups.entries()) {
        const result = results[index], current = channelLinks(latestLinks, intent.source.ownStationId, group.channels);
        const sourceChanged = latestSource.stale || latestSource.sourceVersion !== currentSource.sourceVersion
          || latestSource.ownSource?.namespaceKey !== currentSource.ownSource?.namespaceKey
          || persistedSource?.ownStationId !== currentSource.ownSource?.stationId
          || persistedSource?.sourceVersion !== currentSource.sourceVersion
          || persistedSource?.ownSource?.namespaceKey !== currentSource.ownSource?.namespaceKey
          || group.channels.some((member) => !persistedSource?.channels.some((channel) => channel.id === member.channelId
            && !channel.missing && channel.revision === member.channelRevision));
        const resourceChanged = group.selectionIds.some((id) => {
          const value = recovered.get(id);
          return [value?.primary, ...(value?.additional || []), value?.billing].filter(Boolean).some((item) =>
            stationBusinessVersion(rt.store.get(item.station.id)) !== item.resourceVersion);
        });
        const ruleChanged = result.saved.ruleId && hash(allRules.find((rule) => rule.id === result.saved.ruleId) || null)
          !== hash(latestRules.find((rule) => rule.id === result.saved.ruleId) || null);
        if (!sourceChanged && !resourceChanged && !ruleChanged && hash(current) === hash(channelLinks(persistedLinks, intent.source.ownStationId, group.channels))) continue;
        const monitorBySelection = new Map(group.selectionIds.map((id) => {
          const selection = intent.selections.find((item) => item.selectionId === id), value = recovered.get(id);
          return [id, [selection.monitor && value?.primary?.station.id, ...(value?.additional || []).map((item) => item.station.id)].filter(Boolean)];
        }));
        const monitorByChannel = monitorsForChannels(group, monitorBySelection);
        result.code = "PREVIEW_BASIS_CHANGED"; result.reason = "接着上次做的时候，自营站点、上游或绑定变了，请重新预览";
        result.saved.links = current.filter((link) => monitorByChannel.get(link.channelId).includes(link.stationId));
        result.monitor = { status: "pending", stationIds: [...new Set(current.map((link) => link.stationId))] };
        result.monitorChanges = monitorChanges(group, current, monitorByChannel);
        if (group.reconciliationRequested) result.reconciliation = { ...result.reconciliation, status: "pending", reason: result.reason };
        finishGroup(result, [...result.remainingActions, "repreview"]);
      }
      return { requestId: intent.requestId, complete: results.every((result) => result.complete), groups: results, retryInput: intent };
    }));
  }

  // 读账单的状态：status 给流程用，code 给界面归类（lib/error-copy.js），reason 是原文。
  // capability.reason 是机器码、message 是后端说法，都不上界面；读不全账单时按 §5.2「还没确认能读到这个上游的完整账单」说。
  function billingStatus(item, requested) {
    if (!requested) return { status: "not_requested" };
    if (!item) return { status: "unavailable", code: "BILLING_AUTHORIZATION_REQUIRED", reason: "要读账单，还需要这个上游账号的访问令牌" };
    if (!item.metadata) return { status: "unavailable", code: failureCode(item.metadataError, [item.connection], "VERIFICATION_FAILED"),
      reason: failure(item.metadataError, [item.connection]) };
    const capability = item.metadata.capability?.state || "unverified";
    if (capability === "supported") return { status: "ready", code: null, reason: null };
    return { status: capability, code: "BILLING_CAPABILITY_UNVERIFIED", reason: reconciliationIssue("UPSTREAM_CAPABILITY_UNVERIFIED").title };
  }

  function singleBatchInput(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw previewFailure("INVALID_REQUEST", "页面已过期，请刷新后重新打开");
    const previous = input.previewId && previews.get(input.previewId);
    const requestId = input.requestId || previous?.retryInput?.requestId || randomUUID();
    const authorization = input.reconciliation;
    const selection = { selectionId: "primary", monitor: true, stationId: input.stationId, newStation: input.newStation,
      additionalMonitorStationIds: input.additionalMonitorStationIds || [], updateCredentials: input.updateCredentials === true };
    if (authorization?.upstreamStationId || authorization?.newAuthorization) selection.reconciliationAuthorization = {
      stationId: authorization.upstreamStationId, newAuthorization: authorization.newAuthorization };
    return { requestId, ownStationId: input.ownStationId, selections: [selection],
      groups: [{ groupId: input.groupId || "single", selectionId: "primary",
        channels: [{ channelId: Number(input.channelId), channelRevision: input.channelRevision }],
        reconciliation: authorization ? { tokenId: authorization.tokenId == null ? undefined : Number(authorization.tokenId),
          timezone: authorization.timezone, coverageDeclaration: authorization.coverageDeclaration
            || { answer: authorization.costCoverage === "complete" ? "none" : "unknown", otherUse: null, uncoveredOwnChannelIds: [] } } : null }],
      ...(input.previewId ? { previewId: input.previewId } : {}) };
  }

  async function probe(input) {
    const result = await probeBatch(singleBatchInput(input)), selection = result.selections[0], group = result.groups[0];
    if (selection.monitor.status === "unavailable") throw previewFailure(selection.monitor.code || group.code || "ONBOARDING_FAILED", selection.monitor.reason);
    if (["CHANNEL_CATALOGUE_STALE", "CHANNEL_SOURCE_CHANGED", "PREVIEW_BASIS_CHANGED"].includes(group.code)) {
      throw previewFailure(group.code, group.reason);
    }
    return { requestId: result.requestId, previewId: result.previewId, groupId: group.groupId, expiresAtMs: result.expiresAtMs,
      station: selection.station, monitor: selection.monitor,
      reconciliation: { status: input.reconciliation ? group.code === "KEY_REQUIRED" ? "ready" : group.status : "not_requested",
        reason: group.reason || null, code: group.code || null, tokens: selection.tokens, upstreamStationId: selection.authorizationStationId,
        existingRuleId: group.basis.existingRuleId, existingChannelIds: group.basis.existingChannelIds },
      preview: { ...group.preview, timezone: group.basis.timezone }, channelRevision: input.channelRevision,
      credentialUpdates: selection.credentialUpdates, credentialUpdateRequired: selection.credentialUpdateRequired, batchRetryInput: result.retryInput };
  }

  async function connect(input) {
    if (input?.reconciliation && !input.previewId) throw previewFailure("PREVIEW_REQUIRED", "算利润要先预览，请预览后再确认");
    const result = await connectBatch(singleBatchInput(input)), group = result.groups[0];
    if (!group.saved.stationIds.length && group.monitor.status === "unavailable" && group.reason
        && !["PREVIEW_REQUIRED", "PREVIEW_BASIS_CHANGED", "EFFECTIVE_PREVIEW_CHANGED"].includes(group.code)) {
      throw previewFailure(group.code || "ONBOARDING_FAILED", group.reason);
    }
    const retryInput = { requestId: result.requestId, ownStationId: input.ownStationId, channelId: Number(input.channelId),
      channelRevision: input.channelRevision, stationId: group.saved.stationIds[0] || input.stationId,
      additionalMonitorStationIds: input.additionalMonitorStationIds || [] };
    if (input.reconciliation) retryInput.reconciliation = { upstreamStationId: group.saved.authorizationStationId || input.reconciliation.upstreamStationId,
      tokenId: input.reconciliation.tokenId, timezone: input.reconciliation.timezone || null,
      costCoverage: input.reconciliation.costCoverage || "unknown", coverageDeclaration: input.reconciliation.coverageDeclaration,
      previewEffectiveFromMs: result.retryInput.groups[0].reconciliation?.previewEffectiveFromMs ?? null };
    return { complete: group.complete, monitor: group.monitor, reconciliation: group.reconciliation,
      saved: { ...group.saved, link: group.saved.links }, retryInput, batchRetryInput: result.retryInput,
      ...(group.code ? { code: group.code } : {}) };
  }

  // 当前有效的监控关联：本站还是目录里的本站、渠道还在且没改过、监控站点仍开着监控且没归档。
  // 逐条判断：渠道列表只要有一条关联待复核就把整个渠道标为待复核，这里只去掉那一条，其余仍算有效。
  // 核算页按它把没开监控的站点上的核算关联归到对应的监控账号。
  function getMonitorLinks() {
    if (!catalogue || catalogue.ownStationId !== own()?.id) return [];
    const channels = new Map(catalogue.channels.map((channel) => [Number(channel.id), channel]));
    return links.filter((link) => {
      const channel = catalogue.ownStationId === link.ownStationId ? channels.get(Number(link.channelId)) : null, station = rt.store.get(link.stationId);
      return channel && !channel.missing && link.channelRevision === channel.revision && station && station.monitorEnabled !== false && !station.archivedAt;
    }).map((link) => ({ ...link }));
  }

  return { list, listAccounts, sync, testOwnStation, saveOwnStation, probe, connect, inspectSource, getRuleSource: inspectSource, getSourceCatalogue, withSourceLock,
    getPreviewGuard, assertPreviewGuard, probeBatch, connectBatch, recoverBatch, probeRuleEdit,
    probeAccountAuthorization, updateAccountAuthorization, recoverAccountAuthorization, confirmResourceIdentity, getMonitorLinks,
    async reloadLinks() { return withSourceLock(null, async () => { links = await repository.listLinks(); }); },
    async load() { [catalogue, links] = await Promise.all([repository.getCatalogue(), repository.listLinks()]); return this; } };
}

export async function startChannelOnboarding(rt, dependencies = {}) {
  if (rt.channelOnboarding) return rt.channelOnboarding;
  if (!rt._channelOnboardingStart) rt._channelOnboardingStart = (async () => {
    const module = await createChannelOnboardingModule(rt, dependencies).load();
    rt.channelOnboarding = module;
    rt.onboardingSource = module;
    if (!rt._channelOnboardingTimer) {
      rt._channelOnboardingTimer = setInterval(() => module.sync().catch(() => {}), CATALOGUE_SYNC_INTERVAL_MS);
      rt._channelOnboardingTimer.unref?.();
    }
    module.sync().catch(() => {});
    return module;
  })().catch((error) => { rt._channelOnboardingStart = null; throw error; });
  return rt._channelOnboardingStart;
}
