// 对账深模块：把窗口、上游取数、本站收费、快照和告警收敛在一个 Interface 后。
import { ACCOUNTING_POLICY, currentAccountingRules, relatedAccountingRules, accountingBasis, matchesAccountingBasis, calculationFromAmounts, CALCULATION_BLOCKERS, rotationBlocksWindow, accountingWindow, keyIssueBlocksWindow, sub2KeyDayAttributions, sub2DayUnattributed, RELEASED_ROTATION_ISSUE, releasedRotationSince } from "../lib/reconciliation-accounting.js";
import { OWN_LOG_SLOT_MS, hasCurrentAdminClassification, resoldAdminKeyBasis } from "../lib/own-log-bucket.js";
import { OWN_LOAD } from "../lib/own-load.js";
import { createAutoVerifier } from "./upstream-auto-verify.js";
import { createHash } from "node:crypto";
import { isAccessTokenError } from "../lib/access-token-scopes.js";
import { stationDisplayName } from "../lib/overview-actions.js";
import {
  queryReconciliationMetadata,
  queryNewApiStatus,
  queryKeyReconciliationStat,
  queryOwnChannelRevenue,
  queryOwnLogSource,
  queryOwnLogSourceTotal,
  queryOwnUserChannelStat,
  OWN_CHANNEL_TEST_TOKEN_NAMES,
  queryOwnChannels,
  queryOwnLatestLog,
  queryOwnConsumeLog,
  queryAccountIdentity,
  unixSecondWindow,
} from "../lib/providers.js";
import {
  RECONCILIATION_BILLING_SOURCE,
  RECONCILIATION_CALCULATION_VERSION,
  RECONCILIATION_SETTLE_DELAY_MS,
  reconciliationIssueLabel,
  reconciliationIssue,
  fillIssueCopy,
  COVERAGE_QUESTION,
  COVERAGE_REQUIRED,
  INCOMPLETE_DAY_TEXT,
  RECONCILIATION_ISSUE_PRIORITY,
  isLiveReconciliationPreset,
  sameReconciliationWindow,
} from "../lib/reconciliation-contract.js";
import { OWN_STATION_UNSET, UPSTREAM_GONE } from "../lib/format.js";
import { CONSUME_LOG_LOOKBACK_MS, applyConsumeLogReading, consumeLogOffOverlap, consumeLogStillOff } from "../lib/consume-log.js";
import { errorText, ownStationErrorCode } from "../lib/error-copy.js";
import { ReconciliationRepository, copySegment, reconciliationOwnerRuleState, reconciliationOwnerScope, normalizeConfirmedHistoryOptions, regroupInTransaction, detachRuleChannels, serializeReconciliationWrite } from "./reconciliation-repository.js";
import { workflowAction } from "../lib/workflow-actions.js";
import { markOptionUnreadableSeen, notifyOptionUnreadable, notifyReconciliationHealth, optionAlertKey } from "./reconciliation-notify.js";
import { ERROR_SPEC, OwnLogStore } from "./own-log-store.js";
import { modelsModuleEnabled } from "../lib/features.js";
import { ERROR_KIND, INGEST, cachedRetrySettings, createOwnLogIngest } from "./own-log-ingest.js";
import { createUpstreamPricing } from "./upstream-pricing.js";
import { expectedCostForDay } from "../lib/expected-cost-day.js";
import { lastSaleAtOf, noteTodayIncome } from "../lib/sale-tracker.js";
import { buildProfitDetail, buildProfitPage, dayLabelsOf, fixedCostOfRange } from "../lib/profit-page.js";
import { reconciliationScopeFingerprint, reconciliationSnapshotRecordIdentity, reconciliationRuleEvidence } from "../lib/reconciliation-snapshot.js";
import { connectionDiagnostic, upstreamErrorDetail } from "../lib/connection-test.js";
import { applyScopePolicy, billingProviderOf, canonicalBillingKey, completedBillingDayWindow, scopePolicyIssues, reconciliationBillingSchedule, isCompletedBillingWindow,
  isScopedBillingPolicy, reconciliationAccountingStart, startOfBillingDay, scopeRecalculatedInWindow } from "../lib/reconciliation-scope-policy.js";
import { ledgerDecimal, ledgerEntryForSettlement, ledgerPurchaseEvidence, ledgerReference, ledgerSettlement } from "../lib/reconciliation-ledger.js";
import { applyPurchaseQuote } from "../lib/procurement.js";
import { splitWindowByDays, stitchChannelRevenue } from "../lib/reconciliation-stitch.js";
import { SETTLE_LOOKBACK_MAX_PER_ROUND, SETTLE_LOOKBACK_MS, SETTLE_MAX_AUTO_ATTEMPTS, RESETTLE_KEPT_REASONS, RESETTLE_MAX_AGE_MS, RESETTLE_REASON_SELECTED_HISTORY, afterArchive, isSettleableWindow, resettleShrunkInfo, sameShrunkAfter, isSettledAt, reasonKindOf, settleRetryDelayMs, settlementOutcome, settlementPrecheck, settlementRecheck } from "../lib/reconciliation-settlement.js";
import { isActiveOwnStation, stationBusinessVersion } from "../db/store.js";
import { selectOwnStation } from "./stations.js";
import { observedKeyName, needsKeyIdBilling } from "../lib/reconciliation-keys.js";
import { createUpstreamKeyLogReader } from "./upstream-key-log.js";
import { onboardingBaseUrl, normalizeCoverageDeclaration, ACCOUNT_TYPE_VALUES } from "../lib/channel-onboarding.js";
import { deriveKnownChannelCoverage, summarizeReconciliationWindowGroups, reconciliationResultActions, reconciliationDisplayStatus,
  reconciliationDisplayCurrency, fixedOffProfitStations, countsInSummary } from "../lib/reconciliation-view.js";
import { amortizeFixedCost, costInMainUnit, summarizeProfit, costBasisOf, isConfiguredRate, purchasesOf, rateSnapshotOf, ratesFor } from "../lib/profit.js";
import { billDayOf, businessTimeZone, canonicalTimeZone, checkTimeZone, dayBoundsInTz, dayKeyInTz, dayStartInTz, isDayStartInTz, sameTimeZone, shiftDayLabel, shiftedDayStartInTz } from "../lib/business-time.js";
import { ownCache, readOwnAdminDirectory, resoldAdminKeysOf, selectCostUpstreams, sharedOwnChannelList } from "./own-helpers.js";
import { createBillingCapabilityStorage } from "../lib/billing-capability-storage.js";
import { keyAgentConfigOf } from "./key-agent.js";
import { createChannelProfitModule } from "./channel-profit.js";
import { identifyChannelsCached, keyAgentReachability } from "./key-agent-identify.js";
import { verifyChannelKeyScope } from "./key-binding.js";
import { assertChannelKeyScope, channelKeyRef, planChannelKeyBindings } from "../lib/channel-key-binding.js";
import { hasSupportedKeyGroup } from "../lib/channel-binding.js";
import { keyAgentExceptionIssueOf } from "./key-agent-resegment.js";

export { reconciliationScopeFingerprint } from "../lib/reconciliation-snapshot.js";

const DAY_MS = 86400000;
// 回看几天：昨天往前到结束满 7 天为止（lib/reconciliation-settlement.js 的 SETTLE_LOOKBACK_MS）
const SETTLE_LOOKBACK_DAYS = Math.round(SETTLE_LOOKBACK_MS / DAY_MS);
const MAX_CONCURRENT_RULES = 6;
// 回看时碰到这一类才不再给同一上游取别的日子（方案 6.4：限流 429、5xx、超时、连不上）：读账单时上游报的原始码，
// 限流和 5xx 是 UPSTREAM_REQUEST_FAILED，连不上、超时是 NETWORK_UNREACHABLE，这是上游这一刻整体读不到的信号。
// 原始码在出错的地方（读账单）记进上游一侧的问题 issue.cause，到判断这一层也看得到（C2a 里只剩被统一收成的 UPSTREAM_DATA_UNAVAILABLE，
// 「这条规则没配出完整分段」之类和限流无关的也会被算进去）；别的原因（WAITING_FOR_BILL 这天的账单还没读全、要人处理、
// 改绑定之前还没固定、没有分段……）只挡这一天，不连累同一上游别的绑定（审核 C2a 低-4）
const UPSTREAM_LOOKBACK_SKIP_CAUSES = new Set(["UPSTREAM_REQUEST_FAILED", "NETWORK_UNREACHABLE"]);
const upstreamUnavailable = (result) => (result?.health?.issues || []).some((issue) => issue?.side === "upstream" && UPSTREAM_LOOKBACK_SKIP_CAUSES.has(issue?.cause));

// 本地重判后原因没变（还是同一个要人处理的原因、同一代配置、同一个变成需处理的时刻）：状态行不用写
function recheckUnchanged(state, next) {
  if (!state || next?.op !== "manual" || state.manualReason == null || next.reason !== state.manualReason) return false;
  return (next.sourceVersion ?? null) === (state.sourceVersion ?? null) && (Number(next.attempts) || 0) === (Number(state.attempts) || 0)
    && (next.manualSince ?? null) === (state.manualSince ?? null) && JSON.stringify(next.detail ?? null) === JSON.stringify(state.detail ?? null);
}

// 绑定按哪个时区算一天：新建时用传入的，没传用业务时区（BUSINESS_TIME_ZONE，缺省上海）；建好以后不能改——
// 没传沿用原值，传了别的时区报 TIMEZONE_IMMUTABLE（别名算同一个，存的还是原来的写法）。不合法的报 TIMEZONE_INVALID。
// 建、改、追加渠道、预览、渠道绑定都经这里定时区，不各自缺省成上海。
export function ruleTimezoneFor(existing, requested) {
  if (!existing?.timezone) return checkTimeZone(requested, businessTimeZone());
  if (requested == null || requested === "") return existing.timezone;
  if (!sameTimeZone(checkTimeZone(requested), existing.timezone)) {
    throw codedError("TIMEZONE_IMMUTABLE", "绑定建好以后，按哪个时区算一天不能改；要换的话，解除绑定后重新绑定");
  }
  return existing.timezone;
}

// timezone 是要改的那条绑定现在的时区（新建时不传）
export function normalizeReconciliationScopeIntent(kind, targetRuleId, input, { timezone, enabled } = {}) {
  if (!input?.coverageDeclaration) throw codedError("INVALID_REQUEST", COVERAGE_REQUIRED);
  let coverageDeclaration;
  try { coverageDeclaration = normalizeCoverageDeclaration(input.coverageDeclaration); }
  catch { throw codedError("INVALID_REQUEST", COVERAGE_REQUIRED); }
  let zone;
  try { zone = ruleTimezoneFor(timezone ? { timezone } : null, input?.timezone); }
  catch (error) { throw error.code === "TIMEZONE_IMMUTABLE" ? error : codedError("INVALID_REQUEST", "时区不对"); }
  const semantic = { tokenId: finite(input?.tokenId),
    salesChannelIds: [...new Set((Array.isArray(input?.salesChannelIds) ? input.salesChannelIds : []).map(Number)
      .filter((id) => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b),
    timezone: zone, enabled: input?.enabled == null ? enabled ?? true : input.enabled !== false,
    coverageDeclaration };
  if (!Number.isSafeInteger(semantic.tokenId) || semantic.tokenId <= 0 || !semantic.salesChannelIds.length
    || input.salesChannelIds.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)
    || input.enabled != null && typeof input.enabled !== "boolean" || kind === "replace" && !input.upstreamStationId) {
    throw codedError("INVALID_REQUEST", "要改的绑定内容不对");
  }
  return { kind, targetRuleId: targetRuleId || null, existingEnabled: targetRuleId ? enabled ?? true : null,
    ...(kind === "replace" ? { normalizedPutIntent: { upstreamStationId: String(input?.upstreamStationId || ""), ...semantic } }
      : { normalizedAppendIntent: semantic }) };
}

export async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}
const TODAY_TTL_MS = 60000;
const QUERY_TTL_MS = 60000;
// 减压 PR（用户 10-26 定插到最前面；总指挥 10-26 定：只做「没人看就放慢」，按渠道判安静不做，P1a 的探测和它的测试不动）：
// 没人看「今天」页面多久算没人看、这时「今天」多久才真的刷新一次；空闲后有人回来，立刻补一轮，不等满这个间隔。
const OWN_VIEWER_IDLE_MS = 10 * 60000;
const OWN_VIEWER_IDLE_RECHECK_MS = 5 * 60000;
const MAX_RESULT_CACHE_ENTRIES = 200;
// 账号级上游用量：已结束窗口不会再变，缓存久一些；页面最多等这么久，取不到先返回「读取中」。
const STALE_SCOPE = Symbol("STALE_SCOPE");
const MAX_SCOPE_ATTEMPTS = 3;
// 轮询里没变的东西多久才重写一次：渠道状态的观测时刻、「今天」观测快照（计划 P1a）
const UNCHANGED_REWRITE_MS = 10 * 60000;
// 判断自营站点有没有新的消费（计划 P1a，审核第二轮）：查的起点不每轮挪，落后「最新一条 − 120 秒」超过 10 分钟才挪一次，
// 这样每次数条数的范围最多约 14 分钟（往前 720 秒再加一轮间隔）；晚写进去、时刻不早于起点的日志都数得到。还没读到过日志的从第一次查的时候往前 2 小时起
const OWN_LOG_LOOKBACK_SEC = 120;
const OWN_LOG_ANCHOR_LAG_SEC = 10 * 60;
const OWN_LOG_FIRST_LOOKBACK_SEC = 2 * 3600;
// 上游的分组和 Key 目录、账号身份和 /api/status 多久重读一次（计划 P1b，用户 10-25 选的 B）。
// 轮询按这个读；出了异常的上游下一轮马上全部重读（staleMetadata）；页面「刷新」照旧强制重读
const CATALOGUE_TTL_MS = 5 * 60000;
const IDENTITY_TTL_MS = 30 * 60000;
// 每日利润页只读缓存：轮询写的「今天」结果超过「两个轮询间隔 + 2 分钟」就不用了，页面给「还在读取」，等下一轮；
const TODAY_RESULT_GRACE_MS = 2 * 60000;
// 浏览器和服务器的钟差、自选范围「到现在」的终点比服务器的现在早一点：这么多以内都当「到现在」（今天照样算）
const CLOCK_SKEW_MS = 5 * 60000;
// 后台读上游用量统计（轮询读今天、结账、回补过去的天）最多等多久：大渠道一天的用量上游可能要一两分钟才统计完；用户在页面前等着的读取（计算明细现读、换 Key 往前找 D）仍是 25 秒
const BACKGROUND_STAT_TIMEOUT_MS = 120000;
const LIVE_END_SLACK_MS = 2 * 60000;
// 目录 / 身份读失败的上游，轮询重读的退避：第 n 次失败后等 min(60 秒 × 2^(n-1), 10 分钟) 才再读，读成功清零
const METADATA_BACKOFF_BASE_MS = 60000;
const METADATA_BACKOFF_MAX_MS = 10 * 60000;

function finite(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function commonBillingTimezone(window, sides) {
  const timezone = canonicalTimeZone(window.timezone);
  // 没有任何账单需要取（窗口整段在核算起点之前），也就没有待证明的日界线。
  const verified = sides.every((side) => side?.billingTimezone?.state === "verified"
    && side.billingTimezone.timezone === timezone && sameReconciliationWindow(side.window, side.requestedWindow || window, { timezone: false }));
  return { state: verified ? "verified" : "unverified", timezone,
    ...(verified ? {} : { reason: "BILLING_TIMEZONE_UNVERIFIED" }) };
}

// since（开始算以来）不在这里解析：模块入口（queryRules / profitPage）把它换成从最早开始算那天 0 点到现在的一段 custom（noCap：不受 31 天上限）
export const RECONCILIATION_PRESETS = Object.freeze(["today", "yesterday", "7d", "30d", "month", "custom", "since"]);

export function resolveReconciliationWindow(input = {}, now = Date.now()) {
  const timezone = checkTimeZone(input.timezone);
  const preset = RECONCILIATION_PRESETS.includes(input.preset) ? input.preset : "yesterday";
  if (preset === "since") throw codedError("TIME_RANGE_INVALID", "时间范围不对");
  let startMs;
  let endMs;
  // 所有窗口都是规则时区下的半开区间 [startMs, endMs)，结束点不晚于当前时刻。两侧都按秒级日志统计取数，
  // 把窗口延伸到未来取不到更多账单，只会把未来时刻写进快照和界面；晚落库的日志由下一轮刷新补齐。
  if (preset === "custom") {
    startMs = finite(input.startMs);
    endMs = finite(input.endMs);
    if (startMs == null || endMs == null || startMs >= endMs) throw codedError("TIME_RANGE_INVALID", "时间范围不对");
    if (endMs > now) throw codedError("TIME_RANGE_FUTURE", "不能选以后的时间");
    if (!input.noCap && endMs - startMs > 31 * DAY_MS) throw codedError("TIME_RANGE_TOO_LONG", "一次最多查 31 天");
  } else {
    const dayStart = shiftedDayStartInTz(now, 0, timezone);
    if (preset === "yesterday") {
      startMs = shiftedDayStartInTz(now, -1, timezone);
      endMs = dayStart;
    } else if (preset === "7d" || preset === "30d") {
      startMs = shiftedDayStartInTz(now, preset === "7d" ? -6 : -29, timezone);
      endMs = now;
    } else if (preset === "month") {
      // 本月从当地 1 日零点起；夏令时切换的月份可能比 31 天多一小时，所以 31 天上限只管自定义。
      startMs = dayStartInTz(`${dayKeyInTz(now, timezone).slice(0, 8)}01`, timezone);
      endMs = now;
    } else {
      startMs = dayStart;
      endMs = now;
    }
  }
  return { preset, timezone, startMs: Math.floor(startMs), endMs: Math.floor(endMs) };
}

// 业务日期先定标签，再取各规则同名日期的账单。跨时区的昨日未结束时保留待核。
function profitRuleWindow(window, timezone, now, wholeDays = false) {
  const first = dayKeyInTz(window.startMs, window.timezone);
  const last = dayKeyInTz(Math.max(window.startMs, window.endMs - 1), window.timezone);
  const startMs = dayStartInTz(first, timezone);
  const endOfLast = dayStartInTz(shiftDayLabel(last, 1), timezone);
  return { ...window, timezone, startMs, endMs: wholeDays || window.preset === "yesterday" ? endOfLast : Math.max(startMs, Math.min(now, endOfLast)) };
}

function publicStation(station) {
  return station ? { id: station.id, name: station.name, type: station.type, monitorEnabled: station.monitorEnabled !== false,
    cnyPerUsd: station.cnyPerUsd ?? null, costBasis: costBasisOf(station) } : null;
}

function publicMetadata(metadata) {
  return {
    quotaPerUnit: metadata.quotaPerUnit,
    version: metadata.version,
    groups: metadata.groups,
    platform: metadata.platform,
    readAt: metadata.readAt ?? null,
    capability: metadata.capability,
    billingTimezone: metadata.billingTimezone,
    tokens: metadata.tokens.map((token) => ({
      id: token.id,
      name: token.name,
      status: token.status,
      group: token.group,
      crossGroupRetry: token.crossGroupRetry,
      currentRatio: metadata.platform === "sub2api" ? metadata.keyGroupRatios?.[token.group] ?? null : metadata.groups?.[token.group]?.ratio ?? null,
    })),
  };
}

// extra：随这条问题带出去的事实（页面写文案要用），比如 K2b 的 sinceMs（从哪一刻起算不出，文案里的 {time}）
function health(code, detail = "", extra = {}) {
  return { code, label: reconciliationIssueLabel(code), detail, stale: code === "STALE", ...extra };
}

// 报错原文和 health.detail 用 §5 的问题文案（lib/reconciliation-contract.js），不另写一套；界面按 code 取标题和说明。
function issueText(code, params = {}) {
  const issue = reconciliationIssue(code);
  return fillIssueCopy(issue.kind === "action" ? issue.title : issue.hint, "", params) || reconciliationIssueLabel(code);
}

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function ruleNotFound() {
  return codedError("RULE_NOT_FOUND", "这条绑定已解除");
}

function staleScope() {
  return codedError("STALE_SCOPE", "这条已经变了，刷新后再看");
}

// 绑定时 Key 不能用的几种情况：报错和这条绑定的问题说明共用 lib/error-copy.js 里的那一句。
const KEY_DISABLED_TEXT = errorText({ code: "KEY_DISABLED" });
const KEY_NAME_AMBIGUOUS_TEXT = errorText({ code: "TOKEN_NAME_AMBIGUOUS" });
const KEY_GROUP_TEXT = errorText({ code: "KEY_GROUP_UNSUPPORTED" });

// 渠道同时绑了两把 Key：说出渠道名（取不到名字时说渠道编号），冲突明细留在 error.conflicts。
function channelConflict(conflicts, channels = []) {
  const names = [...new Set(conflicts.map((item) => channels.find((channel) => Number(channel.id) === Number(item.channelId))?.name
    || `渠道 #${item.channelId}`))];
  return codedError("CHANNEL_CONFLICT", issueText("DUPLICATE_CHANNEL_ASSIGNMENT", { channel: names.join("」「") }), { conflicts });
}

// 对账接口的报错：表里的码按 { error: 原文, code } 和对应状态返回，界面按 code 归类（lib/error-copy.js）。
// 表外的（没有 code，或数据库、网络这类底层错误码）返回 null，交给 withAuth 记日志、按 500 返回。
const ERROR_STATUS = Object.freeze(Object.fromEntries([
  [400, ["INVALID_REQUEST", "TIMEZONE_INVALID", "TIMEZONE_IMMUTABLE", "TIME_RANGE_INVALID", "TIME_RANGE_FUTURE", "TIME_RANGE_TOO_LONG", "OWN_STATION_UNSET", "KEY_REQUIRED",
    "CHANNEL_REQUIRED", "TRANSITION_TIME_OUT_OF_RANGE", "KEY_DISABLED", "KEY_GROUP_UNSUPPORTED", "KEY_INVALID_OR_DENIED", "TOKEN_NAME_AMBIGUOUS", "RULE_IDENTITY_IMMUTABLE", "RESOURCE_CHANGED",
    "KEY_AGENT_NOT_CONFIGURED", "KEY_AGENT_URL_NOT_HTTPS", "KEY_AGENT_URL_INVALID"]],
  [403, ["KEY_AGENT_UNAUTHORIZED", "KEY_REVEAL_DENIED"]],
  [404, ["RULE_NOT_FOUND", "UPSTREAM_NOT_FOUND"]],
  [409, ["PREVIEW_BASIS_CHANGED", "PREVIEW_REQUIRED", "EFFECTIVE_PREVIEW_CHANGED", "CHANNEL_CONFLICT", "CANONICAL_KEY_CONFLICT", "SOURCE_BINDING_UNCONFIRMED", "CHANNEL_KEY_MISMATCH",
    "LEGACY_IDENTITY_UNVERIFIED", "BILLING_CAPABILITY_UNVERIFIED", "COST_OWNER_UNVERIFIED", "RULE_OWN_STATION_CONFLICT", "RULE_DISABLED", "STALE_SCOPE",
    "AUTHORIZATION_CHANGED", "CHANNEL_SOURCE_CHANGED", "COST_COVERAGE_UNKNOWN"]],
  [503, ["HISTORY_UNAVAILABLE", "KEY_METADATA_UNAVAILABLE", "KEY_PROBE_UNAVAILABLE", "PERSISTENCE_FAILED", "OWN_BILLING_UNAVAILABLE",
    "KEY_AGENT_UNAVAILABLE", "KEY_AGENT_RESPONSE_INVALID"]],
].flatMap(([status, codes]) => codes.map((code) => [code, status]))));
export function reconciliationErrorResponse(error) {
  const status = ERROR_STATUS[error?.code];
  if (!status) return null;
  return { status, body: { error: error.message, code: error.code, ...(status === 503 ? { retryable: true } : {}),
    ...(error.nextPreview ? { nextPreview: error.nextPreview } : {}) } };
}

// 站点编辑会原地改写 station 对象：缓存带上凭据指纹，换了地址、令牌或用户后不再复用旧凭据读到的数据。
function credentialFingerprint(station) {
  const passwordMode = station.type === "sub2api-password" || station.authMode === "password";
  const fields = [String(station.baseUrl || ""), passwordMode ? "" : String(station.accessToken || ""), String(station.userId || "")];
  fields.push(stationBusinessVersion(station));
  if (station.type?.startsWith("sub2api")) fields.push(station.type, station.authMode || "", station.authVersion ?? null,
    passwordMode ? "" : String(station.apiKey || ""),
    passwordMode ? String(station.email || "") : "", passwordMode ? String(station.password || "") : "");
  return createHash("sha256")
    .update(JSON.stringify(fields))
    .digest("hex");
}

function sourceCredentialFingerprint(upstream, own) {
  const stationSource = (station) => station ? [station.id, station.type, !!station.isOwn, credentialFingerprint(station)] : null;
  return createHash("sha256")
    .update(JSON.stringify([stationSource(upstream), stationSource(own), own?.resoldAdminKeysChangedAtMs ?? null]))
    .digest("hex");
}

function sourceScopeFingerprint(ruleScopeFingerprint, sourceCredential) {
  // 保留旧快照作为证据；站点地址、PAT 或身份变化后不能拿旧账单兜底新来源。
  return createHash("sha256").update(`${ruleScopeFingerprint}:${sourceCredential}`).digest("hex").slice(0, 24);
}

function ownSourceFor(station, identity) {
  const baseUrl = onboardingBaseUrl(identity.baseUrl);
  return { stationId: station.id, provider: "newapi", baseUrl, accountId: String(identity.accountId),
    namespaceKey: createHash("sha256").update(JSON.stringify(["newapi", baseUrl, String(identity.accountId)])).digest("hex") };
}

// 本轮还不能核算、也不代表任何异常的结果：不写快照、不告警、不缓存，下一轮刷新再取。
function pendingResult(rule, window, detail, { currentSegment = null, transitionSegments = [], issues = [], code = "PENDING" } = {}) {
  return {
    rule,
    window,
    requestedWindow: window,
    lastSuccessfulWindow: null,
    currentSegment,
    segments: [],
    transitionSegments,
    upstream: null,
    downstream: null,
    calculation: { differenceUsd: null, profitUsd: null, riskDifferenceUsd: null, marginRate: null },
    health: { ...health(code, detail), issues },
    generatedAt: new Date().toISOString(),
  };
}

function unattributedSub2Result(rule, window) {
  const code = "SUB2_KEY_DAY_UNATTRIBUTED", detail = issueText(code);
  return pendingResult(rule, window, detail, { code, issues: [{ code, detail, scope: "rule" }] });
}

// 轮换按实际切换时刻划分。普通停止沿用停止当日仍计整天的口径。
export { accountingWindow };

const hasRotation = (rule) => rule.rotationStartMs != null || rule.rotationEndMs != null;

// New API 的事件时间戳按秒记。左端由提供方上取整，轮换的右端也使用同一个秒边界。
function rotationReadWindow(rule, window) {
  return window.endMs === rule.rotationEndMs && window.endMs % 1000
    ? { ...window, endMs: Math.ceil(window.endMs / 1000) * 1000 } : window;
}

// 已解除的绑定只有锚定过、按整体取数的才补结（解除前这把 Key 只有它在用）；旧版（legacy）规则和没锚定的不回看
const archivedSettleable = (rule) => !!rule.archivedAt && !!rule.canonicalKey && isScopedBillingPolicy(rule.billingPolicy);

function channelState(status) {
  if (Number(status) === 1) return "enabled";
  if (Number(status) === 2) return "manual_disabled";
  if (Number(status) === 3) return "auto_disabled";
  return "unknown";
}

// 多天窗口按天跳过关着的日子以后，同一个真分段被切成几块（id「段号~序号」）：取完数合回一项——金额、额度相加，窗口取首尾，问题合并；
// 快照按真分段写、页面的「倍率变化」表也只有真分段（审核 R2 第二轮 中-2）。没切过的原样返回
function foldSplitSegments(pieces, costBasis) {
  const groups = new Map();
  for (const piece of pieces) { const base = String(piece.id).split("~")[0]; if (!groups.has(base)) groups.set(base, []); groups.get(base).push(piece); }
  if ([...groups.values()].every((list) => list.length === 1)) return pieces;
  const sumOrNull = (list, pick) => (list.some((item) => pick(item) == null) ? null : list.reduce((total, item) => total + pick(item), 0));
  const sumKnown = (list, pick) => (list.every((item) => pick(item) == null) ? null : list.reduce((total, item) => total + (pick(item) ?? 0), 0));
  const span = (first, last, window) => ({ ...first, startMs: first?.startMs ?? window.startMs, endMs: last?.endMs ?? window.endMs });
  const foldSide = (list, name) => {
    const sides = list.map((item) => item[name]), first = sides[0], last = sides.at(-1);
    const complete = sides.every((side) => side.state === "complete");
    return { ...first,
      state: complete ? "complete" : sides.some((side) => side.knownAmountUsd != null) ? "partial" : sides.some((side) => side.state === "pending") ? "pending" : "unavailable",
      quotaUnits: sumOrNull(sides, (side) => side.quotaUnits), amountUsd: complete ? sumOrNull(sides, (side) => side.amountUsd) : null, knownAmountUsd: sumKnown(sides, (side) => side.knownAmountUsd),
      successfulCount: sides.reduce((total, side) => total + (side.successfulCount ?? 0), 0), expectedCount: sides.reduce((total, side) => total + (side.expectedCount ?? 0), 0),
      observedAt: Math.max(...sides.map((side) => Number(side.observedAt) || 0)),
      dataThroughMs: last.dataThroughMs ?? last.window?.endMs,
      window: span(first.window, last.window, list[0].window), requestedWindow: span(first.requestedWindow, last.requestedWindow, list[0].window) };
  };
  return [...groups.entries()].map(([base, list]) => {
    if (list.length === 1) return list[0];
    const first = list[0], last = list.at(-1);
    const upstream = foldSide(list, "upstream"), downstream = foldSide(list, "downstream");
    const channelIds = [...new Set(list.flatMap((item) => (item.downstream.channels || []).map((channel) => channel.channelId)))];
    downstream.channels = channelIds.map((channelId) => {
      const rows = list.map((item) => (item.downstream.channels || []).find((channel) => channel.channelId === channelId)).filter(Boolean);
      const complete = rows.length === list.length && rows.every((row) => row.billingState === "complete");
      return { ...rows[0], billingState: complete ? "complete" : rows.some((row) => row.knownAmountUsd != null || row.amountUsd != null) ? "partial" : rows[0].billingState,
        quotaUnits: sumOrNull(rows, (row) => row.quotaUnits), amountUsd: complete ? sumOrNull(rows, (row) => row.amountUsd) : null, knownAmountUsd: sumKnown(rows, (row) => row.knownAmountUsd ?? row.amountUsd) };
    });
    downstream.adminUsageQuotaUnits = list.reduce((total, item) => total + (item.downstream.adminUsageQuotaUnits ?? 0), 0);
    downstream.adminUsageAmountUsd = list.some((item) => item.downstream.adminUsageAmountUsd == null) ? null : list.reduce((total, item) => total + item.downstream.adminUsageAmountUsd, 0);
    downstream.adminUsageDays = list.reduce((acc, item) => ({ deducted: acc.deducted + (item.downstream.adminUsageDays?.deducted ?? 1), undeducted: acc.undeducted + (item.downstream.adminUsageDays?.undeducted ?? 0) }), { deducted: 0, undeducted: 0 });
    const issues = [...new Map(list.flatMap((item) => item.health?.issues || []).map((issue) => [`${issue.code}|${issue.channelId ?? ""}`, issue])).values()];
    const upstreamUsd = upstream.state === "complete" ? upstream.amountUsd : null, downstreamUsd = downstream.state === "complete" ? downstream.amountUsd : null;
    return { ...first, id: base, window: { ...first.window, startMs: first.window.startMs, endMs: last.window.endMs }, upstream, downstream,
      calculation: calculationFromAmounts(costBasis === "fixed" ? 0 : upstreamUsd, downstreamUsd, issues), health: healthWithIssues(issues), pieces: list.length };
  });
}

function healthWithIssues(issues) {
  const first = RECONCILIATION_ISSUE_PRIORITY.find((code) => issues.some((issue) => !issue.reference && issue.code === code));
  const base = first ? health(first, issues.find((issue) => !issue.reference && issue.code === first)?.detail || "") : health("READY");
  return { ...base, issues };
}

function storageFailedResult(rule, window, code) {
  const observedAt = Date.now();
  const channels = rule.channels.map((channel) => ({ ...channel, billingState: "unavailable", quotaUnits: null, amountUsd: null, knownAmountUsd: null }));
  const issue = { code, scope: code === "HISTORY_UNAVAILABLE" ? "history" : code === "PERSISTENCE_FAILED" ? "persistence" : "upstream", detail: issueText(code), observedAt };
  return {
    rule, window, requestedWindow: window, lastSuccessfulWindow: null, currentSegment: null, segments: [], transitionSegments: [],
    upstream: { state: "unavailable", quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null, successfulCount: 0, expectedCount: 1, observedAt, window },
    downstream: { state: "unavailable", quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null, successfulCount: 0, expectedCount: rule.channels.length, billingSource: RECONCILIATION_BILLING_SOURCE, calculationVersion: RECONCILIATION_CALCULATION_VERSION, observedAt, window, channels },
    calculation: { differenceUsd: null, profitUsd: null, riskDifferenceUsd: null, marginRate: null },
    health: { ...health(code, issue.detail), issues: [issue] }, generatedAt: new Date().toISOString(),
  };
}

function snapshotReference(record) {
  return {
    generatedAt: record.generatedAt,
    window: record.result.lastSuccessfulWindow || record.result.window,
    upstream: record.result.upstream,
    downstream: record.result.downstream,
    calculation: record.result.calculation,
    health: record.result.health,
  };
}

// station：读的是哪个上游，令牌作废、少了权限时说明里要写上游名（用语规范 §5.2）；missingScope 是 New API 说少了的那一项
function toErrorHealth(err, own = false, station = null) {
  const code = String(err?.code || "");
  // 令牌作废、少了权限：要人换令牌，不是「上游拒绝读取这把 Key」，也不是等 7 天的读取类（own-revenue-plan 第三节）
  if (!own && isAccessTokenError(code)) {
    return { ...health(code, issueText(code)), side: "upstream", stationName: station ? stationDisplayName(station) : "", ...(err?.scope ? { missingScope: err.scope } : {}) };
  }
  const issue = own ? "OWN_BILLING_UNAVAILABLE" : code === "UPSTREAM_AUTH_DENIED" ? "KEY_INVALID_OR_DENIED"
    : code === "UPSTREAM_FEATURE_UNSUPPORTED" ? "UPSTREAM_FEATURE_UNSUPPORTED" : "UPSTREAM_DATA_UNAVAILABLE";
  // 读上游失败的几种（被拒、读不到、超时）：把上游回的原话脱敏以后带在问题上，「查看详细原因」用（不多读上游，就是这次读到的报错）；被拒的另写一句说明（variant: denied）
  const diagnostic = own || !station ? "" : upstreamErrorDetail(err, station);
  return health(issue, issueText(issue), { ...(issue === "KEY_INVALID_OR_DENIED" ? { variant: "denied" } : {}), ...(diagnostic ? { diagnostic } : {}) });
}

// 轮询沿用了不久前的身份（这一轮没现读）时上游拒绝（New API），或者读账单时核对出账号换了（Sub2API）：
// 不能马上说「上游拒绝读取这把 Key」「上游这天的用量记录一直读不到」并推送。这一轮先当成还在读取，
// 上游已记进 staleMetadata，下一轮全部重读身份以后再定。连不上、超时这类不在此列，照常报
const REUSED_IDENTITY_SUSPECT = new Set(["UPSTREAM_AUTH_DENIED", "UPSTREAM_IDENTITY_CHANGED"]);
function upstreamErrorHealth(err, resource) {
  return REUSED_IDENTITY_SUSPECT.has(String(err?.code || "")) && resource?.identityReused ? health("PENDING", issueText("PENDING")) : toErrorHealth(err, false, resource?.station);
}




// reference 问题只作参考（如固定采购上游的 Key 账单不全），不挡毛利。
// 快照内容的指纹：去掉每轮都会变的各种时刻和窗口终点（「今天」的窗口终点就是现在），只看金额、问题、分段这些
const SNAPSHOT_VOLATILE_KEYS = new Set(["generatedAt", "resultGeneratedAt", "observedAt", "stateObservedAt", "latestLogAtMs", "endMs", "dataThroughMs"]);
// 详细原因（上游回的原话）只在需处理的气泡里用，不进数据库快照：上游每轮措辞不一样（请求号、时间戳）会让「今天的快照没变就跳过」失效，也不该把上游原话存下来
const withoutDiagnostic = (health) => {
  if (!health || (!health.diagnostic && !(health.issues || []).some((issue) => issue?.diagnostic))) return health;
  const { diagnostic, ...rest } = health;
  return { ...rest, ...(Array.isArray(health.issues) ? { issues: health.issues.map(({ diagnostic: dropped, ...issue }) => issue) } : {}) };
};
function snapshotContentFingerprint(rows) {
  return createHash("sha256").update(JSON.stringify(rows, (key, value) => SNAPSHOT_VOLATILE_KEYS.has(key) ? undefined : value)).digest("hex");
}


function sourceSnapshot(token, metadata, upstream, downstream) {
  return {
    calculationVersion: RECONCILIATION_CALCULATION_VERSION,
    billingSource: RECONCILIATION_BILLING_SOURCE,
    upstream: {
      tokenId: token.id,
      tokenName: token.name,
      group: token.group,
      ratio: metadata.groups?.[token.group]?.ratio ?? null,
      status: token.status,
      latestLogAtMs: upstream?.latestLogAtMs ?? null,
    },
    downstream: {
      calculationVersion: RECONCILIATION_CALCULATION_VERSION,
      billingSource: RECONCILIATION_BILLING_SOURCE,
      billingCoverage: downstream?.billingCoverage ?? downstream?.coverage ?? null,
      coverage: downstream?.coverage ?? null,
      channels: downstream?.channels?.map((channel) => ({
        channelId: channel.channelId,
        quotaUnits: channel.quotaUnits,
        amountUsd: channel.amountUsd,
      })) || [],
    },
  };
}

// repository 可注入：测试用内存实现替代 MySQL，生产默认走 rt.pool。
// 回看（计划 C2a 2.2）的几个参数，测试里注入：
//   lookbackBudget：每轮最多回看几天（昨天不占），缺省 max(1, ⌈在用绑定数 ÷ 2⌉），再和 SETTLE_LOOKBACK_MAX_PER_ROUND（15）取小的；
//   lookbackTimeMs：每轮回看最多花多久，缺省 min(20 秒, 刷新间隔的三分之一)，已经发出去的那一天照常做完；
//   lookbackDelayMs：启动后等多久才开始回看（今天、昨天照常），缺省随机 1–5 分钟，几个进程同时重启时不会一起打上游。
export function createReconciliationModule(rt, { repository = new ReconciliationRepository(rt.pool),
  verifyKeyScope = verifyChannelKeyScope,
  identifyKeyBindings = identifyChannelsCached,
  lookbackBudget = null, lookbackTimeMs = null, lookbackDelayMs = 60000 + Math.floor(Math.random() * 4 * 60000),
  // 自营站点整站日志的小时桶（应付成本 V1-a）：测试传内存实现；ownLogIngest: false 关掉整站读（只在测试里）
  ownLogStore = null, ownLogIngest = true,
  // 自营站点错误日志的计数（模型供需第 1 步，和整站日志同一条流水线）：测试传内存实现；跟着 ownLogIngest 一起关
  ownErrorStore = null,
  upstreamKeyLog = null,
  // 减压 PR（总指挥 10-26 定）：没人看「今天」页面的起算点，由调用方注入——生产启动那一处（lib/runtime.js）传 Date.now()，
  // 刚启动、还没有页面来过就从这一刻起算 10 分钟，不然每次重启（watchtower 拉新镜像）都会把「没人看」清零；不传就是 null：
  // 从没有页面来过不算没人看（测试走这条，和以前一样）。重启后要是有人开着页面，页面每 30 秒来一次，马上刷新，不用存库。
  viewerIdleSince = null,
  // 自营站点 /api/status 跨轮缓存多久（OWN_LOAD.STATUS_CACHE_MS，生产不传）；测试里要逐轮看 status 怎么读的传 0
  ownStatusCacheMs = OWN_LOAD.STATUS_CACHE_MS } = {}) {
  const ownLog = createOwnLogIngest(rt, { store: ownLogStore || (rt._ownLogStore ||= new OwnLogStore(rt.pool)), log: (...args) => console.debug(...args) });
  const ownErrorLog = createOwnLogIngest(rt, { store: ownErrorStore || (rt._ownErrorStore ||= new OwnLogStore(rt.pool, ERROR_SPEC)), kind: ERROR_KIND, log: (...args) => console.debug(...args) });
  const upstreamPricing = (rt._upstreamPricing ||= createUpstreamPricing(rt));
  const keyLog = upstreamKeyLog || (rt._upstreamKeyLog ||= createUpstreamKeyLogReader({ pool: rt.pool }));
  const resultCache = (rt._reconciliationResultCache ||= new Map());
  const inflight = (rt._reconciliationInflight ||= new Map());
  const metadataCache = (rt._reconciliationMetadataCache ||= new Map());
  const identityCache = (rt._reconciliationIdentityCache ||= new Map());
  const ownChannelsCache = (rt._reconciliationOwnChannelsCache ||= new Map());
  const ownChannelsRequests = (rt._reconciliationOwnChannelsRequests ||= new Map());
  const ruleGenerations = (rt._reconciliationRuleGenerations ||= new Map());
  // 回看从什么时候起可以开始（启动后等一会儿）；上一次清理结账状态表的时刻
  const lookbackFrom = (rt._reconciliationLookbackFrom ??= Date.now() + lookbackDelayMs);
  // 要人处理的日子本地重判过、原因没变时不写状态行：下次重判的时刻单独记在这里（key：绑定|日期），重启以后最多多判一次（计划 C2b，审核 C2a 低-2 后一半）
  const recheckAt = (rt._reconciliationRecheckAt ||= new Map());
  // 改过切换时间的重结请求不放在内存里：按天存在结账状态表（resettle_requested_at_ms），和改时间在同一个事务里写，重启也不丢（计划 C2b）
  // 轮询省请求和写入（计划 P1a）：
  //   ownActivity：每个自营站点上一轮查「全站有没有新的消费」的时刻，和从什么时候起一直没有新的消费（quietFrom）
  //   ownRevenueCache：今天每段窗口最近一次读全的渠道收费（读到哪一刻为止），全站没有新的消费时直接沿用
  //   observationWrites：每条绑定最近一次写下的「今天」观测快照的内容指纹和写入时刻
  const ownActivity = (rt._reconciliationOwnActivity ||= new Map());
  const ownRevenueCache = (rt._reconciliationOwnRevenue ||= new Map());
  // 减压 PR：
  //   ownChannelActivity：每个渠道（和 ownRevenueCache 同一份 key，再加渠道号）上一次真的问到的净额度、什么时候问的——
  //     没人看「今天」页面超过 OWN_VIEWER_IDLE_MS 时，所有渠道（不管本身有没有新消费）都放慢到 OWN_VIEWER_IDLE_RECHECK_MS 才真的再问一次；
  //   lastTodayViewAt：最近一次有页面来要「今天/近 7 天/本月」这类实时窗口的时刻（queryRules 里 origin "page" 时更新，
  //     借用页面本来就有的轮询，不额外发请求）；at 一开始是调用方注入的 viewerIdleSince（生产启动传启动时刻，测试不传是 null，
  //     null = 从没有页面来过不算没人看，照旧每轮问）；空闲后第一次又有人来，立刻让这一轮跑。
  // 只影响轮询「今天」这一路实时刷新（reuse 只在 observe+poll+实时窗口才为真）：结账、告警、日报走各自的窗口和路径，不受影响。
  // 整站级的「有没有新消费」探测（markQuietOwnStations）留着当总闸：整站都没新消费时，这里都不会跑到（上面整站级沿用先返回了）。
  // 按渠道各自判断安不安静这次不做（总指挥 10-26 定）：等以后「今天」改从整站读的小时桶算，根本不再按渠道问 stat 时一并解决。
  const ownChannelActivity = (rt._reconciliationOwnChannelActivity ||= new Map());
  const lastTodayViewAt = (rt._reconciliationLastTodayViewAt ||= { at: viewerIdleSince });
  // ownExclusion：各自营站点每段窗口里管理员自用、渠道测试日志的累计（每个来源：按渠道的额度、翻到的最大编号），「今天」接着翻、结账用它对账
  const ownExclusionCache = (rt._reconciliationOwnExclusion ||= new Map());
  const observationWrites = (rt._reconciliationObservationWrites ||= new Map());
  // 出了异常、下一轮要把分组、Key 目录和身份全部重读的上游：Key 账单报错、渠道有收入而 Key 用量为 0、目录里找不到绑定的 Key
  const staleMetadata = (rt._reconciliationStaleMetadata ||= new Set());
  // 每日利润页「先出页面」：页面只读缓存（cacheOnly），不等外面的读取。
  //   latestToday：每条绑定「今天」最近一次真读到的结果（后台轮询写，页面读）——resultCache 一分钟就清，装不下轮询间隔的结果，所以单独存一份；
  //   metadataFailures：目录 / 身份读失败的上游，轮询按时间退避着重读（失败不进 metadataCache，不退避就每轮都重读一遍）
  const latestToday = (rt._reconciliationLatestToday ||= new Map());
  const liveProfitView = (rt._reconciliationLiveProfitView ||= { at: null });
  const metadataFailures = (rt._reconciliationMetadataFailures ||= new Map());
  const verifiedRuleCredentials = new WeakMap();
  const previewReadFacts = new WeakMap();
  const ownIdentities = new Map();
  // Sub2API 账单过滤能力的核验结果存进库里，重启后不必重新核验。能力变了就丢掉 Key 目录缓存，
  // 目录里带的能力状态和据此算出的成本归属版本随下一次查询更新，不必等 5 分钟缓存过期。
  // 存储适配器隐藏版本兼容：provider 只产生进程内摘要，数据库只接收 wrapped-v2 的 HMAC。
  const billingCapabilityStore = createBillingCapabilityStorage(repository, {
    key: () => rt.store.billingIdentityKey,
    onChange: () => metadataCache.clear(),
  });
  // 观测时锚定身份失败的原因：只读计算不锚定，沿用最近一次观测的结论。
  const identityIssues = new Map();
  const billingStation = (station) => station && ACCOUNT_TYPE_VALUES.includes(station.type) && !station.isOwn;
  const billingPanel = (station) => station && JSON.stringify([station.type.startsWith("sub2api") ? "sub2api" : "newapi", onboardingBaseUrl(station.baseUrl)]);
  function createPreviewReadContext() {
    const context = {};
    previewReadFacts.set(context, new Map());
    return context;
  }

  async function previewRead(context, station, kind, query) {
    const observations = previewReadFacts.get(context);
    if (!observations) return query();
    const version = stationBusinessVersion(station), key = JSON.stringify([station.id, version, kind]);
    if (!observations.has(key)) observations.set(key, Promise.resolve().then(query));
    const value = await observations.get(key);
    if (stationBusinessVersion(rt.store.get(station.id)) !== version) {
      throw codedError("PREVIEW_BASIS_CHANGED", "测试读取期间上游改过，请重新预览");
    }
    return structuredClone(value);
  }
  const billingSourceState = () => {
    const stations = rt.store.list({ includeUnmonitored: true, includeArchived: true })
      .filter((station) => ACCOUNT_TYPE_VALUES.includes(station.type))
      .sort((a, b) => a.id.localeCompare(b.id));
    return { stationIds: stations.map((station) => station.id),
      // 财务配置同样决定缓存、在途结果和结账口径；编辑固定采购或汇率后必须重新核算未固定窗口。
      version: createHash("sha256").update(JSON.stringify([rt._reconciliationBillingGeneration || 0,
        stations.map((station) => [station.id, !!station.isOwn, station.archivedAt || null, credentialFingerprint(station),
          costBasisOf(station), rateSnapshotOf(station), station.quote, station.isOwn ? resoldAdminKeyBasis(station.resoldAdminKeys ?? []) : null])])).digest("hex") };
  };
  const sourceState = (rule) => {
    if (!Object.keys(rule.sourceBinding || {}).length && isScopedBillingPolicy(rule.billingPolicy)) return { version: "missing-confirmation", status: "unavailable" };
    if (!Object.keys(rule.sourceBinding || {}).length && !rule.ownSource) return { version: "legacy", status: "confirmed" };
    if (rt.onboardingSource?.inspectSource) return rt.onboardingSource.inspectSource(rule);
    const current = ownIdentities.get(rule.ownStationId);
    if (!Object.keys(rule.sourceBinding || {}).length && current?.resourceVersion === stationBusinessVersion(rt.store.get(rule.ownStationId))) {
      return { version: current.ownSource.namespaceKey, status: current.ownSource.namespaceKey === rule.ownSource?.namespaceKey ? "confirmed" : "review_required" };
    }
    return { version: "unavailable", status: "unavailable" };
  };
  const withSourceLock = (rule, write) => rt.onboardingSource?.withSourceLock ? rt.onboardingSource.withSourceLock(rule, write) : write();
  // 开始算以来：从最早开始算的那天 0 点（按绑定的时区）到现在，不受 31 天上限。没有在算的绑定就是今天。每天的数是账本按日固定的，还没固定的日子现读
  async function sinceInput(input, { now = Date.now(), timezone, ownStationId } = {}) {
    if (input?.preset !== "since") return input;
    // 解绑了的绑定的数也留在每日利润里：开始算以来从它们里最早的开始那天算起（没锚定的不带，和每日利润页同一口径）
    const rules = currentAccountingRules((await repository.listRules({ includeArchived: true })).filter((rule) => ownStationId == null || rule.ownStationId === ownStationId))
      .filter((rule) => rule.enabled || (rule.archivedAtMs != null && archivedSettleable(rule)));
    timezone ??= rules[0]?.timezone || businessTimeZone();
    const starts = rules.map((rule) => reconciliationAccountingStart(rule)).filter(Number.isFinite);
    const startMs = starts.length ? startOfBillingDay(Math.min(...starts), timezone) : shiftedDayStartInTz(now, 0, timezone);
    return { ...input, preset: "custom", startMs, endMs: now, noCap: true };
  }

  // 日金额也核对保存时的依据，重算完成以前不把旧关系的金额拼进当前结果。
  // 账号开关以绑定业务日为界。同日的最后一次选择支配整天。
  function profitInclusionOn(station, day, timezone, today) {
    const changes = station?.profitInclusionChanges || [];
    const active = changes.findLast((change) => dayKeyInTz(change.effectiveAtMs, timezone) <= day);
    if (active) return active.included;
    if (day === today) return station?.includeInProfit !== false;
    return changes[0]?.previousIncluded ?? null;
  }

  function unattributedDayCost(rule, window, all, basis = costBasisOf(upstreamStation(rule.upstreamStationId))) {
    return basis !== "fixed" && sub2DayUnattributed(rule, window, all);
  }

  function noteBlockedAccountingDay(sticky, rule, day, all, basis = costBasisOf(upstreamStation(rule.upstreamStationId))) {
    const reason = rule.keyIssue?.code === RELEASED_ROTATION_ISSUE && rotationBlocksWindow(rule, day) ? RELEASED_ROTATION_ISSUE
      : unattributedDayCost(rule, day, all, basis) ? "SUB2_KEY_DAY_UNATTRIBUTED" : null;
    if (!reason) {
      if (basis === "fixed" && sticky.get(rule.id)?.get(day) === "SUB2_KEY_DAY_UNATTRIBUTED") sticky.get(rule.id).delete(day);
      return;
    }
    if (!sticky.has(rule.id)) sticky.set(rule.id, new Map());
    sticky.get(rule.id).set(day, reason);
  }

  async function readAccountingFacts(rules, first, last, all = rules, blocked = null) {
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    const facts = await repository.listLedgerDayFacts([...byId.keys()], first, last);
    return facts.filter((fact) => {
      const rule = byId.get(fact.ruleId);
      if (unattributedDayCost(rule, fact.billDate, all, fact.costBasis)) {
        blocked?.add(`${fact.ruleId}|${fact.billDate}`);
        return false;
      }
      return matchesAccountingBasis(rule, fact.accountingBasis, fact.billDate);
    }).map(({ accountingBasis: savedBasis, ...fact }) => fact);
  }

  // 每日利润页的多天范围（近 7 天、本月、开始算以来、自选范围）：每条绑定逐天相加，不把几天并成一个窗口去读。
  //   - 已固定的整天（过去的日子、账本里有这一行）：取账本那一行的收入、上游成本；
  //   - 只有今天是实时的：今天按当前 Key 现读，一条绑定一次页面最多现读一天，不随范围变长；
  //   - 其余没固定的天（包括还没到固定时候的昨天、自选范围头尾的半天）一律不现读：那一天是「—」，不进合计，页面写「有 N 天还没固定，没算进来」；
  //     今天现读失败也是「—」，不悄悄算少；
  //   - 永远不固定的日子（sticky 原因，状态行记着）：这一天是「—」，不读、不算进合计；
  //     RESETTLE_SHRUNK、RESETTLE_TOO_OLD 的天账本里有固定的数，多天合计照取账本（和单天一致）；
  //   后台结账（refreshDue）照旧读上游，那是固定账本用的，不算实时。
  // 每条绑定的结果以最后一天的现读结果为底（状态、倍率、分组），数换成逐天相加的和；窗口换成这条绑定整个范围的窗口，同一页各行的窗口一致。
  // 这一天算不了、要么永远不固定、要么在等人处理（状态表的原因码）：这天不进合计，页面按天标「需处理」。
  // 已固定、又因为重算的事需处理的三个码照算（账本里有这天的数），不在这里
  const HELD_RESETTLE_REASONS = new Set(["RESETTLE_SHRUNK", "RESETTLE_TOO_OLD", "RESETTLE_NOT_DONE"]);
  // 重算后少了一半多、太早没自动重算：账本里有这天的数，不算「永远不固定」（合计、Key 行、小格、柱状图、页顶都按算进来了写），行上仍亮需处理
  const dayBlocked = (state) => state?.manualReason != null && !HELD_RESETTLE_REASONS.has(state.manualReason) && (reasonKindOf(state.manualReason) === "sticky" || reasonKindOf(state.manualReason) === "manual");
  // 未固定的天和重结待确认的天分别标记；不再按旧、新绑定拆开处理。
  function classifyDayStates(states) {
    const out = { sticky: new Map(), held: new Map() };
    const put = (map, ruleId, day, value) => { if (!map.has(ruleId)) map.set(ruleId, new Map()); map.get(ruleId).set(day, value); };
    for (const state of states) {
      // 旧算法留下的整天跨上游标记不再决定当前关系的金额。
      if (state.manualReason === "KEY_IN_OTHER_UPSTREAM") continue;
      if (dayBlocked(state)) put(out.sticky, state.ruleId, state.billDate, state.manualReason);
      else if (HELD_RESETTLE_REASONS.has(state.manualReason)) put(out.held, state.ruleId, state.billDate, state.manualReason);
    }
    return out;
  }
  const moneyOfResult = (result) => {
    const income = Number(result.downstream?.knownAmountUsd ?? result.downstream?.amountUsd);
    const upstream = result.upstream || {};
    const cost = result.rates?.costBasis === "fixed" ? 0 : Number(Object.hasOwn(upstream, "countedAmountUsd") ? upstream.countedAmountUsd : upstream.knownAmountUsd ?? upstream.amountUsd);
    return { income: Number.isFinite(income) ? income : 0, cost: Number.isFinite(cost) ? cost : 0 };
  };
  async function dailyProfitResults(input, rules, now, { cacheOnly = false, passive = false, profitWindow = null, businessLabels, allRules = rules, ownStationId } = {}) {
    if (businessLabels.length <= 1) return null;
    const archivedRuleIds = rules.filter((rule) => rule.archivedAt).map((rule) => rule.id);
    const businessToday = profitWindow ? dayKeyInTz(now, profitWindow.timezone) : null;
    const per = [];
    for (const rule of rules) {
      const w = profitWindow ? profitRuleWindow(profitWindow, rule.timezone, now) : resolveReconciliationWindow({ ...input, timezone: rule.timezone }, now);
      // 已解绑的：解绑那天（含）以后的天不是它的天，不算「还没固定」
      const endDay = rule.rotationEndMs != null ? dayKeyInTz(rule.rotationEndMs - 1, rule.timezone) : rule.archivedAtMs == null ? null : dayKeyInTz(rule.archivedAtMs, rule.timezone);
      const fromDay = rule.rotationStartMs == null ? null : dayKeyInTz(rule.rotationStartMs, rule.timezone);
      const labels = (profitWindow ? businessLabels : dayLabelsOf(w, rule.timezone, now))
        .filter((day) => (fromDay == null || day >= fromDay) && (endDay == null || day <= endDay));
      if (labels.length) per.push({ rule, w, tz: rule.timezone, labels });
    }
    if (!per.length) return null;
    const ruleIds = per.map((item) => item.rule.id);
    const firstDay = per.map((item) => item.labels[0]).sort()[0], lastDay = per.map((item) => item.labels.at(-1)).sort().at(-1);
    const facts = new Map(), blockedLedgerDays = new Set();
    const { sticky, held } = classifyDayStates(await repository.listSettlementStates(ruleIds, { fromDate: firstDay, toDate: lastDay }).catch(() => []));
    const dayFacts = await readAccountingFacts(rules, firstDay, lastDay, allRules, blockedLedgerDays);
    for (const fact of dayFacts) {
      if (!facts.has(fact.ruleId)) facts.set(fact.ruleId, new Map());
      facts.get(fact.ruleId).set(fact.billDate, fact);
    }
    const excludedDays = new Map(), liveResults = new Map();
    const notCounted = []; // { ruleId, day, reason }：没算进来的天（没固定、现读失败、Sub2API 半天）；sticky 的日子页面本来就带原因，不在这里
    // 现读请求：按（起点, 终点）合并，同一天的几条绑定一次读。「今天」（范围终点在今天里）用 today 预设，和单天一样走实时窗口
    const requests = new Map();
    const need = (rule, key, requestInput) => {
      if (!requests.has(key)) requests.set(key, { input: requestInput, ruleIds: new Set() });
      requests.get(key).ruleIds.add(rule.id);
    };
    const requestFor = ({ tz, w }, day) => {
      const dayStart = dayStartInTz(day, tz), dayEnd = shiftedDayStartInTz(dayStart, 1, tz), start = Math.max(w.startMs, dayStart), end = Math.min(w.endMs, dayEnd);
      const todayLive = day === dayKeyInTz(now, tz) && w.endMs >= now - LIVE_END_SLACK_MS
        && (!profitWindow || day === businessToday);
      if (start >= end || profitWindow && !todayLive && dayEnd > now) return { key: null, full: false };
      return { key: todayLive ? `today:${dayStart}` : `${start}:${end}`, input: todayLive ? { preset: "today" } : { preset: "custom", startMs: start, endMs: end, noCap: true }, full: todayLive || (start === dayStart && end === dayEnd) };
    };
    const plan = new Map();
    for (const item of per) {
      const { rule, labels, tz } = item, today = dayKeyInTz(now, tz), started = reconciliationAccountingStart(rule);
      const startDay = Number.isFinite(started) ? dayKeyInTz(started, tz) : labels[0];
      const entry = { ledger: { income: 0, cost: 0, days: 0 }, live: [] };
      for (const day of labels) {
        if (day < startDay) continue;
        const fact = facts.get(rule.id)?.get(day), request = requestFor(item, day);
        noteBlockedAccountingDay(sticky, rule, day, allRules, blockedLedgerDays.has(`${rule.id}|${day}`) ? "usage" : fact?.costBasis);
        const stickyReason = sticky.get(rule.id)?.get(day);
        const included = fact ? fact.includedInProfit : profitInclusionOn(upstreamStation(rule.upstreamStationId), day, tz, today);
        if (included === false) {
          if (!excludedDays.has(rule.id)) excludedDays.set(rule.id, new Set());
          excludedDays.get(rule.id).add(day);
          continue;
        }
        if (request.full && day === businessToday && day < today && fact) {
          // 主站仍在今天，但这条规则的同名日期已有完整账本。
          need(rule, request.key, request.input);
          entry.live.push({ day, key: request.key });
        } else if (request.full && day < today && fact) {
          entry.ledger.income += fact.revenueUsd ?? 0;
          entry.ledger.cost += fact.costBasis === "fixed" ? 0 : fact.costUsd ?? 0; // 固定成本的上游那天上游成本记 0（毛利不扣 cost_usd）
          entry.ledger.days += 1;
        } else if (stickyReason) continue;
        else if (day === today && request.full) { need(rule, request.key, request.input); entry.live.push({ day, key: request.key }); }
        else notCounted.push({ ruleId: rule.id, day, reason: profitWindow || request.full ? "NOT_SETTLED" : "PARTIAL_DAY" });
      }
      plan.set(rule.id, entry);
    }
    // 底：每条绑定取范围里今天（有就用，已经在现读）、否则最后一个有账本行的日子（读账本，不碰上游）、再不行最后一天当底，给状态、倍率、分组
    const skeletonKey = new Map();
    for (const item of per) {
      const { rule, labels, tz } = item, today = dayKeyInTz(now, tz);
      const day = labels.includes(today) && requestFor(item, today).full ? today
        : [...labels].reverse().find((label) => facts.get(rule.id)?.has(label)) ?? labels.at(-1);
      const request = requestFor(item, day);
      if (request.key != null) need(rule, request.key, request.input);
      skeletonKey.set(rule.id, request.key);
    }
    const answers = new Map(); // key -> response
    for (const [key, { input, ruleIds }] of requests) {
      answers.set(key, await api.queryRules({ ...input, ruleIds: [...ruleIds] }, { mode: "evaluate", force: true, origin: "manual", noLivePast: true, archivedRuleIds, cacheOnly, passive, nowMs: now, ownStationId }));
    }
    const response = answers.values().next().value;
    const resultAt = (key, ruleId) => answers.get(key)?.results.find((row) => row.rule.id === ruleId);
    const rows = [];
    const liveKeys = new Map(); // 规则 -> 今天现读的每把 Key 的数（每把 Key 分开算，每日利润页的 keys 用）
    for (const item of per) {
      const { rule, w } = item, entry = plan.get(rule.id);
      const key = skeletonKey.get(rule.id);
      const skeleton = key == null ? pendingResult(rule, w, issueText("WAITING_FOR_BILL"), { code: "WAITING_FOR_BILL" }) : resultAt(key, rule.id);
      if (!skeleton) continue;
      let income = entry.ledger.income, cost = entry.ledger.cost, counted = entry.ledger.days, readingToday = false, todayReadAt = Infinity;
      for (const live of entry.live) {
        const piece = resultAt(live.key, rule.id);
        if (piece?.todayReading) { readingToday = true; continue; } // 今天这一格还在读取：不算「没读成」，页面给「还在读取」
        if (piece?.todayReadAtMs != null) todayReadAt = Math.min(todayReadAt, piece.todayReadAtMs);
        if (!piece || !countsInSummary(piece)) { notCounted.push({ ruleId: rule.id, day: live.day, reason: "READ_FAILED" }); continue; }
        liveResults.set(rule.id, piece);
        const money = moneyOfResult(piece);
        income += money.income; cost += money.cost; counted += 1;
        if (piece.upstreamKeys?.length) liveKeys.set(rule.id, piece.upstreamKeys);
      }
      const addKeys = (object, keys, value) => { const next = { ...object }; for (const key of keys) if (key in next) next[key] = value; return next; };
      // 底（今天的现读，没有今天就是最后一个已固定的日子）需处理时，这一行不整行丢掉：已固定那几天的和照样返回，带上算进来的天数（countedDays），
      // 页面按天算（底的需处理留在 displayStatus 里，亮感叹号）；一天都没算进来时还是底本身
      // 今天的现读因为「同渠道的另一条没读成」被丢掉、又没有别的天算进来：底（今天那份）自己的数不能当整段的数用（它可能只有成本、没有收入的假亏损），这一行不算
      const liveAllDropped = counted === 0 && entry.live.length > 0;
      const merged = countsInSummary(skeleton) && !liveAllDropped
        ? { ...skeleton, window: w, downstream: addKeys(skeleton.downstream, ["amountUsd", "knownAmountUsd"], income), upstream: addKeys(skeleton.upstream, ["amountUsd", "knownAmountUsd", "countedAmountUsd"], cost),
            calculation: calculationFromAmounts(cost, income) }
        : counted > 0
          ? { ...skeleton, window: w, countedDays: counted, downstream: { ...skeleton.downstream, amountUsd: income, knownAmountUsd: income }, upstream: { ...skeleton.upstream, amountUsd: cost, knownAmountUsd: cost, countedAmountUsd: cost },
              calculation: calculationFromAmounts(cost, income) }
          : { ...skeleton, window: w, ...(liveAllDropped ? { calculation: { ...skeleton.calculation, profitUsd: null } } : {}) };
      merged.rangeAggregated = true;
      if (readingToday) merged.todayReading = true;
      if (Number.isFinite(todayReadAt)) merged.todayReadAtMs = todayReadAt; else delete merged.todayReadAtMs; // 这一行今天那块实际用的结果的读取时刻，不是别的天的
      rows.push(merged);
    }
    // 半天（范围从一天中间开始或结束）不算：合计不加，小格、Key 行、柱状图也跳过这天（页面同一个口径）
    const partialDays = new Map();
    for (const item of notCounted) if (item.reason === "PARTIAL_DAY") { if (!partialDays.has(item.ruleId)) partialDays.set(item.ruleId, new Set()); partialDays.get(item.ruleId).add(item.day); }
    return { response, results: rows, stickyDays: sticky, heldDays: held, dayFacts, notCounted, liveKeys, liveResults, excludedDays, partialDays };
  }

  // 每日利润页只读缓存：这条绑定轮询最近一次读到的「今天」（同一天、口径没变、没超过两个轮询间隔 + 2 分钟）；不合格返回 null
  function todayFromPoll(rule, window, now) {
    const stored = latestToday.get(rule.id);
    if (!stored) return null;
    const pollMs = Math.max(60, Number(rt.store.settings?.refreshIntervalSec) || 60) * 1000;
    const value = stored.value;
    if (now - stored.at >= 2 * pollMs + TODAY_RESULT_GRACE_MS || stored.sourceCredential !== currentSourceCredential(rule)
      || value.window?.startMs !== window.startMs || canonicalTimeZone(value.window?.timezone) !== canonicalTimeZone(window.timezone)
      || reconciliationScopeFingerprint(rule, value.transitionSegments || []) !== reconciliationScopeFingerprint(value.rule, value.transitionSegments || [])) return null;
    value.todayReadAtMs ??= value.window.endMs; // 这份数真实的读取时刻（页顶「数据截至」用），不是现在
    return value;
  }
  // 每日利润页来看今天：只让「有人在看」维持一小会儿（两次页面刷新的时间），不是 OWN_VIEWER_IDLE_MS 那么久——页面只开一会儿就关，轮询不能因此多快速读十分钟
  const PAGE_VIEW_HOLD_MS = 90000;
  function markPageViewing() {
    lastTodayViewAt.at = Math.max(lastTodayViewAt.at ?? 0, Date.now() - OWN_VIEWER_IDLE_MS + PAGE_VIEW_HOLD_MS);
  }
  // 「还在读取」：这一行还没轮到读、读还在路上（页面用 todayReading 区分它和「读不到」，后者是真读过、读失败了，带原因）
  function readingResult(rule, window) {
    return { ...pendingResult(rule, window, issueText("PENDING")), todayReading: true };
  }

  // 后台读（轮询读今天、结账）的排队：每条绑定的读各自一条道，不等最慢的那条——
  //   · 同时打到上游的后台读合起来不超过 MAX_CONCURRENT_RULES（6）条，跨轮也算在内（bgSlots）；
  //   · 同一件事（一条绑定的今天、一次结账）还没读完，下一轮就不再起第二份，直接沿用在读的那份（bgInflight）；读完它自己写进缓存。
  const bgInflight = (rt._reconciliationBgInflight ||= new Map());
  const bgSlots = (rt._reconciliationBgSlots ||= { active: 0, queue: [] });
  const acquireBgSlot = () => new Promise((resolve) => {
    const go = () => { bgSlots.active += 1; resolve(); };
    if (bgSlots.active < MAX_CONCURRENT_RULES) go(); else bgSlots.queue.push(go);
  });
  const releaseBgSlot = () => { bgSlots.active -= 1; bgSlots.queue.shift()?.(); };
  const withBgSlot = async (work) => { await acquireBgSlot(); try { return await work(); } finally { releaseBgSlot(); } };
  // key 在读着就返回在读的那份（不起新的）；work 里自己要吞掉错误
  function runBackground(key, work, { slot = true } = {}) {
    const existing = bgInflight.get(key);
    if (existing) return existing;
    const promise = (slot ? withBgSlot(work) : work()).finally(() => { if (bgInflight.get(key) === promise) bgInflight.delete(key); });
    bgInflight.set(key, promise);
    return promise;
  }

  const serializeWrite = (write) => serializeReconciliationWrite(rt, write);
  // 今天、近 7 天、本月截至取数时刻，endMs 每次都不同；缓存键只认起点，否则实时窗口的轮询永远命中不了缓存。
  const resultKey = (rule, window) => isLiveReconciliationPreset(window.preset)
    ? `${rule.id}:${window.preset}:${window.startMs}:${window.timezone}`
    : `${rule.id}:${window.preset}:${window.startMs}:${window.endMs}:${window.timezone}`;
  const resultTtl = (window) => isLiveReconciliationPreset(window.preset) ? TODAY_TTL_MS : QUERY_TTL_MS;

  // 一条绑定往前第 back 天（1 = 昨天）的窗口，按绑定自己的时区。昨天用 yesterday 预设，和页面、日报的「昨天」是同一个缓存键
  function completedDayWindow(rule, back, now) {
    if (back === 1) return resolveReconciliationWindow({ preset: "yesterday", timezone: rule.timezone }, now);
    return { preset: "custom", startMs: shiftedDayStartInTz(now, -back, rule.timezone), endMs: shiftedDayStartInTz(now, -back + 1, rule.timezone), timezone: rule.timezone };
  }

  // 结一天（计划 C2a）：轮询回看和手动「重新读取」共用。取数走 inspectRule(settle)；结成了状态行在记账的事务里删掉，
  // 结不成按 settlementOutcome 记进状态表。返回 inspectRule 的结果（取数出错时是一份读不到的结果）。
  async function settleDay(rule, window, { origin, ownerRegistry, state = null, trigger = null, confirmed = false, confirmedAfter = null }) {
    const billDate = billDayOf(window);
    if (ownStation()?.id !== rule.ownStationId) {
      return (await settledResult(rule, window, ownerRegistry.accountingRules.values()))
        ?? pendingResult(rule, window, issueText("OWN_BILLING_UNAVAILABLE"), { code: "OWN_BILLING_UNAVAILABLE" });
    }
    let result;
    try {
      // 这一天有重结请求（改了切换时间）：不先读已固定的账，重取；请求时刻带进去，写账本的事务里按值比对才消费这条请求
      // confirmShrink：重算的数比已固定的少很多也照写，只有一种情况：这天的状态行就是 RESETTLE_SHRUNK、而且调用方明说确认了
      // （页面上的确认框，C3、E 做；在那之前没有人传，手动「重新读取」读出来少了一半多也先挡着）。
      // 其他日子（普通请求日、RESETTLE_TOO_OLD 的日子）手动读取也照样判，读出来少了一半多先挡下、记 RESETTLE_SHRUNK
      const confirmShrink = origin === "manual" && confirmed === true && state?.manualReason === "RESETTLE_SHRUNK";
      // 明确更正绑定的重算按已确认的新关系保存；普通重读仍保留日志缺失的金额减少检查。
      result = await inspectRule(rule.id, window, { mode: "settle", origin, ownerRegistry, resettleRequestedAt: state?.resettleRequestedAt ?? null, confirmShrink, confirmedAfter, trigger, priorState: state });
    } catch (err) {
      if (err?.code === "RULE_NOT_FOUND") throw err;
      const known = ["PERSISTENCE_FAILED", "HISTORY_UNAVAILABLE"].includes(err?.code);
      if (!known) {
        // 认不出的异常（程序出错、数据库错）：记日志；手动的照旧抛给页面，轮询的按读不到退避再试
        console.error("结账出错:", err?.message || String(err));
        if (origin === "manual") throw err;
      }
      result = storageFailedResult(rule, window, known ? err.code : "UPSTREAM_DATA_UNAVAILABLE");
    }
    if (result === STALE_SCOPE || !billDate || ownStation()?.id !== rule.ownStationId) return result;
    // 重结的数比已固定的少很多：没写新版，记成「要人处理、不自动再试」的状态行（RESETTLE_SHRUNK），请求保留在行里
    const outcome = settlementOutcome({ window, result: result.resettleBlocked ? { health: { code: result.resettleBlocked, issues: [{ code: result.resettleBlocked, side: null, shrunk: result.resettleShrunk ?? null }] } } : result, now: Date.now(), state, origin, sourceVersion: ownerRegistry.billingSource.version });
    // 结成了（op: "delete"）：状态行已经在 inspectRule 写账本的同一个事务里删掉了（settlement 选项，见 saveSnapshotsForScope），
    // 这里不用再单独删一次——单独删一次是多发的一条 SQL（审核 C2a 低-1）
    try {
      // requestedAt：这一行取数前读到的重结请求时刻；行里的和它不一样（取数期间又来了新请求）就不盖
      // RESETTLE_TOO_OLD 的日子：手动读取没结成（上游出错、来源没确认……）不覆盖这一行，不然「太早、不自动重算」的标记丢了，
      // 轮询在请求提出 7 天内就会自动去重结 31 天以前的日子；读出来少了一半多（RESETTLE_SHRUNK）才换成那一条
      // 碰上这天关过收费记录（GAP，永远不固定）时不留 TOO_OLD 那一行：留着的话需处理里「要按新的时间算，就重新读取」永远去不掉（审核 R2 第二轮 低-1）
      const keepTooOld = state?.manualReason === "RESETTLE_TOO_OLD" && !result.resettleBlocked && result.health?.code !== "OWN_CONSUME_LOG_GAP";
      if (outcome.state && outcome.state.op !== "delete" && !keepTooOld) await repository.recordSettlementState(rule.id, billDate, outcome.state, Date.now(), { requestedAt: state?.resettleRequestedAt ?? null });
    } catch (err) { console.error("记结账状态失败:", err?.message || String(err)); }
    return result;
  }

  function clearRuleResults(ruleId) {
    ruleGenerations.set(ruleId, (ruleGenerations.get(ruleId) || 0) + 1);
    const prefix = `${ruleId}:`;
    latestToday.delete(ruleId);
    for (const key of resultCache.keys()) {
      if (key.startsWith(prefix)) resultCache.delete(key);
    }
    for (const key of inflight.keys()) if (key.startsWith(prefix)) inflight.delete(key);
  }

  // 启用规则集合决定同一实际 Key 的成本归属；一条规则变更也会影响其它规则。
  function clearBillingResults(ruleId) {
    ownCache(rt).clear();
    rt._reconciliationBillingGeneration = (rt._reconciliationBillingGeneration || 0) + 1;
    const ids = new Set(ruleGenerations.keys());
    if (ruleId) ids.add(ruleId);
    for (const key of [...resultCache.keys(), ...inflight.keys()]) ids.add(key.split(":")[0]);
    for (const id of ids) clearRuleResults(id);
  }

  // observed 标记结果是否来自观测：观测轮询只认观测写下的缓存，只读计算的结果不能让轮询跳过写库。
  function cacheResult(key, value, sourceCredential, billingCredential, observed = true, liveRevenue = false) {
    const now = Date.now();
    const cached = resultCache.get(key);
    const previous = cached?.sourceCredential === sourceCredential && cached?.billingCredential === billingCredential ? cached.value : null;
    const previousEnd = Number(previous?.requestedWindow?.endMs ?? previous?.window?.endMs);
    const nextEnd = Number(value?.requestedWindow?.endMs ?? value?.window?.endMs);
    const newer = previous && (previousEnd > nextEnd || (previousEnd === nextEnd && String(previous.generatedAt) > String(value.generatedAt)));
    // 观测结果不让位给截止点更晚的只读结果：否则下一轮轮询找不到观测缓存，会重复取数。
    if (newer && !(observed && !cached.observed)) return;
    for (const [cachedKey, cached] of resultCache) if (cachedKey !== key && now - cached.at >= QUERY_TTL_MS) resultCache.delete(cachedKey);
    resultCache.set(key, { at: now, value, sourceCredential, billingCredential, observed, liveRevenue });
    while (resultCache.size > MAX_RESULT_CACHE_ENTRIES) resultCache.delete(resultCache.keys().next().value);
  }

  // archived：这条绑定已经解除（补结解除前的日子，C3），按解除的那一条核对，不然都会判成「口径变了」
  async function hasCurrentScope(ruleId, scopeFingerprint, generation, archived = false) {
    if ((ruleGenerations.get(ruleId) || 0) !== generation) return false;
    const [currentRule, segments] = await Promise.all([repository.getRule(ruleId, { includeArchived: archived }), repository.listSegments(ruleId)]);
    return !!currentRule && reconciliationScopeFingerprint(currentRule, segments) === scopeFingerprint;
  }

  const ownStation = () => selectOwnStation(rt).station;
  const upstreamStation = (id) => rt.store.get(id) || null;
  function withSub2SessionPersistence(station) {
    if (!station?.type?.startsWith("sub2api")) return station;
    const saved = upstreamStation(station.id);
    // 手工预览的候选登录信息不可写回现有上游，只有共用已保存会话的连接才落库。
    if (!saved || (station !== saved && (!station.s2Tokens || station.s2Tokens !== saved.s2Tokens))) return station;
    if (station.type !== "sub2api-password" && station.authMode !== "password" && !station.s2Tokens?.refreshToken) return station;
    const tokens = (saved.s2Tokens ||= {});
    return { ...station, s2Tokens: tokens, onSub2SessionChanged: () => {
      if (upstreamStation(station.id)?.s2Tokens === tokens) return rt.store.save?.(station.id).catch(() => {});
    } };
  }
  const observationCredential = (rule, upstream, own) => {
    const source = sourceState(rule);
    if (source.version === "legacy" || !isScopedBillingPolicy(rule.billingPolicy) && !Object.keys(rule.sourceBinding || {}).length) return sourceCredentialFingerprint(upstream, own);
    return createHash("sha256").update(JSON.stringify([sourceCredentialFingerprint(upstream, own), source.version, source.status])).digest("hex");
  };
  const currentSourceCredential = (rule) => observationCredential(rule, upstreamStation(rule.upstreamStationId), upstreamStation(rule.ownStationId));
  const withObservationSourceLock = async (rule, sourceCredential, write, billingSource = null) => {
    const verifyAndWrite = async () => currentSourceCredential(rule) === sourceCredential
      && (!billingSource || billingSourceState().version === billingSource.version) ? write() : STALE_SCOPE;
    // Store is the single runtime's source-of-truth boundary.  Older narrow
    // test doubles do not expose it, but production Store always does.
    return withSourceLock(rule, () => typeof rt.store.withStationLocks !== "function" ? verifyAndWrite()
      : rt.store.withStationLocks([rule.upstreamStationId, rule.ownStationId, ...(billingSource?.stationIds || [])], verifyAndWrite));
  };

  // 凭据指纹必须在发请求前取：请求读的是发起时的凭据，等待期间站点可能已被原地改写。
  // 分组和 Key 目录 5 分钟内用缓存；过了重读。reuseIdentity（轮询）时，身份和 /api/status 不满 30 分钟沿用上次读到的，只读分组和 Key 目录；
  // 满 30 分钟就全部重读，不等目录到期。readMetadata 另外告诉调用方这次用的身份是不是沿用的（identityReused）
  async function readMetadata(station, { force = false, timezone = "Asia/Shanghai", reuseIdentity = false } = {}) {
    const credential = credentialFingerprint(station);
    const zone = canonicalTimeZone(timezone), cacheKey = `${station.id}:${zone}`;
    const cached = metadataCache.get(cacheKey), now = Date.now();
    const same = cached?.credential === credential;
    const identityCurrent = same && now - cached.identityAt < IDENTITY_TTL_MS;
    if (!force && same && now - cached.at < CATALOGUE_TTL_MS && (!reuseIdentity || identityCurrent)) return { value: cached.value, identityReused: true };
    const known = !force && reuseIdentity && identityCurrent ? { accountId: cached.value.accountId,
      status: cached.value.platform === "newapi" ? { quotaPerUnit: cached.value.quotaPerUnit, version: cached.value.version } : null } : null;
    const value = await queryReconciliationMetadata(withSub2SessionPersistence(station), { timezone: zone, capabilityStore: billingCapabilityStore, known });
    value.readAt = Date.now();
    // 只缓存读全了的：分组没读到（groupsAvailable 为 false）的这份不留，下一轮照常重读（读失败的本来就不缓存）
    if (value?.groupsAvailable === false) metadataCache.delete(cacheKey);
    else metadataCache.set(cacheKey, { at: now, identityAt: known ? cached.identityAt : now, credential, value });
    return { value, identityReused: !!known };
  }

  async function metadataFor(station, options) {
    return (await readMetadata(station, options)).value;
  }

  async function identityFor(station, { force = false, maxAgeMs = CATALOGUE_TTL_MS } = {}) {
    const credential = credentialFingerprint(station);
    const cached = identityCache.get(station.id);
    if (!force && cached?.credential === credential && Date.now() - cached.at < maxAgeMs) return cached.value;
    // 自营站点的账号身份和它的后台轮询、渠道目录同步共用一次 /api/user/self（强制重读时真读）
    const value = await queryAccountIdentity(withSub2SessionPersistence(station), { shareOwnSelf: !!station.isOwn && !force });
    identityCache.set(station.id, { at: Date.now(), credential, value });
    return value;
  }

  // 读取服务观察到的是当前配置。真正的切换时间由操作者确认，轮询不能代填。
  function rotationMovesOf(rules, identified) {
    return rules.flatMap((rule) => rule.channels.flatMap(({ channelId }) => {
      const ref = channelKeyRef(identified.channels.find((item) => Number(item.channelId) === Number(channelId)));
      return !ref || ref.stationId !== rule.upstreamStationId || Number(ref.tokenId) !== Number(rule.tokenId)
        ? [[Number(channelId), ref?.stationId ?? null, ref ? Number(ref.tokenId) : null]] : [];
    })).sort((a, b) => a[0] - b[0]);
  }

  async function keyAgentRoundFor(rules, resources) {
    const currentOwn = ownStation();
    const enabled = rules.filter((rule) => rule.enabled && rule.ownStationId === currentOwn?.id);
    const keyIssues = new Map(enabled.filter((rule) => rule.keyIssue?.code === "KEY_ROTATION_TIME_REQUIRED").map((rule) => [rule.id, rule.keyIssue]));
    const keyAgentDown = new Map(); // ruleId -> { code, sinceMs }：读取服务读不到，从 sinceMs 起先不算
    const openIssue = (rule) => rule.keyIssue ?? null;
    const now = Date.now();
    const issueFor = (rule, code, extra = {}) => ({ code, sinceMs: keyIssues.get(rule.id)?.sinceMs ?? openIssue(rule)?.sinceMs ?? now, ...extra });
    const byOwnStation = new Set();
    let applied = false;
    const staleKeyIssues = new Set();
    for (const ownStationId of new Set(enabled.map((rule) => rule.ownStationId))) {
      const station = upstreamStation(ownStationId);
      const stationRules = enabled.filter((rule) => rule.ownStationId === ownStationId);
      if (!isActiveOwnStation(station) || station.type !== "newapi") continue;
      if (!keyAgentConfigOf(station)) {
        for (const rule of stationRules.filter((rule) => rule.keyVerification || rule.keyIssue)) {
          if (!keyIssues.has(rule.id)) keyIssues.set(rule.id, issueFor(rule, "SOURCE_BINDING_UNCONFIRMED"));
          byOwnStation.add(ownStationId);
        }
        continue;
      }
      const stationLastSuccessAtMs = station.keyAgentLastSuccessAtMs ?? null; // 这一轮读之前「上一次读成功」的时刻
      const identified = await identifyChannelsCached(rt, station, { requiredChannelIds: stationRules.flatMap((rule) => rule.channels.map((channel) => Number(channel.channelId))) }).catch(() => null);
      if (ownStation()?.id !== ownStationId) continue;
      if (!identified?.ok || identified.stale === true || !identified.channels) {
        // 读不到：库里已经记着的事项继续挡（事项只有读得到、重新判断以后才清）；从最后一次读到的时刻起这个站点下各绑定先不算
        for (const rule of stationRules.filter((item) => openIssue(item))) keyIssues.set(rule.id, { ...rule.keyIssue });
        const reach = keyAgentReachability(rt, ownStationId);
        const code = keyAgentExceptionIssueOf(reach);
        if (code) {
          const known = reach.lastSuccessAtMs ?? stationLastSuccessAtMs;
          for (const rule of stationRules) {
            const openFrom = known == null ? (await repository.listSegments(rule.id).catch(() => [])).find((segment) => segment.effectiveTo == null)?.effectiveFrom : null;
            keyAgentDown.set(rule.id, { code, sinceMs: known ?? openFrom ?? reach.unreachableSinceMs ?? now });
          }
        }
        continue;
      }
      byOwnStation.add(ownStationId);
      const observedAt = identified.readAtMs ?? identified.fetchedAtMs ?? now;
      // 哪个上游里都找不到这把 Key：才是需处理的 CHANNEL_KEY_UNMATCHED。Key 在另一个已经加了的上游里、几把 Key 的渠道这些是「这一版还不算」（页面上只提示），
      // 不进需处理、不记 Key
      const unmatchedChannelIds = new Set(identified.channels.filter((channel) => !channel.keyless && channel.slots?.length === 1 && channel.slots[0].state === "not_found").map((channel) => Number(channel.channelId)));
      const revealUpstreamByChannel = new Map((identified.revealIssues || []).flatMap((item) => (item.channelIds || []).map((id) => [Number(id), item.upstreamStationId])));
      const optouts = new Set((await repository.listChannelOptouts(ownStationId)).map((row) => Number(row.channelId)));
      let pending = false;
      const handled = new Set();
      for (const rule of stationRules) {
        if (handled.has(rule.id) || rule.canonicalKey == null) continue;
        const channelIds = rule.channels.map((channel) => Number(channel.channelId));
        try {
          const plan = planChannelKeyBindings(stationRules, identified, channelIds, optouts);
          const pendingMembers = plan.affected.filter((member) => member.keyIssue?.code === "KEY_ROTATION_TIME_REQUIRED");
          if (plan.changed || pendingMembers.length) {
            const observedMoves = rotationMovesOf(plan.affected, identified);
            const moves = observedMoves.filter(([, stationId]) => stationId != null)
              .map(([channelId, stationId, tokenId]) => ({ channelId, ref: { stationId, tokenId } }));
            if (moves.length) {
              if (moves.some(({ ref }) => !billingStation(upstreamStation(ref.stationId)))) {
                throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
              }
              for (const member of plan.affected) {
                const { channelId, ref } = moves.find((move) => member.channels.some((item) => item.channelId === move.channelId)) ?? moves[0];
                const previous = openIssue(member);
                const lastConfirmedAtMs = previous?.code === "KEY_ROTATION_TIME_REQUIRED" ? previous.lastConfirmedAtMs
                  : stationLastSuccessAtMs ?? member.keyVerification?.verifiedAtMs;
                const sameTarget = previous?.code === "KEY_ROTATION_TIME_REQUIRED" && (previous.moves
                  ? JSON.stringify(previous.moves) === JSON.stringify(observedMoves)
                  : observedMoves.length === 1 && previous.channelId === channelId && previous.upstreamStationId === ref.stationId && previous.tokenId === Number(ref.tokenId));
                keyIssues.set(member.id, { code: "KEY_ROTATION_TIME_REQUIRED", channelId, upstreamStationId: ref.stationId, tokenId: Number(ref.tokenId),
                  sinceMs: lastConfirmedAtMs ?? previous?.sinceMs ?? reconciliationAccountingStart(member) ?? observedAt,
                  ...(lastConfirmedAtMs == null ? {} : { lastConfirmedAtMs }),
                  moves: observedMoves,
                  ...(previous?.multipleChanges || observedMoves.some(([, id]) => id == null)
                    || (previous?.code === "KEY_ROTATION_TIME_REQUIRED" && !sameTarget) ? { multipleChanges: true } : {}),
                  observedByMs: sameTarget ? previous.observedByMs ?? observedAt : observedAt });
              }
              pending = true;
            } else if (pendingMembers.length) {
              // 旧 Key 恢复时，哪怕又有渠道加入同组，也不能在确认中间时段前自动改组。
              for (const member of pendingMembers) {
                const previous = member.keyIssue;
                const current = channelKeyRef(identified.channels.find((item) => Number(item.channelId) === Number(previous.channelId)));
                if (current ? current.stationId !== previous.upstreamStationId || Number(current.tokenId) !== previous.tokenId : member.channels.length > 1) {
                  keyIssues.set(member.id, { ...previous, multipleChanges: true, tokenId: current ? Number(current.tokenId) : previous.tokenId, upstreamStationId: current?.stationId ?? previous.upstreamStationId, observedByMs: observedAt });
                }
              }
              pending = true;
            } else {
              await rebindCurrentKey({ ownStationId, channelId: channelIds[0] }, { identified, automatic: true });
              applied = true;
            }
          } else if (!rule.keyVerification?.version || rule.keyVerification.etag !== identified.etag) {
            const resource = resources.get(rule.upstreamStationId);
            if (!resource?.identity || canonicalBillingKey(upstreamStation(rule.upstreamStationId), resource.identity, rule.tokenId) !== rule.canonicalKey) {
              throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
            }
            const proof = await verifyKeyScope(rt, station, { stationId: rule.upstreamStationId, tokenId: rule.tokenId }, channelIds, { identified });
            if (ownStation()?.id !== ownStationId) break;
            await repository.recordKeyVerification(rule, proof);
            rule.keyVerification = proof;
          }
          for (const member of plan.affected) handled.add(member.id);
        } catch (error) {
          const denied = channelIds.find((id) => revealUpstreamByChannel.has(id));
          const unmatched = channelIds.find((id) => unmatchedChannelIds.has(id));
          const code = denied != null ? "KEY_INVALID_OR_DENIED" : unmatched != null ? "CHANNEL_KEY_UNMATCHED"
            : error.code === "COST_COVERAGE_UNKNOWN" ? error.code : "SOURCE_BINDING_UNCONFIRMED";
          const previous = openIssue(rule);
          const incomplete = (channelIds.length > 1 || previous?.moves?.length > 1)
            && channelIds.some((id) => !channelKeyRef(identified.channels.find((item) => Number(item.channelId) === id)));
          keyIssues.set(rule.id, previous?.code === "KEY_ROTATION_TIME_REQUIRED"
            ? { ...previous, ...(incomplete ? { multipleChanges: true } : {}) }
            : issueFor(rule, code, { channelId: denied ?? unmatched ?? channelIds[0] }));
          pending = true;
        }
      }
      const { confirmedAtMs: confirmedAt = identified.fetchedAtMs } = identified;
      if (!pending && confirmedAt != null && ownStation()?.id === ownStationId) await rt.store.setKeyAgentLastSuccessAt?.(ownStationId, confirmedAt)?.catch?.(() => {});
    }
    // 事项（持久化）：这一轮判断出来的写进去，解开了就清掉
    await Promise.all(enabled.filter((rule) => byOwnStation.has(rule.ownStationId)).map(async (rule) => {
      if (ownStation()?.id !== rule.ownStationId) return;
      const issue = keyIssues.get(rule.id) ?? null, previous = openIssue(rule);
      if (["code", "sinceMs", "observedByMs", "lastConfirmedAtMs", "channelId", "upstreamStationId", "tokenId", "multipleChanges"].some((field) => (issue?.[field] ?? null) !== (previous?.[field] ?? null))
        || JSON.stringify(issue?.moves) !== JSON.stringify(previous?.moves)) {
        if (await repository.markKeyIssue(rule.id, issue, rule)) clearBillingResults(rule.id);
        else {
          const latest = await repository.getRule(rule.id, { includeArchived: true }).catch(() => null);
          if (latest && latest.scopeVersion === rule.scopeVersion && latest.canonicalKey === rule.canonicalKey && !latest.archivedAt) {
            keyIssues.set(rule.id, latest.keyIssue ?? null);
            applied = true;
          } else staleKeyIssues.add(rule.id);
        }
      }
    }));
    return { keyIssues, keyAgentDown, staleKeyIssues, rules: applied ? await repository.listRules().catch(() => rules) : rules };
  }

  // 今天「有收入、Key 一点用量都没有」要连着多久才提醒换 Key（防上游账单晚到误报）
  const KEY_IDLE_TODAY_MS = 60 * 60 * 1000;

  async function queueBindingRecalculation(tx, ruleIds, before, invalidated) {
    for (const id of ruleIds) invalidated.add(id);
    const all = await tx.listRules({ includeArchived: true });
    const rule = all.find((item) => item.id === ruleIds[0]);
    if (!rule) return 0;
    const related = relatedAccountingRules(all, [...all.filter((item) => ruleIds.includes(item.id)),
      ...before.filter((item) => item.ownSource?.namespaceKey === rule.ownSource?.namespaceKey)]);
    const earliest = Math.min(...related.map((item) => reconciliationAccountingStart(item) ?? Date.now()));
    const now = Date.now(), firstMs = Math.max(earliest, shiftedDayStartInTz(now, -31, rule.timezone));
    let queuedDays = 0;
    const relatedIds = new Set(related.filter((item) => item.rotationEndMs == null).map((item) => item.id));
    const previous = rule.archivedAt && before.length
      ? new Map(currentAccountingRules(all.map((item) => item.id === before[0].id ? before[0] : item)).map((item) => [item.id, item]))
      : null;
    for (const target of currentAccountingRules(all).filter((item) => relatedIds.has(item.id) && isScopedBillingPolicy(item.billingPolicy))) {
      invalidated.add(target.id);
      if (previous?.has(target.id) && accountingBasis(previous.get(target.id)) === accountingBasis(target)) continue;
      const today = dayKeyInTz(now, target.timezone), first = dayKeyInTz(Math.max(firstMs, target.rotationStartMs ?? firstMs), target.timezone);
      const saved = all.find((item) => item.id === target.id);
      if (!target.archivedAt && target.rotationStartMs == null && firstMs < (reconciliationAccountingStart(saved) ?? Infinity)) {
        await tx.extendHistory(target.id, dayStartInTz(first, target.timezone));
      }
      const days = [];
      for (let day = first; day < today; day = shiftDayLabel(day, 1)) {
        const lastMs = target.rotationEndMs != null ? target.rotationEndMs - 1 : target.archivedAtMs;
        if (target.archivedAt && rotationBlocksWindow(target, day)) break;
        if (lastMs == null || day <= dayKeyInTz(lastMs, target.timezone)) days.push(day);
      }
      if (days.length) queuedDays += await tx.requestResettle(target.id, days, { reason: "current_binding", now });
    }
    return queuedDays;
  }

  async function writeAccountedBinding(write, before = null) {
    const invalidated = new Set();
    const result = await repository.bindingTransaction(async (tx) => {
      const saved = await write(tx);
      const queuedDays = saved ? await queueBindingRecalculation(tx, [saved.id], before ? [before] : [], invalidated) : 0;
      return { saved, queuedDays };
    });
    for (const id of invalidated) clearBillingResults(id);
    if (result.saved) rt._reconciliationPollKick?.();
    return result;
  }

  function stoppedRotationRules(allRules, ownId, namespace, channelIds, forceHandoff = false) {
    if (!namespace) return [];
    const inactiveIds = new Set(channelIds);
    for (const rule of allRules) {
      if (rule.ownStationId === ownId && rule.enabled && !rule.archivedAt) {
        for (const channel of rule.channels) inactiveIds.delete(Number(channel.channelId));
      }
    }
    return currentAccountingRules(allRules).filter((rule) => rule.ownStationId === ownId && rule.ownSource?.namespaceKey === namespace
      && rule.archivedAt && rule.rotationEndMs == null
      && (forceHandoff || rule.rotationStartMs != null || rotationBlocksWindow(rule, { endMs: Infinity })
        || dayKeyInTz(rule.archivedAtMs, rule.timezone) < dayKeyInTz(Date.now(), rule.timezone))
      && rule.accountingScope.channels.some((channel) => inactiveIds.has(Number(channel.channelId))));
  }

  function reusedKeyBoundary(all, group) {
    if (!group.canonicalKey) return null;
    const sameSource = all.filter((rule) => rule.ownStationId === group.ownStationId && rule.ownSource?.namespaceKey === group.ownSource?.namespaceKey);
    const peers = sameSource.filter((rule) => rule.canonicalKey === group.canonicalKey);
    if (sameSource.some((rule) => rule.rotationEndMs != null && rule.channels.some(({ channelId }) =>
      group.channels.some((channel) => channel.channelId === channelId)
      && !sameSource.some((active) => active.enabled && !active.archivedAt && active.rotationStartMs >= rule.rotationEndMs
        && active.channels.some((channel) => channel.channelId === channelId))))) return Date.now();
    if (peers.some((rule) => rule.enabled && !rule.archivedAt)) return null;
    const channelIds = new Set(group.channels.map((channel) => channel.channelId));
    const retained = currentAccountingRules(sameSource).filter((rule) => rule.archivedAt && rule.canonicalKey === group.canonicalKey);
    return peers.some((rule) => rule.rotationEndMs != null || rule.archivedAt
      && [...channelIds].some((id) => !rule.channels.some((channel) => channel.channelId === id)))
      || retained.some((rule) => rule.accountingScope.channels.some((channel) => !channelIds.has(channel.channelId))) ? Date.now() : null;
  }

  async function writeBindingGroups(affected, groups, {
    stopped, rotationAtMs = null, effectiveAtMs, historyFromMs, clearOptouts, guard, verifyRules, archiveSuccessorsAt = null,
  }) {
    let queuedDays = 0;
    const invalidated = new Set(affected.map((rule) => rule.id));
    const saved = await repository.bindingTransaction(async (tx) => {
      const all = verifyRules ? await verifyRules(tx) : await tx.listRules({ includeArchived: true, lockOwnStationId: groups[0].ownStationId });
      stopped = stopped.map(({ id }) => {
        const rule = all.find((item) => item.id === id);
        if (!rule?.archivedAt || rule.rotationEndMs != null) throw staleScope();
        return rule;
      });
      if (stopped.length) {
        const now = Date.now();
        rotationAtMs ??= effectiveAtMs ?? now;
        if (!Number.isSafeInteger(rotationAtMs) || rotationAtMs > now || (archiveSuccessorsAt == null && stopped.some((rule) => rotationAtMs < rule.archivedAtMs))) {
          throw codedError("KEY_ROTATION_TIME_INVALID", "重新绑定的时间不能早于停算时间或晚于现在");
        }
      }
      if (rotationAtMs != null) {
        const archivedPeers = new Set(all.filter((rule) => rule.archivedAt && rule.canonicalKey
          && groups.some((group) => rule.canonicalKey === group.canonicalKey && rule.ownStationId === group.ownStationId
            && rule.ownSource?.namespaceKey === group.ownSource?.namespaceKey)).map((rule) => rule.id));
        const ids = new Set(stopped.map((rule) => rule.id));
        const accounting = currentAccountingRules(all);
        const byId = new Map(accounting.map((rule) => [rule.id, rule]));
        if (effectiveAtMs != null && all.some((rule) => archivedPeers.has(rule.id) && (archiveSuccessorsAt == null || !ids.has(rule.id))
          && rotationAtMs < (rule.rotationEndMs ?? rule.archivedAtMs)
          && (archiveSuccessorsAt ?? Infinity) > (reconciliationAccountingStart(byId.get(rule.id) ?? rule) ?? -Infinity))) {
          throw codedError("KEY_ROTATION_TIME_INVALID", "这把 Key 在该时刻仍由停算前的绑定使用，请确认实际交接时间");
        }
        const reused = archiveSuccessorsAt == null ? accounting.filter((rule) => archivedPeers.has(rule.id) && !ids.has(rule.id)
          && rule.rotationEndMs == null && rule.accountingScope.costRuleId === rule.id
          && rule.archivedAtMs <= rotationAtMs && rotationAtMs < shiftedDayStartInTz(rule.archivedAtMs, 1, rule.timezone)) : [];
        stopped = [...stopped, ...reused];
        if (effectiveAtMs != null && archiveSuccessorsAt == null && stopped.some((rule) => rotationBlocksWindow(rule, { endMs: Infinity }))) {
          throw codedError("KEY_ROTATION_TIME_INVALID", "请先确认停算前的换 Key 时间");
        }
      }
      const stoppedPredecessors = stopped.map((rule) => ({ id: rule.id,
        endMs: Math.min(rotationAtMs, shiftedDayStartInTz(rule.archivedAtMs, 1, rule.timezone)),
        releasedSinceMs: archiveSuccessorsAt == null ? releasedRotationSince(rule.keyIssue) : null }));
      for (const rule of stopped) invalidated.add(rule.id);
      groups = groups.map((group) => {
        const prior = all.filter((rule) => rule.canonicalKey === group.canonicalKey && rule.keyNameHistory?.[group.canonicalKey])
          .map((rule) => rule.keyNameHistory[group.canonicalKey]).sort((a, b) => b.observedAt - a.observedAt)[0];
        return prior ? { ...group, keyNameHistory: { [group.canonicalKey]: prior } } : group;
      });
      return regroupInTransaction(tx, affected, groups, { historyFromMs, rotationAtMs, stoppedPredecessors, clearOptouts, guard, archiveSuccessorsAt,
        enqueue: async (tx, next) => {
          queuedDays += await queueBindingRecalculation(tx, next.map((rule) => rule.id), affected, invalidated);
        },
        enqueueRotation: async (tx, { boundary: cut, previous, saved: next, stoppedPredecessors = [] }) => {
          const now = Date.now();
          const ends = new Map([...previous.map((rule) => [rule.id, cut]), ...stoppedPredecessors.map(({ id, endMs }) => [id, endMs])]);
          const changed = [...previous, ...stopped, ...next];
          const current = currentAccountingRules(await tx.listRules({ includeArchived: true }));
          const sub2Keys = new Set(changed.filter((rule) => rule.provider === "sub2api").map((rule) => rule.canonicalKey));
          const peers = current.filter((rule) => sub2Keys.has(rule.canonicalKey) && !changed.some((item) => item.id === rule.id));
          for (const target of [...changed, ...peers]) {
            invalidated.add(target.id);
            const end = ends.get(target.id);
            const day = dayKeyInTz(end ?? cut, target.timezone), today = dayKeyInTz(now, target.timezone);
            const days = [];
            if (end != null) {
              if (day < today && end > dayStartInTz(day, target.timezone) && end > (target.rotationStartMs ?? -Infinity)) days.push(day);
            } else {
              const last = archiveSuccessorsAt == null || !next.some((rule) => rule.id === target.id) ? today
                : shiftDayLabel(dayKeyInTz(archiveSuccessorsAt, target.timezone), 1);
              for (let date = day; date < today && date < last; date = shiftDayLabel(date, 1)) days.push(date);
            }
            const effective = days.filter((date) => {
              const startMs = dayStartInTz(date, target.timezone);
              const rule = current.find((item) => item.id === target.id);
              return rule && accountingWindow(rule, { startMs, endMs: shiftedDayStartInTz(startMs, 1, target.timezone), timezone: target.timezone });
            });
            if (effective.length) queuedDays += await tx.requestResettle(target.id, effective, { reason: "key_rotation", now });
          }
        } });
    });
    for (const id of invalidated) clearBillingResults(id);
    for (const rule of saved) clearBillingResults(rule.id);
    rt._reconciliationPollKick?.();
    return { saved, queuedDays };
  }

  async function releaseStoppedKeyIssue({ ownStationId, channelId, expectedRuleId, namespace }) {
    return serializeWrite(async () => {
      const own = ownStation();
      if (!own || own.id !== ownStationId) throw codedError("OWN_STATION_UNSET", OWN_STATION_UNSET);
      const version = stationBusinessVersion(own);
      const affectedPeers = (rules, stopped) => {
        const sameSource = rules.filter((rule) => rule.ownStationId === own.id && rule.ownSource?.namespaceKey === namespace);
        const channels = new Set(sameSource.filter((rule) => rule.id === stopped.id
          || (rule.archivedAt && rule.keyIssue?.code === RELEASED_ROTATION_ISSUE))
          .flatMap((rule) => rule.channels.map((channel) => channel.channelId)));
        for (const rule of sameSource) {
          if (rule.id === stopped.id || rule.keyIssue?.code !== "KEY_ROTATION_TIME_REQUIRED") continue;
          for (const channel of rule.channels) channels.delete(channel.channelId);
        }
        return sameSource.filter((peer) => {
          const issue = peer.keyIssue;
          if (!peer.enabled || peer.archivedAt || issue?.code !== "KEY_ROTATION_TIME_REQUIRED") return false;
          const moves = issue.moves ?? [[issue.channelId, issue.upstreamStationId, issue.tokenId]];
          return moves.every(([id]) => channels.has(id)) && moves.some(([, stationId, tokenId]) =>
            stationId === peer.upstreamStationId && Number(tokenId) === peer.tokenId);
        });
      };
      const before = await repository.getRule(expectedRuleId, { includeArchived: true });
      if (!before?.archivedAt || before.rotationEndMs != null || before.ownStationId !== own.id
        || before.ownSource?.namespaceKey !== namespace || before.keyIssue?.code !== "KEY_ROTATION_TIME_REQUIRED"
        || !before.channels.some((channel) => channel.channelId === channelId)) throw staleScope();
      const candidatePeers = affectedPeers(await repository.listRules({ includeArchived: true }), before);
      const identified = candidatePeers.length ? await identifyKeyBindings(rt, own, { fresh: true,
        requiredChannelIds: candidatePeers.flatMap((peer) => peer.channels.map((channel) => channel.channelId)) }) : null;
      const release = () => repository.bindingTransaction(async (tx) => {
        const rules = await tx.listRules({ includeArchived: true, lockOwnStationId: own.id });
        const rule = rules.find((item) => item.id === expectedRuleId);
        if (stationBusinessVersion(upstreamStation(own.id)) !== version || !rule?.archivedAt || rule.rotationEndMs != null
          || rule.ownSource?.namespaceKey !== namespace || rule.keyIssue?.code !== "KEY_ROTATION_TIME_REQUIRED"
          || !rule.channels.some((channel) => channel.channelId === channelId)) throw staleScope();
        const peers = affectedPeers(rules, rule);
        if (peers.length && (!identified?.ok || identified.stale || !identified.channels)) {
          throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
        }
        const byChannel = new Map((identified?.channels ?? []).map((channel) => [Number(channel.channelId), channelKeyRef(channel)]));
        const now = Date.now(), stoppedEnd = Math.min(now, shiftedDayStartInTz(rule.archivedAtMs, 1, rule.timezone));
        if (!await tx.closeStoppedRotation(rule.id, stoppedEnd, { releasedSinceMs: releasedRotationSince(rule.keyIssue) })) throw staleScope();
        const changed = [rule.id];
        for (const peer of peers) {
          const refs = peer.channels.map((channel) => byChannel.get(channel.channelId));
          if (refs.some((ref) => !ref)) throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
          if (refs.some((ref) => ref.stationId !== peer.upstreamStationId || Number(ref.tokenId) !== peer.tokenId)) continue;
          const initialRatio = (await tx.listSegments(peer.id)).at(-1)?.ratio ?? null;
          if (!await tx.archiveRule(peer.id, { now }) || !await tx.closeStoppedRotation(peer.id, now, { releasedSinceMs: releasedRotationSince(peer.keyIssue) })) throw staleScope();
          const next = await tx.createRule({ ...peer, initialRatio }, { rotationStartMs: now });
          try {
            assertChannelKeyScope(identified, refs[0], peer.channels.map((channel) => channel.channelId));
          } catch (error) {
            if (!["COST_COVERAGE_UNKNOWN", "KEY_SHARED_WITH_MULTI_KEY"].includes(error.code)) throw error;
            // 整把 Key 仍有未恢复的渠道在用时，先等下一轮确认覆盖，避免把它的用量记给本组。
            await tx.markKeyIssue(next.id, { code: error.code, sinceMs: now });
          }
          changed.push(peer.id, next.id);
        }
        return changed;
      });
      const changed = await withSourceLock(null, () => rt.store.withStationLocks ? rt.store.withStationLocks([own.id], release) : release());
      for (const id of changed) clearBillingResults(id);
      rt._reconciliationPollKick?.();
      return { changed: true, released: true, ruleId: expectedRuleId, queuedDays: 0 };
    });
  }

  async function rebindCurrentKey({ ownStationId, channelId, upstreamStationId = null, tokenId = null, changeMode, expectedRuleId, effectiveAtMs }, { identified = null, automatic = false } = {}) {
    return serializeWrite(async () => {
      const own = ownStation();
      if (!own || own.id !== ownStationId) throw codedError("OWN_STATION_UNSET", OWN_STATION_UNSET);
      const versions = new Map([[own.id, stationBusinessVersion(own)]]);
      const guard = () => {
        if ([...versions].some(([id, version]) => stationBusinessVersion(upstreamStation(id)) !== version)) throw staleScope();
      };
      const withLocks = (write) => withSourceLock(null, () => rt.store.withStationLocks
        ? rt.store.withStationLocks([...versions.keys()], write) : write());
      identified ||= await identifyKeyBindings(rt, own, {
        fresh: true,
        requiredChannelIds: [Number(channelId)],
        ...(upstreamStationId ? { explicitUpstreamIds: { [Number(channelId)]: upstreamStationId } } : {}),
      });
      if (!identified.ok || identified.stale || !identified.channels) {
        const code = !identified.ok && identified.code ? identified.code : "KEY_AGENT_UNAVAILABLE";
        throw codedError(code, errorText({ code }));
      }
      const ref = channelKeyRef(identified.channels.find((channel) => Number(channel.channelId) === Number(channelId)));
      if (!ref || (upstreamStationId && ref.stationId !== upstreamStationId) || (tokenId != null && Number(ref.tokenId) !== Number(tokenId))) {
        const revealDenied = !ref && identified.revealIssues?.some((issue) => (issue.channelIds || []).includes(Number(channelId)));
        const code = revealDenied ? "KEY_REVEAL_DENIED" : "CHANNEL_KEY_MISMATCH";
        throw codedError(code, errorText({ code }));
      }
      const known = await repository.listRules({ includeArchived: true });
      const ownRules = known.filter((rule) => rule.ownStationId === own.id);
      const rules = ownRules.filter((rule) => rule.enabled && !rule.archivedAt);
      const hasChannel = (rule) => rule.channels.some((item) => Number(item.channelId) === Number(channelId));
      const active = rules.find(hasChannel);
      const stoppedIssue = !active && changeMode === "rotate" ? ownRules.find((rule) => rule.id === expectedRuleId
        && rule.archivedAt && rule.rotationEndMs == null && rotationBlocksWindow(rule, { endMs: Infinity }) && hasChannel(rule)) : null;
      const bound = active || stoppedIssue;
      const basis = (items) => JSON.stringify(items.map((rule) => [rule.id, reconciliationScopeFingerprint(rule, []),
        rule.rotationStartMs, rule.rotationEndMs, rule.archivedAtMs, rule.enabled, rule.keyIssue])
        .sort((a, b) => a[0].localeCompare(b[0])));
      const verifyRules = async (tx) => {
        const current = await tx.listRules({ includeArchived: true, lockOwnStationId: own.id });
        if (basis(current) !== basis(ownRules)) throw staleScope();
        return current;
      };
      if (changeMode != null && !["rotate", "correct"].includes(changeMode)) throw codedError("INVALID_REQUEST", "请选择换 Key 的处理方式");
      if (expectedRuleId != null && expectedRuleId !== bound?.id && changeMode === "rotate" && effectiveAtMs != null
        && bound?.rotationStartMs === effectiveAtMs && bound.upstreamStationId === ref.stationId && Number(bound.tokenId) === Number(ref.tokenId)) {
        const previous = await repository.getRule(expectedRuleId, { includeArchived: true });
        if (previous?.ownStationId === own.id && previous.rotationEndMs === effectiveAtMs && previous.channels.some((item) => Number(item.channelId) === Number(channelId))) {
          return { changed: false, ruleId: bound.id, queuedDays: 0 };
        }
      }
      if ((changeMode != null && !expectedRuleId) || (expectedRuleId != null && expectedRuleId !== bound?.id)) {
        throw codedError("STALE_SCOPE", "渠道绑定已变化，请刷新后重新确认");
      }
      const rotates = !!bound && !automatic && changeMode !== "correct";
      const optouts = automatic ? new Set((await repository.listChannelOptouts(own.id)).map((row) => Number(row.channelId))) : new Set();
      const plan = planChannelKeyBindings(stoppedIssue ? [...rules, { ...stoppedIssue, archivedAt: null, enabled: true }] : rules, identified, [Number(channelId)], optouts);
      if (stoppedIssue && (!plan.changed || plan.affected.some((member) => member.id !== stoppedIssue.id))) {
        throw codedError("KEY_ROTATION_TIME_INVALID", "停算前的换 Key 无法与其他绑定一起确认");
      }
      for (const id of new Set([...plan.affected.map((rule) => rule.upstreamStationId), ...plan.groups.map((group) => group.ref.stationId)])) {
        versions.set(id, stationBusinessVersion(upstreamStation(id)));
      }
      const pendingRotations = plan.affected.map((rule) => rule.keyIssue).filter((issue) => issue?.code === "KEY_ROTATION_TIME_REQUIRED");
      if (rotates && pendingRotations.some((issue) => {
        const actual = channelKeyRef(identified.channels.find((channel) => Number(channel.channelId) === Number(issue.channelId)));
        return issue.multipleChanges || (issue.moves && JSON.stringify(issue.moves) !== JSON.stringify(rotationMovesOf(plan.affected, identified)))
          || !actual || actual.stationId !== issue.upstreamStationId || Number(actual.tokenId) !== issue.tokenId;
      })) {
        throw codedError("KEY_ROTATION_TIME_INVALID", "待确认期间观测到多次变化，无法用一个时间还原这些账单");
      }
      const [catalogue, identity] = await Promise.all([ownChannelsFor(own, { force: true }), queryAccountIdentity(own)]);
      const source = ownSourceFor(own, identity), byId = new Map(catalogue.map((channel) => [Number(channel.id), channel]));
      if (plan.affected.some((rule) => rule.ownSource && rule.ownSource.namespaceKey !== source.namespaceKey)) {
        throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
      }
      if (!plan.changed) {
        const current = plan.affected.find((rule) => rule.channels.some((channel) => Number(channel.channelId) === Number(channelId)));
        const upstream = upstreamStation(ref.stationId), metadata = await metadataFor(upstream, { force: !automatic, timezone: current.timezone });
        if (current.canonicalKey && canonicalBillingKey(upstream, metadata, ref.tokenId) === current.canonicalKey && current.ownSource?.namespaceKey === source.namespaceKey) {
          bindingToken(metadata, ref.tokenId);
          const correcting = changeMode === "correct" && current.keyIssue?.code === "KEY_ROTATION_TIME_REQUIRED";
          if (automatic) return { changed: false, ruleId: current.id, queuedDays: 0 };
          return withLocks(async () => {
            const { queuedDays } = await writeAccountedBinding(async (tx) => {
              await verifyRules(tx);
              guard();
              await tx.removeChannelOptouts(own.id, plan.groups.flatMap((group) => group.channelIds));
              if (!correcting) return null;
              await tx.markKeyIssue(current.id, null);
              return tx.getRule(current.id);
            });
            return { changed: correcting, ruleId: current.id, queuedDays };
          });
        }
      }
      let rotationAtMs = null;
      if (rotates) {
        const now = Date.now();
        rotationAtMs = effectiveAtMs ?? (pendingRotations.length ? null : now);
        const first = Math.max(...plan.affected.map((member) => member.rotationStartMs ?? reconciliationAccountingStart(member) ?? 0));
        if (!Number.isSafeInteger(rotationAtMs) || rotationAtMs < first || rotationAtMs > (stoppedIssue?.archivedAtMs ?? now) ||
          pendingRotations.some((issue) => rotationAtMs < (issue.lastConfirmedAtMs ?? -Infinity) || rotationAtMs > (issue.observedByMs ?? Infinity))) {
          throw codedError("KEY_ROTATION_TIME_INVALID", "请确认实际换 Key 的时间，时间须在原绑定有效期和已观察到的范围内");
        }
      }
      const groups = [];
      for (const group of plan.groups) {
        const upstream = upstreamStation(group.ref.stationId);
        if (!billingStation(upstream)) throw codedError("UPSTREAM_NOT_FOUND", "找不到这个上游");
        const metadata = await metadataFor(upstream, { force: true, timezone: businessTimeZone() });
        const token = bindingToken(metadata, group.ref.tokenId);
        const canonicalKey = canonicalBillingKey(upstream, metadata, token.id);
        if (!canonicalKey) throw codedError("COST_OWNER_UNVERIFIED", issueText("COST_OWNER_UNVERIFIED"));
        const prior = plan.affected.find((rule) => rule.upstreamStationId === upstream.id && Number(rule.tokenId) === Number(token.id));
        const onlyMine = !upstream.accountUse || upstream.accountUse === "only_mine";
        groups.push({ upstreamStationId: upstream.id, ownStationId: own.id, tokenId: token.id, tokenName: token.name, fixedGroup: token.group,
          initialRatio: metadata.groups?.[token.group]?.ratio ?? null, timezone: prior?.timezone || businessTimeZone(), enabled: true,
          provider: metadata.platform, canonicalKey, ownSource: source, billingPolicy: "immediate",
          costCoverage: prior?.costCoverage ?? (onlyMine ? "complete" : "unknown"),
          coverageDeclaration: prior?.coverageDeclaration ?? normalizeCoverageDeclaration({ answer: onlyMine ? "none" : "unknown" }),
          keyVerification: await verifyKeyScope(rt, own, group.ref, group.channelIds, { identified }),
          sourceBinding: Object.fromEntries(group.channelIds.flatMap((id) => {
            const revision = rt.onboardingSource?.getSourceCatalogue?.()?.channels?.find((channel) => Number(channel.id) === id)?.revision;
            return revision ? [[id, revision]] : [];
          })),
          channels: group.channelIds.map((id) => ({ channelId: id, name: String(byId.get(id)?.name || `渠道 #${id}`) })) });
      }
      const allRules = known;
      const selectedIds = new Set(plan.groups.flatMap((group) => group.channelIds));
      if (rotationAtMs == null) {
        rotationAtMs = groups.map((group) => reusedKeyBoundary(allRules, group)).find((at) => at != null) ?? null;
      }
      const stopped = stoppedIssue ? [stoppedIssue] : stoppedRotationRules(allRules, own.id, source.namespaceKey, selectedIds, rotationAtMs != null);
      const related = relatedAccountingRules(allRules, allRules.filter((rule) => rule.ownStationId === own.id && rule.ownSource?.namespaceKey === source.namespaceKey
        && rule.rotationEndMs == null && rule.channels.some((channel) => selectedIds.has(channel.channelId))));
      const historyFromMs = related.length ? Math.min(...related.map((rule) => reconciliationAccountingStart(rule) ?? Date.now())) : dayStartInTz(dayKeyInTz(Date.now(), businessTimeZone()), businessTimeZone());
      const { saved, queuedDays } = await withLocks(() => writeBindingGroups(stoppedIssue ? [] : plan.affected, groups, {
        stopped, rotationAtMs, effectiveAtMs, historyFromMs, clearOptouts: !automatic && !stoppedIssue,
        archiveSuccessorsAt: stoppedIssue?.archivedAtMs, guard, verifyRules,
      }));
      return { changed: true, ruleId: saved.find((rule) => rule.channels.some((channel) => Number(channel.channelId) === Number(channelId))).id,
        ruleIds: saved.map((rule) => rule.id), queuedDays };
    });
  }

  async function changeRuleKeyManual(ruleId, tokenId, { reopen = false, changeMode, effectiveAtMs, expectedRuleId = ruleId } = {}) {
    const rule = await repository.getRule(ruleId, { includeArchived: reopen });
    if (!rule || (reopen ? !rule.archivedAt : !rule.enabled || rule.archivedAt)) throw ruleNotFound();
    return rebindCurrentKey({ ownStationId: rule.ownStationId, channelId: rule.channels[0].channelId, upstreamStationId: rule.upstreamStationId, tokenId,
      changeMode, effectiveAtMs, expectedRuleId: reopen ? undefined : expectedRuleId });
  }

  // 绑定、换 Key 时当场核用量（小窗口里选中一把 Key 时查）：这个渠道最近 24 小时有收入、这把 Key 最近 24 小时在上游一点用量都没有 → idle: true（页面在下拉框下面提醒，不拦）。
  // 渠道收入读已经存着的自营站点小时桶（不读用户站），没有桶（「算应付成本」关着、整站日志没追平、桶没覆盖到这段窗口）就不判；
  // 没收入就不用问上游；有收入才查这把 Key 的用量：一个 stat 请求，读的是上游。同一把 Key（同一个渠道、同一个上游）1 分钟内不重复读。
  // 查不到（上游读失败、Key 不在目录里、没有桶）返回 { checked: false, idle: false }，不报错。Sub2API 只能按自然日读，从昨天零点读到现在
  const KEY_USAGE_CHECK_CACHE_MS = 60000;
  const keyUsageChecks = new Map();
  async function channelRevenueFromBuckets(own, channelId, fromMs, toMs) {
    if (rt.store?.settings?.expectedCost !== true) return null; // 桶只有「算应付成本」开着才有
    const store = ownLogStore || rt._ownLogStore;
    if (!store) return null;
    const cursor = await store.getCursor(own.id).catch(() => null);
    if (!cursor || cursor.coveredFromMs > fromMs || cursor.coveredToMs < toMs - OWN_LOAD.BUCKET_TODAY_MAX_LAG_MS) return null;
    if (cursor.disabledFromMs != null && cursor.disabledToMs != null && cursor.disabledFromMs < toMs && cursor.disabledToMs > fromMs) return null;
    let units = 0;
    for (const bucket of await store.listBuckets(own.id, fromMs, Math.ceil(toMs / OWN_LOG_SLOT_MS) * OWN_LOG_SLOT_MS)) if (bucket.channelId === Number(channelId)) units += bucket.quota - bucket.adminQuota - bucket.testQuota;
    return units;
  }
  async function checkKeyUsage({ ownStationId, channelId, upstreamStationId, tokenId }) {
    const unknown = { checked: false, idle: false };
    const own = ownStation();
    if (!own || own.id !== ownStationId) return unknown;
    const key = [ownStationId, credentialFingerprint(own), channelId, upstreamStationId, tokenId].join("|");
    const hit = keyUsageChecks.get(key);
    if (hit && Date.now() - hit.at < KEY_USAGE_CHECK_CACHE_MS) return hit.promise;
    const promise = (async () => {
      const configured = upstreamStation(upstreamStationId);
      if (!configured || !billingStation(configured) || !Number.isInteger(Number(channelId)) || !Number.isInteger(Number(tokenId))) return unknown;
      const now = Date.now(), tz = businessTimeZone();
      const sub2 = configured.type !== "newapi";
      const fromMs = sub2 ? dayStartInTz(shiftDayLabel(dayKeyInTz(now, tz), -1), tz) : Math.floor((now - 24 * 3600000) / OWN_LOG_SLOT_MS) * OWN_LOG_SLOT_MS;
      const revenue = await channelRevenueFromBuckets(own, channelId, fromMs, now).catch(() => null);
      if (revenue == null) return unknown;
      if (!(revenue > 0)) return { checked: true, idle: false }; // 这个渠道最近没有收入：不用问上游
      const upstream = { ...configured };
      const metadata = await metadataFor(upstream, {}); // 和小窗口刚读过的 Key 目录是同一份缓存（getUpstreamKeys，5 分钟），不另读
      const token = metadata?.tokens?.find((item) => item.id === Number(tokenId));
      if (!token) return unknown;
      const rule = upstream.type === "newapi" ? await knownRuleForKey(upstream, metadata, token.id) : null;
      const stat = await upstreamWindowFor(upstream, metadata, token, { startMs: fromMs, endMs: now, timezone: tz }, { readOnly: true, rule });
      if (stat.state === "pending") return unknown;
      const used = [stat?.amountUsd, stat?.knownAmountUsd, stat?.quotaUnits].some((value) => Number(value) > 0);
      return { checked: true, idle: !used };
    })().catch(() => unknown);
    keyUsageChecks.set(key, { at: Date.now(), promise });
    // 不缓存没查成的（下一次选还可以再试）；表别长大：留最近 50 个
    promise.then((result) => { if (!result.checked && keyUsageChecks.get(key)?.promise === promise) keyUsageChecks.delete(key); });
    while (keyUsageChecks.size > 50) keyUsageChecks.delete(keyUsageChecks.keys().next().value);
    return promise;
  }

  async function autoStartRound() {
    if (!rt.channelOnboarding) return;
    const profit = (rt.channelProfit ||= createChannelProfitModule(rt));
    const own = ownStation();
    if (own && keyAgentConfigOf(own)) await profit.autoStart(own.id).catch(() => {});
  }

  // 这一版还不算利润的渠道（只提示、不进需处理）：用的 Key 在两个上游里都有（用户的接法里只有这一种）。
  // 问渠道利润模块要（识别结果有 4 分钟缓存，读取服务连不上就当没有）；写在每日利润表下面那一句里
  const UNSUPPORTED_REASONS = new Set(["KEY_IN_OTHER_UPSTREAM"]);
  async function unsupportedChannels({ cacheOnly = false, own = ownStation() } = {}) {
    if (!rt.channelOnboarding) return [];
    const profit = (rt.channelProfit ||= createChannelProfitModule(rt));
    const out = [];
    if (isActiveOwnStation(own) && own.type === "newapi" && keyAgentConfigOf(own)) {
      const state = await profit.status(own.id, cacheOnly ? { cacheOnly: true } : {}).catch(() => null);
      if (!state?.ok) return out;
      for (const channel of state.channels) {
        // 在算的渠道 Key 换到了另一个已经加了的上游里（movedToUpstreamId），和 Key 在两个上游里都有的（blocked），都是「这一版还不算」
        const upstreamIds = channel.state === "running" ? (channel.movedToUpstreamId ? [channel.movedToUpstreamId] : null) : channel.state === "blocked" && UNSUPPORTED_REASONS.has(channel.reason) ? channel.upstreamStationIds || [] : null;
        if (!upstreamIds) continue;
        out.push({ channelId: channel.channelId, name: channel.name, reason: "KEY_IN_OTHER_UPSTREAM", upstreamNames: upstreamIds.map((id) => rt.store.get(id)?.name).filter(Boolean) });
      }
    }
    return out;
  }

  // 页面「刷新」（观测）强制重读 Key 目录和账号身份；只读查询用 5 分钟缓存。
  // 轮询（poll）按时间重读：分组和 Key 目录 5 分钟、身份和 /api/status 30 分钟（自营站点的身份也是 30 分钟）；
  // 记在 staleMetadata 里的上游这一轮强制全部重读：出了异常的、这一轮要结账的（refreshDue 放进来），读成功才清掉记号。
  // cacheOnly（每日利润页）：一个请求都不发，目录和身份只取缓存里的（不管多旧，轮询会按时刷新），缓存里没有就当读不到；不核对 Key 识别
  async function ownerRegistryFor(rules, selected, { knownRules = rules, observe = true, poll = false, cacheOnly = false, accountingRules = currentAccountingRules([...rules, ...selected.filter((rule) => !rules.some((item) => item.id === rule.id))]) } = {}) {
    // expectedOwnerState 是全部绑定的指纹，只用来作结果缓存的版本；写快照时核对、加锁只看这条绑定同一把 Key 的那一组（ownerScopeFor）
    const billingSource = { ...billingSourceState(), expectedOwnerState: reconciliationOwnerRuleState(rules), ownerRules: rules };
    const selectedIds = new Set(selected.map((rule) => rule.id));
    // 已解除的绑定（补结解除前的日子，C3）只出现在 selected 里：读它们上游的元数据和身份，但不当别的绑定的成本主人
    const currentOwn = ownStation();
    const collectParticipants = () => [...rules.filter((rule) => rule.enabled || selectedIds.has(rule.id)), ...selected.filter((rule) => rule.archivedAt)]
      .filter((rule) => {
        if (rule.ownStationId === currentOwn?.id) return true;
        const configured = upstreamStation(rule.ownStationId);
        return !configured?.isOwn && !configured?.archivedAt;
      });
    let participants = collectParticipants();
    const stationIds = [...new Set(participants.flatMap((rule) => rule.ownStationId === currentOwn?.id
      ? [rule.upstreamStationId, rule.ownStationId] : [rule.upstreamStationId]))].sort();
    const resources = new Map(await mapWithConcurrency(stationIds, 4, async (id) => {
      const configured = upstreamStation(id);
      const station = configured && { ...configured };
      const resourceVersion = stationBusinessVersion(station);
      let reused = false;
      try {
        if (!station || (station.isOwn && station.id !== currentOwn?.id)) throw codedError("COST_OWNER_UNVERIFIED", issueText("COST_OWNER_UNVERIFIED"));
        const timezone = selected.find((rule) => rule.upstreamStationId === id)?.timezone
          || participants.find((rule) => rule.upstreamStationId === id)?.timezone || "Asia/Shanghai";
        if (cacheOnly) {
          const credential = credentialFingerprint(station), peek = metadataCache.get(`${id}:${canonicalTimeZone(timezone)}`), peekIdentity = identityCache.get(id);
          const metadata = peek?.credential === credential ? peek.value : null;
          const identity = metadata ? { provider: metadata.platform, baseUrl: onboardingBaseUrl(station.baseUrl), accountId: String(metadata.accountId ?? metadata.userId) }
            : peekIdentity?.credential === credential ? peekIdentity.value : null;
          return [id, Object.freeze({ station, resourceVersion, metadata, identity: identity && Object.freeze(identity), identityReused: true, error: identity ? null : metadataFailures.get(id)?.error ?? codedError("PENDING", issueText("PENDING")) })];
        }
        // 轮询：这个上游目录 / 身份刚读失败过，退避期里不再读（沿用上次的失败原因），免得慢的上游每轮都让这一轮多等一次超时
        const failure = poll ? metadataFailures.get(id) : null;
        if (failure && failure.credential === credentialFingerprint(station) && Date.now() < failure.retryAt) return [id, Object.freeze({ station, resourceVersion, metadata: null, identity: null, identityReused: false, error: failure.error })];
        const force = observe && (!poll || staleMetadata.has(id));
        reused = poll && !force;
        const read = billingStation(station) ? await readMetadata(station, { force, timezone, reuseIdentity: poll }) : null;
        const metadata = read?.value ?? null;
        const identity = metadata ? { provider: metadata.platform, baseUrl: onboardingBaseUrl(station.baseUrl), accountId: String(metadata.accountId ?? metadata.userId) }
          : await identityFor(station, { force, maxAgeMs: poll ? IDENTITY_TTL_MS : CATALOGUE_TTL_MS });
        if (force) staleMetadata.delete(id);
        metadataFailures.delete(id);
        return [id, Object.freeze({ station, resourceVersion, metadata, identity: Object.freeze(identity), identityReused: poll && !!read?.identityReused, error: null })];
      } catch (error) {
        if (station && poll) {
          const count = (metadataFailures.get(id)?.count || 0) + 1;
          metadataFailures.set(id, { count, error, credential: credentialFingerprint(station), retryAt: Date.now() + Math.min(METADATA_BACKOFF_BASE_MS * 2 ** (count - 1), METADATA_BACKOFF_MAX_MS) });
        }
        // 轮询拿沿用的身份读失败（比如账号换了、目录归属对不上）：下一轮全部重读，不要每轮拿旧身份再失败
        if (reused) staleMetadata.add(id);
        return [id, Object.freeze({ station, resourceVersion, metadata: null, identity: null, identityReused: reused, error })];
      }
    }));
    // 只读查询（页面只读、evaluate）不检测：identifyChannelsCached 本身有 4 分钟缓存，但这里额外按 observe 收一道，
    // 不让纯读页面的请求触发检测逻辑；真正会出问题的场景已经有定期的观测/轮询在跑，不差这一次。
    // 放在算成本主人、写账本的版本指纹之前：这一轮真的换了 Key（rules.token_id、canonical_key 变了）就重新读绑定，
    // 后面用的都是换完以后的，不会这一轮拿着旧的 token_id 判重复、核对版本
    let keyIssues = new Map(), keyAgentDown = new Map(), staleKeyIssues = new Set();
    if (observe) {
      const round = await keyAgentRoundFor(rules, resources);
      keyIssues = round.keyIssues;
      keyAgentDown = round.keyAgentDown;
      staleKeyIssues = round.staleKeyIssues;
      if (round.rules !== rules) {
        rules = round.rules;
        accountingRules = currentAccountingRules(await repository.listRules({ includeArchived: true }));
        billingSource.expectedOwnerState = reconciliationOwnerRuleState(rules);
        billingSource.ownerRules = rules;
        participants = collectParticipants();
      }
    }
    billingSource.ownerVersion = createHash("sha256").update(JSON.stringify([billingSource.version, billingSource.expectedOwnerState,
      stationIds.map((id) => {
        const { identity, metadata } = resources.get(id);
        return [id, identity, metadata?.quotaPerUnit ?? null, metadata?.groupsAvailable ?? null,
          Object.entries(metadata?.groups || {}).sort(([a], [b]) => a.localeCompare(b)).map(([group, value]) => [group, value.ratio]),
          (metadata?.tokens || []).map((token) => [token.id, token.name, token.group, token.status, !!token.crossGroupRetry]).sort((a, b) => a[0] - b[0]),
          metadata?.capability?.state || null];
      })])).digest("hex");
    const assignments = new Map(), duplicateSales = new Map();
    for (const rule of participants.filter((rule) => rule.enabled && !rule.archivedAt)) {
      const resource = resources.get(rule.ownStationId);
      // 未锚定旧成员不能据此取得历史来源；当前身份只阻止潜在重复收入确认。
      const source = rule.ownSource || (resource?.identity && resource.station ? ownSourceFor(resource.station, resource.identity) : null);
      if (source) for (const channel of rule.channels) {
        const key = `${source.namespaceKey}:${channel.channelId}`;
        assignments.set(key, [...(assignments.get(key) || []), rule.id]);
      }
    }
    for (const ids of assignments.values()) if (ids.length > 1) for (const id of ids) {
      duplicateSales.set(id, [...new Set([...(duplicateSales.get(id) || []), ...ids])].sort());
    }
    return { startedAt: Date.now(), rules: Object.freeze(participants.map((rule) => Object.freeze({ ...rule }))), resources, duplicateSales, billingSource: Object.freeze(billingSource),
      keyIssues, keyAgentDown, staleKeyIssues, keyAgentObserved: observe, cacheOnly, ledgerRuleIds: knownRules.map((rule) => rule.id), purchaseEvidenceByWindow: new Map(), accountingRules: new Map(accountingRules.map((rule) => [rule.id, rule])),
      // 这一轮（或这一次查询）里共用的：自营站点的 /api/status；哪些自营站点从什么时候起没有新的消费（只有轮询会填）
      ownStatus: new Map(), ownQuietFrom: new Map(), ownChannels: new Map(), keyBills: new Map() };
  }

  // 自营站点的 /api/status（quotaPerUnit）同一个 registry 里只读一次，各绑定共用；读失败不留。
  // 等着别的绑定发起的那一次、而那一次失败了的，自己再读一次（同时等着的几条共用这一次），不跟着一起失败
  // /api/status（quota_per_unit、版本）几乎不变：轮询、页面读取缓存 OWN_LOAD.STATUS_CACHE_MS（跨轮）；结账（cache: false）永远真读一次，固定进账本的数不用旧值
  const ownStatusCache = new Map();
  function ownStatusFor(registry, own, { cache = true } = {}) {
    const key = `${own.id}:${credentialFingerprint(own)}`;
    const cached = cache ? ownStatusCache.get(key) : null;
    if (cached && Date.now() - cached.at < ownStatusCacheMs) return Promise.resolve(cached.value);
    const load = () => {
      const pending = queryNewApiStatus(own).then((value) => { ownStatusCache.set(key, { at: Date.now(), value }); return value; });
      registry.ownStatus.set(key, pending);
      pending.catch(() => { if (registry.ownStatus.get(key) === pending) registry.ownStatus.delete(key); });
      return pending;
    };
    const shared = registry.ownStatus.get(key);
    return shared ? shared.catch(() => registry.ownStatus.get(key) || load()) : load();
  }

  // 每轮轮询开始时，每个自营站点读一次「从起点以后的消费日志」：最新那一条的编号、时刻，和一共几条（同一个响应）。
  // 起点和上一轮相同、这三样都没变：上一轮以后没有新的消费日志，今天的渠道收费读到 quietFrom 以后的，这一轮直接沿用（见 ownRevenue）。
  // 用日志自己的时刻和条数，不用控制台的钟：站点的钟偏慢、日志晚写进去（时刻更早、排不到第一），条数都会变（审核第一、二轮，总指挥 10-25 定）。
  // 起点从上一次读到的最新一条（站点的时刻）往前 120 秒起，落后超过 10 分钟才往前挪，挪的那一轮照常读；没读到过日志的从第一次查往前 2 小时起，之后不挪。
  // 有新的消费、读失败、换了凭据、第一轮、起点挪了、接口不给条数（老版本）：这一轮照旧逐个渠道读。
  // 自营站点记不记收费记录（own-revenue-plan 第二节）：每个自营站点每 5 分钟读一次设置（轮询、页面看都走这里，结账和「刷新」强制读，
  // 离上次不到 30 秒的不重复读）；只在开、关变化时往站点记录上写关着的时间段（走 store.updateLocked，带站点锁），重启不丢。
  // 起点是最后一次能证明开着的时刻：内存里最近读到开着的时刻、自营站点最新一条消费日志的时刻（往前留 120 秒，站点的钟）取最晚的；
  // 都没有就从读到关着那一刻起算。两次读取之间关了几分钟又开了的，读不到，那几分钟的收入会算少（规范里写了，界面不出现）。
  // 读不到设置（网络、没权限、令牌作废）不改段，也不报错：没权限的状态给设置页说一句（consumeLogStatusOf），其余的原因各自的读取会说。
  const CONSUME_LOG_READ_MS = 5 * 60000, CONSUME_LOG_FORCE_MS = 30000, CONSUME_LOG_BUTTON_MS = 2000;
  // 设置一直读不到（5xx、超时、限流这类会自己好的）超过这么久：不再挡结账，照常固定，站点这一层进需处理「自营站点的设置读不到」（审核 R2 第二轮 中-1，总指挥 10-26 定）
  const OPTION_UNREADABLE_MAX_MS = 24 * 3600000;
  const optionRetryable = (status) => status?.state === "unavailable" && ["NETWORK_UNREACHABLE", "UPSTREAM_REQUEST_FAILED", ""].includes(String(status.code ?? ""));
  const consumeLogReads = new Map(); // 站点 id → { credential, checkedAt, status, lastOnAt, unavailableSince（连续读不到从什么时候起，读到了清空）}
  const consumeLogInflight = new Map();
  function consumeLogStatusOf(stationId) {
    return consumeLogReads.get(stationId)?.status ?? null;
  }
  // always：「重新检查」按钮——用户刚到后台打开，回来点，这一次一定要真读（不受 30 秒限制；同一时刻并发的合并成一次，连点只隔 2 秒）
  async function refreshConsumeLog(own, { force = false, always = false } = {}) {
    if (!isActiveOwnStation(own) || own.type !== "newapi") return null;
    const credential = credentialFingerprint(own);
    const currentOwn = () => {
      const current = ownStation();
      return current?.id === own.id && credentialFingerprint(current) === credential ? current : null;
    };
    if (!currentOwn()) return null;
    const known = consumeLogReads.get(own.id);
    const ageLimit = always ? CONSUME_LOG_BUTTON_MS : force ? CONSUME_LOG_FORCE_MS : CONSUME_LOG_READ_MS;
    if (known && known.credential === credential && Date.now() - known.checkedAt < ageLimit) return known.status;
    const inflightKey = `${own.id}:${credential}`;
    if (consumeLogInflight.has(inflightKey)) return consumeLogInflight.get(inflightKey);
    const task = (async () => {
      let status;
      try { status = await queryOwnConsumeLog(own); } catch (err) { status = { state: "unavailable", code: String(err?.code || "") }; }
      const at = Date.now(), previous = known && known.credential === credential ? known : null;
      const next = { credential, checkedAt: at, status, lastOnAt: status.state === "on" ? at : previous?.lastOnAt ?? null,
        unavailableSince: optionRetryable(status) ? previous?.unavailableSince ?? at : null,
        // 状态行里记的「这天第一次读不到的时刻」（结账时看到的，见 consumeLogSettingNote）：重启不丢；读到了就清
        firstFailedFromState: optionRetryable(status) ? previous?.firstFailedFromState ?? null : null };
      let offFromMs = null;
      if (status.state === "off") {
        let latestLogMs = ownActivity.get(own.id)?.latest?.createdAtSec != null ? ownActivity.get(own.id).latest.createdAtSec * 1000 - CONSUME_LOG_LOOKBACK_MS : null;
        // 上一次读到开着就在一个读取间隔以内：起点只用它（站点的钟快，最新一条日志的时刻会比它晚，取晚了会漏标前面几分钟）；
        // 没有、或者太旧（重启、停机以后）才看最新一条日志的时刻往前 120 秒，取较晚的
        const recentOn = previous?.lastOnAt != null && at - previous.lastOnAt <= 2 * CONSUME_LOG_READ_MS;
        // 读到关着、又没有证据（重启后第一次、停机很久、凭据换过）：单独读一次站点最新的一条消费日志，不限 2 小时（审核第一轮 中-2，总指挥 10-26 定）；
        // 只在没有证据时多 1 个请求。读不到就退回「现在」
        const hasPeriodOpen = (upstreamStation(own.id)?.consumeLogOffPeriods ?? own.consumeLogOffPeriods ?? []).some((period) => period.toMs == null);
        if (!hasPeriodOpen && !recentOn && previous?.lastOnAt == null && latestLogMs == null && currentOwn()) {
          try { const page = await queryOwnLatestLog(own, { sinceSec: 0 }); if (page.latest) latestLogMs = page.latest.createdAtSec * 1000 - CONSUME_LOG_LOOKBACK_MS; } catch { /* 退回现在 */ }
        }
        offFromMs = recentOn ? previous.lastOnAt : Math.max(previous?.lastOnAt ?? -Infinity, latestLogMs ?? -Infinity);
      }
      if (!currentOwn()) return null;
      return rt.store.withStationLocks([own.id], async () => {
        const current = currentOwn();
        if (!current) return null;
        const periods = applyConsumeLogReading(current.consumeLogOffPeriods, { state: status.state, at },
          { offFromMs: Number.isFinite(offFromMs) ? offFromMs : null });
        if (periods) {
          await rt.store.updateLocked(own.id, { consumeLogOffPeriods: periods });
          clearBillingResults();
          ownCache(rt).clear();
        }
        consumeLogReads.set(own.id, next);
        // 设置从「会自己好的读不到」变成读得到了（开、关、没权限都算）：清掉「设置一直读不到」的告警记录（推送按站点只推一条，下次再读不到才再推）。
        // 重启后第一次读（previous 为空）那种情况交给 syncOptionUnreadableSince 在 observe 轮里补清（这里只看内存里的上一轮，
        // 免得纯读页面也触发写库——1b 接口零写入的规矩，审核 R2 第二轮 中-E）
        if (previous && optionRetryable(previous.status) && !optionRetryable(status)) repository.clearActiveAlerts(optionAlertKey(own.id), at).catch(() => {});
        return status;
      });
    })().finally(() => consumeLogInflight.delete(inflightKey));
    consumeLogInflight.set(inflightKey, task);
    return task;
  }
  function ownSiteActions(ruleList) {
    const out = [];
    for (const id of new Set(ruleList.filter((rule) => rule.enabled && !rule.archivedAt).map((rule) => rule.ownStationId))) {
      const own = upstreamStation(id);
      if (!isActiveOwnStation(own) || own.type !== "newapi" || ownStation()?.id !== id) continue;
      if (consumeLogStillOff(upstreamStation(id)?.consumeLogOffPeriods ?? own.consumeLogOffPeriods)) {
        out.push(workflowAction("recheck_consume_log", { ownStationId: id, stationId: id }, { code: "OWN_CONSUME_LOG_OFF" }));
      }
      const read = consumeLogReads.get(id);
      // 设置连续读不到超过 24 小时：结账已经照常固定了，这里说一声是设置读不到（不借用「收费记录读不到」的话）
      if (optionRetryable(read?.status) && optionUnreadableSince(read) != null && Date.now() - optionUnreadableSince(read) >= OPTION_UNREADABLE_MAX_MS) {
        out.push(workflowAction("recheck_consume_log", { ownStationId: id, stationId: id }, { code: "OWN_OPTION_UNREADABLE" }));
      }
      const status = consumeLogStatusOf(id);
      if (status?.state === "denied") {
        const action = workflowAction("update_authorization", { stationId: id, ownStationId: id }, { code: "OWN_OPTION_READ_DENIED" });
        // 不是超级管理员时只写后半句：说明用不带「补权限」的那一句
        out.push(status.reason === "not_root" ? { ...action, detail: reconciliationIssue("OWN_OPTION_READ_DENIED").detailPlain } : action);
      }
    }
    return out;
  }
  // 这条绑定的这段窗口碰没碰到关着的段：碰到还关着的是 OFF（按钮「重新检查」），只碰到已经开回来的是 GAP（这一天永远不固定）
  async function consumeLogIssueFor(own, rule, window, { force = false, settle = false, priorState = null } = {}) {
    await refreshConsumeLog(own, { force }).catch(() => null);
    const accountingStart = reconciliationAccountingStart(rule) ?? Date.parse(rule.createdAt);
    const clipped = { startMs: Math.max(window.startMs, Number.isFinite(accountingStart) ? accountingStart : -Infinity), endMs: window.endMs };
    if (rule.rotationEndMs != null) clipped.endMs = Math.min(clipped.endMs, rule.rotationEndMs);
    const overlap = consumeLogOffOverlap(upstreamStation(own.id)?.consumeLogOffPeriods ?? own.consumeLogOffPeriods, clipped);
    const code = overlap.open ? "OWN_CONSUME_LOG_OFF" : overlap.closed ? "OWN_CONSUME_LOG_GAP" : null;
    // 结账那一轮读不到站点设置（网络错、5xx、超时这类会自己好的）：这一天这一轮不固定，按 C2a 退避再试；没权限、令牌作废照常固定
    // （审核第一轮 中-3，总指挥 10-26 定）。要固定的才这样，页面上看（settle 为假）不挡
    // 审核 R2 第二轮 中-1：挡的码说的是「设置读不到」，不是收费记录；这天结束以后读到过一次开着、或者连续读不到超过 24 小时，就不挡了（照常固定，明细里记一句，站点这一层进需处理）
    if (!code && settle && consumeLogSettingNote(own, window, priorState)?.blocked) {
      return { code: "OWN_OPTION_UNREADABLE", scope: "downstream", detail: issueText("OWN_OPTION_UNREADABLE"), observedAt: Date.now() };
    }
    return code ? { code, scope: "downstream", detail: issueText(code), observedAt: Date.now() } : null;
  }
  // 结账这一刻设置读不读得到（只看会自己好的那类读不到）：provenOn 这天结束以后读到过开着；tooLong 连续读不到超过 24 小时；两样都没有才挡（blocked）。
  // 不挡而固定的，返回的这一份写进账本明细（settlement.consumeLogSetting）
  // 连续读不到从什么时候起：进程里记的那份，和这天状态行里记的「第一次读不到」取早的（控制台 24 小时内重启过也不会清零，审核 R2 增量 中-B）
  const optionUnreadableSince = (read) => [read?.unavailableSince, read?.firstFailedFromState].filter((value) => value != null).reduce((min, value) => Math.min(min, value), Infinity) === Infinity ? null
    : Math.min(...[read?.unavailableSince, read?.firstFailedFromState].filter((value) => value != null));
  // 站点那一层「连续读不到从什么时候起」也从库里拿（审核 R2 增量 中-C）：先取这个站点各绑定状态行里原因是 OWN_OPTION_UNREADABLE 的最早
  // first_failed_at_ms；这样的行都没了（那几天已经固定、行删了）就用告警状态表里这个站点那一条（推送记的）的首次出现时刻。不用新加存储；重启后第一次用到就补上
  // observe：只有结账 / 轮询这类带观测的调用才写库（一检测到读不到就记一行 active）；纯读页面只读不写，零写入的规矩不破
  // （1b 接口；审核 R2 第二轮 中-E）。清掉残留的 active 行仍然靠 refreshConsumeLog 里「上一次读不到、这一次读得到」那个内存判断——
  // 重启后那一刻如果内存刚好是空的，要等真的再读不到一次、又好了才会清；没有再独立补一条「重启后主动查一遍再清」的路径，
  // 因为那样在正常情况（从没出过问题）也会给每个自营站点多一次告警表查询，和多条「零写入/零告警查询」的用例冲突，取舍报总指挥
  async function syncOptionUnreadableSince(ruleList, { observe = false } = {}) {
    const byOwn = new Map();
    for (const rule of ruleList) if (rule.enabled && !rule.archivedAt) { if (!byOwn.has(rule.ownStationId)) byOwn.set(rule.ownStationId, []); byOwn.get(rule.ownStationId).push(rule.id); }
    for (const [id, ruleIds] of byOwn) {
      const own = ownStation();
      if (own?.id !== id) continue;
      // 重启后这一轮还没读过设置（看的全是已固定的日子，不经过结账那条路）：先读一次（5 分钟内有的不重读），不然不知道现在读不读得到
      if (!consumeLogReads.has(id)) await refreshConsumeLog(own).catch(() => null);
      const read = consumeLogReads.get(id);
      if (!optionRetryable(read?.status)) continue;
      // 状态行和告警行里早的那个（审核 R2 第二轮 中-E：告警行现在一检测到就写，比按天粒度的状态行准，不能只在没有状态行时才看它）
      let since = null;
      try {
        for (const state of await repository.listSettlementStates(ruleIds)) {
          if (state.retryReason === "OWN_OPTION_UNREADABLE" && state.firstFailedAt != null && (since == null || state.firstFailedAt < since)) since = state.firstFailedAt;
        }
        const alert = await repository.getAlertState(optionAlertKey(id), "OWN_OPTION_UNREADABLE");
        if (alert?.active && Number(alert.first_seen_at) > 0 && (since == null || Number(alert.first_seen_at) < since)) since = Number(alert.first_seen_at);
      } catch { continue; }
      if (ownStation()?.id !== id) continue;
      if (since != null && (read.firstFailedFromState == null || since < read.firstFailedFromState)) read.firstFailedFromState = since;
      // 读不到：立刻记一行 active（不等满 24 小时才推的那一刻），first_seen_at 尽量准、不会因为按天粒度的账本状态行往后漂（中-E，只在 observe 轮）
      if (observe) markOptionUnreadableSeen(rt, repository, id, Date.now()).catch(() => {});
      // 连续读不到超过 24 小时：推一条（按站点只推一条，记在告警状态表 opt:站点 上，重启后站点那一层也从这条拿时刻；设置读得到那一刻清）
      const total = optionUnreadableSince(read);
      if (total != null && Date.now() - total >= OPTION_UNREADABLE_MAX_MS) {
        try { await notifyOptionUnreadable(rt, repository, id); } catch (err) { console.error("自营站点设置读不到的推送失败:", err?.message || String(err)); }
      }
    }
  }
  function consumeLogSettingNote(own, window, state = null) {
    const read = consumeLogReads.get(own.id);
    if (!optionRetryable(read?.status)) return null;
    const now = Date.now();
    // 这天的状态行是因为设置读不到挡的：它记的第一次读不到的时刻比内存早就用它；自动试满（退避用完）也算太久了
    if (state?.retryReason === "OWN_OPTION_UNREADABLE" && state.firstFailedAt != null && (read.firstFailedFromState == null || state.firstFailedAt < read.firstFailedFromState)) read.firstFailedFromState = state.firstFailedAt;
    const since = optionUnreadableSince(read);
    const provenOn = read.lastOnAt != null && read.lastOnAt >= window.endMs;
    const tooLong = since != null && now - since >= OPTION_UNREADABLE_MAX_MS; // 「自动试满也算」实际碰不到（7 天回看里试不到 130 次），不另判（审核增量 低-E）
    return { state: "unreadable", sinceMs: since, lastOnAt: read.lastOnAt ?? null, provenOn, tooLong, blocked: !provenOn && !tooLong };
  }

  async function markQuietOwnStations(rules, registry, now = Date.now()) {
    const ownIds = [...new Set(rules.map((rule) => rule.ownStationId))];
    await Promise.all(ownIds.map(async (id) => {
      const own = upstreamStation(id);
      if (!isActiveOwnStation(own) || own.type !== "newapi") return;
      // 今天的渠道收入读小时桶（todayBuckets）时，这个探测的唯一用处（挡住逐渠道 stat）没有了：桶读得到、新鲜就不探测。桶用不上的窗口（起点不是整点等）
      // 退回逐渠道读，没有「安静」可沿用，多读几个 stat，结果照样对
      if (ownLogIngest && rt.store?.settings?.expectedCost === true) {
        const store = ownLogStore || rt._ownLogStore;
        const cursor = store ? await bucketCursorFor(store, own, registry).catch(() => null) : null;
        if (own.archivedAt || cursor && cursor.coveredToMs >= now - OWN_LOAD.BUCKET_TODAY_MAX_LAG_MS) return;
      }
      const credential = credentialFingerprint(own), previous = ownActivity.get(id);
      // 换了凭据就不算安静，和 ownRevenue 键里的凭据指纹互为备份
      const known = previous?.credential === credential && previous.read ? previous : null;
      // 没人看「今天」页面超过 OWN_VIEWER_IDLE_MS：这个探测也放慢到 OWN_VIEWER_IDLE_RECHECK_MS 才真的问一次，中间沿用上一次的结果（和各渠道 stat 的放慢是同一个规矩）
      // 只在上一次探测说「安静」（没有新消费，各渠道本来就整个沿用、不发 stat）时才慢：这时这个探测是唯一的请求；有新消费时各渠道 stat 自己已经放慢了
      if (known?.quietFrom != null && lastTodayViewAt.at != null && now - lastTodayViewAt.at > OWN_VIEWER_IDLE_MS && now - known.checkedAt < OWN_VIEWER_IDLE_RECHECK_MS) {
        registry.ownQuietFrom.set(id, { from: known.quietFrom, coveredFromMs: known.latest ? (known.latest.createdAtSec + 1) * 1000 : null });
        return;
      }
      const anchor = known?.latest ? known.latest.createdAtSec - OWN_LOG_LOOKBACK_SEC : null;
      let sinceSec = !known ? Math.floor(now / 1000) - OWN_LOG_FIRST_LOOKBACK_SEC
        : anchor != null && anchor - known.sinceSec > OWN_LOG_ANCHOR_LAG_SEC ? anchor : known.sinceSec;
      let page = null, read = false;
      try { page = await queryOwnLatestLog(own, { sinceSec }); read = true; } catch { read = false; }
      // 第一次（或读失败、换凭据以后）是从 2 小时前数起的：读到了最新一条，就马上按它重新定起点再读一次，下一轮起就只数十来分钟的日志
      if (read && !own.archivedAt && !known && page.latest && page.latest.createdAtSec - OWN_LOG_LOOKBACK_SEC - sinceSec > OWN_LOG_ANCHOR_LAG_SEC) {
        sinceSec = page.latest.createdAtSec - OWN_LOG_LOOKBACK_SEC;
        try { page = await queryOwnLatestLog(own, { sinceSec }); } catch { read = false; }
      }
      const latest = page?.latest ?? null, total = page?.total ?? null;
      const unchanged = read && !!known && sinceSec === known.sinceSec && total != null && total === known.total
        && (latest?.id ?? null) === (known.latest?.id ?? null) && (latest?.createdAtSec ?? null) === (known.latest?.createdAtSec ?? null);
      const quietFrom = unchanged ? known.quietFrom ?? known.checkedAt : null;
      ownActivity.set(id, { credential, checkedAt: now, read, latest, total, sinceSec, quietFrom });
      // coveredFromMs：读到的窗口终点要到这一刻，才包住最新那条日志所在的那一秒（渠道收费按秒、终点那一秒不含，见 unixSecondWindow）
      if (quietFrom != null) registry.ownQuietFrom.set(id, { from: quietFrom, coveredFromMs: latest ? (latest.createdAtSec + 1) * 1000 : null });
    }));
  }

  // 一段窗口里各渠道不算收入的额度，从渠道收入里减掉（own-revenue-plan 第一节，用户 10-25 定：和运营总览、自营业务同一个规矩）：
  // 管理员账号（用户列表里 role ≥ 10，判断在 server/own-helpers.js，和那两处共用）自己花的钱；标成转售的管理员 Key 照样算收入，不减；
  // 兜底再减渠道测试记录（type 2、token_id 0、「模型测试」/「Model test」）里不在管理员名下的，管理员名下的已经在上一条里，不减两次。
  // 取数：每个管理员、每个测试名字各是一个「来源」，读管理端日志列表按渠道本地加（stat 不能按渠道分组）。
  // 日志是整个站点的，和哪条绑定无关，同一个站点、同一个窗口起点的各条绑定共用一份累计。
  // - 轮询（今天）：按各来源上次翻到的最大编号接着翻，每个来源平时 1 个请求；30 秒内刚读过的直接沿用（几条绑定同一轮来，
  //   晚到的那几秒下一轮补上，只影响今天的实时数）；
  // - 结账（settle）：先要一份现在读的管理员名单；每个来源先查全站这段窗口的总额度（/api/log/stat），是 0 就没有，不翻列表；
  //   不是 0 就翻到窗口终点，累计的行额度合计和总额度相等才用，不等整段重翻。累计只在内存里，重启以后那天整段重翻；
  // - 窗口比记下的短（终点更早）：不能接着用，整段读一次，不记。
  // 读失败（用户列表、任何一个来源）直接抛，queryOwnChannelRevenue 把这一段所有渠道当读不到，不拿没减的数当收入；
  // 只有「今天」碰到短暂失败（网络错、5xx、429）时 10 分钟内沿用上一份，沿用的不写进「今天」的收入缓存。管理员名单、转售 Key 变了：键里带转售 Key，名单变了按来源重新算，不沿用旧来源的累计。
  const OWN_EXCLUSION_REUSE_MS = 30000;
  const OWN_EXCLUSION_STALE_OK_MS = 10 * 60000;
  // 同一个窗口起点留 15 分钟内读到的状态（最多 120 份，按终点排）：一轮里几十条绑定读到这里的先后和各自终点的先后不一样，
  // 只留最近 4 份会被终点晚的挤掉，终点早的那条找不到可以接着用的，整段重读（审核 CI：每轮 474 页）
  const OWN_EXCLUSION_STATE_KEEP_MS = 15 * 60000, OWN_EXCLUSION_STATE_MAX = 120;
  // 只沿用短暂失败：网络错、5xx、429（读取这一层的码是 NETWORK_UNREACHABLE、UPSTREAM_REQUEST_FAILED）；令牌作废/少权限（401、403）、
  // 程序算出负数这类不会自己好的不沿用。用户列表那层外面包着 OWN_INCOME_UNCONFIRMED，要看包在里面的原因
  const isTransientOwnReadFailure = (error) => [error, error?.cause].some((item) => ["NETWORK_UNREACHABLE", "UPSTREAM_REQUEST_FAILED"].includes(item?.code))
    && ![error, error?.cause].some((item) => ["AUTHENTICATION_FAILED", "UPSTREAM_AUTH_DENIED"].includes(item?.code) || String(item?.code || "").startsWith("ACCESS_TOKEN_"));
  const OWN_EXCLUSION_VERIFIED_REUSE_MS = 10 * 60000;
  const OWN_EXCLUSION_FALLBACK_REUSE_MS = 10 * 60000;
  // freshSince：这一轮结账开始的时刻（ownerRegistry.startedAt）——结账要新的管理员名单，但同一轮里各条绑定共用这一份，不每条各读一遍用户列表（审核 #127 增量 中-2）
  function ownExclusion(own, window, { settle = false, channelIds = [], freshSince = null } = {}) {
    const wantedChannels = [...new Set(channelIds.map(Number))];
    // 沿用的结果要覆盖这次要算的渠道：翻页读的是全站所有渠道（"all"），按渠道 stat 读的只有当时要算的那几个
    const covers = (coverage) => coverage === "all" || wantedChannels.every((id) => coverage.has(id));
    const resold = resoldAdminKeyBasis(own.resoldAdminKeys ?? []);
    const key = JSON.stringify([own.id, credentialFingerprint(own), window.startMs, window.timezone, resold, own.resoldAdminKeysChangedAtMs ?? null]);
    let entry = ownExclusionCache.get(key);
    if (!entry) {
      entry = { startMs: window.startMs, tail: Promise.resolve(), states: [], pending: new Map() };
      ownExclusionCache.set(key, entry);
      // 按真实时间清（比「本月」最长的范围还早的才删）；按本次窗口起点清的话，多天范围里别的块的进度会被删掉（审核 R1 低-2）
      for (const [oldKey, old] of ownExclusionCache) if (old.startMs < Date.now() - 35 * DAY_MS) ownExclusionCache.delete(oldKey);
    }
    const task = entry.tail.then(async () => {
      // 同一个窗口起点留最近几份读到的状态（按终点排）：同一轮里几条绑定的「今天」终点差几秒，后定终点的先记下以后，先定终点的那条也能接着用
      // 终点不晚于自己的那一份，不用整段重读（审核 R1 中-4）
      const prior = [...entry.states].reverse().find((state) => state.endMs <= window.endMs) ?? null;
      // 窗口终点比记下的晚得多（从同一天起点查多天范围）不能直接用，要接着翻到新的终点（审核 R1：少减过 49430 额度）
      if (!settle && prior && Date.now() - prior.readAt < OWN_EXCLUSION_REUSE_MS && window.endMs - prior.endMs < OWN_EXCLUSION_REUSE_MS && covers(prior.result.coverage)) return prior.result;
      // 结账先读管理员名单（fresh）：沿用的那份是按当时的名单算的，名单变了（有人被降成普通用户、新加了管理员）就不能沿用（审核 #127 中-1）
      const { adminSet } = await readOwnAdminDirectory(rt, own, settle ? (freshSince != null ? { freshSince } : { fresh: true }) : {});
      const adminKey = [...adminSet].sort().join("\u0000");
      const sameAdmins = prior?.adminKey === adminKey;
      // 同一个站点同一天，别的绑定刚对过账：结的是同一段窗口、名单一样，直接用，不再每条绑定各查一遍（每个站每天每个来源一个 stat）
      if (settle && prior?.verifiedEndMs === window.endMs && sameAdmins && Date.now() - prior.readAt < OWN_EXCLUSION_VERIFIED_REUSE_MS && covers(prior.result.coverage)) return prior.result;
      const sources = [...[...adminSet].sort().map((name) => ({ kind: "user", name })), ...OWN_CHANNEL_TEST_TOKEN_NAMES.map((name) => ({ kind: "token", name }))];
      const partKey = (source) => `${source.kind}:${source.name}`;
      const parts = new Map();
      // 一个来源接一个来源读（不并发）：每段窗口的自营一侧同一时刻只多一个请求，几段并行时总数不会翻倍
      await mapWithConcurrency(sources, 1, async (source) => {
        const id = partKey(source);
        const before = prior?.parts.get(id) ?? null;
        const base = { kind: source.kind, name: source.name, startMs: window.startMs, endMs: window.endMs };
        // 窗口已经在过去的整段读：翻到一半失败（限流、网络）把进度记下，下一轮从下一页接着翻，不从头（审核 R1：一天约 432 页，限流 360 个/180 秒）
        const closed = window.endMs <= Date.now() - RECONCILIATION_SETTLE_DELAY_MS;
        // 今天的窗口终点每轮往后挪：进度记在「今天」一份上，接着翻时仍用当时的终点（用新终点，页码会被新写进来的行挤歪、前面几页的新行漏掉），
        // 翻完再按编号增量补一次到现在（审核 R1 中-2：一个来源一天超过约 360 页，限流下每轮从第 1 页重来永远翻不完）
        const pendingKey = JSON.stringify(closed ? [id, window.endMs] : [id, "open"]);
        const read = async (from, shouldContinue = null) => {
          const resume = !from ? entry.pending.get(pendingKey) ?? null : null;
          const readEndMs = resume?.endMs ?? window.endMs;
          let usedEndMs = readEndMs; // 补页那一次失败，进度记的是补页用的终点，不是前面翻的那个（审核 R1 中-2：不然补到一半的页下一轮漏掉）
          try {
            let part = await queryOwnLogSource(own, { ...base, endMs: readEndMs, previous: from, resume, shouldContinue });
            entry.pending.delete(pendingKey);
            if (part && readEndMs < window.endMs) {
              usedEndMs = window.endMs;
              part = await queryOwnLogSource(own, { ...base, previous: part });
            }
            return part;
          } catch (err) {
            if (!from && err?.resume) entry.pending.set(pendingKey, { ...err.resume, endMs: usedEndMs });
            throw err;
          }
        };
        // 窗口已经在过去的、整段读用户来源：翻页和按渠道查 stat 挑请求少的（总指挥、审核 10-25）。翻页要 ⌈行数 ÷ 100⌉ 页（行数先用 page_size=1 的
        // total 拿，老版本不给 total 就只能翻页）；按渠道 stat 是「要算的渠道数 × （1 + 这个用户名下转售的 Key 数）」次，和日志条数无关。
        // 按渠道 stat 读的只覆盖当时要算的渠道，后面别的绑定要算别的渠道时合起来重读。结果和选法打进日志（debug），方便量。
        const listBefore = before && before.coverage === undefined ? before : null;
        // 按渠道 stat 读（只覆盖 channels 这几个渠道）
        // into：已经按渠道 stat 读过的那一份，只补查它没覆盖的渠道，合进去（不重查已经查过的，审核 R1 中-3）
        const statRead = async (channels, tokens, total, rows = null, into = null) => {
          const out = into
            ? { ...into, byChannel: new Map(into.byChannel), byToken: new Map([...into.byToken].map(([key, value]) => [key, new Map(value)])), coverage: new Set([...into.coverage, ...channels]) }
            : { byChannel: new Map(), byToken: new Map(), byUser: new Map(), seen: total ?? await queryOwnLogSourceTotal(own, base), maxId: null, coverage: new Set(channels), rows };
          for (const channel of channels) {
            const quota = await queryOwnUserChannelStat(own, { name: source.name, channel, startMs: window.startMs, endMs: window.endMs });
            if (quota) out.byChannel.set(channel, quota);
            for (const token of tokens) {
              const tokenQuota = await queryOwnUserChannelStat(own, { name: source.name, channel, tokenName: token, startMs: window.startMs, endMs: window.endMs });
              if (tokenQuota) { if (!out.byToken.has(token)) out.byToken.set(token, new Map()); out.byToken.get(token).set(channel, tokenQuota); }
            }
          }
          return out;
        };
        // 整段读这个来源：翻页读第一页就知道行数（total）；这时觉得翻页比按渠道 stat 贵，就停下改按渠道 stat（第一页已经读了，没有额外请求）
        const readSmart = async (total) => {
          if (source.kind !== "user" || !closed || listBefore || !wantedChannels.length) return read(listBefore);
          const tokens = resoldAdminKeysOf(own).filter((key) => key.username === source.name).map((key) => String(key.tokenName));
          // 已经按渠道 stat 读过：覆盖了要算的渠道就沿用（结账时全站总额度没变才沿用，变了说明有晚到的日志，重读）；
          // 没覆盖的只补查缺的渠道，不是一条绑定换一次并集就整个重查（K 条单渠道绑定会是 1+2+…+K 次）
          if (before?.coverage instanceof Set && sameEnd) {
            const missing = wantedChannels.filter((channel) => !before.coverage.has(channel));
            if (!missing.length && (total == null || before.seen === total)) return before;
            const cost = missing.length * (1 + tokens.length);
            if (before.seen === (total ?? before.seen) && (before.rows == null ? true : cost < Math.ceil(before.rows / 100))) return statRead(missing, tokens, total ?? before.seen, before.rows, before);
          }
          const channels = [...new Set(wantedChannels)].sort((x, y) => x - y);
          const statCost = channels.length * (1 + tokens.length);
          let choice = null;
          const part = await read(null, ({ total: rows }) => {
            const pagesCost = rows == null ? Infinity : Math.ceil(rows / 100);
            choice = { rows, pagesCost, statCost, useStat: statCost < pagesCost };
            // 选法变了才打一行（不带用户名和站点地址）
            const line = `${choice.useStat ? "按渠道 stat" : "翻页"}`;
            if (entry.lastChoice?.get(id) !== line) {
              (entry.lastChoice ||= new Map()).set(id, line);
              console.debug(`自营收入：管理员日志整段读 来源 ${source.kind}#${[...adminSet].sort().indexOf(source.name)} 行数 ${rows ?? "未知"} 翻页约 ${pagesCost} 次 按渠道 stat ${statCost} 次 → ${line}`);
            }
            return !choice.useStat;
          });
          return part ?? statRead(channels, tokens, total, choice?.rows ?? null);
        };
        // 渠道测试名字这个来源只是兜底：测试日志大多都记在管理员名下，管理员那一条已经扣了，兜底来源一条都不用扣，翻几百页是白翻（审核 CI：三个接口超时）。
        // 先用 stat 比一下：这个测试名字在窗口里的总额度 T，和各管理员名下的合计 S（每个管理员一次 stat）；T == S 说明全在管理员名下，
        // 这个来源不翻页、扣 0；T > S（有不在管理员名下的）才去翻。一共 1 + 管理员数 个 stat，代替几百页
        const emptyPart = (seen) => ({ byChannel: new Map(), byToken: new Map(), byUser: new Map(), seen, maxId: null });
        const tokenOnlyInAdmins = async (known) => {
          const total = known ?? await queryOwnLogSourceTotal(own, base);
          if (total === 0) return emptyPart(0);
          let inAdmins = 0;
          for (const name of adminSet) inAdmins += await queryOwnLogSourceTotal(own, { ...base, username: name });
          return inAdmins === total ? emptyPart(total) : null;
        };
        let part;
        // 今天（轮询）：渠道测试名字这两个来源只是兜底（测试大多记在管理员名下，管理员那一条已经扣了），10 分钟内读过的不再读，
        // 每轮平时只读管理员那几个来源；结账（settle）一定按总额度对账，那时的数是准的
        // 过去的窗口（整段在等待期以后才读的）不会再有新日志：读过就一直沿用，只在按渠道 stat 读的那份没覆盖要算的渠道时补查缺的
        const sameEnd = prior?.endMs === window.endMs; // 沿用的那份读的是同一个终点才能用
        const doneBefore = before && sameEnd && closed && before.readAt >= window.endMs + RECONCILIATION_SETTLE_DELAY_MS
          && (!(before.coverage instanceof Set) || wantedChannels.every((channel) => before.coverage.has(channel)));
        if (!settle) part = doneBefore || (source.kind === "token" && before && Date.now() - before.readAt < OWN_EXCLUSION_FALLBACK_REUSE_MS && (!closed || sameEnd)) ? before
          : { ...((source.kind === "token" && await tokenOnlyInAdmins(null)) || await readSmart(null)), readAt: Date.now() };
        else {
          const total = await queryOwnLogSourceTotal(own, base);
          // 同一天别的绑定刚结过（10 分钟内）、这个来源的总额度没变：渠道测试名字这个来源的那份直接沿用，不再每条绑定各查一遍
          // 「1 + 管理员数」个 stat（审核 CI：开了定时测试的站，每天结 80 条绑定从 1.2 秒变成 7–14 秒）
          const recent = before && sameEnd && sameAdmins && Date.now() - before.readAt < OWN_EXCLUSION_VERIFIED_REUSE_MS && before.seen === total;
          if (total === 0) part = emptyPart(0);
          else if (source.kind === "token" && recent) part = before;
          else if (source.kind === "token" && (part = await tokenOnlyInAdmins(total))) { /* 全在管理员名下：不翻页 */ }
          else {
            part = await readSmart(total);
            // 累计和总额度对不上：只重翻这一个来源；本来就是整段翻的（没有上一份累计）再翻一遍也一样，不重翻
            if (part.seen !== total && listBefore) part = await read(null);
          }
        }
        parts.set(id, part.readAt == null ? { ...part, readAt: Date.now() } : part);
      });
      const byChannel = new Map();
      const add = (channel, quota) => byChannel.set(channel, (byChannel.get(channel) ?? 0) + quota);
      for (const source of sources) {
        const part = parts.get(partKey(source));
        for (const [channel, quota] of part.byChannel) add(channel, quota);
        if (source.kind === "user") {
          // 转售的管理员 Key 照样算收入：它名下的行不减
          for (const key of resoldAdminKeysOf(own)) {
            if (key.username !== source.name) continue;
            // 接口按名字筛是不分大小写的（MySQL 默认排序规则），这里也不分，和按渠道 stat、运营总览一致（审核 R1 低-5）
            for (const [token, channels] of part.byToken) if (token.toLowerCase() === String(key.tokenName).toLowerCase()) for (const [channel, quota] of channels) add(channel, -quota);
          }
        } else {
          // 管理员名下的测试记录已经在管理员那一条里减过了，不减两次
          for (const [user, channels] of part.byUser) if (adminSet.has(user)) for (const [channel, quota] of channels) add(channel, -quota);
        }
      }
      for (const [channel, quota] of byChannel) if (quota < 0) throw new Error("不算收入的额度算出负数");
      // 这份结果覆盖哪些渠道：全是翻页读的就是所有渠道；有按渠道 stat 读的，只覆盖那几个渠道的交集
      let coverage = "all";
      for (const part of parts.values()) if (part.coverage instanceof Set) coverage = coverage === "all" ? part.coverage : new Set([...coverage].filter((id) => part.coverage.has(id)));
      const result = { byChannel, coverage };
      entry.states = [...entry.states.filter((state) => state.endMs !== window.endMs), { parts, result, adminKey, endMs: window.endMs, readAt: Date.now(), ...(settle ? { verifiedEndMs: window.endMs } : {}) }]
        .filter((state, index, list) => Date.now() - state.readAt < OWN_EXCLUSION_STATE_KEEP_MS || index >= list.length - 1)
        .sort((a, b) => a.endMs - b.endMs).slice(-OWN_EXCLUSION_STATE_MAX);
      return result;
    }).catch((error) => {
      // 「今天」读用户列表或管理员日志短暂失败：10 分钟内沿用上一份（只影响今天那一格，不推送），超过才读不到（总指挥 10-25）。令牌作废、少权限照原样抛
      const live = window.endMs > Date.now() - RECONCILIATION_SETTLE_DELAY_MS;
      const lastGood = [...entry.states].sort((a, b) => b.readAt - a.readAt)[0];
      if (!settle && live && lastGood && isTransientOwnReadFailure(error) && Date.now() - lastGood.readAt < OWN_EXCLUSION_STALE_OK_MS && covers(lastGood.result.coverage)) return { ...lastGood.result, stale: true };
      throw error;
    });
    entry.tail = task.catch(() => {});
    return task;
  }

  // ---- 「今天」的逐渠道收入改读整站消费日志的小时桶（给用户站减负，PR C2）----
  // 以前轮询观测今天、页面看今天，每个渠道一个 /api/log/stat、管理员自用和渠道测试再翻管理端日志（没人看每天约 9,200 个请求，有人看约 3.2 万个）。
  // 整站消费日志（「算应付成本」，默认开）每 5 分钟已经把每条日志按「小时 × 渠道 × 模型 × …」分桶存下来，桶里有每个渠道的收费额度、管理员自用额度、
  // 渠道测试额度（和这里原来逐渠道 stat 减管理员自用、减渠道测试是同一批日志行、同样的分类），今天的渠道净额度就是桶的加总：
  //   净额度 = Σ quota − Σ（adminQuota + testQuota），窗口是 [今天 0 点, 桶读到的位置)——和 stat 读同一个窗口的数一样，只是终点是桶读到的位置，
  //   不是「现在」：今天最多晚 OWN_LOAD.CONSUME_LOG_MS（5 分钟一轮）+ 120 秒安全延迟 + 读完的时间。
  // 退回逐渠道 stat（原来的算法，一字不改）的情况：「算应付成本」关着（没有桶）、整站日志没开读、桶读到的位置离现在超过 BUCKET_TODAY_MAX_LAG_MS（落后了）、
  // 桶没覆盖到今天 0 点（刚开、被跳过一段缺口）、转售名单已更新、窗口起点不是整点、页面「刷新」强制重读、结账和算昨天。
  const bucketTodayCache = new Map();
  async function todayBuckets(own, segmentWindow, registry) {
    if (!ownLogIngest || rt.store?.settings?.expectedCost !== true) return null;
    const store = ownLogStore || rt._ownLogStore;
    if (!store || segmentWindow.startMs % OWN_LOG_SLOT_MS !== 0 || !hasCurrentAdminClassification(own, segmentWindow.startMs)) return null;
    const now = Date.now();
    if (segmentWindow.endMs < now - 5 * 60000) return null; // 只服务实时的「今天」，别的窗口照旧
    const cursor = await bucketCursorFor(store, own, registry);
    if (!cursor || cursor.coveredFromMs > segmentWindow.startMs || cursor.coveredToMs < now - OWN_LOAD.BUCKET_TODAY_MAX_LAG_MS) return null;
    const toMs = Math.min(cursor.coveredToMs, segmentWindow.endMs);
    if (toMs <= segmentWindow.startMs) return null;
    // 零点后头几分钟：刚结束的整天（终点是天界线，比如 00:03 看昨天）桶要读到终点才算全；桶只读到 23:58 时昨天最后几分钟的钱缺着，页面却显示完整，退回 stat。
    // 实时的今天终点是「现在」，桶本来就晚几分钟，不在这条里
    if (isDayStartInTz(segmentWindow.endMs, segmentWindow.timezone) && toMs < segmentWindow.endMs) return null;
    // 关着「算应付成本」那几天跳过的缺口压在这段窗口里：桶不全，退回
    if (cursor.disabledFromMs != null && cursor.disabledToMs != null && cursor.disabledFromMs < toMs && cursor.disabledToMs > segmentWindow.startMs) return null;
    const key = `${own.id}:${segmentWindow.startMs}`;
    const cached = bucketTodayCache.get(key);
    if (cached && cached.toMs === toMs && cached.updatedAtMs === cursor.updatedAtMs) return cached;
    const byChannel = new Map();
    for (const bucket of await store.listBuckets(own.id, segmentWindow.startMs, Math.ceil(toMs / OWN_LOG_SLOT_MS) * OWN_LOG_SLOT_MS)) {
      const entry = byChannel.get(bucket.channelId) || { quotaUnits: 0, excludedUnits: 0 };
      entry.quotaUnits += bucket.quota; entry.excludedUnits += bucket.adminQuota + bucket.testQuota;
      byChannel.set(bucket.channelId, entry);
    }
    const read = { toMs, updatedAtMs: cursor.updatedAtMs, byChannel };
    bucketTodayCache.set(key, read);
    for (const [oldKey, old] of bucketTodayCache) if (old.toMs < toMs - 2 * DAY_MS) bucketTodayCache.delete(oldKey);
    return read;
  }
  // 游标（桶读到哪儿）一轮里各绑定共用一次读库；没有注册表（页面查询）直接读
  function bucketCursorFor(store, own, registry) {
    if (!registry) return store.getCursor(own.id);
    const key = `${own.id}:bucketCursor`;
    if (!registry.ownChannels.has(key)) registry.ownChannels.set(key, store.getCursor(own.id));
    return registry.ownChannels.get(key);
  }

  // 一段窗口的渠道收费。reuse 时（只有轮询观测今天）读全了就记下（读到哪一刻为止）；记下的那份读到的时刻
  // 不早于这个自营站点没有新消费的起点，就沿用它，窗口终点换成这次的——这段时间里没有新的消费日志，每个渠道的合计都不会变。
  // 沿用前照样读一次 /api/status（同一轮共用）：额度换算变了、或者读不到，就照旧逐个读，不拿旧的换算算钱。
  // 这一轮里「查过全站以后、轮到这条绑定之前」那几秒的新消费，下一轮查全站时会发现，再照旧逐个读。
  async function ownRevenueWindow(own, rule, segmentWindow, { loadStatus, registry, reuse, settle = false, viaBuckets = false }) {
    const channelIds = rule.channels.map((channel) => channel.channelId);
    // 「今天」实时观测：读整站消费日志的小时桶（todayBuckets 上面写了口径和什么时候退回），一个 stat、管理员日志请求都不发
    // 轮换截点所在的小时桶还会收进截点后的消费，旧段直接按实际时间查。
    if (viaBuckets && !settle && (rule.rotationEndMs == null || segmentWindow.endMs < rule.rotationEndMs)) {
      const buckets = await todayBuckets(own, segmentWindow, registry).catch(() => null);
      if (buckets) {
        const result = await queryOwnChannelRevenue(own, { channelIds, startMs: segmentWindow.startMs, endMs: segmentWindow.endMs, timezone: segmentWindow.timezone, loadStatus, fromBuckets: buckets.byChannel }).catch(() => null);
        if (result?.state === "complete" && !result.emptySecondWindow) return { ...result, dataThroughMs: buckets.toMs };
      }
    }
    // 键里带凭据指纹，和 markQuietOwnStations 里「换了凭据就不算安静」互为备份：换了自营站点的凭据，任一道都能挡住沿用旧的
    const key = JSON.stringify([own.id, credentialFingerprint(own), [...channelIds].sort((a, b) => a - b), segmentWindow.startMs, segmentWindow.timezone,
      resoldAdminKeysOf(own).map((item) => `${item.username}\u0000${item.tokenName}`).sort()]); // 转售 Key 改了马上换键（审核 R1 低-6）
    const cached = ownRevenueCache.get(key), quiet = registry?.ownQuietFrom?.get(own.id);
    // 最新那条日志的时刻（站点的钟）也要在记下的那份里：站点时钟偏快时，记下那份读到的时刻还没包住它，照旧现读
    // 缓存里那份有渠道是没人看时沿用的（staleEndMs：沿用的那些渠道上次读到的窗口终点）：要是那之后站点又来过新消费（quiet.from 更晚），
    // 沿用的那几个渠道的数可能已经旧了，不能拿它当「站点没新消费所以数没变」整站沿用（审核 #137 中-1）
    if (reuse && cached && quiet && cached.endMs >= quiet.from && cached.endMs <= segmentWindow.endMs
      && (cached.staleEndMs == null || (cached.staleEndMs >= quiet.from && (quiet.coveredFromMs == null || quiet.coveredFromMs <= cached.staleEndMs)))
      && (quiet.coveredFromMs == null || quiet.coveredFromMs <= cached.endMs)) {
      const status = await loadStatus().catch(() => null);
      if (status && status.quotaPerUnit === cached.result.quotaPerUnit) {
        const reused = { ...cached.result, window: { ...cached.result.window, endMs: segmentWindow.endMs } };
        if (cached.staleEndMs != null) Object.defineProperty(reused, "staleFromIdleSkip", { value: true, enumerable: false, configurable: true });
        return reused;
      }
    }
    let reusedStale = false; // 管理员自用那一份是读失败后沿用的：这一次的结果不进缓存，不然站点一直没有新消费时超过 10 分钟也不换
    // 减压 PR：整站级的沿用（上面）没中时，没人在看「今天」页面超过 OWN_VIEWER_IDLE_MS 就把所有渠道都放慢，隔一段才真的问一次 stat，
    // 不是每轮都问；只在 reuse（轮询观测「今天」）时才这样做，结账、页面「刷新」、别的窗口照旧逐个问。渠道的键和上面 ownRevenueCache
    // 用的 key 同一份（带凭据指纹、分段窗口起点）：凭据换了、分段切了、跨零点了，这份键自然换掉，和站点级沿用用同一套失效规矩。
    // 空闲后有页面回来：页面请求把 lastTodayViewAt.at 刷成现在，下一轮 viewerIdle 就是 false，所有渠道都现问，不等满放慢的间隔（总指挥 10-26 定）。
    // 按渠道各自判断安不安静这次不做，整站级探测照旧当总闸。
    // 这一轮有渠道是沿用的：站点级缓存里记下 staleEndMs，整站沿用时要核对，不能把这份旧数当刚读到的返回（审核 #137 中-1）。
    const checkedAt = Date.now();
    const viewerIdle = lastTodayViewAt.at != null && checkedAt - lastTodayViewAt.at > OWN_VIEWER_IDLE_MS;
    const skipChannels = reuse && viewerIdle ? new Map(channelIds.map((channelId) => [channelId, ownChannelActivity.get(`${key}:${channelId}`)]).filter(([, activity]) =>
      // 键相同但这次要的窗口终点比记下的那份还早（legacy 分段切开、窗口缩小了）：和站点级沿用同一个规矩，不能沿用
      activity && activity.endMs <= segmentWindow.endMs && checkedAt - activity.checkedAt < OWN_VIEWER_IDLE_RECHECK_MS
      // 站点安静、但这个渠道上次读到的窗口没包住最新那条日志（日志落在窗口终点那一秒、或站点钟快）：这一轮不沿用，真去问（审核 #137 中-3）
      && !(quiet && quiet.coveredFromMs != null && quiet.coveredFromMs > activity.endMs))) : null;
    const result = await queryOwnChannelRevenue(own, { channelIds, startMs: segmentWindow.startMs, endMs: segmentWindow.endMs, timezone: segmentWindow.timezone, loadStatus, skipChannels,
      exclusion: async () => { const read = await ownExclusion(own, segmentWindow, { settle, channelIds, freshSince: registry?.startedAt ?? null }); if (read.stale) reusedStale = true; return read; } });
    // 只有轮询观测今天会沿用，别的窗口（昨天、结账、自定义、近 7 天、本月）不记
    if (reuse && result.state === "complete" && !result.emptySecondWindow && !reusedStale) {
      // staleEndMs：沿用的渠道上次读到的窗口终点（不是上次问的时刻）：整站沿用时要核它有没有包住最新那条日志
      const staleEndMs = skipChannels?.size > 0 ? Math.min(...[...skipChannels.values()].map((activity) => activity.endMs)) : null;
      ownRevenueCache.set(key, { endMs: segmentWindow.endMs, result, staleEndMs });
      // 只留今天的：键里有窗口起点，过了零点的旧键不会再用到
      for (const [cachedKey, entry] of ownRevenueCache) if (entry.endMs < segmentWindow.endMs - 2 * DAY_MS) ownRevenueCache.delete(cachedKey);
    }
    // 记下这一轮真的问到的渠道净额度，给没人看时的沿用用（沿用掉的不算，检查时刻不前进）
    if (reuse) for (const channel of result.channels) {
      if (skipChannels?.has(channel.channelId)) continue;
      const activityKey = `${key}:${channel.channelId}`;
      if (channel.billingState !== "complete") { ownChannelActivity.delete(activityKey); continue; }
      ownChannelActivity.set(activityKey, { quotaUnits: channel.quotaUnits, adminUsageQuotaUnits: channel.adminUsageQuotaUnits, checkedAt, endMs: segmentWindow.endMs });
    }
    // 旧键（分段切了、跨零点了）的记录顺手清掉：一天没再问过就丢（和 ownRevenueCache 的清理同一个节奏）
    if (reuse) for (const [activityKey, activity] of ownChannelActivity) if (checkedAt - activity.checkedAt > DAY_MS) ownChannelActivity.delete(activityKey);
    // 这一轮有渠道是沿用的（没人看、放慢）：这份结果不算「刚刚核实过」，不进 resultCache——不然页面来看（mode:"evaluate" 不管
    // cached.observed，TTL 内照样信任缓存）会拿到这份沿用的数，而不是自己现算一遍；不可枚举，不进序列化、不进账本明细（总指挥 10-26 定）
    if (skipChannels?.size > 0) Object.defineProperty(result, "staleFromIdleSkip", { value: true, enumerable: false, configurable: true });
    return result;
  }

  // 自然日是唯一核算单位。已固定的同口径日期复用账单；其余日期读取原始记录。
  async function ownRevenue(own, rule, segmentWindow, options) {
    const readWindow = rotationReadWindow(rule, segmentWindow);
    if (readWindow !== segmentWindow) {
      const result = await ownRevenue(own, rule, readWindow, options);
      return { ...result, window: segmentWindow };
    }
    const pieces = splitWindowByDays(segmentWindow);
    if (pieces.length < 2) return ownRevenueWindow(own, rule, segmentWindow, options);
    const wanted = rule.channels.map((channel) => channel.channelId);
    const fixed = await mapWithConcurrency(pieces, 4, async (piece) => {
      if (!piece.wholeDay) return null;
      try {
        const entry = await repository.latestLedgerEntry(rule.id, piece);
        if (!entry || !matchesAccountingBasis(rule, entry.accountingBasis, piece)) return null;
        const downstream = entry && ledgerSettlement(entry)?.result?.downstream;
        // 账本那一天的渠道要覆盖现在要算的每个渠道（后来加过渠道的话，那一天缺的渠道不能当 0），而且都是读全了的
        if (!downstream || downstream.state !== "complete" || !wanted.every((id) => downstream.channels?.some((row) => row.channelId === id && row.billingState === "complete" && row.amountUsd != null))) return null;
        return { ...downstream, startMs: piece.startMs };
      } catch { return null; }
    });
    // 没固定的天连着的并成一块读；但「已经过去的整天」和「今天（还在变）」不并在一起：过去的那块是已结束的窗口，管理员日志按
    // 「翻页还是按渠道 stat」挑便宜的（几十万行也就每个渠道 1 个 stat）；并进今天那一块就成了还在变的窗口，只能从头翻页，
    // 开了定时渠道测试的站一天四万多行、几天就是几千页（审核 CI：近 7 天、本月 60 秒超时）
    const closedBefore = Date.now() - RECONCILIATION_SETTLE_DELAY_MS;
    const groups = [];
    pieces.forEach((piece, index) => {
      if (fixed[index]) return;
      const closed = piece.endMs <= closedBefore;
      const last = groups.at(-1);
      if (last && last.endMs === piece.startMs && last.closed === closed) last.endMs = piece.endMs;
      else groups.push({ startMs: piece.startMs, endMs: piece.endMs, index, closed });
    });
    const live = await Promise.all(groups.map((group) => ownRevenueWindow(own, rule, { ...segmentWindow, startMs: group.startMs, endMs: group.endMs }, { ...options, reuse: false })));
    // 不满一秒的头尾块读不出东西（emptySecondWindow）：不算一块；整段都是这样的就照原样返回
    const readable = live.map((result, index) => ({ ...result, startMs: groups[index].startMs })).filter((result) => !result.emptySecondWindow);
    if (!readable.length && !fixed.some(Boolean)) return live[0];
    const merged = stitchChannelRevenue([...fixed.filter(Boolean), ...readable], wanted);
    const first = [...readable, ...fixed.filter(Boolean)].find((result) => result.billingTimezone) ?? {};
    return { ...merged,
      billingSource: RECONCILIATION_BILLING_SOURCE, calculationVersion: RECONCILIATION_CALCULATION_VERSION,
      window: segmentWindow, dataThroughMs: readable.at(-1)?.dataThroughMs ?? segmentWindow.endMs, billingTimezone: first.billingTimezone ?? null };
  }

  // 更正范围由当前关系确定，历史绑定不分配收入或成本。
  async function peerRules() {
    return repository.listRules({ includeArchived: true });
  }

  // 当前关系只有一把 Key；跨自然日的读取片段也只合计这一把的标准用量。
  function upstreamKeysOf({ rule, keyParts, platform, costBasis, currentRatio, ownTokenName, totalUsd }) {
    if (costBasis === "fixed") return [{ tokenId: rule.tokenId, tokenName: ownTokenName ?? rule.tokenName, costUsd: 0, ratio: null, rawUsd: null }];
    const standardUsd = keyParts.length && keyParts.every((part) => part.standardUsd != null) ? keyParts.reduce((sum, part) => sum + part.standardUsd, 0) : null;
    const ratio = platform === "sub2api" ? (standardUsd > 0 && totalUsd != null ? totalUsd / standardUsd : null)
      : currentRatio != null && currentRatio >= 0 ? currentRatio : null;
    const rawUsd = platform === "sub2api" ? standardUsd : ratio > 0 && totalUsd != null ? totalUsd / ratio : null;
    return [{ tokenId: rule.tokenId, tokenName: ownTokenName ?? rule.tokenName, costUsd: totalUsd, ratio, rawUsd }];
  }

  function costOwnerFor(rule, canonicalKey, registry) {
    // 已解除、锚定过的：解除前这把 Key 只有它在用（active_token_key 唯一键保证），算唯一；账号换了人（身份对不上）就算不出
    if (rule.archivedAt) return rule.canonicalKey && canonicalKey === rule.canonicalKey
      ? { state: "unique", ownerId: rule.id, ruleIds: [rule.id] } : { state: "unknown", ownerId: null, ruleIds: [rule.id] };
    const current = registry.resources.get(rule.upstreamStationId)?.station;
    const matching = [];
    const unknown = [];
    for (const candidate of registry.rules.filter((item) => item.enabled && item.tokenId === rule.tokenId)) {
      const resource = registry.resources.get(candidate.upstreamStationId);
      if (!resource?.identity) {
        if (!resource?.station || billingPanel(resource.station) === billingPanel(current)) unknown.push(candidate.id);
        continue;
      }
      const key = canonicalBillingKey(resource.station, resource.identity, candidate.tokenId);
      if (key === canonicalKey && (!candidate.canonicalKey || candidate.canonicalKey === key)) matching.push(candidate.id);
    }
    if (unknown.length || !rule.enabled) return { state: "unknown", ownerId: null, ruleIds: unknown.length ? unknown.sort() : [rule.id] };
    matching.sort();
    return { state: matching.length > 1 ? "duplicate" : "unique", ownerId: matching[0] || rule.id, ruleIds: matching };
  }

  // 自营站点的渠道列表。registry（一次查询 / 一轮轮询）里各绑定共用一次：「刷新」强制重读时也只读 1 次，不是每条绑定各读一次（用户站每次刷新 N 个请求）；
  // 查询 / 轮询（带 registry）之间，同一时间已经在读的也直接合并进去（强制重读也一样），不另发；配置页等不带 registry 的强制重读照旧各读各的（后完成的旧目录不覆盖新的）
  const ownChannelsInflight = new Map();
  async function ownChannelsFor(station, { force = false, registry = null } = {}) {
    const credential = credentialFingerprint(station);
    const readOnce = async () => {
      const cached = ownChannelsCache.get(station.id);
      if (!force && cached?.credential === credential && Date.now() - cached.at < 10 * 60000) return cached.value;
      // 渠道目录同步（每 5 分钟）、利润、模型供需读到的共用列表还新鲜就直接用，不再自己发一次（只读不写：各自的强制重读、测试清自己的缓存不受影响）
      const shared = force ? null : sharedOwnChannelList(rt, station);
      if (shared) return shared;
      const flying = registry ? ownChannelsInflight.get(station.id) : null;
      if (flying?.credential === credential) return flying.promise;
      const request = Symbol();
      ownChannelsRequests.set(station.id, request);
      const promise = queryOwnChannels(station).then((value) => {
        if (ownChannelsRequests.get(station.id) === request) ownChannelsCache.set(station.id, { at: Date.now(), credential, value });
        return value;
      });
      ownChannelsInflight.set(station.id, { credential, promise });
      const clear = () => { if (ownChannelsInflight.get(station.id)?.promise === promise) ownChannelsInflight.delete(station.id); };
      promise.then(clear, clear);
      return promise;
    };
    if (!registry) return readOnce();
    const key = `${station.id}:${credential}`;
    if (!registry.ownChannels.has(key)) registry.ownChannels.set(key, readOnce());
    return registry.ownChannels.get(key);
  }

  // 只读查询不核验、不改写账单能力；观测（轮询、刷新）才会核验并保存。
  async function upstreamWindowFor(upstream, metadata, token, window, { readOnly, cacheOnly = false, statTimeoutMs, rule = null, freshAfterMs = 0, registry = null }) {
    const readWindow = metadata?.platform === "newapi" && rule ? rotationReadWindow(rule, window) : window;
    if (readWindow !== window) {
      const result = await upstreamWindowFor(upstream, metadata, token, readWindow, { readOnly, cacheOnly, statTimeoutMs, rule, freshAfterMs, registry });
      return { ...result, window };
    }
    const idBilling = upstream.type === "newapi" && needsKeyIdBilling(rule, token, canonicalBillingKey(upstream, metadata, token?.id));
    const historicalToken = rule?.rotationEndMs != null || !!rule?.archivedAt;
    const key = JSON.stringify([credentialFingerprint(upstream), canonicalBillingKey(upstream, metadata, token?.id), token?.name, idBilling, historicalToken, window.startMs, window.endMs, window.timezone]);
    if (registry?.keyBills.has(key)) return registry.keyBills.get(key);
    const read = queryKeyReconciliationStat(withSub2SessionPersistence(upstream), {
      token, metadata, historicalToken, timezone: window.timezone, capabilityStore: billingCapabilityStore, readOnly, statTimeoutMs,
      ...(idBilling ? { newApiStat: () => keyLog.read(upstream, { token, metadata, ...window, readOnly: cacheOnly, statTimeoutMs, freshAfterMs }) } : {}),
      startMs: window.startMs,
      endMs: window.endMs,
      // 元数据已用同一 PAT 读到身份和 /api/status（与 Key 校验同一份观察），各分段直接复用，不再逐段探测。
      userId: metadata.userId,
      status: { quotaPerUnit: metadata.quotaPerUnit, version: metadata.version },
    });
    registry?.keyBills.set(key, read);
    return read;
  }

  function tokenNameIsUnique(metadata, token) {
    return metadata.platform === "sub2api" || metadata.tokens.filter((item) => item.name === token.name).length === 1;
  }

  function bindingToken(metadata, tokenId) {
    const token = metadata.tokens.find((item) => item.id === Number(tokenId));
    if (!token) throw codedError("KEY_INVALID_OR_DENIED", issueText("KEY_INVALID_OR_DENIED"));
    if (!tokenNameIsUnique(metadata, token)) throw codedError("TOKEN_NAME_AMBIGUOUS", KEY_NAME_AMBIGUOUS_TEXT);
    if (token.status !== 1) throw codedError("KEY_DISABLED", KEY_DISABLED_TEXT);
    if (!hasSupportedKeyGroup(metadata.platform, token)) throw codedError("KEY_GROUP_UNSUPPORTED", KEY_GROUP_TEXT);
    return token;
  }

  async function knownRuleForKey(upstream, metadata, tokenId) {
    const canonicalKey = canonicalBillingKey(upstream, metadata, tokenId);
    if (!canonicalKey) return null;
    return (await peerRules()).find((rule) => rule.canonicalKey === canonicalKey && rule.tokenId === Number(tokenId)) || null;
  }

  async function validateInput(input, { excludeRuleId = null, authorization = null, existingRule = null, readContext = null, replaceScope = false, verifiedKeyScope = null } = {}) {
    const configuredUpstream = authorization?.station || upstreamStation(String(input?.upstreamStationId || ""));
    const upstream = configuredUpstream && { ...configuredUpstream };
    if (!billingStation(upstream)) throw codedError("UPSTREAM_NOT_FOUND", "找不到这个上游");
    const configuredOwn = ownStation();
    if (!configuredOwn || existingRule && existingRule.ownStationId !== configuredOwn.id) throw codedError("OWN_STATION_UNSET", OWN_STATION_UNSET);
    const own = { ...configuredOwn };
    const tokenId = finite(input?.tokenId);
    if (tokenId == null || tokenId <= 0) throw codedError("KEY_REQUIRED", "请选择 Key");
    const channelIds = [...new Set((Array.isArray(input?.salesChannelIds) ? input.salesChannelIds : [])
      .map(Number).filter((id) => Number.isFinite(id) && id > 0))];
    if (!channelIds.length) throw codedError("CHANNEL_REQUIRED", "请至少选一个渠道");
    const [metadata, channels, ownIdentity] = await Promise.all([
      authorization?.metadata || metadataFor(upstream, { force: true, timezone: input?.timezone }),
      previewRead(readContext, own, "channels", () => ownChannelsFor(own, { force: true })),
      previewRead(readContext, own, "identity", () => queryAccountIdentity(own)),
    ]);
    const canonicalKey = canonicalBillingKey(upstream, metadata, tokenId);
    if (!canonicalKey) throw codedError("COST_OWNER_UNVERIFIED", issueText("COST_OWNER_UNVERIFIED"));
    const candidates = (await repository.listRules()).filter((rule) => {
      if (rule.id === excludeRuleId || rule.tokenId !== tokenId || !(rule.enabled || rule.upstreamStationId === upstream.id)) return false;
      const configured = upstreamStation(rule.upstreamStationId);
      return !configured || billingPanel(configured) === billingPanel(upstream);
    });
    const identities = new Map([[upstream.id, Promise.resolve(metadata)]]);
    const matches = (await mapWithConcurrency(candidates, 4, async (rule) => {
      const configured = upstreamStation(rule.upstreamStationId);
      if (!billingStation(configured)) throw codedError("COST_OWNER_UNVERIFIED", issueText("COST_OWNER_UNVERIFIED"));
      if (!identities.has(configured.id)) identities.set(configured.id,
        previewRead(readContext, { ...configured }, "identity", () => queryAccountIdentity(withSub2SessionPersistence(configured))));
      const identity = await identities.get(configured.id);
      if (canonicalBillingKey(configured, identity, tokenId) !== canonicalKey) return rule.upstreamStationId === upstream.id ? rule : null;
      if (rule.canonicalKey && rule.canonicalKey !== canonicalKey && rule.upstreamStationId !== upstream.id) {
        throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
      }
      verifiedRuleCredentials.set(rule, credentialFingerprint(configured));
      return rule;
    })).filter(Boolean);
    if (existingRule && !matches.some((rule) => rule.id === existingRule.id)) matches.push(existingRule);
    const enabledMatches = matches.filter((rule) => rule.enabled);
    if (!existingRule && enabledMatches.length) matches.splice(0, matches.length, ...enabledMatches);
    if (matches.length > 1) {
      throw codedError("CANONICAL_KEY_CONFLICT", issueText("CANONICAL_KEY_CONFLICT"));
    }
    if (matches[0] && matches[0].ownStationId !== own.id) {
      throw codedError("RULE_OWN_STATION_CONFLICT", issueText("SOURCE_BINDING_UNCONFIRMED"));
    }
    const conflicts = await repository.findChannelConflicts(channelIds, { ownStationId: own.id, excludeRuleId: matches[0]?.id || excludeRuleId });
    if (conflicts.length) throw channelConflict(conflicts, channels);
    const token = bindingToken(metadata, tokenId);
    const byId = new Map(channels.map((channel) => [Number(channel.id), channel]));
    const missing = channelIds.filter((id) => !byId.has(id));
    if (missing.length) throw codedError("CHANNEL_SOURCE_CHANGED", "选的渠道在自营站点里找不到了，请刷新渠道列表后重新预览");
    const actualOwnSource = ownSourceFor(own, ownIdentity);
    if (input?.ownSource && input.ownSource.namespaceKey !== actualOwnSource.namespaceKey) {
      throw codedError("PREVIEW_BASIS_CHANGED", "自营站点有变化，请重新预览");
    }
    const scopeIds = replaceScope ? channelIds : [...new Set([...channelIds, ...(matches[0]?.channels || []).map((channel) => channel.channelId)])];
    const keyVerification = verifiedKeyScope ?? await verifyKeyScope(rt, own, { stationId: upstream.id, tokenId }, scopeIds);
    return {
      keyVerification,
      upstream,
      own,
      token,
      metadata,
      timezone: ruleTimezoneFor(existingRule || matches[0] || null, input?.timezone),
      canonicalKey,
      ownSource: actualOwnSource,
      existingRule: existingRule || matches[0] || null,
      validationCredential: sourceCredentialFingerprint(upstream, own),
      channels: channelIds.map((id) => ({ channelId: id, name: String(byId.get(id).name || `渠道 #${id}`) })),
    };
  }

  async function validateMutableRuleInput(existing, input) {
    const own = ownStation();
    if (!own || own.id !== existing.ownStationId) throw codedError("OWN_STATION_UNSET", OWN_STATION_UNSET);
    const channelIds = [...new Set((Array.isArray(input?.salesChannelIds) ? input.salesChannelIds : [])
      .map(Number).filter((channelId) => Number.isFinite(channelId) && channelId > 0))];
    if (!channelIds.length) throw codedError("CHANNEL_REQUIRED", "请至少选一个渠道");
    const timezone = ruleTimezoneFor(existing, input?.timezone);
    const [channels, conflicts] = await Promise.all([
      ownChannelsFor(own, { force: true }),
      repository.findChannelConflicts(channelIds, { ownStationId: own.id, excludeRuleId: existing.id }),
    ]);
    if (conflicts.length) throw channelConflict(conflicts, channels);
    const byId = new Map(channels.map((channel) => [Number(channel.id), channel]));
    const missing = channelIds.filter((channelId) => !byId.has(channelId));
    if (missing.length) throw codedError("CHANNEL_SOURCE_CHANGED", "选的渠道在自营站点里找不到了，请刷新渠道列表后重新预览");
    const keyVerification = await verifyKeyScope(rt, own, { stationId: existing.upstreamStationId, tokenId: existing.tokenId }, channelIds);
    return {
      own,
      keyVerification,
      timezone,
      channels: channelIds.map((channelId) => ({ channelId, name: String(byId.get(channelId).name || `渠道 #${channelId}`) })),
    };
  }

  function financialFields(valid, input) {
    return { upstreamStationId: valid.upstream.id || null, ownStationId: valid.own.id, tokenId: valid.token.id,
      tokenName: valid.token.name, fixedGroup: valid.token.group, initialRatio: valid.metadata.groups?.[valid.token.group]?.ratio ?? null,
      timezone: valid.timezone, enabled: input?.enabled == null ? valid.existingRule?.enabled ?? true : input.enabled !== false, provider: valid.metadata.platform,
      canonicalKey: valid.canonicalKey, billingPolicy: "immediate", ownSource: valid.ownSource,
      costCoverage: input?.costCoverage ?? valid.existingRule?.costCoverage ?? "unknown", coverageDeclaration: input?.coverageDeclaration ?? valid.existingRule?.coverageDeclaration,
      keyVerification: valid.keyVerification,
      sourceBinding: input?.sourceBinding || null, channels: valid.channels, previewEffectiveFromMs: null };
  }

  function financialContext(valid, existing, policy, previewGuard = null) {
    const catalogue = rt.onboardingSource?.getSourceCatalogue?.();
    if (!catalogue?.ownSource || catalogue.stale || catalogue.ownSource.stationId !== valid.own.id
      || catalogue.ownSource.namespaceKey !== valid.ownSource.namespaceKey) {
      throw codedError("PREVIEW_BASIS_CHANGED", "自营站点有变化或还没确认，请重新预览");
    }
    const proposedChannelIds = policy.channels.map((channel) => channel.channelId).sort((a, b) => a - b);
    const byId = new Map(catalogue.channels.map((channel) => [channel.id, channel]));
    const channelRevisions = {};
    for (const id of proposedChannelIds) {
      const channel = byId.get(id);
      if (!channel || channel.missing) throw codedError("PREVIEW_BASIS_CHANGED", "选的渠道在自营站点里改过，请重新预览");
      channelRevisions[id] = channel.revision;
    }
    const ids = new Set([valid.own.id, valid.upstream.id, existing?.upstreamStationId,
      ...Object.keys(previewGuard?.basis?.resourceVersions || {}), ...Object.keys(previewGuard?.postSaveResourceVersions || {})].filter(Boolean));
    const resourceVersions = Object.fromEntries([...ids].sort().map((id) => {
      const station = upstreamStation(id);
      return [id, { authVersion: station?.authVersion || 1, resourceVersion: stationBusinessVersion(station) }];
    }));
    const capability = valid.metadata.capability || {};
    const keyVersion = createHash("sha256").update(JSON.stringify([valid.token.id, valid.token.name, valid.token.group, valid.token.status,
      !!valid.token.crossGroupRetry, valid.metadata.quotaPerUnit ?? null, valid.metadata.groups?.[valid.token.group]?.ratio ?? null,
      capability.state || null, capability.currency || null, capability.window || null, capability.reason || null,
      valid.metadata.billingTimezone?.state || null, valid.metadata.billingTimezone?.timezone || null])).digest("hex");
    return { basis: { ownSource: catalogue.ownSource, sourceVersion: catalogue.sourceVersion, channelRevisions, resourceVersions,
      accountIdentity: { provider: valid.metadata.platform, baseUrl: onboardingBaseUrl(valid.upstream.baseUrl), accountId: String(valid.metadata.accountId ?? valid.metadata.userId) },
      canonicalKey: valid.canonicalKey, tokenId: valid.token.id, keyVersion, existingRuleId: existing?.id || null,
      existingScopeVersion: existing?.scopeVersion || null, existingChannelIds: (existing?.channels || []).map((channel) => channel.channelId).sort((a, b) => a - b),
      proposedChannelIds, timezone: policy.timezone, billingEffectiveFromMs: existing?.billingEffectiveFrom ?? null,
      coverageDeclaration: policy.coverageDeclaration },
      // 范围有变化时确认那一刻才生效，生效时间不进预览摘要（预览和确认的时刻不同）。
      preview: { costCoverage: policy.costCoverage, billingEffectiveFromMs: policy.scopeChanged ? null : policy.billingEffectiveFrom,
        firstQueryableAtMs: policy.scopeChanged ? null : reconciliationBillingSchedule(policy).firstQueryableAtMs, scopeChanged: policy.scopeChanged },
      ...(previewGuard ? { postSaveResourceVersions: previewGuard.postSaveResourceVersions } : {}) };
  }

  function previewRequired() {
    return codedError("PREVIEW_REQUIRED", "改绑定要先预览，请重新预览后再确认");
  }

  function financialGuard(valid, previewGuard, kind = "append") {
    return (lockedRule, _channels, policy) => {
      if (previewGuard && lockedRule && !lockedRule.enabled && kind !== "replace") {
        throw codedError("PREVIEW_BASIS_CHANGED", "这条绑定已解除，请重新预览");
      }
      if (!policy.scopeChanged && !previewGuard) return;
      if (!previewGuard || typeof rt.onboardingSource?.assertPreviewGuard !== "function") throw previewRequired();
      const context = financialContext(valid, lockedRule, policy, previewGuard);
      rt.onboardingSource.assertPreviewGuard(previewGuard, context);
      const intent = normalizeReconciliationScopeIntent(kind, lockedRule?.id, { upstreamStationId: policy.upstreamStationId,
        tokenId: policy.tokenId, salesChannelIds: valid.channels.map((channel) => channel.channelId),
        timezone: policy.timezone, enabled: policy.enabled, coverageDeclaration: policy.coverageDeclaration }, lockedRule || {});
      if (JSON.stringify(intent) !== JSON.stringify(previewGuard.scopeIntent)) {
        throw codedError("PREVIEW_BASIS_CHANGED", "这次要改的和预览时不一样，请重新预览");
      }
      if (JSON.stringify(policy.sourceBinding || {}) !== JSON.stringify(context.basis.channelRevisions)) {
        throw codedError("PREVIEW_BASIS_CHANGED", "渠道和预览时不一样，请重新预览");
      }
    };
  }

  function assertRuleIdentity(existing, input) {
    if (String(input?.upstreamStationId || "") !== String(existing.upstreamStationId) || finite(input?.tokenId) !== Number(existing.tokenId)) {
      throw codedError("RULE_IDENTITY_IMMUTABLE", "上游账号和 Key 不在这里改；要换一把 Key，用「换 Key」");
    }
  }

  async function previewKeyScope(input, { authorization = null, replaceRuleId = null, readContext = null } = {}) {
    let target = null;
    if (replaceRuleId) {
      target = await repository.getRule(replaceRuleId);
      if (!target) throw ruleNotFound();
      assertRuleIdentity(target, input);
      input = normalizeReconciliationScopeIntent("replace", target.id, input, target).normalizedPutIntent;
    }
    const valid = await validateInput(input, { authorization, readContext, ...(target ? { excludeRuleId: target.id, existingRule: target, replaceScope: true } : {}) });
    if (valid.metadata.capability?.state !== "supported") {
      throw codedError("BILLING_CAPABILITY_UNVERIFIED", issueText("UPSTREAM_CAPABILITY_UNVERIFIED"));
    }
    const existingRule = valid.existingRule;
    if (!replaceRuleId && existingRule && !existingRule.enabled) {
      throw codedError("RULE_DISABLED", "这条绑定已解除");
    }
    const fields = financialFields(valid, input);
    const append = !replaceRuleId && !!existingRule;
    const preliminary = applyScopePolicy(existingRule, fields, Date.now(), { append });
    const context = financialContext(valid, existingRule, preliminary);
    fields.sourceBinding = context.basis.channelRevisions;
    const policy = applyScopePolicy(existingRule, fields, Date.now(), { append });
    const { basis, preview } = financialContext(valid, existingRule, policy);
    return { existingRule, basis, preview };
  }

  function participatingSource(previewGuard) {
    const source = billingSourceState();
    return { ...source, stationIds: [...new Set([...source.stationIds,
      ...Object.keys(previewGuard?.basis?.resourceVersions || {}), ...Object.keys(previewGuard?.postSaveResourceVersions || {})])] };
  }

  async function saveRule(input, { previewGuard = null } = {}) {
    return serializeWrite(async () => {
      const billingSource = participatingSource(previewGuard);
      const valid = await validateInput(input);
      const fields = financialFields(valid, input);
      fields.sourceBinding = input?.sourceBinding ?? previewGuard?.basis?.channelRevisions ?? null;
      const sourceRule = valid.existingRule || fields;
      const capturedCredential = currentSourceCredential(sourceRule);
      const saved = await withObservationSourceLock(sourceRule, capturedCredential, async () => {
        if (sourceCredentialFingerprint(upstreamStation(valid.upstream.id), upstreamStation(valid.own.id)) !== valid.validationCredential) return STALE_SCOPE;
        if (valid.existingRule && credentialFingerprint(upstreamStation(valid.existingRule.upstreamStationId) || {}) !== verifiedRuleCredentials.get(valid.existingRule)) return STALE_SCOPE;
        const all = await repository.listRules({ includeArchived: true });
        const rotationAtMs = reusedKeyBoundary(all, fields);
        const stopped = stoppedRotationRules(all, valid.own.id, valid.ownSource.namespaceKey, valid.channels.map((channel) => channel.channelId), rotationAtMs != null);
        if (stopped.length || rotationAtMs != null) {
          const current = valid.existingRule, policy = applyScopePolicy(current, fields, Date.now(), { append: !!current });
          const group = { ...fields, channels: policy.channels, sourceBinding: policy.sourceBinding,
            costCoverage: policy.costCoverage, coverageDeclaration: policy.coverageDeclaration };
          const guard = financialGuard(valid, previewGuard);
          const result = await writeBindingGroups(current ? [current] : [], [group], { stopped, rotationAtMs, clearOptouts: false,
            guard: () => guard(current, current?.channels || [], policy) });
          return result.saved[0];
        }
        if (valid.existingRule) {
          // 复用原授权资源和 Key 身份，不因为另一份同账号资源出现而新建成本规则。
          const { saved } = await writeAccountedBinding((tx) => tx.appendChannels(valid.existingRule.id, valid.channels, {
            costCoverage: fields.costCoverage, sourceBinding: fields.sourceBinding, keyVerification: fields.keyVerification,
            provider: fields.provider, canonicalKey: fields.canonicalKey,
            ownSource: fields.ownSource, coverageDeclaration: fields.coverageDeclaration, timezone: fields.timezone,
          }, { guard: financialGuard(valid, previewGuard) }), valid.existingRule);
          return saved;
        }
        const { saved } = await writeAccountedBinding((tx) => tx.createRule(fields, { guard: financialGuard(valid, previewGuard) }));
        return saved;
      }, billingSource);
      if (saved === STALE_SCOPE) throw staleScope();
      return saved;
    });
  }

  async function writeEditedBinding(existing, fields, { append = false, guard }) {
    const policy = applyScopePolicy(existing, fields, Date.now(), { append });
    const all = policy.enabled === false || !policy.ownSource?.namespaceKey ? [] : await repository.listRules({ includeArchived: true });
    const rotationAtMs = reusedKeyBoundary(all, policy);
    const stopped = stoppedRotationRules(all, existing.ownStationId, policy.ownSource?.namespaceKey, policy.channels.map((channel) => channel.channelId), rotationAtMs != null);
    if (stopped.length || rotationAtMs != null) {
      const { saved } = await writeBindingGroups([existing], [policy], { stopped, rotationAtMs, clearOptouts: true,
        guard: () => guard(existing, existing.channels, policy) });
      return saved[0];
    }
    const { saved } = await writeAccountedBinding((tx) => tx.updateRule(existing.id, fields, { append, guard }), existing);
    return saved;
  }

  async function updateRule(id, input, { previewGuard = null } = {}) {
    return serializeWrite(async () => {
      const existing = await repository.getRule(id);
      if (!existing) throw ruleNotFound();
      assertRuleIdentity(existing, input);
      const capturedCredential = currentSourceCredential(existing);
      const billingSource = participatingSource(previewGuard);
      let valid;
      if (previewGuard) valid = await validateInput(input, { excludeRuleId: id, existingRule: existing, replaceScope: true });
      else {
        const mutable = await validateMutableRuleInput(existing, input);
        const [identity, ownIdentity] = await Promise.all([
          queryAccountIdentity(withSub2SessionPersistence(upstreamStation(existing.upstreamStationId))),
          queryAccountIdentity({ ...mutable.own }),
        ]);
        if ((existing.canonicalKey && canonicalBillingKey(upstreamStation(existing.upstreamStationId), identity, existing.tokenId) !== existing.canonicalKey)
          || (existing.ownSource && ownSourceFor(upstreamStation(existing.ownStationId), ownIdentity).namespaceKey !== existing.ownSource.namespaceKey)) {
          throw codedError("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
        }
        valid = mutable;
      }
      const changedMembers = JSON.stringify(valid.channels.map((channel) => channel.channelId).sort((a, b) => a - b))
        !== JSON.stringify(existing.channels.map((channel) => channel.channelId).sort((a, b) => a - b));
      const fields = previewGuard ? financialFields(valid, input) : {
        upstreamStationId: existing.upstreamStationId, ownStationId: existing.ownStationId, tokenId: existing.tokenId,
        tokenName: existing.tokenName, fixedGroup: existing.fixedGroup, provider: existing.provider,
        canonicalKey: existing.canonicalKey, ownSource: existing.ownSource, channels: valid.channels, timezone: valid.timezone,
        enabled: input?.enabled == null ? existing.enabled : input.enabled !== false, costCoverage: input?.costCoverage ?? (changedMembers ? "unknown" : existing.costCoverage),
        coverageDeclaration: input?.coverageDeclaration ?? (input?.costCoverage != null && input.costCoverage !== existing.costCoverage
          ? { answer: input.costCoverage === "complete" ? "none" : "unknown" } : changedMembers ? { answer: "unknown" } : existing.coverageDeclaration),
        sourceBinding: input?.sourceBinding ?? existing.sourceBinding,
        keyVerification: valid.keyVerification,
      };
      if (previewGuard) fields.sourceBinding = input?.sourceBinding ?? previewGuard.basis.channelRevisions;
      const candidate = applyScopePolicy(existing, fields);
      const completedValid = !candidate.scopeChanged && fields.enabled === existing.enabled && existing.canonicalKey && existing.ownSource
        && Object.keys(existing.sourceBinding || {}).length ? previewGuard ? valid
          : await validateInput(input, { excludeRuleId: id, existingRule: existing, replaceScope: true, verifiedKeyScope: valid.keyVerification }) : null;
      const updated = await withObservationSourceLock(existing, capturedCredential, async () => {
        if (completedValid) {
          const completeFields = financialFields(completedValid, input);
          let policy = applyScopePolicy(existing, { ...completeFields, sourceBinding: existing.sourceBinding });
          completeFields.sourceBinding = financialContext(completedValid, existing, policy).basis.channelRevisions;
          policy = applyScopePolicy(existing, completeFields);
          if (policy.scopeChanged || completedValid.token.name !== existing.tokenName || completedValid.token.group !== existing.fixedGroup) throw previewRequired();
          if (previewGuard) {
            const intent = normalizeReconciliationScopeIntent("replace", id, { ...input, coverageDeclaration: policy.coverageDeclaration }, existing);
            if (previewGuard.scopeIntent?.kind !== "replace" || previewGuard.scopeIntent.targetRuleId !== id
              || JSON.stringify(previewGuard.scopeIntent.normalizedPutIntent) !== JSON.stringify(intent.normalizedPutIntent)) {
              throw codedError("PREVIEW_BASIS_CHANGED", "这次要改的和预览时不一样，请重新预览");
            }
            const context = financialContext(completedValid, existing, policy, previewGuard);
            // A completed retry is a read. Keep the original row proof only for
            // issuer/ref validation; source, Key and all resources stay current.
            rt.onboardingSource.assertPreviewGuard(previewGuard, { ...context, basis: { ...context.basis,
              existingScopeVersion: previewGuard.basis.existingScopeVersion, existingChannelIds: previewGuard.basis.existingChannelIds,
              billingEffectiveFromMs: previewGuard.basis.billingEffectiveFromMs }, preview: previewGuard.preview });
          }
          return existing;
        }
        return writeEditedBinding(existing, fields, { guard: financialGuard(valid, previewGuard, "replace") });
      }, billingSource);
      if (updated === STALE_SCOPE) throw staleScope();
      return updated;
    });
  }

  async function appendChannels(id, channelIds, confirmation = {}, { previewGuard = null } = {}) {
    return serializeWrite(async () => {
      const existing = await repository.getRule(id);
      if (!existing) throw ruleNotFound();
      const sourceCredential = currentSourceCredential(existing);
      const billingSource = participatingSource(previewGuard);
      const valid = await validateInput({ ...confirmation, upstreamStationId: existing.upstreamStationId, tokenId: existing.tokenId,
        salesChannelIds: channelIds, timezone: confirmation.timezone }, { excludeRuleId: id, existingRule: existing });
      const fields = financialFields(valid, { ...confirmation, costCoverage: confirmation.costCoverage ?? existing.costCoverage,
        coverageDeclaration: confirmation.coverageDeclaration ?? existing.coverageDeclaration });
      fields.sourceBinding = confirmation.sourceBinding ?? previewGuard?.basis.channelRevisions ?? existing.sourceBinding;
      const saved = await withObservationSourceLock(existing, sourceCredential, async () => {
        return writeEditedBinding(existing, { ...fields, channels: valid.channels }, { append: true, guard: financialGuard(valid, previewGuard) });
      }, billingSource);
      if (saved === STALE_SCOPE) throw staleScope();
      return saved;
    });
  }

  // 已结账窗口直接读结账结果，不再向上游取数。不看当前关联口径：结账后改关联、换 Key、换凭据，
  // 已结账的日子直接读账本；绑定更正通过统一重算入口请求新版。
  // 单个自然日读账本；多日窗口仍读旧版结账记录。
  async function settledResult(rule, window, all) {
    try {
      if (billDayOf(window)) {
        const entry = await repository.latestLedgerEntry(rule.id, window);
        if (unattributedDayCost(rule, window, all, entry?.costBasis)) return unattributedSub2Result(rule, window);
        if (!entry) return null;
        const settlement = ledgerSettlement(entry);
        if (!settlement) throw new Error("Invalid settlement record");
        if (!matchesAccountingBasis(rule, entry.accountingBasis, window)) return null;
        return settledFrom(rule, settlement);
      }
      // 结束不满等待期写下的确认记录不算结账（那时上游还在入账）：1a 之前窗口一结束就会写这种记录；现在也写得出来，
      // 比如多日窗口在等待期满前一刻开始取数、满了以后才保存。B2 起这种记录一律不认
      const record = await repository.latestSettlement(rule.id, window);
      if (unattributedDayCost(rule, window, all, record?.result?.rates?.costBasis)) return unattributedSub2Result(rule, window);
      return record && matchesAccountingBasis(rule, record.result?.accounting?.basis, window) && isSettledAt(window, record.generatedAt) ? settledFrom(rule, record) : null;
    } catch {
      // 读取失败不能当成没有固定账，否则会用上游后来补记的金额替代原账。
      throw codedError("HISTORY_UNAVAILABLE", issueText("HISTORY_UNAVAILABLE"));
    }
  }

  // 结账（settle）结成单日以后，整个结果按账本里最新那一版返回（金额、版本、固定时刻）：同一天两处一起固定、
  // 或者重结内容相同（B-L1）没写新版时，这一处不拿自己算出来的数（计划 C2a 2.5）。没结成、多日窗口照旧返回算出来的结果
  async function bookedResult(rule, result, all) {
    if (!billDayOf(result.window) || !settlementOutcome({ window: result.window, result, now: Date.now() }).ledger) return result;
    // persistResult 已经确认这次是真的写了新版（result.ledger 已经按账本的版本、来源、固定时刻补好），result 自己
    // 就是账本里最新那一版，不用再读一次（安全审核 C2a 低-3）；B-L1 那种内容相同没写新版的，result.ledger 没补，照旧读一次
    // 从账本读出来的结果（settledFrom）带最近确认的那份和成功时刻，这里补上，和读出来的一致（审核 C2a 第二轮低-3）
    if (result.ledger) return Object.assign(result, { lastSuccessfulAt: result.settledAt, lastConfirmed: snapshotReference({ generatedAt: result.settledAt, result }) });
    return await settledResult(rule, result.window, all) ?? result;
  }

  // 结账没写新版（重结的数比已固定的少很多）时，结果仍是账本里那一版，但要把原因带给 settleDay
  const withResettleBlocker = (booked, result) => (result.resettleBlocked ? Object.assign(booked, { resettleBlocked: result.resettleBlocked, resettleShrunk: result.resettleShrunk ?? null }) : booked);

  // 上一次成功的结果：单个自然日读账本最新一版，其余窗口读同一口径的确认记录。
  async function previousSuccess(rule, window, billingFingerprint) {
    if (!billDayOf(window)) return repository.latestSuccessfulResult(rule.id, window, billingFingerprint);
    const entry = await repository.latestLedgerEntry(rule.id, window);
    return entry && matchesAccountingBasis(rule, entry.accountingBasis, window) ? ledgerSettlement(entry) : null;
  }

  function settledFrom(rule, record) {
    return { ...record.result, rule: Object.defineProperty({ ...rule, ownSource: record.result.ownSource ?? null,
      fixedGroup: record.result.currentSegment?.group ?? rule.fixedGroup }, "accountingScope", { value: rule.accountingScope, configurable: true }),
      lastSuccessfulAt: record.generatedAt, lastConfirmed: snapshotReference(record), settledAt: record.generatedAt,
      ...(record.ledger ? { ledger: record.ledger } : {}) };
  }

  // observe：锚定身份、记录分段切换和渠道状态、写快照、发通知，只由轮询、「刷新」和接入后的首次观测调用。
  // evaluate：只读已持久化的分段和锚定状态来计算，不写库、不通知；页面查询都走这条。
  // settle：结一个已经结束的日子（轮询回看和手动「重新读取」都走这条，计划 C2a）。强制重取，用已存的分段；
  //   不写分段、渠道状态、观测快照，不发告警；只按 settlementOutcome 写账本（多日写确认快照），结成了在同一个事务里删掉状态表那一行。
  // probe（只配 settle）：要人处理的日子到了重判的时刻，只走一遍取数前的判断，不取账单、不写库，返回 { probe: true, blocker }（计划 C2a 2.3）
  async function inspectRule(ruleId, window, { force = false, liveRevenue = false, origin = "manual", ownerRegistry, mode = "observe", resettle: resettleOption = false, resettleRequestedAt = null, confirmShrink = false, confirmedAfter = null, trigger = null, probe = false, priorState = null } = {}) {
    const settle = mode === "settle";
    // 轮询回看带的是状态行里的请求时刻；resettle: true 是调用方（测试、手动）直接要求重结，没有请求时刻可比
    let resettle = resettleOption || resettleRequestedAt != null;
    if (settle) force = true;
    if (!ruleGenerations.has(ruleId)) ruleGenerations.set(ruleId, 0);
    // 结账（settle）才读已解除的绑定：补结解除前的日子（C3）；别的查询看不到已解除的
    // 已解绑的绑定：结账（补结解绑前的日子）和只读计算（每日利润页里解绑那天今天现读）才读得到
    const firstRule = await repository.getRule(ruleId, { includeArchived: settle || mode === "evaluate" });
    if (firstRule) Object.defineProperty(firstRule, "accountingScope", { value: ownerRegistry.accountingRules.get(ruleId)?.accountingScope, configurable: true });
    if (!firstRule || (firstRule.archivedAt && !archivedSettleable(firstRule))) throw ruleNotFound();
    const observe = mode !== "evaluate" && ownStation()?.id === firstRule.ownStationId;
    if (ownerRegistry.staleKeyIssues?.has(ruleId)) return STALE_SCOPE;
    const liveUnattributed = unattributedDayCost(ownerRegistry.accountingRules.get(ruleId) ?? firstRule, window, ownerRegistry.accountingRules.values());
    const cacheKey = resultKey(firstRule, window);
    const requestCredential = currentSourceCredential(firstRule);
    const requestBilling = ownerRegistry.billingSource;
    const evaluateKey = isLiveReconciliationPreset(window.preset) ? `${cacheKey}:${window.endMs}:${requestCredential}:${requestBilling.ownerVersion}` : `${cacheKey}:${requestCredential}:${requestBilling.ownerVersion}`;
    const inflightKey = observe ? `${evaluateKey}:${settle ? (probe ? "probe" : "settle") : "observe"}${resettle ? `:resettle${resettleRequestedAt}` : ""}` : evaluateKey;
    const ttl = resultTtl(window);
    const cached = resultCache.get(cacheKey);
    if (!force && !liveUnattributed && !keyIssueBlocksWindow(firstRule, window) && (!observe || cached?.observed) && (!liveRevenue || cached?.liveRevenue) && cached?.sourceCredential === requestCredential
      && cached?.billingCredential === requestBilling.ownerVersion && Date.now() - cached.at < ttl
      // 观测写下的分段切换不会清缓存，用分段口径挡住切换前算出的结果。
      && reconciliationScopeFingerprint(firstRule, await repository.listSegments(ruleId)) === reconciliationScopeFingerprint(firstRule, cached.value.transitionSegments || [])) {
      return cached.value;
    }
    // 只读计算可以等同一窗口正在进行的观测；观测不能借只读计算的结果跳过写库。
    if (inflight.has(inflightKey)) return inflight.get(inflightKey);
    if (!observe && inflight.has(`${evaluateKey}:observe`)) return inflight.get(`${evaluateKey}:observe`);
    // 轮询正在结这一天时，只读计算也等它（结出来的就是账本里那一版）
    if (!observe && inflight.has(`${evaluateKey}:settle`)) return inflight.get(`${evaluateKey}:settle`);

    const inspectScope = async (rule, generation, billingSource, request) => {
      const accountingRule = ownerRegistry.accountingRules.get(rule.id);
      const scope = accountingRule?.accountingScope;
      if (rule.rotationStartMs == null && accountingRule?.rotationStartMs != null) rule.rotationStartMs = accountingRule.rotationStartMs;
      Object.defineProperty(rule, "accountingScope", { value: scope, configurable: true });
      const financialRule = scope ? { ...rule, channels: scope.channels } : rule;
      if (scope) Object.defineProperty(financialRule, "accountingScope", { value: scope });
      let chargeKey = !scope || scope.costRuleId === rule.id;
      // 后台读（轮询读今天、结账、回补，origin 都是 poll）等久一点；用户在页面前等着的读取（手动、页面、接入）保持 25 秒
      const statTimeoutMs = origin === "poll" ? BACKGROUND_STAT_TIMEOUT_MS : undefined;
      if (billingSourceState().version !== billingSource.version) return STALE_SCOPE;
      const currentUpstream = upstreamStation(rule.upstreamStationId);
      const currentOwn = upstreamStation(rule.ownStationId);
      const upstream = currentUpstream && { ...currentUpstream };
      const own = currentOwn && { ...currentOwn };
      // 成本计法和两侧汇率来自同一份配置；保存前由 billingSource 的财务版本再次核对。
      // 重结（改了切换时间）只该改分段影响到的金额：汇率和成本计法沿用账本里这天最新一版记下的，不用现在的设置
      // （不然只改了汇率、读数没变，重结也会写出新的一版，已固定的人民币利润跟着变；和 G「改上游设置，已固定的不变」同一个规矩）。
      // 账本里记的汇率是空的（当时没设置）就还是按没设置算，不因为现在设了汇率就算「内容变了」
      let priorLedger = null;
      if (settle && !probe) {
        try { priorLedger = await repository.latestLedgerEntry(rule.id, window); } catch { throw codedError("HISTORY_UNAVAILABLE", issueText("HISTORY_UNAVAILABLE")); }
        if (priorLedger && !ledgerSettlement(priorLedger)) throw codedError("HISTORY_UNAVAILABLE", issueText("HISTORY_UNAVAILABLE"));
        // 旧算法或旧关系的版本只能作为审计记录，更正用当前核心重算并写新版。
        if (priorLedger && !matchesAccountingBasis(rule, priorLedger.accountingBasis, window)) resettle = true;
      }
      const savedLedger = resettle && priorLedger ? ledgerReference(priorLedger) : null;
      const billDate = dayKeyInTz(window.startMs, rule.timezone);
      if (settle && upstream?.procurement?.mode === "daily") await rt.exchange?.ready;
      if (settle) applyPurchaseQuote(upstream, billDate, rt.store.exchangeRates);
      const financialSnapshot = ratesFor({ own, upstream, saved: savedLedger });
      let purchase = upstream?.quote;
      // 回填轮换给同一渠道另建了规则。原账已经固定的主站售价仍是当天的收入依据。
      if (settle && !probe && !priorLedger && rule.rotationStartMs != null && billDayOf(window)) {
        const previous = [...ownerRegistry.accountingRules.values()].filter((item) => item.rotationEndMs != null && item.rotationEndMs <= rule.rotationStartMs
          && item.ownStationId === rule.ownStationId && item.ownSource?.namespaceKey === rule.ownSource?.namespaceKey
          && item.channels.some((channel) => rule.channels.some((selected) => selected.channelId === channel.channelId)));
        if (previous.length) {
          const day = billDayOf(window), ends = new Map(previous.map((item) => [item.id, item.rotationEndMs]));
          const facts = await repository.listLedgerDayFacts([...ends.keys()], day, day);
          const last = Math.max(...facts.map((fact) => ends.get(fact.ruleId)));
          const rates = [...new Set(facts.filter((fact) => ends.get(fact.ruleId) === last).map((fact) => fact.revenueRate))];
          if (rates.length === 1) financialSnapshot.income = ratesFor({ own, upstream, saved: { rates: { income: rates[0] } } }).income;
        }
      }
      let correctedPurchaseRevision = null;
      let includedInProfit = profitInclusionOn(upstream, dayKeyInTz(window.startMs, rule.timezone), rule.timezone, dayKeyInTz(Date.now(), rule.timezone));
      if (upstream && settle && !probe && billDayOf(window) && (resettle || !priorLedger)) {
        const prior = priorLedger && ledgerPurchaseEvidence(priorLedger);
        const identity = ownerRegistry.resources.get(upstream.id)?.identity;
        const belongs = (item) => {
          const savedStation = item.purchaseStationId ?? item.stationId;
          if (savedStation != null) return savedStation === upstream.id;
          const key = item.tokenId == null ? null : canonicalBillingKey(upstream, identity, item.tokenId);
          return item.canonicalKey && key ? key === item.canonicalKey : null;
        };
        let target = prior && (prior.purchaseStationId != null || prior.revision === 1) && belongs(prior) ? prior : null;
        if (!target) {
          // 老版重结沿用了首版采购快照。后来的扣费来源可能已变化，不能当作当时的采购来源。
          const key = `${window.startMs}|${window.endMs}`;
          if (!ownerRegistry.purchaseEvidenceByWindow.has(key)) {
            ownerRegistry.purchaseEvidenceByWindow.set(key, repository.listDayPurchaseEvidence(ownerRegistry.ledgerRuleIds, window));
          }
          const evidence = await ownerRegistry.purchaseEvidenceByWindow.get(key);
          const original = evidence.find((item) => item.ruleId === rule.id && item.revision === 1);
          if (prior && !prior.purchaseStationId && prior.revision > 1 && belongs(prior) && original && belongs(original) === false) {
            correctedPurchaseRevision = prior.revision;
          }
          target = evidence.find((item) => item.ruleId === rule.id && belongs(item)) ?? evidence.find(belongs);
        }
        if (target) {
          purchase = target.quote;
          financialSnapshot.cost = target.rate == null ? { cnyPerUsd: 1, source: "default" } : { cnyPerUsd: target.rate, source: "configured" };
          financialSnapshot.costBasis = target.basis ?? costBasisOf(upstream);
          // 同一绑定原有的未核实日保留待核；借用其他绑定的采购价格不能抹去目标账号的有效开关。
          const originalAccount = prior && target.ruleId === rule.id && belongs(prior);
          includedInProfit = target.included ?? (originalAccount ? null : includedInProfit);
        } else {
          const [day] = await repository.listFixedCostDays([upstream.id], billDayOf(window), billDayOf(window));
          // 固定采购日保存了当时的系数，历史空值按 1。旧 usage 日记录只保存计法，cost_rate 始终为空。
          if (day?.costRate != null || day?.basis === "fixed") purchase = null;
          financialSnapshot.cost = day?.costRate != null ? { cnyPerUsd: day.costRate, source: "configured" }
            : day?.basis === "fixed" ? { cnyPerUsd: 1, source: "default" } : rateSnapshotOf(upstream);
          financialSnapshot.costBasis = ["fixed", "usage"].includes(day?.basis) ? day.basis : costBasisOf(upstream);
        }
      }
      let sourceCredential = observationCredential(rule, upstream, own);
      request.sourceCredential = sourceCredential;
      const all = ownerRegistry.accountingRules.values();
      if (!probe && !rotationBlocksWindow(rule, window) && settlementPrecheck({ window, now: Date.now(), resettle }).readSettled) {
        const settled = settle ? (priorLedger && !unattributedDayCost(rule, window, all, priorLedger.costBasis) ? settledFrom(rule, ledgerSettlement(priorLedger)) : null)
          : await settledResult(rule, window, all);
        if (settled) return settled;
      }
      if (!probe && financialSnapshot.costBasis === "usage" && financialSnapshot.cost.source === "pending")
        return pendingResult(rule, window, purchase?.mode === "weighted" ? "当日没有可用的充值记录" : "等待美元汇率");
      if (!settle && liveUnattributed) return unattributedSub2Result(rule, window);
      const ownAvailable = isActiveOwnStation(own) && own.type === "newapi" && ownStation()?.id === own.id;
      if (!ownAvailable && (currentOwn?.isOwn || currentOwn?.archivedAt)) return pendingResult(rule, window, issueText("OWN_BILLING_UNAVAILABLE"), { code: "OWN_BILLING_UNAVAILABLE" });
      const downstreamEvidence = async () => {
        if (!ownAvailable) return null;
        const persistedSegments = await repository.listSegments(rule.id).catch(() => []);
        const scopedWindow = accountingWindow(rule, window);
        const applicable = persistedSegments.length && scopedWindow ? [{ segment: persistedSegments.at(-1), window: scopedWindow }] : [];
        if (!applicable.length) return null;
        try {
          const [catalogue, results] = await Promise.all([
            ownChannelsFor(own, { force: force && !settle, registry: ownerRegistry }).catch(() => null),
            // 多天的范围也按天拼、带「其中管理员自用」，和别处同一条路（审核 R1 低-3）
            mapWithConcurrency(applicable, 6, ({ window: segmentWindow }) => ownRevenue(own, financialRule, segmentWindow, { loadStatus: () => ownStatusFor(ownerRegistry, own, { cache: !settle }), registry: ownerRegistry, reuse: false, settle, viaBuckets: !force && !liveRevenue })
              .catch(() => null)),
          ]);
          const channelById = new Map((catalogue || []).map((channel) => [Number(channel.id), channel]));
          const channelsFor = (result) => rule.channels.map((channel) => {
            const billed = result?.channels?.find((item) => item.channelId === channel.channelId);
            const observed = channelById.get(channel.channelId);
            return {
              ...channel,
              state: catalogue ? (observed ? channelState(observed.status) : "missing") : "unknown",
              stateObservedAt: Date.now(),
              billingState: billed?.billingState || "unavailable",
              quotaUnits: billed?.quotaUnits ?? null,
              amountUsd: billed?.amountUsd ?? null,
              knownAmountUsd: billed?.amountUsd ?? null,
            };
          });
          const downstreamFor = (result, segmentWindow) => result ? {
            ...result, observedAt: Date.now(), window: result.window || segmentWindow, channels: channelsFor(result),
          } : {
            state: "unavailable", quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null,
            successfulCount: 0, expectedCount: rule.channels.length,
            billingSource: RECONCILIATION_BILLING_SOURCE, calculationVersion: RECONCILIATION_CALCULATION_VERSION,
            observedAt: Date.now(), window: segmentWindow, channels: channelsFor(null),
          };
          const channels = rule.channels.map((channel) => {
            const rows = results.map((result) => result?.channels?.find((item) => item.channelId === channel.channelId)).filter(Boolean);
            const complete = rows.length === applicable.length && rows.every((item) => item.billingState === "complete" && item.amountUsd != null);
            const known = rows.some((item) => item.amountUsd != null);
            const observed = channelById.get(channel.channelId);
            return {
              ...channel,
              state: catalogue ? (observed ? channelState(observed.status) : "missing") : "unknown",
              stateObservedAt: Date.now(),
              billingState: complete ? "complete" : known ? "partial" : "unavailable",
              quotaUnits: complete ? rows.reduce((sum, item) => sum + item.quotaUnits, 0) : null,
              amountUsd: complete ? rows.reduce((sum, item) => sum + item.amountUsd, 0) : null,
              knownAmountUsd: known ? rows.reduce((sum, item) => sum + (item.amountUsd ?? 0), 0) : null,
            };
          });
          const successfulCount = results.reduce((sum, result) => sum + (result?.successfulCount ?? 0), 0);
          const expectedCount = applicable.length * rule.channels.length;
          const complete = results.length === applicable.length && results.every((result) => result?.state === "complete");
          const known = results.some((result) => result?.knownAmountUsd != null);
          return {
            state: complete ? "complete" : known ? "partial" : "unavailable",
            window: results.length === 1 ? results[0]?.window || window : window,
            billingTimezone: commonBillingTimezone(window, results.map((result, index) => ({ ...result, requestedWindow: applicable[index].window }))),
            quotaUnits: complete ? results.reduce((sum, result) => sum + result.quotaUnits, 0) : null,
            quotaPerUnit: complete ? results[0]?.quotaPerUnit ?? null : null,
            amountUsd: complete ? results.reduce((sum, result) => sum + result.amountUsd, 0) : null,
            knownAmountUsd: known ? results.reduce((sum, result) => sum + (result?.knownAmountUsd ?? 0), 0) : null,
            successfulCount, expectedCount,
            billingSource: RECONCILIATION_BILLING_SOURCE,
            calculationVersion: RECONCILIATION_CALCULATION_VERSION,
            channels,
            segments: applicable.map(({ segment, window: segmentWindow }, index) => ({
              ...segment,
              window: segmentWindow,
              downstream: downstreamFor(results[index], segmentWindow),
            })),
          };
        } catch { return null; }
      };
      const unavailable = async (resultHealth, evidence = {}, save = true) => probe ? { probe: true, blocker: resultHealth.code } : persistUnavailable(rule, window, resultHealth, origin, {
        ...evidence,
        downstream: evidence.downstream ?? await downstreamEvidence(),
      }, generation, sourceCredential, billingSource, { save: save && observe && !settle });
      // 成本计法在下面这些提前返回之前就定：固定成本的毛利不看上游，上游一侧读不到（读不到账单、Key 用不了、
      // 目录或身份读不到、上游身份变了）时不挡，记成上游侧的参考问题，跳过上游、只取本站接着算。
      // 本站一侧（来源没确认、渠道重复、本站读不到、没分段）照旧挡；没锚定过的也照旧挡，免得以后锚到别人的 Key 上。
      const costBasis = financialSnapshot.costBasis;
      const anchored = !!rule.canonicalKey && !!rule.ownSource;
      const upstreamOptional = costBasis === "fixed" && !!upstream && anchored;
      let upstreamProblem = null;
      if (!billingStation(upstream)) {
        const problem = health("UPSTREAM_DATA_UNAVAILABLE", "找不到这个上游，或这个上游读不到账单");
        if (!upstreamOptional) return unavailable(problem, {}, anchored);
        upstreamProblem = problem;
      }

      const upstreamResource = ownerRegistry.resources.get(rule.upstreamStationId);
      const metadata = upstreamResource?.metadata;
      const metadataError = upstreamResource?.error;
      const catalogToken = metadata?.tokens.find((item) => item.id === rule.tokenId);
      const historicalToken = !!((rule.rotationEndMs != null || rule.archivedAt) && rule.canonicalKey && metadata && upstreamResource.identity
        && canonicalBillingKey(upstream, metadata, rule.tokenId) === rule.canonicalKey
        && canonicalBillingKey(upstream, upstreamResource.identity, rule.tokenId) === rule.canonicalKey);
      // 已结束的轮换期间，目录状态描述今天。已删的 Key 只能按原账号和不可变 ID 读取历史扣费。
      const token = historicalToken && catalogToken && !tokenNameIsUnique(metadata, catalogToken)
        ? { ...catalogToken, historicalById: true }
        : catalogToken ?? (historicalToken ? { id: rule.tokenId, name: rule.tokenName, group: rule.fixedGroup, status: null, historicalMissing: true } : null);
      if (metadata) {
        const key = token;
        // 目录里找不到绑定的 Key：下一轮把这个上游的目录和身份全部重读（P1b 的异常之一）
        if (!catalogToken) staleMetadata.add(rule.upstreamStationId);
        const sameKey = !!key && !!rule.canonicalKey && !!upstreamResource.identity
          && canonicalBillingKey(upstream, metadata, key.id) === rule.canonicalKey
          && canonicalBillingKey(upstream, upstreamResource.identity, key.id) === rule.canonicalKey;
        const renamed = sameKey && (key.name !== rule.tokenName || !!rule.keyNameHistory?.[rule.canonicalKey]);
        const detail = !key ? "上游里找不到这把 Key" : key.status !== 1 && !historicalToken ? KEY_DISABLED_TEXT
          : key.name !== rule.tokenName && !sameKey ? "上游里这把 Key 改名了，去确认"
            : !historicalToken && !tokenNameIsUnique(metadata, key) && !renamed ? KEY_NAME_AMBIGUOUS_TEXT
              : key.group === "auto" || key.crossGroupRetry ? KEY_GROUP_TEXT : null;
        // 找不到这把 Key：另写一句、按钮去换 Key（variant: missing）；别的（停用、改名、重名、分组）原因就是 detail 这句，放进详细原因里
        const keyHealth = () => health("KEY_INVALID_OR_DENIED", detail, !key ? { variant: "missing" } : { diagnostic: detail });
        if (detail && !upstreamOptional) return unavailable(keyHealth(), { metadata, token: key }, false);
        if (detail) upstreamProblem ||= keyHealth();
      }
      let identity, ownSource;
      identity = upstreamResource?.identity;
      const salesIdentity = ownerRegistry.resources.get(rule.ownStationId)?.identity;
      if (ownAvailable && salesIdentity) ownSource = ownSourceFor(own, salesIdentity);
      if (!identity) {
        const problem = metadataError ? upstreamErrorHealth(metadataError, upstreamResource) : health("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
        if (!upstreamOptional) return unavailable(problem, {}, false);
        upstreamProblem ||= problem;
      }
      const actualKey = identity ? canonicalBillingKey(upstream, identity, rule.tokenId) : rule.canonicalKey;
      // 本站一侧对不上始终挡；上游身份变了是上游一侧的问题，固定成本时只作参考
      const upstreamChanged = !!rule.canonicalKey && rule.canonicalKey !== actualKey;
      if (upstreamChanged && upstreamOptional) upstreamProblem ||= health("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED"));
      // 自营站点的令牌作废、少了权限：站点上每条路都回 401/403，身份也读不到——这时说的是令牌，不是「上游账号或自营站点有变化」（审核 #107 中-1）
      const ownTokenError = !ownSource && ownAvailable && isAccessTokenError(ownerRegistry.resources.get(rule.ownStationId)?.error?.code)
        ? ownerRegistry.resources.get(rule.ownStationId).error : null;
      let identityIssue = ownTokenError
        ? { ...health(ownTokenError.code, issueText(ownTokenError.code)), side: "own", ...(ownTokenError.scope ? { missingScope: ownTokenError.scope } : {}) }
        : !ownSource || (upstreamChanged && !upstreamOptional) || (rule.ownSource && rule.ownSource.namespaceKey !== ownSource.namespaceKey)
        ? health("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED")) : null;
      // 结账（settle）和只读计算一样不锚定：锚定是今天的观测做的事，结账只写账本和状态行（计划 C2a 2.5）
      if (!identityIssue && !anchored && (!observe || settle)) {
        // 还没观测过就没有可靠口径，取上下游账单也只是白跑一趟。
        if (!identityIssues.has(rule.id)) return pendingResult(rule, window, issueText("PENDING"));
        identityIssue = identityIssues.get(rule.id);
      } else if (!identityIssue && !anchored) {
        try {
          const segments = await repository.listSegments(rule.id);
          const anchored = await withObservationSourceLock(rule, sourceCredential, () => repository.anchorRuleIdentity(rule.id,
            { provider: identity.provider, canonicalKey: actualKey, ownSource }, { expectedScopeFingerprint: reconciliationScopeFingerprint(rule, segments),
              allowInitialAnchoring: (upstream.authVersion || 1) === 1 && (own.authVersion || 1) === 1 }), billingSource);
          if (!anchored || anchored === STALE_SCOPE) return STALE_SCOPE;
          Object.assign(rule, anchored);
          identityIssues.delete(rule.id);
        } catch (err) {
          if (!["LEGACY_IDENTITY_UNVERIFIED", "SOURCE_BINDING_UNCONFIRMED"].includes(err?.code)) throw err;
          identityIssue = health(err.code, err.message);
          identityIssues.set(rule.id, identityIssue);
        }
      }
      if (!identityIssue && ownSource) {
        ownIdentities.set(own.id, { ownSource, resourceVersion: stationBusinessVersion(own) });
        sourceCredential = observationCredential(rule, upstream, own);
        request.sourceCredential = sourceCredential;
      }

      if (metadataError && (identityIssue || !upstreamOptional)) return unavailable(identityIssue || upstreamErrorHealth(metadataError, upstreamResource), {}, !identityIssue);
      if (metadataError) upstreamProblem ||= upstreamErrorHealth(metadataError, upstreamResource);
      // 上游一侧读不到（只有固定成本、锚定过的会走到这里）：读到的目录和 Key 不当证据、也不拿来显示，也不拿它去读上游用量——上游账号可能已经换了人，
      // id 相同的 Key 是别人的。Key 名用绑定上存的；面板类型按绑定存的，旧绑定没存就按上游站点的类型
      const evidenceMetadata = upstreamProblem ? null : metadata, evidenceToken = upstreamProblem ? null : token;
      if (identityIssue) {
        const upstreamEvidence = !probe && evidenceToken && (!rule.canonicalKey || rule.canonicalKey === actualKey)
          ? await upstreamWindowFor(upstream, evidenceMetadata, evidenceToken, window, { readOnly: !observe || settle, cacheOnly: ownerRegistry.cacheOnly, statTimeoutMs, rule }).catch(() => null) : null;
        return unavailable(identityIssue, { metadata: evidenceMetadata, token: evidenceToken, upstream: upstreamEvidence }, false);
      }
      const canonicalKey = upstreamProblem ? rule.canonicalKey : canonicalBillingKey(upstream, metadata, token.id);
      if (!upstreamProblem && (canonicalKey !== actualKey || canonicalKey !== rule.canonicalKey)) {
        return unavailable(health("SOURCE_BINDING_UNCONFIRMED", issueText("SOURCE_BINDING_UNCONFIRMED")), { metadata, token }, false);
      }
      const renamedHistory = !upstreamProblem && observedKeyName(rule, token, canonicalKey);
      if (renamedHistory && observe && !settle) {
        const wrote = await withObservationSourceLock(rule, sourceCredential, () => repository.observeKeyName(rule.id, {
          canonicalKey, tokenId: token.id, previousName: rule.tokenName, tokenName: token.name, keyNameHistory: renamedHistory,
        }), billingSource);
        if (wrote && wrote !== STALE_SCOPE) clearRuleResults(rule.id);
        // 重新载入规则后按新范围取数，旧查询不能把改名前的结果写回缓存或快照。
        return STALE_SCOPE;
      }
      // K2b：这条绑定分组了或合组了（keyAgentRoundFor，k-plan §3.3），交给 K2c 重新分组；换成不在已加上游里的 Key（CHANNEL_KEY_UNMATCHED）、读不了完整 Key（KEY_REVEAL_DENIED）也走这里；从第一次认出冲突的那一刻
      // （b）起不结账、不开新段——宁可先不算，也不把钱算给错的那一条。只挡 b 及以后的窗口：b 以前已经结过、或者还没
      // 轮到结的日子，和这件事无关，不能因为今天冲突了就连累昨天
      // 只读查询（页面 evaluate）不判断，用库里持久化的事项（rule.keyIssue）：页面和需处理清单看到的是同一件事，
      // 不会在观测之前显示「实时」而这几天其实不会固定；观测的轮次用这一轮重新判断的结果（解开了就是没有）
      const keyIssue = ownerRegistry.keyIssues?.has(rule.id) ? ownerRegistry.keyIssues.get(rule.id)
        : (rule.archivedAt || ownerRegistry.keyAgentObserved === false ? rule.keyIssue : null);
      if (keyIssueBlocksWindow({ keyIssue }, window)) {
        return unavailable(health(keyIssue.code, issueText(keyIssue.code), { sinceMs: keyIssue.sinceMs, ...(keyIssue.channelId != null ? { channelId: keyIssue.channelId } : {}), ...(keyIssue.upstreamStationId != null ? { upstreamStationId: keyIssue.upstreamStationId } : {}) }), { metadata, token }, false);
      }
      // K2b 例外三（binding-flow.md §2）：读取服务读不到新结果时，从最后一次读到的时刻起，这个站点下各渠道的数先不算
      // （实时·还在读取，过了零点也不固定）；连续 3 次才升成需处理 KEY_READER_UNREACHABLE（keyAgentExceptionIssueOf）。
      // 最后一次读到以前的日子不受影响；恢复读取后按当前 Key 重新核算整天
      const readerDown = ownerRegistry.keyAgentDown?.get(rule.id);
      if (readerDown && window.endMs > readerDown.sinceMs) {
        return unavailable(health(readerDown.code, issueText(readerDown.code), { sinceMs: readerDown.sinceMs }), { metadata, token }, false);
      }
      const platform = evidenceMetadata?.platform ?? rule.provider ?? billingProviderOf(upstream);
      const persistedSegments = await repository.listSegments(rule.id);
      const storedSegment = persistedSegments.at(-1);
      if (!storedSegment) return unavailable(health("UPSTREAM_DATA_UNAVAILABLE", INCOMPLETE_DAY_TEXT), { metadata: evidenceMetadata, token: evidenceToken });
      const catalogueObserved = !upstreamProblem && metadata.groupsAvailable && metadata.groups[token.group]?.ratio != null;
      const currentRatio = catalogueObserved ? metadata.groups[token.group].ratio : null;
      const currentSegment = { ...storedSegment, group: evidenceToken?.group ?? rule.fixedGroup, ratio: currentRatio,
        effectiveFrom: reconciliationAccountingStart(rule) ?? 0, effectiveTo: rule.rotationEndMs ?? null, timingSource: hasRotation(rule) ? "key_rotation" : "current_binding" };
      const segments = [currentSegment];
      // 固定采购的上游用量不计成本（采购费作为固定成本），毛利 = 收入：上游 Key 账单取不全、成本归属未核验、
      // Key 还有没有其他用途、上游分组目录取不到，都只作参考，不挡结账。
      const upstreamSide = (issue) => ({ ...issue, side: "upstream", ...(costBasis === "fixed" ? { reference: true } : {}) });
      const issues = scopePolicyIssues(rule, window).map((issue) => costBasis === "fixed"
        ? upstreamSide({ ...issue, detail: COVERAGE_QUESTION }) : issue);
      if (ownerRegistry.duplicateSales.has(rule.id)) issues.push({ code: "DUPLICATE_CHANNEL_ASSIGNMENT", scope: "rule",
        detail: issueText("DUPLICATE_CHANNEL_ASSIGNMENT"), ruleIds: ownerRegistry.duplicateSales.get(rule.id), observedAt: Date.now() });
      const observedSource = sourceState(rule);
      if (observedSource.status !== "confirmed") issues.push({ code: "SOURCE_BINDING_UNCONFIRMED", scope: "source", detail: issueText("SOURCE_BINDING_UNCONFIRMED"), observedAt: Date.now() });
      const costOwner = costOwnerFor(rule, canonicalKey, ownerRegistry);
      if (costOwner.state === "unknown") issues.push(upstreamSide({ code: "COST_OWNER_UNVERIFIED", scope: "rule", detail: issueText("COST_OWNER_UNVERIFIED"), ruleIds: costOwner.ruleIds, observedAt: Date.now() }));
      if (costOwner.state === "duplicate") issues.push(upstreamSide({ code: "CANONICAL_KEY_CONFLICT", scope: "rule", detail: issueText("CANONICAL_KEY_CONFLICT"), ruleIds: costOwner.ruleIds, observedAt: Date.now() }));
      if (!ownAvailable) issues.push({ code: "OWN_BILLING_UNAVAILABLE", scope: "downstream", detail: issueText("OWN_BILLING_UNAVAILABLE"), observedAt: Date.now() });
      // 自营站点关过收费记录：碰到那一段的窗口，收入读不到、利润先不算（probe 也要看到，不取账单就能判）
      let consumeLogIssue = ownAvailable ? await consumeLogIssueFor(own, rule, window, { force: force || settle, settle, priorState }) : null;
      // 结账时设置读不到却照常固定的（读到过开着 / 读不到太久）：记下来，写进账本明细
      const settingNote = ownAvailable && settle && !consumeLogIssue ? consumeLogSettingNote(own, window, priorState) : null;
      const consumeLogSetting = settingNote && !settingNote.blocked ? { state: settingNote.state, sinceMs: settingNote.sinceMs, lastOnAt: settingNote.lastOnAt, reason: settingNote.provenOn ? "proven_on" : "too_long" } : null;
      // 近 7 天、本月这类多天窗口碰到「已经开回来的」关着的那一段：碰到的那几天不算，其余天照算，行上加一句说明（总指挥 10-26 定 A）；
      // 整个窗口都碰到了、或者这是要固定的窗口（结账、手动重新读取的整天）时照旧挡住。applicable 在下面按天拆开后再定要不要真的挡
      const partialGapCandidate = consumeLogIssue?.code === "OWN_CONSUME_LOG_GAP" && !billDayOf(window) && !settle;
      if (consumeLogIssue && !partialGapCandidate) issues.push(consumeLogIssue);
      if (upstreamProblem) issues.push(upstreamSide({ code: upstreamProblem.code, scope: "upstream", detail: upstreamProblem.detail, observedAt: Date.now(),
        ...(upstreamProblem.variant ? { variant: upstreamProblem.variant } : {}), ...(upstreamProblem.diagnostic ? { diagnostic: upstreamProblem.diagnostic } : {}),
        // 令牌作废、少了权限要说是哪个上游、少的哪一项（审核 #107 低-4：固定成本的上游走这里，原来这两样丢了）
        ...(upstreamProblem.stationName != null ? { stationName: upstreamProblem.stationName } : {}), ...(upstreamProblem.missingScope ? { missingScope: upstreamProblem.missingScope } : {}) }));
      else if (!catalogueObserved && platform !== "sub2api") {
        issues.push(upstreamSide({
          code: "GROUP_DATA_UNAVAILABLE", scope: "upstream", observedAt: Date.now(),
          detail: `分组「${token.group}」的倍率暂时读不到`,
        }));
      }
      const clipped = accountingWindow(rule, window);
      let costWindow = clipped, uncertainDayCost = false;
      const dayCostOwners = [];
      if (clipped && platform === "sub2api" && rule.canonicalKey && financialSnapshot.costBasis !== "fixed") {
        // 日期账单只能整日归给独占的 Key。相同 Key 当天另有归属时，不能把同一份实扣重复记给两个时段。
        const first = dayStartInTz(dayKeyInTz(clipped.startMs, rule.timezone), rule.timezone);
        const lastEnd = shiftedDayStartInTz(clipped.endMs - 1, 1, rule.timezone);
        const expandsStart = clipped.startMs === rule.rotationStartMs && first < clipped.startMs;
        const expandsEnd = clipped.endMs === rule.rotationEndMs && clipped.endMs < lastEnd;
        const attributions = sub2KeyDayAttributions(rule, window, ownerRegistry.accountingRules.values());
        if (attributions.length) {
          const whole = { ...clipped, startMs: expandsStart ? first : clipped.startMs, endMs: expandsEnd ? Math.min(lastEnd, window.endMs) : clipped.endMs };
          for (const { day, periods, exclusive } of attributions) {
            if (!exclusive) {
              uncertainDayCost = true;
              issues.push(upstreamSide({ code: "SUB2_KEY_DAY_UNATTRIBUTED", scope: "rule", observedAt: Date.now(),
                ruleIds: periods.map((item) => item.rule.id), detail: issueText("SUB2_KEY_DAY_UNATTRIBUTED") }));
            } else if (periods.length > 1) {
              // 同渠道同日换回原 Key：实扣只能确认到整日，首段记一次，其他段仅展示上游实读。
              const ownerId = periods[0].rule.id;
              dayCostOwners.push({ day: dayKeyInTz(day.startMs, rule.timezone), ruleId: ownerId });
              if (ownerId !== rule.id) {
                if (whole.endMs <= day.endMs) chargeKey = false;
                else whole.startMs = day.endMs;
              }
            }
          }
          // 自选半日不能因为当日轮换而读入窗口以外的扣费。
          if (window.startMs <= whole.startMs) costWindow = whole;
        }
      }
      let applicable = clipped ? [{ segment: currentSegment, segmentWindow: clipped, upstreamWindow: costWindow }] : [];
      if (partialGapCandidate) {
        // 把每段窗口按天切开，去掉碰到关着那一段（或换 Key 冲突期）的天，剩下连着的天并成一段（同一段的几个部分用「段号~序号」区分，快照键不撞）
        const stationPeriods = upstreamStation(own.id)?.consumeLogOffPeriods ?? own.consumeLogOffPeriods;
        const kept = applicable.flatMap(({ segment, segmentWindow, upstreamWindow }) => {
          const days = splitWindowByDays(segmentWindow).filter((piece) => !(partialGapCandidate && consumeLogOffOverlap(stationPeriods, piece).closed)
            );
          const runs = [];
          for (const piece of days) {
            const last = runs.at(-1);
            if (last && last.endMs === piece.startMs) last.endMs = piece.endMs; else runs.push({ startMs: piece.startMs, endMs: piece.endMs, timezone: piece.timezone });
          }
          // upstreamWindow 按这一截自己的起止裁一遍：原来是整段的（Sub2API 当天换绑那天会比 segmentWindow 宽），按天切开以后
          // 中间被切开的地方只留和它重叠的那部分，不能整段照抄——不然碰到关着那天会被跳过的日子又从上游这一侧读回来（审核改坏检验抓到）。
          // 头尾两截（挨着 segmentWindow 本来的起止）要保留 C3 放宽的那部分，不能也裁掉：Sub2API 换绑那天只能按整天读账单，
          // 裁到换绑时刻会把上游起点读错（审核 #114 中-F：换绑那天以后有一天关过，整行变成读不到上游）。
          // 段上挂的 Key 列表（segment.keys）是不可枚举属性（server/reconciliation-repository.js），`{...segment}` 展开会把它丢掉，
          // 按天切出新的那几截就会只认绑定自己那把 Key、少算别的 Key 的上游成本——用 copySegment 显式复制，普通字段和 keys 都是
          // 这份拷贝自己的，不借用原型链（审核 #114 中-G；总指挥 10-26 定改法：Object.create 会让除 id 外的字段都读不出来，
          // JSON.stringify / Object.keys / 深比较都不对，K2b 以后复制分段统一用这个函数）
          return runs.map((run, index) => ({ segment: index ? copySegment(segment, { id: `${String(segment.id).slice(0, 28)}~${index}` }) : segment, segmentWindow: { ...segmentWindow, ...run },
            upstreamWindow: upstreamWindow ? { ...upstreamWindow,
              startMs: run.startMs === segmentWindow.startMs ? upstreamWindow.startMs : run.startMs,
              endMs: run.endMs === segmentWindow.endMs ? upstreamWindow.endMs : run.endMs } : upstreamWindow }));
        });
        if (kept.length) {
          applicable = kept;
          if (partialGapCandidate) issues.push({ code: "OWN_CONSUME_LOG_GAP_PARTIAL", scope: "downstream", detail: issueText("OWN_CONSUME_LOG_GAP_PARTIAL"), observedAt: Date.now() });
          consumeLogIssue = null;
        } else issues.push(consumeLogIssue);
      }
      // probe 到这里为止：取数前能判断的都判断完了，还挡着的要人处理的原因交回去，不读渠道、不取账单
      if (probe) return { probe: true, blocker: issues.find((issue) => CALCULATION_BLOCKERS.has(issue.code) && !issue.reference && reasonKindOf(issue.code) !== "retry")?.code ?? null };
      let catalogue = null;
      // 结账（settle）虽然强制重取账单，渠道目录只用来写渠道状态，不挡结果：用 10 分钟内的缓存，不每结一天就重读一遍（安全审核 C2a 低-3）
      try { if (ownAvailable) catalogue = await ownChannelsFor(own, { force: force && !settle, registry: ownerRegistry }); } catch (error) {
        // 自营站点的令牌少了 channel:read（或作废）：渠道目录读不到要说令牌的事，不吞成「渠道状态暂时读不到」（审核 #107 低-5）
        issues.push(isAccessTokenError(error?.code)
          ? { code: error.code, scope: "channels", side: "own", detail: issueText(error.code), observedAt: Date.now(), ...(error.scope ? { missingScope: error.scope } : {}) }
          : { code: "SALES_CHANNEL_STATE_UNKNOWN", scope: "channels", detail: "渠道状态暂时读不到", observedAt: Date.now() });
      }
      const channelById = new Map((catalogue || []).map((channel) => [Number(channel.id), channel]));
      const states = financialRule.channels.map((channel) => {
        const found = channelById.get(channel.channelId);
        const state = catalogue ? (found ? channelState(found.status) : "missing") : "unknown";
        return { ...channel, state, stateObservedAt: Date.now() };
      });
      // 只写状态变了的渠道；状态没变的，观测时刻最多每 10 分钟刷新一次（读这一列的只有锚定判断，只看有没有）
      const storedChannels = new Map(rule.channels.map((channel) => [channel.channelId, channel]));
      const changedStates = states.filter((channel) => {
        const stored = storedChannels.get(channel.channelId);
        return channel.state !== stored?.state || !(Number(stored?.stateObservedAt) > Date.now() - UNCHANGED_REWRITE_MS);
      });
      let channelStatesUpdated;
      if (observe && !settle && changedStates.length) try {
        channelStatesUpdated = await withObservationSourceLock(rule, sourceCredential,
          () => repository.updateChannelStates(rule.id, changedStates), billingSource);
      } catch { channelStatesUpdated = null; }
      if (channelStatesUpdated === STALE_SCOPE) return STALE_SCOPE;
      for (const channel of states) {
        if (channel.state === "manual_disabled" || channel.state === "auto_disabled") issues.push({ code: "SALES_CHANNEL_DISABLED", scope: "channel", channelId: channel.channelId, detail: `渠道「${channel.name}」已停用`, observedAt: Date.now() });
        if (channel.state === "missing") issues.push({ code: "SALES_CHANNEL_MISSING", scope: "channel", channelId: channel.channelId, detail: issueText("SALES_CHANNEL_MISSING", { channel: channel.name }), observedAt: Date.now() });
      }
      // 本站 /api/status 同一轮各绑定、各分段共用一次（ownStatusFor）；读取失败时每个分段照常按本站账单不可用处理。
      const loadOwnStatus = () => ownStatusFor(ownerRegistry, own, { cache: !settle });
      const reuseOwnRevenue = !liveRevenue && observe && origin === "poll" && isLiveReconciliationPreset(window.preset);
      // 减压 PR：这一轮里哪些分段的渠道收入是沿用的（没人看、放慢）——有一段是，这整条绑定这一轮的结果就不进 resultCache
      // （downstreamResult.staleFromIdleSkip 在 foldSplitSegments/下面的对象展开里会丢，这里单独记一份）
      const staleFromIdleSkip = [];
      const keyParts = []; // 每段上游取到的每把 Key 的扣费（每把 Key 分开记账用，下面 upstreamKeys）
      // 结账须使用当天结束满等待期后的读取；重结须使用登记请求之后的读取。
      // 这个下限跨轮不变，预算用完后可以接着读，不会每一轮把已完成的窗口作废。
      const keyLogFreshAfterMs = Math.max(resettleRequestedAt || 0, settle ? window.endMs + RECONCILIATION_SETTLE_DELAY_MS : 0);
      const segmentResults = foldSplitSegments(await mapWithConcurrency(applicable, 6, async ({ segment, segmentWindow, upstreamWindow: upstreamOwnWindow }) => {
        // 收入和成本采用同一个自然日窗口。
        const upstreamWindow = upstreamOwnWindow || segmentWindow;
        const [upstreamResult, downstreamResult] = await Promise.all([
          // 上游读不到（只有固定成本会走到这里）：不取上游，问题已经在上面记了一次
          (upstreamProblem || uncertainDayCost) ? Promise.resolve({ error: upstreamProblem || true, skipped: true })
            // 结账照样可以记下上游的账单能力（Sub2API 用已结束那天的正消费核验，能力按上游账号记，不是按天写的东西）
            : upstreamWindowFor(upstream, metadata, token, upstreamWindow, { readOnly: !observe, cacheOnly: ownerRegistry.cacheOnly, statTimeoutMs, freshAfterMs: keyLogFreshAfterMs, rule, registry: ownerRegistry }).catch((error) => ({ error })),
          (ownAvailable && consumeLogIssue ? Promise.resolve({ error: codedError(consumeLogIssue.code, consumeLogIssue.detail), consumeLog: true })
            : ownAvailable
            ? ownRevenue(own, financialRule, segmentWindow, { loadStatus: loadOwnStatus, registry: ownerRegistry, reuse: reuseOwnRevenue, settle, viaBuckets: !force && !liveRevenue })
            : Promise.resolve({ error: codedError("OWN_BILLING_UNAVAILABLE", issueText("OWN_BILLING_UNAVAILABLE")) }))
            .catch((error) => ({ error })),
        ]);
        if (downstreamResult.staleFromIdleSkip) staleFromIdleSkip.push(true);
        if (!upstreamResult.error) keyParts.push({ standardUsd: upstreamResult.standardCostUsd ?? null, state: upstreamResult.state, amountUsd: upstreamResult.amountUsd });
        const segmentIssues = issues.filter((issue) => CALCULATION_BLOCKERS.has(issue.code));
        const sides = [upstreamResult, downstreamResult].filter((side) => !side.error);
        // 只有上游一侧的窗口或时区对不上时算上游侧问题；本站一侧对不上始终阻断。
        const downstreamSide = downstreamResult.error ? [] : [downstreamResult];
        const windowMismatch = (side) => !sameReconciliationWindow(side.window, side === upstreamResult ? upstreamWindow : segmentWindow, { timezone: false });
        if (sides.some(windowMismatch)) {
          const issue = { code: "BILLING_WINDOW_MISMATCH", scope: "segment", detail: issueText("BILLING_WINDOW_MISMATCH"), observedAt: Date.now() };
          segmentIssues.push(downstreamSide.some(windowMismatch) ? issue : upstreamSide(issue));
        }
        // 某一侧取数失败时由它自己的错误说明原因，不能再提示去核验时区或能力。
        if (sides.length === 2 && commonBillingTimezone(segmentWindow, sides.map((side) => ({ ...side, requestedWindow: side === upstreamResult ? upstreamWindow : segmentWindow }))).state !== "verified") {
          const issue = { code: "BILLING_TIMEZONE_UNVERIFIED", scope: "segment", detail: issueText("BILLING_TIMEZONE_UNVERIFIED"), observedAt: Date.now() };
          segmentIssues.push(commonBillingTimezone(segmentWindow, downstreamSide).state !== "verified" ? issue : upstreamSide(issue));
        }
        if (upstreamResult.error && !upstreamResult.skipped) {
          const billHealth = upstreamErrorHealth(upstreamResult.error, upstreamResource);
          // cause：读账单时上游报的原始码（限流、5xx 是 UPSTREAM_REQUEST_FAILED，连不上、超时是 NETWORK_UNREACHABLE），回看靠它分辨「这个上游这一刻整体读不到」
          segmentIssues.push(upstreamSide({ code: billHealth.code, scope: "segment", detail: billHealth.detail, observedAt: Date.now(),
            ...(upstreamResult.error?.code ? { cause: String(upstreamResult.error.code) } : {}),
            ...(billHealth.stationName != null ? { stationName: billHealth.stationName } : {}), ...(billHealth.missingScope ? { missingScope: billHealth.missingScope } : {}),
            ...(billHealth.variant ? { variant: billHealth.variant } : {}), ...(billHealth.diagnostic ? { diagnostic: billHealth.diagnostic } : {}) }));
          // Key 账单报错：可能换了 Key 或身份变了，下一轮全部重读（P1b 的异常之一）
          staleMetadata.add(rule.upstreamStationId);
        }
        if (upstreamResult.emptySecondWindow || upstreamResult.state === "pending" || downstreamResult.emptySecondWindow) {
          const issue = { code: "PENDING", scope: "segment", detail: issueText("PENDING"), observedAt: Date.now() };
          segmentIssues.push(downstreamResult.emptySecondWindow ? issue : upstreamSide(issue));
        }
        if (downstreamResult.error || (downstreamResult.state !== "complete" && downstreamResult.state !== "pending")) {
          // 自营站点的令牌作废、少了权限：要人换令牌，马上进需处理，不再当成读取类（OWN_BILLING_UNAVAILABLE）等 7 天（own-revenue-plan 第三节）
          const ownToken = isAccessTokenError(downstreamResult.error?.code) ? downstreamResult.error : null;
          // 关过收费记录的那一段：问题已经在上面记了一次（OFF / GAP），不再多说「读不到」
          if (!downstreamResult.consumeLog) segmentIssues.push(ownToken
            ? { code: ownToken.code, scope: "segment", side: "own", detail: issueText(ownToken.code), observedAt: Date.now(), ...(ownToken.scope ? { missingScope: ownToken.scope } : {}) }
            : { code: "OWN_BILLING_UNAVAILABLE", scope: "segment", detail: issueText("OWN_BILLING_UNAVAILABLE"), observedAt: Date.now() });
        }
        const upstreamUnavailable = upstreamResult.error || upstreamResult.emptySecondWindow || upstreamResult.state !== "complete";
        const downstreamUnavailable = downstreamResult.error || downstreamResult.emptySecondWindow || downstreamResult.state !== "complete";
        const upstreamUsd = upstreamUnavailable ? null : upstreamResult.amountUsd;
        if (!upstreamResult.error && upstreamResult.state !== "complete" && upstreamResult.state !== "pending" && !upstreamResult.emptySecondWindow) {
          segmentIssues.push(upstreamSide({ code: "UPSTREAM_CAPABILITY_UNVERIFIED", scope: "upstream", detail: issueText("UPSTREAM_CAPABILITY_UNVERIFIED"), observedAt: Date.now() }));
        }
        const downstreamUsd = downstreamUnavailable ? null : downstreamResult.amountUsd;
        if (!upstreamUnavailable && !downstreamUnavailable && upstreamUsd <= 0 && downstreamUsd > 0) {
          // 今天（实时）照读到的数算、不加提醒（上游账单晚到几分钟很常见；满 1 小时才提示「可能换了 Key」，见下面 CHANNEL_KEY_IDLE_TODAY）；
          // 过去的天、别的窗口照旧：这是「用量还没到」的读取类问题，不算毛利
          if (window.preset !== "today") segmentIssues.push(upstreamSide({ code: "UPSTREAM_EMPTY_WITH_SALES", scope: "segment", detail: issueText("UPSTREAM_EMPTY_WITH_SALES"), observedAt: Date.now() }));
          // 渠道有收入而 Key 用量为 0：多半是换了 Key，下一轮全部重读（P1b 的异常之一）
          staleMetadata.add(rule.upstreamStationId);
        }
        if (isCompletedBillingWindow(window) && !downstreamUnavailable && downstreamUsd > 0 && (upstreamUnavailable || upstreamUsd === 0)) {
          segmentIssues.push(upstreamSide({ code: "WAITING_FOR_BILL", scope: "upstream", detail: issueText("WAITING_FOR_BILL"), observedAt: Date.now() }));
        }
        const segmentHealth = healthWithIssues(segmentIssues);
        return {
          ...segment,
          window: segmentWindow,
          upstream: upstreamUnavailable ? {
            state: upstreamResult.emptySecondWindow ? "pending" : upstreamResult.state || "unavailable",
            quotaUnits: upstreamResult.quotaUnits ?? null, quotaPerUnit: upstreamResult.quotaPerUnit ?? null, amountUsd: null, knownAmountUsd: upstreamResult.knownAmountUsd ?? null,
            successfulCount: upstreamResult.knownAmountUsd != null ? 1 : 0, expectedCount: 1, observedAt: Date.now(),
            window: upstreamResult.window || upstreamWindow, requestedWindow: upstreamWindow, billingTimezone: upstreamResult.billingTimezone,
          } : {
            state: "complete", quotaUnits: upstreamResult.quotaUnits, quotaPerUnit: upstreamResult.quotaPerUnit,
            amountUsd: upstreamUsd, knownAmountUsd: upstreamUsd, successfulCount: 1, expectedCount: 1,
            observedAt: upstreamResult.observedAt ?? null, window: upstreamResult.window || upstreamWindow,
            requestedWindow: upstreamWindow, billingTimezone: upstreamResult.billingTimezone,
          },
          downstream: downstreamResult.error ? {
            state: "unavailable", quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null,
            successfulCount: 0, expectedCount: rule.channels.length,
            billingSource: RECONCILIATION_BILLING_SOURCE, calculationVersion: RECONCILIATION_CALCULATION_VERSION,
            observedAt: Date.now(), window: segmentWindow, requestedWindow: segmentWindow, billingTimezone: null,
            channels: rule.channels.map((channel) => ({ ...channel, billingState: "unavailable", quotaUnits: null, amountUsd: null, knownAmountUsd: null })),
          } : {
            dataThroughMs: downstreamResult.dataThroughMs ?? segmentWindow.endMs,
            quotaUnits: downstreamResult.quotaUnits,
            quotaPerUnit: downstreamResult.quotaPerUnit,
            amountUsd: downstreamUsd,
            knownAmountUsd: downstreamResult.knownAmountUsd,
            // 这段收入里减掉的管理员自用（own-revenue-plan 第一节），计算明细「其中管理员自用 $x，不算收入」用；没有时是 0
            adminUsageQuotaUnits: downstreamResult.adminUsageQuotaUnits ?? 0, adminUsageAmountUsd: downstreamResult.adminUsageAmountUsd ?? null,
            // 这段里几天扣了管理员自用、几天没扣（R1 以前固定的账没扣）：页面据此写「已扣除…（部分日子没扣）」；现读的一段都是扣了的
            adminUsageDays: downstreamResult.adminUsageDays ?? { deducted: 1, undeducted: 0 },
            state: downstreamResult.state,
            successfulCount: downstreamResult.successfulCount,
            expectedCount: downstreamResult.expectedCount,
            billingSource: downstreamResult.billingSource,
            calculationVersion: downstreamResult.calculationVersion,
            observedAt: downstreamResult.dataThroughMs ?? downstreamResult.observedAt ?? null, window: downstreamResult.window || segmentWindow, requestedWindow: segmentWindow, billingTimezone: downstreamResult.billingTimezone,
            channels: downstreamResult.channels,
          },
          calculation: calculationFromAmounts(costBasis === "fixed" ? 0 : upstreamUsd, downstreamUsd, segmentIssues),
          health: segmentHealth,
        };
      }), costBasis);
      for (const segment of segmentResults) issues.push(...segment.health.issues);
      const countedCost = costOwner.state !== "unknown" && costOwner.ownerId === rule.id;
      for (const segment of segmentResults) {
        segment.upstream.countedAmountUsd = countedCost ? (chargeKey ? segment.upstream.knownAmountUsd : 0) : null;
        segment.calculation = calculationFromAmounts(costBasis === "fixed" || !chargeKey ? 0 : segment.upstream.amountUsd, segment.downstream.amountUsd, segment.health.issues);
        segment.upstream.ownershipState = costOwner.state;
        segment.upstream.duplicateOfRuleId = costOwner.state === "duplicate" && costOwner.ownerId !== rule.id ? costOwner.ownerId : null;
      }
      const completeUpstream = segmentResults.every((segment) => segment.upstream.state === "complete");
      const completeDownstream = segmentResults.every((segment) => segment.downstream.state === "complete");
      const upstreamUsd = completeUpstream ? segmentResults.reduce((sum, segment) => sum + segment.upstream.amountUsd, 0) : null;
      const downstreamUsd = completeDownstream ? segmentResults.reduce((sum, segment) => sum + segment.downstream.amountUsd, 0) : null;
      const upstreamUnits = completeUpstream ? segmentResults.reduce((sum, segment) => sum + segment.upstream.quotaUnits, 0) : null;
      const downstreamUnits = completeDownstream ? segmentResults.reduce((sum, segment) => sum + segment.downstream.quotaUnits, 0) : null;
      const successfulUpstream = segmentResults.filter((segment) => segment.upstream.state === "complete");
      // 窗口整段在核算起点之前时没有分段：这条关联在该窗口的收入和成本都确定为 0。
      const knownUpstreamUsd = !segmentResults.length ? 0 : segmentResults.some((segment) => segment.upstream.knownAmountUsd != null)
        ? segmentResults.reduce((sum, segment) => sum + (segment.upstream.knownAmountUsd ?? 0), 0) : null;
      const allChannels = states.map((channel) => {
        const billingRows = segmentResults.map((segment) => segment.downstream.channels?.find((item) => item.channelId === channel.channelId)).filter(Boolean);
        const complete = billingRows.length === segmentResults.length && billingRows.every((item) => item.billingState === "complete" && item.amountUsd != null);
        const quotaUnits = billingRows.reduce((sum, item) => sum + (item.quotaUnits ?? 0), 0);
        const amountUsd = complete ? billingRows.reduce((sum, item) => sum + item.amountUsd, 0) : null;
        return {
          ...channel,
          billingState: complete ? "complete" : billingRows.some((item) => item.billingState === "complete") ? "partial" : "unavailable",
          quotaUnits: complete ? quotaUnits : null,
          amountUsd,
          knownAmountUsd: amountUsd ?? (billingRows.some((item) => item.amountUsd != null)
            ? billingRows.reduce((sum, item) => sum + (item.amountUsd ?? 0), 0) : null),
          share: completeDownstream && complete ? (downstreamUsd > 0 ? amountUsd / downstreamUsd : 0) : null,
        };
      });
      // 今天就提醒换 Key（CHANNEL_KEY_IDLE_TODAY，提示类，只亮感叹号：这一行照读到的数算、进今天的合计，不藏）。条件和结账时的 CHANNEL_KEY_NO_USAGE 一样，
      // 只看今天、用今天已经读到的收入和 Key 用量，不另读：没装读取服务、不是固定成本、今天渠道有收入、绑的 Key 今天上游成本是 0。
      // 上游账单可能晚到几分钟，所以要这个情况连着满 1 小时才提示（计时存库，重启不清零；跨天、换了 Key 重新计时）；Key 有了用量、收入没了、
      // 解绑再绑（规则换了），下一次实时读自己消失
      if (window.preset === "today" && !settle && !probe) {
        // 「最近 1 小时有收入」：记下今天的收入什么时候变多（每日利润页分组用），用的是这次本来就读到的数
        if (completeDownstream) noteTodayIncome((rt._saleSeen ||= new Map()), rule.id, dayKeyInTz(Date.now(), rule.timezone), downstreamUsd);
        const idleNow = costBasis !== "fixed" && completeDownstream && downstreamUsd > 0 && completeUpstream && upstreamUsd === 0 && !keyAgentConfigOf(own);
        const dayKey = dayKeyInTz(Date.now(), rule.timezone);
        // 计时存库（rule.keyIdle，重启不清零），内存里的 rt._keyIdleSince 是读库之后的第一手：同一轮几次读、库里的旧值（规则列表有短缓存）不能把刚清掉的又带回来。
        // 只在开始（含跨天、换了 Key 重新计时）和清除时写库，平时每轮只比较
        const tracker = (rt._keyIdleSince ||= new Map());
        const seen = tracker.has(rule.id) ? tracker.get(rule.id) : rule.keyIdle ? { day: rule.keyIdle.day, tokenId: rule.keyIdle.tokenId, at: rule.keyIdle.sinceMs } : null;
        const persist = (idle) => repository.markKeyIdle(rule.id, idle).catch(() => {}); // 写不进去不影响判断：内存里的计时照用，下一次开始/清除再写
        if (!idleNow) {
          if (seen) { tracker.set(rule.id, null); await persist(null); }
        } else {
          let current = seen;
          if (!current || current.day !== dayKey || Number(current.tokenId) !== Number(rule.tokenId)) {
            current = { day: dayKey, tokenId: Number(rule.tokenId), at: Date.now() };
            await persist({ sinceMs: current.at, day: current.day, tokenId: current.tokenId });
          }
          tracker.set(rule.id, current);
          if (Date.now() - current.at >= KEY_IDLE_TODAY_MS) {
            issues.push({ code: "CHANNEL_KEY_IDLE_TODAY", scope: "rule", channelId: rule.channels?.[0]?.channelId ?? null, detail: issueText("CHANNEL_KEY_IDLE_TODAY"), observedAt: Date.now() });
          }
        }
      }
      const resultHealth = healthWithIssues(issues);
      // 按 Key 整体取数的关联在核算起点之前没有成本和收入：裁切后的取数窗口如实覆盖了整个请求窗口。
      const sideWindow = (side) => {
        if (segmentResults.length !== 1) return window;
        const [segment] = segmentResults;
        return isScopedBillingPolicy(rule.billingPolicy) && sameReconciliationWindow(segment[side].window, segment[side].requestedWindow ?? segment.window, { timezone: false }) ? window : segment[side].window;
      };
      const result = {
        rule: { ...rule, tokenName: evidenceToken?.name ?? rule.tokenName, fixedGroup: currentSegment.group }, window,
        ownSource, scope: { ...reconciliationBillingSchedule(rule), recalculated: scopeRecalculatedInWindow(rule, window),
          accountedFromMs: clipped && clipped.startMs > window.startMs ? clipped.startMs : null,
          // 解除当天只算到解除那一刻（New API）；C④ 在计算明细写「统计到」
          accountedToMs: clipped && clipped.endMs < window.endMs ? clipped.endMs : null,
          // 上游一侧比本站一侧长（Sub2API 当天换绑）：明细写「这个上游只能按整天读账单，上游成本是这把 Key 全天的」
          upstreamWholeDay: !!clipped && !!costWindow && (clipped.startMs !== costWindow.startMs || clipped.endMs !== costWindow.endMs), notEffective: !applicable.length && isScopedBillingPolicy(rule.billingPolicy) },
        amountBasis: { id: "channel-billing-usd-v3", currency: "USD", billingSource: RECONCILIATION_BILLING_SOURCE,
          calculationVersion: RECONCILIATION_CALCULATION_VERSION, conversion: platform === "sub2api" ? "provider_cost_usd" : "quota_per_unit" },
        // 固定采购的成本不取自上游账单，只要本站一侧证明了时区和日界线。
        billingTimezone: commonBillingTimezone(window, segmentResults.flatMap((segment) => costBasis === "fixed" ? [segment.downstream] : [segment.upstream, segment.downstream])),
        requestedWindow: window,
        lastSuccessfulWindow: null,
        currentSegment,
        segments: segmentResults,
        transitionSegments: segments,
        ...(consumeLogSetting ? { consumeLogSetting } : {}),
        upstream: {
          state: completeUpstream ? "complete" : knownUpstreamUsd != null ? "partial" : segmentResults.some((segment) => segment.upstream.state === "pending") ? "pending" : "unavailable",
          duplicateOfRuleId: costOwner.state === "duplicate" && costOwner.ownerId !== rule.id ? costOwner.ownerId : null,
          ownershipState: costOwner.state,
          unverifiedOwnerRuleIds: costOwner.state === "unknown" ? costOwner.ruleIds : [],
          quotaUnits: upstreamUnits,
          quotaPerUnit: segmentResults[0]?.upstream?.quotaPerUnit ?? null,
          amountUsd: upstreamUsd,
          knownAmountUsd: knownUpstreamUsd,
          countedAmountUsd: countedCost ? (chargeKey ? knownUpstreamUsd : 0) : null,
          successfulCount: successfulUpstream.length,
          expectedCount: segmentResults.length,
          observedAt: Date.now(), window: sideWindow("upstream"),
          billingTimezone: commonBillingTimezone(window, segmentResults.map((segment) => segment.upstream)),
          status: evidenceToken?.status ?? null, group: currentSegment.group, ratio: currentRatio,
        },
        downstream: {
          state: completeDownstream ? "complete" : segmentResults.some((segment) => segment.downstream.knownAmountUsd != null) ? "partial" : segmentResults.some((segment) => segment.downstream.state === "pending") ? "pending" : "unavailable",
          quotaUnits: downstreamUnits,
          quotaPerUnit: segmentResults[0]?.downstream?.quotaPerUnit ?? null,
          amountUsd: downstreamUsd,
          knownAmountUsd: completeDownstream ? downstreamUsd : segmentResults.reduce((sum, segment) => sum + (segment.downstream.knownAmountUsd ?? 0), 0) || (segmentResults.some((segment) => segment.downstream.knownAmountUsd != null) ? 0 : null),
          successfulCount: segmentResults.reduce((sum, segment) => sum + segment.downstream.successfulCount, 0),
          expectedCount: segmentResults.reduce((sum, segment) => sum + segment.downstream.expectedCount, 0),
          // 各段减掉的管理员自用合起来（own-revenue-plan 第一节）：计算明细「其中管理员自用」；有一段换算读不到时整个读不到
          adminUsageQuotaUnits: segmentResults.reduce((sum, segment) => sum + (segment.downstream.adminUsageQuotaUnits ?? 0), 0),
          adminUsageAmountUsd: segmentResults.some((segment) => segment.downstream.adminUsageAmountUsd == null) ? null : segmentResults.reduce((sum, segment) => sum + segment.downstream.adminUsageAmountUsd, 0),
          adminUsageDays: segmentResults.reduce((sum, segment) => ({ deducted: sum.deducted + (segment.downstream.adminUsageDays?.deducted ?? 1), undeducted: sum.undeducted + (segment.downstream.adminUsageDays?.undeducted ?? 0) }), { deducted: 0, undeducted: 0 }),
          billingSource: RECONCILIATION_BILLING_SOURCE,
          calculationVersion: RECONCILIATION_CALCULATION_VERSION,
          dataThroughMs: segmentResults.at(-1)?.downstream.dataThroughMs ?? window.endMs,
          observedAt: Date.now(), window: sideWindow("downstream"),
          billingTimezone: commonBillingTimezone(window, segmentResults.map((segment) => segment.downstream)),
          channels: allChannels,
        },
        calculation: calculationFromAmounts(costBasis === "fixed" || !chargeKey ? 0 : upstreamUsd, downstreamUsd, issues),
        costBasis,
        accounting: {
          policy: ACCOUNTING_POLICY, basis: accountingBasis(rule, window), ruleId: rule.id, scopeVersion: rule.scopeVersion,
          keyVerification: rule.keyVerification ?? null,
          includedInProfit, purchaseStationId: rule.upstreamStationId,
          ...(purchase && costBasis === "usage" ? { purchase } : {}),
          ...(correctedPurchaseRevision == null ? {} : { correctedPurchaseRevision }),
          binding: reconciliationRuleEvidence(rule, evidenceMetadata ? {
            provider: platform, baseUrl: onboardingBaseUrl(upstream.baseUrl), accountId: String(evidenceMetadata.accountId ?? evidenceMetadata.userId),
          } : null),
          window: { startMs: window.startMs, endMs: window.endMs, timezone: window.timezone },
          income: { source: "own_channel_billing", stationId: rule.ownStationId,
            ...(clipped && hasRotation(rule) ? { window: { startMs: clipped.startMs, endMs: clipped.endMs } } : {}),
            channelIds: financialRule.channels.map((channel) => channel.channelId), amountUsd: downstreamUsd,
            channels: allChannels.map((channel) => ({ channelId: channel.channelId, amountUsd: channel.amountUsd, quotaUnits: channel.quotaUnits })),
            grossAmountUsd: downstreamUsd == null ? null : downstreamUsd + segmentResults.reduce((sum, item) => sum + (item.downstream.adminUsageAmountUsd ?? 0), 0),
            adminUsageAmountUsd: segmentResults.reduce((sum, item) => sum + (item.downstream.adminUsageAmountUsd ?? 0), 0),
            observedAt: segmentResults.length ? Math.min(...segmentResults.map((item) => item.downstream.observedAt ?? 0)) || null : null, complete: completeDownstream },
          cost: { source: costBasis === "fixed" ? "fixed_cost_separate" : platform === "sub2api" ? "sub2api_key_billing" : "newapi_key_billing",
            stationId: rule.upstreamStationId, canonicalKey: rule.canonicalKey, tokenId: rule.tokenId,
            ...(dayCostOwners.length ? { dayCostOwners } : {}),
            ...(costWindow && hasRotation(rule) ? { window: { startMs: costWindow.startMs, endMs: costWindow.endMs } } : {}),
            lookup: platform === "sub2api" ? "api_key_id_stats" : needsKeyIdBilling(rule, evidenceToken, rule.canonicalKey) ? "token_id_logs" : "token_name_stat",
            quotaUnits: platform === "newapi" ? upstreamUnits : null, quotaPerUnit: evidenceMetadata?.quotaPerUnit ?? null,
            amountUsd: costBasis === "fixed" ? 0 : upstreamUsd, chargedAmountUsd: costBasis === "fixed" || !chargeKey ? 0 : upstreamUsd, costRuleId: !chargeKey && dayCostOwners.length ? dayCostOwners[0].ruleId : scope?.costRuleId ?? rule.id, observedAt: segmentResults.length ? Math.min(...segmentResults.map((item) => item.upstream.observedAt ?? 0)) || null : null, complete: completeUpstream },
        },
        health: resultHealth, generatedAt: new Date().toISOString(),
      };
      // 减压 PR：这一轮有分段的渠道收入是沿用的（没人看、放慢）——记在 result 上（不可枚举，不进序列化、不进快照、不进账本），
      // 调用方据此不把这份结果放进 resultCache；页面来看时才会照旧现读，不会拿到沿用的数（总指挥 10-26 定）
      if (staleFromIdleSkip.length) Object.defineProperty(result, "staleFromIdleSkip", { value: true, enumerable: false, configurable: true });
      // 这个窗口里每把 Key 的扣费、倍率、原价用量（不可枚举：不进序列化、不进快照；结账写进 reconciliation_ledger_keys，今天的页面现读用）
      Object.defineProperty(result, "upstreamKeys", { value: completeUpstream ? upstreamKeysOf({ rule, keyParts, platform, costBasis, currentRatio, ownTokenName: evidenceToken?.name ?? rule.tokenName, totalUsd: upstreamUsd }).map((key) => chargeKey ? key : { ...key, costUsd: 0, ...(dayCostOwners.length ? { rawUsd: 0 } : {}) }) : [], enumerable: false, configurable: true });
      // 兜底（手动选 Key 的站点，没装读取服务）：这天有收入，可选的 Key 这一天一点用量都没有——多半是在 New API 里换了 Key、控制台还没改。
      // 这天先不固定，记成要人处理的 CHANNEL_KEY_NO_USAGE（按钮「选 Key」打开那一行的下拉框）；用户改了 Key，被挡住的几天按新 Key 重新算（changeRuleKeyManual）。
      // 只在结账（要固定的整天）时判；今天、固定成本的上游、收入是 0 的天不判
      if (settle && billDayOf(window) && !probe && costBasis !== "fixed" && completeDownstream && downstreamUsd > 0 && completeUpstream && upstreamUsd === 0 && !keyAgentConfigOf(own)) {
        return unavailable(health("CHANNEL_KEY_NO_USAGE", issueText("CHANNEL_KEY_NO_USAGE"), { channelId: rule.channels?.[0]?.channelId ?? null }), { metadata, token }, false);
      }
      const scopeFingerprint = reconciliationScopeFingerprint(rule, segments);
      if (!await hasCurrentScope(rule.id, scopeFingerprint, generation, !!rule.archivedAt)) return STALE_SCOPE;
      if (currentSourceCredential(rule) !== sourceCredential) return STALE_SCOPE;
      const billingFingerprint = sourceScopeFingerprint(scopeFingerprint, sourceCredential);
      if (result.calculation.profitUsd != null) {
        result.lastSuccessfulAt = result.generatedAt;
        result.lastSuccessfulWindow = window;
      }
      let previous;
      try { previous = await previousSuccess(rule, window, billingFingerprint); } catch {}
      if (previous) {
        result.lastConfirmed = snapshotReference(previous);
      }
      if (!observe) return result;
      return (await persistResult(rule, result, origin, evidenceMetadata, evidenceToken, {
        scopeFingerprint, billingFingerprint, sourceCredential, generation, billingSource, financialSnapshot, resettle, resettleRequestedAt, confirmShrink, confirmedAfter, settle, trigger,
      })) ? (settle ? withResettleBlocker(await bookedResult(rule, result, ownerRegistry.accountingRules.values()), result) : result) : STALE_SCOPE;
    };
    // 口径在查询期间变化时，在共享的 in-flight 任务内重跑，加入等待的调用方也只会拿到最新口径的结果。
    // 编辑会注销本任务的 in-flight 登记：期间已有调用方按新口径另起任务时直接等它，不再重复取数和写快照；
    // 否则重新登记，让重跑期间到达的调用方加入本任务。
    let task;
    const run = async () => {
      let rule = firstRule;
      for (let attempt = 1; ; attempt += 1) {
        const generation = ruleGenerations.get(ruleId) || 0;
        const request = { sourceCredential: currentSourceCredential(rule) };
        const billingSource = ownerRegistry.billingSource;
        const value = await inspectScope(rule, generation, billingSource, request).catch((error) => {
          if (billingSourceState().version !== billingSource.version) return STALE_SCOPE;
          throw error;
        });
        if (value?.probe) return value;
        if (value !== STALE_SCOPE && (ruleGenerations.get(ruleId) || 0) === generation
          && currentSourceCredential(rule) === request.sourceCredential && billingSourceState().version === billingSource.version) {
          // 这份结果里有渠道收入是沿用的（没人看、放慢）：不进 resultCache，免得页面来看时（evaluate 模式不管 cached.observed，
          // TTL 内照样信任缓存）拿到沿用的数——留着旧的那份（更早、但是现读的）等它自然过期，或者等下一次现读覆盖（总指挥 10-26 定）
          if (value.health.code !== "PENDING" && !value.staleFromIdleSkip) {
            cacheResult(cacheKey, value, request.sourceCredential, billingSource.ownerVersion, observe, liveRevenue || force);
            // 每日利润页只读缓存用：「今天」整天窗口最近一次真读到的结果（读失败也算，页面据此亮「读不到」，不是「还在读取」）
            if (window.preset === "today") {
              const stored = latestToday.get(ruleId);
              if (!stored || String(stored.value.generatedAt) <= String(value.generatedAt)) latestToday.set(ruleId, { at: Date.now(), value, sourceCredential: request.sourceCredential });
            }
          }
          return value;
        }
        if (billingSourceState().version !== billingSource.version) return STALE_SCOPE;
        const newer = inflight.get(inflightKey);
        if (newer && newer !== task) return newer;
        // 口径被连续改动时不再重跑：只让这条规则本轮待获取，不能让整个多规则查询失败。
        if (attempt >= MAX_SCOPE_ATTEMPTS) return pendingResult(rule, window, issueText("PENDING"));
        inflight.set(inflightKey, task);
        rule = await repository.getRule(ruleId, { includeArchived: settle || mode === "evaluate" });
        if (!rule || (rule.archivedAt && !archivedSettleable(rule))) throw ruleNotFound();
      }
    };
    task = run();
    inflight.set(inflightKey, task);
    try { return await task; } finally {
      if (inflight.get(inflightKey) === task) inflight.delete(inflightKey);
    }
  }

  async function persistUnavailable(rule, window, resultHealth, origin, evidence = {}, generation = 0, sourceCredential = currentSourceCredential(rule), billingSource = null, { save = true } = {}) {
    const persistedSegments = await repository.listSegments(rule.id).catch(() => []);
    const currentSegment = persistedSegments[persistedSegments.length - 1] || null;
    const scopeFingerprint = reconciliationScopeFingerprint(rule, persistedSegments);
    const currentRule = await repository.getRule(rule.id, { includeArchived: !!rule.archivedAt }).catch(() => null);
    if (!currentRule || reconciliationScopeFingerprint(currentRule, persistedSegments) !== scopeFingerprint || (ruleGenerations.get(rule.id) || 0) !== generation) return STALE_SCOPE;
    if (currentSourceCredential(rule) !== sourceCredential) return STALE_SCOPE;
    const billingFingerprint = sourceScopeFingerprint(scopeFingerprint, sourceCredential);
      const unavailable = {
      rule,
      window,
      requestedWindow: window,
      lastSuccessfulWindow: null,
      currentSegment,
      transitionSegments: persistedSegments,
      upstream: evidence.upstream ? {
        state: evidence.upstream.state || "complete",
        quotaUnits: evidence.upstream.quotaUnits,
        quotaPerUnit: evidence.upstream.quotaPerUnit,
        amountUsd: evidence.upstream.amountUsd ?? null,
        knownAmountUsd: evidence.upstream.knownAmountUsd ?? evidence.upstream.amountUsd ?? null,
        countedAmountUsd: null,
        ownershipState: "unknown",
        successfulCount: evidence.upstream.knownAmountUsd != null || evidence.upstream.amountUsd != null ? 1 : 0,
        expectedCount: 1, window: evidence.upstream.window || window, billingTimezone: evidence.upstream.billingTimezone,
        observedAt: evidence.upstream.latestLogAtMs || Date.now(),
        status: evidence.token?.status ?? null,
        group: evidence.token?.group ?? null,
        ratio: evidence.metadata?.groups?.[evidence.token?.group]?.ratio ?? null,
      } : { state: "unavailable", quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null, successfulCount: 0, expectedCount: 1, observedAt: Date.now(), window },
      downstream: evidence.downstream ? {
        state: evidence.downstream.state || "unavailable",
        quotaUnits: evidence.downstream.quotaUnits,
        quotaPerUnit: evidence.downstream.quotaPerUnit,
        amountUsd: evidence.downstream.amountUsd,
        knownAmountUsd: evidence.downstream.knownAmountUsd ?? null,
        successfulCount: evidence.downstream.successfulCount ?? 0,
        expectedCount: evidence.downstream.expectedCount ?? rule.channels.length,
        billingSource: evidence.downstream.billingSource || RECONCILIATION_BILLING_SOURCE,
        calculationVersion: evidence.downstream.calculationVersion || RECONCILIATION_CALCULATION_VERSION,
        observedAt: Date.now(), window: evidence.downstream.window || window, billingTimezone: evidence.downstream.billingTimezone,
        channels: evidence.downstream.channels || [],
      } : { state: "unavailable", quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null, successfulCount: 0, expectedCount: rule.channels.length, observedAt: Date.now(), window, channels: rule.channels.map((channel) => ({ ...channel, billingState: "unavailable", quotaUnits: null, amountUsd: null, knownAmountUsd: null })) },
      calculation: { differenceUsd: null, profitUsd: null, riskDifferenceUsd: null, marginRate: null },
      health: resultHealth,
      generatedAt: new Date().toISOString(),
    };
    unavailable.segments = (evidence.downstream?.segments || []).map((segment) => ({
      ...segment,
      upstream: {
        state: resultHealth.code === "PENDING" ? "pending" : "unavailable",
        quotaUnits: null, quotaPerUnit: null, amountUsd: null, knownAmountUsd: null,
        successfulCount: 0, expectedCount: 1, observedAt: Date.now(), window: segment.window,
      },
      downstream: segment.downstream,
      calculation: { differenceUsd: null, profitUsd: null, riskDifferenceUsd: null, marginRate: null },
      health: resultHealth,
    }));
    let previous;
    try { previous = await previousSuccess(rule, window, billingFingerprint); } catch {}
    if (previous) {
      unavailable.lastConfirmed = snapshotReference(previous);
    }
    if (!save) {
      // 不写库的路上（身份读不到、冷启动时整站令牌作废）也要推：令牌坏了的推送只靠这一处，只推、不清记录（审核 #107 中-1：
      // 用户先升级 New API 再部署，一启动身份缓存就是冷的，要是这里不推，永远不推）
      if (ownStation()?.id === rule.ownStationId && isAccessTokenError(resultHealth.code) && !isSettleableWindow(window, Date.now())) {
        try { await notifyReconciliationHealth(rt, repository, rule, unavailable); } catch (err) { console.error("渠道对账通知失败:", err?.message || String(err)); }
      }
      return unavailable;
    }
    return (await persistResult(rule, unavailable, origin, evidence.metadata, evidence.token, { scopeFingerprint, billingFingerprint, sourceCredential, generation, billingSource })) ? unavailable : STALE_SCOPE;
  }

  // 固定成本跟着每天一起固定（G）：每个上游、每个已结束的自然日写一行（reconciliation_fixed_cost_days），是「完整的」——页面里这天没有这一行才算还没固定：
  //   fixed 记那天摊到的人民币金额和汇率，usage（按用量）、excluded（不算进利润）记 0 并标明计法。写了就不再改（主键 + INSERT IGNORE）；
  //   有没有绑定都写；彻底删除上游也不删已写的行。页面读的地方只有 lib/profit-page.js 的 fixedCostOfRange 一个函数：已固定的日子只认这张表，
  //   今天和还没固定的日子按现在的购买记录算。
  // 每个业务日只做一次（内存里记着补到哪天）；每个上游从它已写的最后一天往后接着补（没写过的从最早有账本的那天补，不设天数上限）。
  // 补以前的日子：那天有账本行，计法和汇率取账本里结账那天记的（页面上线前读的就是它，数不跳；一个上游一天只记一次，任一绑定那天是按用量的就记 usage，#126 M3）；
  // 没有账本行的，用补数那一刻上游现在的计法和汇率，写了就不再变。
  // 同账号合并只转移规则归属，不重结旧账。比较采购来源时沿合并关系找到保留站。
  function fixedCostSourceOf(fact) {
    let id = fact.purchaseStationId ?? fact.billedStationId;
    while (id != null) {
      const retained = rt.store.getWithMerged?.(id)?.mergedInto;
      if (retained == null) break;
      id = retained;
    }
    return id;
  }

  let fixedCostFilledThrough = null;
  async function settleFixedCostDays(now) {
    const tz = businessTimeZone();
    const lastDay = shiftDayLabel(dayKeyInTz(now, tz), -1);
    const own = usageUpstreams()?.own;
    const stations = own ? rt.store.list({ includeUnmonitored: true }).filter((station) => !station.archivedAt && station.id !== own.id && !station.isOwn) : [];
    const signature = JSON.stringify([`${tz}:${lastDay}`, stations.map((station) => [
      station.id, station.monitorEnabled, station.updatedAt, station.type, station.includeInProfit, station.cnyPerUsd, purchasesOf(station),
    ])]);
    if (fixedCostFilledThrough === signature) return;
    if (!stations.length) { fixedCostFilledThrough = signature; return; }
    let deferred = false; // 昨天的账还没结的上游这一轮先不写昨天，下一轮再写（零点写昨天时账还没结，不能一律走「没有账本行」）
    let earliest = null; // 没写过的上游才要：账本最早的一天（用到才读，每天最多一次）
    const allRules = await repository.listRules({ includeArchived: true });
    const stationIds = new Set(stations.map((station) => station.id));
    const pending = await repository.listPendingResettlementDays(allRules.filter((rule) => stationIds.has(rule.upstreamStationId)).map((rule) => rule.id), lastDay);
    for (const station of stations) {
      const last = await repository.latestFixedCostDay(station.id);
      let from;
      if (last) from = shiftDayLabel(last, 1);
      else {
        earliest ??= (await repository.earliestLedgerDate()) || lastDay;
        from = earliest;
      }
      // 第一次写：从最早有账本的那天写起；这个上游建立以前的日子记 excluded、0 元（那时它还不存在，不能按现在的购买记录摊）
      const createdDay = !last && Number.isFinite(Date.parse(station.createdAt)) ? dayKeyInTz(Date.parse(station.createdAt), tz) : null;
      if (from > lastDay) continue;
      const mineRules = allRules.filter((rule) => rule.upstreamStationId === station.id);
      const mine = new Set(mineRules.map((rule) => rule.id));
      const facts = mine.size ? await repository.listLedgerDayFacts([...mine], from, lastDay) : [];
      const pendingDays = new Set(pending.filter((state) => mine.has(state.ruleId)).map((state) => state.billDate));
      const dayFact = new Map();
      for (const fact of facts) {
        const sourceId = fixedCostSourceOf(fact);
        if (sourceId != null && sourceId !== station.id) continue;
        const prior = dayFact.get(fact.billDate);
        if (!prior || (fact.costBasis && fact.costBasis !== "fixed") || (!prior.costBasis && fact.costBasis)) dayFact.set(fact.billDate, fact);
      }
      // 没有账本行的日子沿用这个上游在这天以前离它最近的那条账本行的计法；这天以前一条都没有的才用现在的计法（和上线前页面显示的一样）
      let carry = null;
      if (last) { const [row] = await repository.listFixedCostDays([station.id], last, last); carry = row && ["fixed", "usage"].includes(row.basis) ? row.basis : null; }
      const nowBasis = costBasisOf(station), rate = rateSnapshotOf(station), purchases = purchasesOf(station), rows = [];
      const hasLiveRule = mineRules.some((rule) => rule.enabled && !rule.archivedAt);
      // 那一天这个上游有没有在跑的绑定：那一天落在某条绑定的 [核算起点, 归档时刻) 里（没归档的要还开着）
      const liveOn = (day) => {
        const dayStart = dayStartInTz(day, tz), dayEnd = shiftedDayStartInTz(dayStart, 1, tz);
        return mineRules.some((rule) => {
          const start = reconciliationAccountingStart(rule) ?? Date.parse(rule.createdAt);
          const end = rule.rotationEndMs ?? rule.archivedAtMs ?? (rule.enabled ? Infinity : null);
          return Number.isFinite(start) && start < dayEnd && end != null && end > dayStart;
        });
      };
      for (let day = from; day <= lastDay; day = shiftDayLabel(day, 1)) {
        if (station.monitorEnabled === false) { rows.push({ stationId: station.id, billDate: day, basis: "excluded", costCny: 0, costRate: null, note: null }); continue; }
        if (pendingDays.has(day)) { deferred = true; break; }
        const fact = dayFact.get(day);
        // 不算进利润的日子记 excluded、0 元。
        const included = fact?.includedInProfit ?? profitInclusionOn(station, day, tz, dayKeyInTz(now, tz));
        if (included === false) { rows.push({ stationId: station.id, billDate: day, basis: "excluded", costCny: 0, costRate: null, note: null }); continue; }
        if (createdDay && day < createdDay && !fact) { rows.push({ stationId: station.id, billDate: day, basis: "excluded", costCny: 0, costRate: null, note: null }); continue; }
        if (fact?.costBasis) carry = fact.costBasis === "fixed" ? "fixed" : "usage";
        // 昨天：有账本行按账本；没有账本行但还有在跑的绑定（账多半还没结）这一轮先不写，往后的日子也先不写；没有绑定的按现在的设置
        if (day === lastDay && !fact?.costBasis && hasLiveRule) { deferred = true; break; }
        // 昨天以前、又没有账本行的日子：还有在跑的绑定（账只是卡着没结）按现在的设置；没有绑定了才沿用此前最近一条账本行的计法；昨天（没有绑定的）按现在的设置
        const basis = fact?.costBasis ? carry : (day === lastDay || liveOn(day) ? nowBasis : (carry ?? nowBasis));
        if (basis !== "fixed") { rows.push({ stationId: station.id, billDate: day, basis, costCny: 0, costRate: null, note: null }); continue; }
        const startMs = dayStartInTz(day, tz);
        const amortized = amortizeFixedCost(purchases, { startMs, endMs: shiftedDayStartInTz(startMs, 1, tz), tz });
        const dayRate = fact?.costRate > 0 ? fact.costRate : (isConfiguredRate(rate) ? rate.cnyPerUsd : null);
        rows.push({ stationId: station.id, billDate: day, basis: "fixed", costCny: amortized.exact, costRate: dayRate, note: amortized.note });
      }
      if (rows.length) await repository.recordFixedCostDays(rows);
    }
    if (!deferred) fixedCostFilledThrough = signature;
  }

  // 一条绑定一天的应付成本（V1-b）：桶（整站日志，只读、不发请求）、这一天各段的上游分组倍率、价目表（每小时一次的缓存）、
  // 上游的额度换算；算不出的情况给原因码（lib/expected-cost-day.js）。顺手把桶里的「管理员自用」和 R1 扣的数比一比打一行 debug（V1 只对账，不替换 R1）。
  // 出任何错都不挡结账：那一天应付成本写「—」加 MODEL_PRICE_UNREADABLE / EXPECTED_COST_LAGGING 这类原因
  // 应付成本只使用本次核心核算的渠道集合、分组和倍率，不重读旧操作分段。
  async function expectedCostForSettlement(rule, result, token) {
    const window = result.window;
    // 「算应付成本」关着：不读桶、不读价目表，直接记原因（关着那几天固定的，以后打开也不补算，用语规范 §8.3）
    if (rt.store?.settings?.expectedCost === false) return { usd: null, reason: "EXPECTED_COST_DISABLED", tokens: null, detail: { usd: null, reason: "EXPECTED_COST_DISABLED", tokens: null, byModel: [], missingPriceModels: [], segments: [], byChannel: [], pricingReadAt: null, quotaPerUnit: null } };
    const upstream = upstreamStation(rule.upstreamStationId), own = upstreamStation(rule.ownStationId);
    const store = ownLogStore || rt._ownLogStore;
    const scope = rule.accountingScope;
    if (scope && scope.costRuleId !== rule.id) return { usd: 0, reason: null, tokens: 0,
      detail: { usd: 0, reason: null, tokens: 0, byModel: [], byChannel: [], costRuleId: scope.costRuleId } };
    const channelIds = scope ? scope.costChannels.filter((channel) => channel.archivedAtMs == null
      || dayKeyInTz(channel.archivedAtMs, rule.timezone) >= billDayOf(window)).map((channel) => channel.channelId)
      : rule.channels.map((channel) => channel.channelId);
    const keyShared = rule.costCoverage !== "complete"; // 这把 Key 别处也在用（或者没答）：上游扣的钱分不出来
    const groupAuto = !!token && (token.group === "auto" || !!token.crossGroupRetry);
    const segments = (result.segments || []).map((segment) => ({ startMs: segment.window?.startMs ?? window.startMs, endMs: segment.window?.endMs ?? window.endMs,
      ratio: segment.upstream?.ratio ?? segment.ratio ?? null, group: segment.upstream?.group ?? segment.group ?? result.upstream?.group ?? null }));
    const quotaPerUnit = result.upstream?.quotaPerUnit ?? null;
    let buckets = [], coveredFromMs = null, coveredToMs = null, disabledFromMs = null, disabledToMs = null, pricing = null, pricingError = null;
    try {
      const [cursor, rows] = await Promise.all([store?.getCursor(own?.id) ?? null, store?.listBuckets(own?.id, window.startMs, window.endMs) ?? []]);
      coveredFromMs = cursor?.coveredFromMs ?? null; coveredToMs = cursor?.coveredToMs ?? null;
      disabledFromMs = cursor?.disabledFromMs ?? null; disabledToMs = cursor?.disabledToMs ?? null; buckets = rows;
    } catch (error) { console.debug("应付成本：读小时桶失败", rule.id, error?.code || error?.message); }
    if (upstream?.type === "newapi" && !upstream.isOwn) {
      try { pricing = await upstreamPricing.pricingFor(upstream); } catch (error) { pricingError = error; }
    }
    const expected = expectedCostForDay({ window, buckets, channelIds, segments: segments.length ? segments : [{ startMs: window.startMs, endMs: window.endMs, ratio: result.upstream?.ratio ?? null, group: result.upstream?.group ?? null }],
      pricing, pricingError, quotaPerUnit, flags: { off: rt.store?.settings?.expectedCost === false, platform: upstream?.type ?? null, keyShared, groupAuto, coveredFromMs, coveredToMs, disabledFromMs, disabledToMs } });
    // 对账：桶里这些渠道这一天的管理员自用额度（R1 的规矩）和 R1 实际扣的比一比（只打日志，不改数；跑一两周一致了再让 R1 用桶）
    if (own && hasCurrentAdminClassification(own, window.startMs) && coveredToMs != null && coveredToMs >= window.endMs && result.downstream?.adminUsageQuotaUnits != null
      && channelIds.every((id) => result.downstream.channels?.some((channel) => channel.channelId === id))) {
      const wanted = new Set(channelIds.map(Number));
      const bucketAdmin = buckets.filter((bucket) => wanted.has(Number(bucket.channelId)) && bucket.slotMs >= window.startMs && bucket.slotMs < window.endMs)
        .reduce((sum, bucket) => sum + Number(bucket.adminQuota || 0) + Number(bucket.testQuota || 0), 0);
      if (bucketAdmin !== Number(result.downstream.adminUsageQuotaUnits)) console.debug(`应付成本对账：绑定 ${rule.id} ${billDayOf(window)} 桶里管理员自用 ${bucketAdmin} 额度，R1 扣了 ${result.downstream.adminUsageQuotaUnits}`);
    }
    return { usd: expected.usd, reason: expected.reason, tokens: expected.tokens,
      detail: { usd: expected.usd, reason: expected.reason, tokens: expected.tokens, modelBaseCostVersion: 2, ...(expected.keyChange ? { keyChange: expected.keyChange } : {}), byModel: expected.byModel, missingPriceModels: expected.missingPriceModels, segments: expected.segments, byChannel: expected.byChannel,
        pricingReadAt: pricing?.readAt ?? null, quotaPerUnit } };
  }

  // 应付成本补算（V1-b，总指挥 10-26 定）：固定那天时整站记录还没读到（EXPECTED_COST_LAGGING），读完以后补一次——只填空着的，不覆盖、不写新版；
  // 倍率用账本里记的分段，价目表用补的时候读到的，明细写 backfilledAt（计算明细写「X 月 X 日补算的」）。跟在每轮整站读后面，每个自营站点每轮最多补 20 天
  const BACKFILL_PER_ROUND = 20;
  async function backfillExpectedCost(own, { now = Date.now() } = {}) {
    const store = ownLogStore || rt._ownLogStore;
    const cursor = await store?.getCursor(own.id);
    if (!cursor) return 0;
    // 解除以后才固定的那天（低-1，审核 R2 #125）：listRules 默认不带已解除的绑定，补不到；带上 includeArchived 才找得到
    const rules = currentAccountingRules(await repository.listRules({ includeArchived: true })).filter((rule) => rule.ownStationId === own.id);
    const since = dayKeyInTz(now - INGEST.KEEP_DAYS * DAY_MS, businessTimeZone());
    const lagging = await repository.listLedgerDaysByReason(rules.map((rule) => rule.id), since, "EXPECTED_COST_LAGGING");
    let filled = 0;
    for (const { ruleId, billDate } of lagging) {
      if (filled >= BACKFILL_PER_ROUND) break;
      const rule = rules.find((item) => item.id === ruleId);
      if (!rule) continue;
      const startMs = dayStartInTz(billDate, rule.timezone), endMs = shiftedDayStartInTz(startMs, 1, rule.timezone);
      if (cursor.coveredToMs < endMs) continue; // 这天还没读完
      const window = { preset: "custom", startMs, endMs, timezone: rule.timezone };
      const entry = await repository.latestLedgerEntry(ruleId, window);
      const saved = entry?.detail?.result;
      if (!saved || !matchesAccountingBasis(rule, entry.accountingBasis, window) || entry.expectedCostUsd != null || entry.gapReason !== "EXPECTED_COST_LAGGING") continue;
      const expected = await expectedCostForSettlement(rule, { window, segments: saved.segments || [], upstream: saved.upstream, downstream: saved.downstream }, null);
      if (expected.reason === "EXPECTED_COST_LAGGING") continue;
      // 带上读到的这一版（低-2，审核 R2 #125）：读、算、写之间要是插进来一次重结写出新版，不能把这份按旧分段算的数填到新版上
      const ok = await repository.fillExpectedCost(ruleId, billDate, { expectedCostUsd: expected.usd, gapReason: expected.reason, tokens: expected.tokens,
        expected: { ...expected.detail, backfilledAt: new Date(now).toISOString() }, revision: entry.revision });
      if (!ok) continue;
      filled += 1;
      // 页面缓存里这条绑定的结果带着旧的 ledgerReference：清掉，下次读账本
      for (const key of [...resultCache.keys()]) if (String(key).includes(ruleId)) resultCache.delete(key);
    }
    return filled;
  }

  async function persistResult(rule, result, origin, metadata = null, token = null, { saveSnapshots = true, scopeFingerprint = null, billingFingerprint = null, sourceCredential = null, generation = 0, billingSource = null, financialSnapshot = null, resettle = false, resettleRequestedAt = null, confirmShrink = false, confirmedAfter = null, settle = false, trigger = null } = {}) {
    const wholeWindow = { id: result.currentSegment?.id || null, window: result.window, upstream: result.upstream, downstream: result.downstream, calculation: result.calculation, health: result.health };
    const segmentSnapshots = result.segments?.length ? result.segments : [wholeWindow];
    // 只有结束满 15 分钟的自然日窗口才结账：今天、近 7 天和刚结束的昨天还在变化，只记观测。
    // 关联生效前的日子没有账可结，不结账。单个自然日记进账本，多日窗口仍写确认快照。
    const { settled, ledger: ledgerDay, confirmedSnapshot } = settlementOutcome({ window: result.window, result, now: Date.now() });
    // 结账（settle）不写观测快照，只写账本或确认快照
    const snapshots = [...(settle ? [] : ["observation"]), ...(confirmedSnapshot ? ["confirmed"] : [])]
      .flatMap((recordType) => segmentSnapshots.map((segment) => ({ ...segment, recordType })));
    // 数据库事务核验规则/分段口径；快照键和失败兜底另用包含两侧站点来源的口径。
    const guard = () => (ruleGenerations.get(rule.id) || 0) === generation && currentSourceCredential(rule) === sourceCredential
      && (!billingSource || billingSourceState().version === billingSource.version);
    const sourceFor = (segment) => {
      const source = metadata && token ? sourceSnapshot(token, metadata, segment.upstream, segment.downstream) : {
        calculationVersion: RECONCILIATION_CALCULATION_VERSION,
        billingSource: RECONCILIATION_BILLING_SOURCE,
        upstream: segment.upstream ? { group: segment.upstream.group, ratio: segment.upstream.ratio, status: segment.upstream.status } : null,
        downstream: {
          calculationVersion: RECONCILIATION_CALCULATION_VERSION,
          billingSource: RECONCILIATION_BILLING_SOURCE,
          billingCoverage: segment.downstream?.billingCoverage ?? segment.downstream?.coverage ?? null,
          coverage: segment.downstream?.coverage ?? null,
          channels: segment.downstream?.channels?.map((channel) => ({
            channelId: channel.channelId,
            quotaUnits: channel.quotaUnits,
            amountUsd: channel.amountUsd,
          })) || [],
        },
      };
      return {
        ...source,
        ruleEvidence: reconciliationRuleEvidence(rule, metadata ? { provider: metadata.platform,
          baseUrl: metadata.baseUrl || upstreamStation(rule.upstreamStationId)?.baseUrl,
          accountId: metadata.accountId ?? metadata.userId } : null),
        scopePolicy: { billingPolicy: rule.billingPolicy, scopeVersion: rule.scopeVersion, billingEffectiveFrom: rule.billingEffectiveFrom,
          costCoverage: rule.costCoverage, sourceBinding: rule.sourceBinding, ownSource: rule.ownSource, coverageDeclaration: rule.coverageDeclaration,
          canonicalKey: rule.canonicalKey, sourceState: sourceState(rule) },
        recordType: segment.recordType,
        scopeFingerprint: billingFingerprint,
        segment: (() => {
          const evidence = segment.group != null ? segment : result.currentSegment;
          return evidence ? {
            group: evidence.group,
            ratio: evidence.ratio,
            ratioObservedAt: evidence.ratioObservedAt ?? null,
            ratioSource: evidence.ratioSource ?? null,
            timingSource: evidence.timingSource,
          } : null;
        })(),
        origin,
        window: result.window,
        resultGeneratedAt: result.generatedAt,
        result: {
          ownSource: result.ownSource, billingTimezone: result.billingTimezone, amountBasis: result.amountBasis, scope: result.scope,
          costBasis: result.costBasis, accounting: result.accounting,
          window: result.window,
          requestedWindow: result.requestedWindow,
          lastSuccessfulWindow: result.lastSuccessfulWindow,
          currentSegment: result.currentSegment,
          transitionSegments: result.transitionSegments,
          segments: result.segments?.map((segment) => (segment?.health ? { ...segment, health: withoutDiagnostic(segment.health) } : segment)),
          upstream: result.upstream,
          downstream: result.downstream,
          calculation: result.calculation,
          health: withoutDiagnostic(result.health),
          generatedAt: result.generatedAt,
        },
      };
    };
    // 账本记下结账时的成本计法和汇率：汇率只在当时配置过时才记，没记的读取时按当前配置。
    const configuredRate = (rate) => rate?.cnyPerUsd ?? 1;
    const ledgerRate = (rate) => { const value = ledgerDecimal(configuredRate(rate), 6); return value == null ? null : Number(value); };
    // 账本明细里记下这次是怎么结的（计划 C2a 2.6）：poll 轮询结昨天、late 回看更早的日子、manual 手动重新读取、transition 改了切换时间的重结
    const settlement = { trigger: trigger || (resettle ? "transition" : origin === "manual" ? "manual" : "poll"),
      // 固定这天时自营站点的设置读不到、但照常固定了（R2 审核第二轮中-1）：照实记一句，页面计算明细写出来
      ...(result.consumeLogSetting ? { consumeLogSetting: result.consumeLogSetting } : {}) };
    // 应付成本（V1-b）：结单日账时按这一天的小时桶和上游价目表算出来，随账本一起固定；算不出的给原因码。只影响新列，不改原有金额
    const expected = ledgerDay ? await expectedCostForSettlement(rule, result, token) : null;
    const ledgerEntry = ledgerDay ? ledgerEntryForSettlement(rule.id, result, { ...sourceFor({ ...wholeWindow, recordType: "confirmed" }), settlement, ...(expected ? { expected: expected.detail } : {}) }, {
      revenueRate: configuredRate(financialSnapshot.income), costRate: configuredRate(financialSnapshot.cost),
      costBasis: financialSnapshot.costBasis, expectedCostUsd: expected?.usd ?? null, gapReason: expected?.reason ?? null, tokens: expected?.tokens ?? null,
      keys: result.upstreamKeys?.length ? result.upstreamKeys : null }) : null;
    if (ledgerEntry && result.accounting?.purchase) {
      const revenueCny = ledgerEntry.revenueUsd * ledgerEntry.revenueRate;
      const costCny = ledgerEntry.costUsd * ledgerEntry.costRate;
      ledgerEntry.detail.cny = { revenueCny, costCny, grossProfitCny: revenueCny - costCny };
    }
    // 重结读出来的收入或上游成本比账本最新一版少一半以上（日志过了保留期之类）：不写新版，等人确认（手动「重新读取」才覆盖）。
    // 记 RESETTLE_SHRUNK 的状态行由 settleDay 写；页面上这天还是已固定的旧数
    // 确认了（confirmShrink）：确认框里写的「重算」数（confirmedAfter）和这次再读到的不一样、或者根本没带，照旧挡下、把新的数记下来再让人看一眼（直接调接口也绕不过），
    // 不让人没看到的数把已固定的钱换掉（审核 C3 要总指挥定 2）
    if (settle && resettle && (!confirmShrink || !confirmedAfter || !sameShrunkAfter(confirmedAfter, ledgerEntry)) && ledgerEntry) {
      let prior;
      try { prior = await repository.latestLedgerEntry(rule.id, result.window); } catch { throw codedError("PERSISTENCE_FAILED", issueText("PERSISTENCE_FAILED")); }
      let shrunk = null;
      if (prior) {
        const before = prior.detail?.result?.accounting, after = result.accounting;
        const cut = rule.rotationEndMs;
        const confirmedCut = cut > result.window.startMs && cut < result.window.endMs
          && matchesAccountingBasis({ ...rule, accountingScope: rule.accountingScope, rotationEndMs: null }, prior.accountingBasis, result.window);
        const namespace = before?.binding?.ownSource?.namespaceKey;
        const sameSource = prior.accountingBasis && namespace && namespace === after?.binding?.ownSource?.namespaceKey;
        const income = before?.income, nextIncome = after?.income;
        const sameWindow = (a, b) => {
          const previous = a?.window ?? result.window, next = b?.window ?? result.window;
          return previous.startMs === next.startMs && previous.endMs === next.endMs;
        };
        const removed = sameSource && sameWindow(income, nextIncome) && Array.isArray(income?.channels) && Array.isArray(nextIncome?.channelIds)
          && income.channels.filter(({ channelId }) => !nextIncome.channelIds.includes(channelId));
        const comparableRevenue = confirmedCut ? null : removed?.length && removed.every((channel) => finite(channel.amountUsd) != null)
          ? Math.max(0, prior.revenueUsd - removed.reduce((total, channel) => total + channel.amountUsd, 0)) : prior.revenueUsd;
        const oldCost = before?.cost, newCost = after?.cost;
        const reassigned = sameSource && oldCost?.complete && newCost?.complete &&
          (oldCost.canonicalKey && newCost.canonicalKey && oldCost.canonicalKey !== newCost.canonicalKey
            || oldCost.costRuleId && newCost.costRuleId && oldCost.costRuleId !== newCost.costRuleId && newCost.chargedAmountUsd === 0
            || oldCost.chargedAmountUsd > 0 && newCost.chargedAmountUsd === 0 && newCost.amountUsd > 0);
        shrunk = resettleShrunkInfo(prior, ledgerEntry, { always: confirmShrink, comparableRevenue,
          sameCostBasis: !reassigned && !(confirmedCut && !sameWindow(oldCost, newCost)) });
      }
      if (shrunk) { result.resettleBlocked = "RESETTLE_SHRUNK"; result.resettleShrunk = shrunk; return true; }
    }
    // 记账的结论（ledgerOption.booked）由仓库在提交以后填上
    const ledgerOption = ledgerEntry ? { entry: ledgerEntry, resettle } : null;
    const rows = snapshots.map((segment) => ({
        ruleId: rule.id,
        segmentId: segment.id,
        snapshotKey: reconciliationSnapshotRecordIdentity(result.window, billingFingerprint, segment.recordType, segment.id),
        windowKind: result.window.preset,
        startMs: segment.window.startMs,
        endMs: segment.window.endMs,
        localDate: result.window.preset === "today" ? dayKeyInTz(result.window.startMs, result.window.timezone) : null,
        upstreamQuota: segment.upstream?.quotaUnits ?? null,
        upstreamQuotaPerUnit: segment.upstream?.quotaPerUnit ?? null,
        upstreamUsd: segment.upstream?.amountUsd ?? null,
        downstreamQuota: segment.downstream?.quotaUnits ?? null,
        downstreamQuotaPerUnit: segment.downstream?.quotaPerUnit ?? null,
        downstreamUsd: segment.downstream?.amountUsd ?? null,
        differenceUsd: segment.calculation?.differenceUsd ?? null,
        marginRate: segment.calculation?.marginRate ?? null,
        coverage: segment.downstream?.coverage ?? null,
        healthCode: segment.health?.code || result.health.code,
        healthDetail: segment.health?.detail || result.health.detail || null,
        source: sourceFor(segment),
    }));
    // 「今天」这类只写观测快照的：内容（去掉各种时刻和窗口终点）和上次写的一样、上次写入不到 10 分钟，就不写（计划 P1a）。
    // 进程活着时页面读结果缓存，不受影响；重启以后读到的「今天」最多是 10 分钟前写的，金额一样。
    const observationOnly = !ledgerOption && !confirmedSnapshot && isLiveReconciliationPreset(result.window.preset);
    const observationKey = `${rule.id}:${scopeFingerprint}:${billingFingerprint}`;
    const observationFingerprint = observationOnly ? snapshotContentFingerprint(rows) : null;
    const unchangedObservation = observationOnly && observationWrites.get(observationKey)?.fingerprint === observationFingerprint
      && Date.now() - observationWrites.get(observationKey).at < UNCHANGED_REWRITE_MS;
    const save = async () => {
      // 没变不写，但守卫照样过一遍（口径、凭据代次没变才算写过）
      if (unchangedObservation) return guard();
      // 结账没成：没有要写的快照也不记账，不开事务、不加锁，只过守卫（状态行由 settleDay 另写）
      if (settle && !rows.length && !ledgerOption) return guard();
      const saved = await repository.saveSnapshotsForScope(rule.id, scopeFingerprint, rows, {
        // 已解除的不核对同一把 Key 的绑定组：解除前这把 Key 只有它在用
        expectedOwnerState: billingSource?.ownerRules && !rule.archivedAt ? reconciliationOwnerScope(billingSource.ownerRules, rule.tokenId) : null, guard, ledger: ledgerOption,
        archived: !!rule.archivedAt,
        // 这天结成了：同一个事务里删掉结账状态表那一行
        settlement: settled && ledgerDay ? { billDate: billDayOf(result.window), resettleRequestedAt } : null });
      if (saved === true && observationOnly) {
        // 一条绑定只留最新的一份（口径、凭据变了以后旧键不会再用到）；已删除、停用的绑定在 refreshDue 里清
        for (const key of observationWrites.keys()) if (key.startsWith(`${rule.id}:`) && key !== observationKey) observationWrites.delete(key);
        observationWrites.set(observationKey, { fingerprint: observationFingerprint, at: Date.now() });
      }
      return saved;
    };
    // 调用方已核对过口径；写快照的事务会在规则行锁内再按库里的口径核对一次，这里只需挡住已作废的代次。
    if (currentSourceCredential(rule) !== sourceCredential) return false;
    if (saveSnapshots) {
      let saved;
      try {
        saved = await withObservationSourceLock(rule, sourceCredential, async () => {
          if ((ruleGenerations.get(rule.id) || 0) !== generation) return false;
          return save();
        }, billingSource);
      } catch {
        throw codedError("PERSISTENCE_FAILED", issueText("PERSISTENCE_FAILED"));
      }
      if (saved !== true) return false;
      // 单日记进账本时，固定时刻以账本里最新那一版为准（仓库在记账的事务里带回来）：重结内容相同（B-L1）不写新版，页面仍是原来那个时刻
      if (settled) {
        result.settledAt = ledgerOption?.booked?.settledAt ?? result.generatedAt;
        // 这次是真的写了新版（不是 B-L1 内容相同跳过）：result 自己就是刚写进账本的那一版，补上账本的版本号、来源、
        // 固定时刻和汇率，bookedResult 就不用再读一次账本行（安全审核 C2a 低-3）。B-L1 那种情况账本里的版本、来源
        // 可能和这次算出来的不一样（上一版可能是别的触发方式写的），这里判断不了，留给 bookedResult 照旧读一次
        if (ledgerOption?.booked?.write === true) {
          result.ledger = { billDate: billDayOf(result.window), revision: ledgerOption.booked.revision, source: ledgerOption.booked.source,
            // 汇率按账本的精度（6 位小数）取整，和从账本行读出来的逐字一致（审核 C2a 第二轮低-3）
            settledAt: ledgerOption.booked.settledAt, rates: { income: ledgerRate(financialSnapshot.income), cost: ledgerRate(financialSnapshot.cost) },
            costBasis: financialSnapshot.costBasis,
            expectedCostUsd: ledgerEntry?.expectedCostUsd == null ? null : Number(ledgerDecimal(ledgerEntry.expectedCostUsd, 8)), gapReason: ledgerEntry?.gapReason ?? null, tokens: ledgerEntry?.tokens ?? null,
            ...(result.consumeLogSetting ? { consumeLogSetting: result.consumeLogSetting } : {}) }; // 和 ledgerReference 同一个形状
        }
      }
    }
    if (!await hasCurrentScope(rule.id, scopeFingerprint, generation, !!rule.archivedAt)) return false;
    if (currentSourceCredential(rule) !== sourceCredential) return false;
    // 告警跟随今天的观测；结账已结束的自然日不动告警，否则昨天结账 READY 会清掉今天的告警，下一轮又重复推送。
    if (ownStation()?.id === rule.ownStationId && result.health.code !== "PENDING" && !isSettleableWindow(result.window, Date.now())) {
      try { await notifyReconciliationHealth(rt, repository, rule, result); } catch (err) {
        console.error("渠道对账通知失败:", err?.message || String(err));
      }
    }
    return true;
  }

  // 改了切换时间的这天太早没自动重算、重算的数比原来少了一半多没换掉（RESETTLE_TOO_OLD、RESETTLE_SHRUNK，C2b）：
  // 页面上这天还是已固定的旧数，要告诉人「需处理」。这两件事只记在状态行里，所以单日、已结束的结果多读一次状态表（一条查询，
  // 这张表正常时接近空）；结果是缓存的，不能改原对象，带上这条问题的是一份新的
  async function withSettlementNotices(rows, now) {
    const days = rows.filter((row) => row && row !== STALE_SCOPE && row.rule && row.window && billDayOf(row.window) && isSettleableWindow(row.window, now));
    if (!days.length) return rows;
    let states;
    // 只读选的这几天的行：TOO_OLD、SHRUNK 的行不随清理删，一直读全部会越读越多（审核 C3 低-3）
    try { states = await repository.listSettlementStates([...new Set(days.map((row) => row.rule.id))], { billDates: [...new Set(days.map((row) => billDayOf(row.window)))] }); } catch { return rows; }
    // 要人处理的两种（行里的原因栏）；改了时间的重算请求 7 天还没成、系统已经放弃的（R6，由请求时刻推出来）；
    // 过去的日子读取类的原因（行里有重试记录）一直没读成、过了 7 天系统不再自动读（C①，由这天结束的时刻推出来）
    const codeOf = (state, window) => RESETTLE_KEPT_REASONS.includes(state.manualReason) ? state.manualReason
      : state.resettleRequestedAt != null && now - Number(state.resettleRequestedAt) >= SETTLE_LOOKBACK_MS ? "RESETTLE_NOT_DONE"
        : state.retryReason != null && state.manualReason == null && now - window.endMs >= SETTLE_LOOKBACK_MS ? "SETTLE_LOOKBACK_EXPIRED" : null;
    const byDay = new Map(states.map((state) => [`${state.ruleId}|${state.billDate}`, state]));
    return rows.map((row) => {
      const state = days.includes(row) ? byDay.get(`${row.rule.id}|${billDayOf(row.window)}`) : null;
      const code = state ? codeOf(state, row.window) : null;
      if (!code) return row;
      const issue = { code, scope: "history", detail: issueText(code), observedAt: state.manualSince ?? undefined,
        ...(state.detail?.shrunk ? { shrunk: state.detail.shrunk } : {}) };
      return { ...row, health: { ...row.health, issues: [...(row.health?.issues || []), issue] } };
    });
  }

  function readResponse(knownRules, rules, results, registry, input, now, ownStationId) {
    const factsFor = (result) => {
      const resource = registry.resources.get(result.rule.ownStationId);
      // 固定账属于保存时的来源；旧账缺来源时也不能借当前账号补成已核验的财务事实。
      const source = result.settledAt ? result.ownSource ?? null
        : result.rule.ownSource && resource?.identity && resource.station ? ownSourceFor(resource.station, resource.identity) : null;
      const provider = registry.resources.get(result.rule.upstreamStationId)?.metadata?.platform || result.rule.provider;
      // 主站单位保持不变；采购系数只换算成本。已结账使用快照，旧快照空值固定按 1。
      const upstream = upstreamStation(result.rule.upstreamStationId), ledger = result.ledger;
      const { income, cost, costBasis } = ratesFor({ own: upstreamStation(result.rule.ownStationId), upstream, saved: ledger, costBasis: result.costBasis });
      const rates = { income: { stationId: result.rule.ownStationId, ...income }, cost: { stationId: result.rule.upstreamStationId, ...cost }, costBasis };
      const purchase = ledger ? ledger.purchase : costBasis === "usage" && result.window.endMs > dayStartInTz(dayKeyInTz(now, result.rule.timezone), result.rule.timezone) ? upstream?.quote : null;
      const enriched = Object.assign(result, { rates, ...(purchase ? { purchase } : {}), ownSource: source, scope: result.scope || reconciliationBillingSchedule(result.rule),
        billingTimezone: result.billingTimezone || commonBillingTimezone(result.window, [result.upstream, result.downstream]),
        amountBasis: result.amountBasis || { id: "channel-billing-usd-v3", currency: "USD", billingSource: RECONCILIATION_BILLING_SOURCE,
          calculationVersion: RECONCILIATION_CALCULATION_VERSION, conversion: provider === "sub2api" ? "provider_cost_usd" : provider === "newapi" ? "quota_per_unit" : null } });
      // 界面状态只在这里算一次（实时 / 已固定 / 需处理），按钮从它推出来。
      enriched.displayStatus = reconciliationDisplayStatus(enriched, { now });
      enriched.actions = reconciliationResultActions(enriched, { now, displayStatus: enriched.displayStatus });
      const { accounting, ...publicResult } = enriched;
      const scope = registry.accountingRules.get(enriched.rule.id)?.accountingScope;
      if (scope) publicResult.rule = Object.defineProperty({ ...enriched.rule, channels: scope.channels }, "accountingScope", { value: scope });
      Object.defineProperty(publicResult, "upstreamKeys", { value: enriched.upstreamKeys, enumerable: false });
      return publicResult;
    };
    const selected = results.map(factsFor), coverageFacts = [...selected];
    knownRules = knownRules.map((rule) => selected.find((row) => row.rule.id === rule.id)?.rule || rule);
    for (const rule of rules.filter((rule) => rule.enabled && !selected.some((row) => row.rule.id === rule.id))) {
      const window = resolveReconciliationWindow({ ...input, timezone: rule.timezone }, now), cached = resultCache.get(resultKey(rule, window));
      const resource = registry.resources.get(rule.upstreamStationId), key = resource?.metadata?.tokens.find((token) => token.id === rule.tokenId);
      if (!cached || cached.sourceCredential !== currentSourceCredential(rule) || cached.billingCredential !== registry.billingSource.ownerVersion
        || now - cached.at >= resultTtl(window) || !sameReconciliationWindow(cached.value.window, window, { asRequested: true, timezone: false })
        || !key || key.status !== 1 || key.name !== cached.value.rule.tokenName || key.group !== cached.value.rule.fixedGroup
        || reconciliationScopeFingerprint(rule, cached.value.transitionSegments || []) !== reconciliationScopeFingerprint(cached.value.rule, cached.value.transitionSegments || [])) continue;
      coverageFacts.push(factsFor(cached.value));
    }
    const sourceCatalogue = rt.onboardingSource?.getSourceCatalogue?.() || null;
    const catalogue = ownStationId == null || sourceCatalogue?.ownSource?.stationId === ownStationId ? sourceCatalogue : null;
    const coverage = deriveKnownChannelCoverage(catalogue, knownRules, coverageFacts);
    // 保持主站额度单位，采购系数不会切换显示币种。
    const upstreams = usageUpstreams(ownStationId == null ? ownStation() : upstreamStation(ownStationId));
    const displayCurrency = reconciliationDisplayCurrency(selected);
    const unconfiguredRateStations = []; // 未配置采购系数按 1，属于有效默认值。
    // 我的站点只摊销开了监控、计入成本、没归档的固定采购站点；关联建在其他固定采购站点上时点名，核算页说明净利也不含它们的采购费。
    const offProfit = upstreams ? fixedOffProfitStations(selected, { amortizedIds: upstreams.fixed.map((station) => station.id), stationOf: upstreamStation }) : [];
    const grouped = summarizeReconciliationWindowGroups(selected, { currency: displayCurrency, coverageFor: (window, source) => {
      const sameSource = (value) => source?.namespaceKey ? value?.namespaceKey === source.namespaceKey : !value;
      return deriveKnownChannelCoverage(catalogue && sameSource(catalogue.ownSource) ? catalogue : null,
        knownRules.filter((rule) => sameSource(rule.ownSource)), coverageFacts.filter((result) => sameSource(result.ownSource)), { window });
    } });
    // 自营站点一层的事项（用户 10-25 定，不等 E）：现在还关着收费记录的站点一条「重新检查」；令牌读不到设置的站点一条「更新登录信息」。
    // 各天的原因已经在每条绑定里，这两条是按站点出的，和每条绑定的那条同一个去处（总览里按去处去重，只留一条）
    const siteActions = ownSiteActions(rules);
    const actions = [...new Map([...selected.flatMap((row) => row.actions), ...siteActions, ...coverage.channels.flatMap((channel) => channel.actions)]
      .map((action) => [action.id, action])).values()];
    // tz：业务时区。绑定按别的时区算一天时，页面才说明「按 UTC 时间算一天」（design/ui-copy-spec.md §6）。
    return { results: selected, generatedAt: new Date(now).toISOString(), tz: businessTimeZone(), ...grouped, coverage, actions, displayCurrency, unconfiguredRateStations, fixedOffProfitStations: offProfit };
  }

  function usageUpstreams(own = ownStation()) {
    if (!own) return null;
    // store.list() 默认已不含归档站点（我的站点的利润也靠这个默认行为排除归档站点）；这里再过滤一次，不依赖 list 的默认参数
    const { included, excluded } = selectCostUpstreams(rt.store.list().filter((station) => !station.archivedAt), own.id);
    return { own, usage: included.filter((station) => costBasisOf(station) === "usage"), fixed: included.filter((station) => costBasisOf(station) === "fixed"), excluded };
  }

  // 一轮结账（计划 C2a 2.2）：先定要结哪些天（planSettlement），再观测今天（refreshDue 里），再结昨天，再回看更早的日子。
  // 批量读状态表和账本近 8 天有哪些日子（两条查询，不按绑定逐条查）；逐天 precheck 只看状态、不发请求；
  // 昨天不占预算；回看最多 K 天、最多 T 毫秒，同一个上游同时最多 1 天，某个上游这一轮回看没成就不再给它取别的日子。
  // upstreams 是这一轮会结账的上游，refreshDue 在读 Key 目录和身份之前把它们记进 staleMetadata 全部重读（计划 P1b）；
  // 回看只给这些上游结：昨天要结的上游，加上按顺序排在预算以内的那几天的上游，没重读过的上游留到下一轮
  async function planSettlement(rules, now) {
    const plan = { yesterday: [], older: [], recheck: [], upstreams: new Set() };
    if (!rules.length) return plan;
    const ruleIds = rules.map((rule) => rule.id);
    let states, ledgerDays;
    try {
      [states, ledgerDays] = await Promise.all([repository.listSettlementStates(ruleIds),
        repository.listLedgerDays(ruleIds, dayKeyInTz(now - (SETTLE_LOOKBACK_DAYS + 2) * DAY_MS, "UTC"))]);
    } catch (err) { console.error("读结账状态失败:", err?.message || String(err)); return plan; }
    const stateOf = new Map(states.filter((state) => state.manualReason !== "KEY_IN_OTHER_UPSTREAM").map((state) => [`${state.ruleId}|${state.billDate}`, state]));
    const rulesById = new Map(rules.map((rule) => [rule.id, rule]));
    const booked = new Set(ledgerDays.filter((day) => matchesAccountingBasis(rulesById.get(day.ruleId), day.accountingBasis, day.billDate)).map((day) => `${day.ruleId}|${day.billDate}`));
    const sourceVersion = billingSourceState().version;
    for (const [key, at] of recheckAt) if (at <= now) recheckAt.delete(key);
    const invalidRequests = [];
    const visit = (rule, window, back) => {
      const billDate = billDayOf(window), key = `${rule.id}|${billDate}`, state = stateOf.get(key) || null;
      const scopeEditedAt = Number.isFinite(rule.billingEffectiveFrom) ? rule.billingEffectiveFrom : null;
      // 重结请求就在状态行里（state.resettleRequestedAt），precheck 自己看
      const { action } = settlementPrecheck({ rule, window, now, state, ledgerHasDay: booked.has(key), sourceVersion, scopeEditedAt, recheckNotBefore: recheckAt.get(key) ?? null });
      if (action === "settled" && state) repository.deleteSettlementState(rule.id, billDate).catch(() => {});
      if (rule.archivedAt && state?.resettleReason === RESETTLE_REASON_SELECTED_HISTORY && !state.manualReason
        && (action === "after_archive" || action === "not_effective")) invalidRequests.push({ ruleId: rule.id, billDate });
      // 要人处理、到了重判的时刻：不进 upstreams（不为它强制重读），settleDue 拿这一轮的目录和身份在本地重判
      if (action === "recheck") plan.recheck.push({ rule, window, state });
      if (action !== "due") return;
      // 有重结请求的日子 trigger 传 null：账本明细里记 transition（persistResult 按 resettle 给），不被 late 盖掉
      const requested = state?.resettleRequestedAt != null;
      (back === 1 ? plan.yesterday : plan.older).push({ rule, window, state, requested, trigger: back === 1 || requested ? null : "late" });
    };
    const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
    const seen = new Set();
    for (const rule of rules) {
      for (let back = 1; back <= SETTLE_LOOKBACK_DAYS + 1; back += 1) {
        let window;
        try { window = completedDayWindow(rule, back, now); } catch { break; }
        seen.add(`${rule.id}|${billDayOf(window)}`);
        visit(rule, window, back);
      }
    }
    // 有重结请求的日子不受回看天数限制（改的时间可能在很久以前）：回看范围以外的，按状态行的日期补进候选
    for (const state of states) {
      if (state.resettleRequestedAt == null || seen.has(`${state.ruleId}|${state.billDate}`)) continue;
      const rule = ruleById.get(state.ruleId);
      if (!rule) continue;
      let window;
      try { window = { preset: "custom", startMs: dayStartInTz(state.billDate, rule.timezone), endMs: dayStartInTz(shiftDayLabel(state.billDate, 1), rule.timezone), timezone: rule.timezone }; } catch { continue; }
      visit(rule, window, null);
    }
    for (const { ruleId, billDate } of invalidRequests) await repository.deleteSettlementState(ruleId, billDate);
    for (const { rule } of plan.yesterday) plan.upstreams.add(rule.upstreamStationId);
    if (Date.now() < lookbackFrom) plan.older = plan.older.filter((item) => item.state?.resettleReason === RESETTLE_REASON_SELECTED_HISTORY);
    // 有重结请求的日子排在更早的日子前面；同样先结离今天近的
    plan.older.sort((a, b) => Number(b.requested) - Number(a.requested) || b.window.startMs - a.window.startMs);
    plan.budget = Math.min(lookbackBudget ?? Math.max(1, Math.ceil(rules.length / 2)), SETTLE_LOOKBACK_MAX_PER_ROUND);
    for (const { rule } of plan.older.slice(0, plan.budget)) plan.upstreams.add(rule.upstreamStationId);
    plan.older = plan.older.filter((item) => plan.upstreams.has(item.rule.upstreamStationId));
    return plan;
  }

  async function settleDue({ yesterday, older, recheck = [], budget }, ownerRegistry) {
    const sourceVersion = ownerRegistry.billingSource.version;
    // 取数前的判断（inspectRule 的 probe）：还挡着的要人处理的原因码；判不出来（出错、还没锚定、口径正在改）时是 undefined
    const probe = async (rule, window) => {
      try {
        const probed = await inspectRule(rule.id, window, { mode: "settle", probe: true, origin: "poll", ownerRegistry });
        return probed?.probe ? probed.blocker : undefined;
      } catch (err) {
        if (err?.code !== "RULE_NOT_FOUND") console.error("重判结账状态失败:", err?.message || String(err));
        return undefined;
      }
    };
    // 同一条绑定这一轮只判一次：挡着的原因是绑定这一刻的配置和元数据决定的，和具体哪一天无关，不用一天判一次
    // （方案 6.3「不多查库」，安全审核 C2a 低-2：50 条绑定都卡 7 天时，原来一条绑定要判 7 次）
    const recheckByRule = new Map();
    for (const item of recheck) {
      const list = recheckByRule.get(item.rule.id);
      if (list) list.push(item); else recheckByRule.set(item.rule.id, [item]);
    }
    await mapWithConcurrency([...recheckByRule.values()], MAX_CONCURRENT_RULES, async (items) => {
      const { rule, window } = items[0];
      const probed = await probe(rule, window);
      if (ownStation()?.id !== rule.ownStationId) return;
      for (const item of items) {
        // 没判出来：照原因还在处理，10 分钟后再判，不每轮重来
        const blocker = probed === undefined ? item.state.manualReason : probed;
        const next = settlementRecheck({ window: item.window, state: item.state, blocker, now: Date.now(), sourceVersion });
        const billDate = billDayOf(item.window);
        // 原因没变：不写状态行，只把下次重判的时刻记在进程里（每 10 分钟写一次状态行没有意义）；原因变了、没了才写
        if (recheckUnchanged(item.state, next)) { recheckAt.set(`${rule.id}|${billDate}`, Number(next.nextAttemptAt)); continue; }
        recheckAt.delete(`${rule.id}|${billDate}`);
        // requestedAt：这一行里的重结请求时刻（有请求的日子才写得进去，见 recordSettlementState）
        try { await repository.recordSettlementState(rule.id, billDate, next, Date.now(), { requestedAt: item.state.resettleRequestedAt ?? null }); } catch (err) { console.error("记结账状态失败:", err?.message || String(err)); }
      }
    });
    const settle = async ({ rule, window, state, trigger }) => {
      // 第一次试的日子（没有状态行）先在本地判断：取数前就能看出要人处理的（没回答「这把 Key 还给别处用吗？」、来源没确认……）
      // 直接记下，不取账单。刚上线时回看 7 天的那一批就不会为挡着的绑定白取一遍
      if (!state) {
        const blocker = await probe(rule, window);
        if (ownStation()?.id !== rule.ownStationId) return null;
        if (blocker && reasonKindOf(blocker) !== "retry") {
          const next = settlementOutcome({ window, result: { health: { code: blocker } }, now: Date.now(), sourceVersion }).state;
          try { if (next) await repository.recordSettlementState(rule.id, billDayOf(window), next); } catch (err) { console.error("记结账状态失败:", err?.message || String(err)); }
          return { blocked: true };
        }
      }
      // 重结请求在写账本的事务里按值消费（saveSnapshotsForScope）：结成了这条请求就办完了，取数期间才提的新请求留着；
      // 没结成按 settlementOutcome 记进状态行，退避由状态行管（请求本身保留，7 天不成就放弃）
      return withBgSlot(() => settleDay(rule, window, { origin: "poll", ownerRegistry, state, trigger })).catch(() => null);
    };
    await mapWithConcurrency(yesterday, MAX_CONCURRENT_RULES, settle);
    if (!older.length) return;
    const interval = Math.max(60, Number(rt.store?.settings?.refreshIntervalSec) || 60) * 1000;
    const deadline = Date.now() + (lookbackTimeMs ?? Math.min(20000, Math.floor(interval / 3)));
    const busy = new Set(), skipped = new Set();
    let taken = 0;
    const next = () => {
      if (taken >= budget || Date.now() >= deadline) return null;
      const index = older.findIndex((item) => !busy.has(item.rule.upstreamStationId) && !skipped.has(item.rule.upstreamStationId));
      if (index < 0) return null;
      taken += 1;
      return older.splice(index, 1)[0];
    };
    await Promise.all(Array.from({ length: MAX_CONCURRENT_RULES }, async () => {
      for (let item = next(); item; item = next()) {
        busy.add(item.rule.upstreamStationId);
        const result = await settle(item);
        busy.delete(item.rule.upstreamStationId);
        // 本地就判出来挡着的：没取账单，不占预算，也不算这个上游没成
        if (result?.blocked) taken -= 1;
        // 方案 6.4：只有碰到限流（429/5xx，UPSTREAM_REQUEST_FAILED）或超时、连不上（NETWORK_UNREACHABLE）才不再给这个
        // 上游取别的回看日——这两类是这个上游这一刻整体的问题，再取别的日子大概率还是一样。别的没结成的原因（某一天
        // 自己的问题，比如要人处理、改绑定之前还没固定）只挡这一天，不该连累同一上游别的绑定（安全审核 C2a 低-4）
        else if (upstreamUnavailable(result)) skipped.add(item.rule.upstreamStationId);
      }
    }));
  }

  // 每小时清一批结账状态表：31 天前的、没有重结请求的行（挂在轮询里，不另起定时器）
  async function pruneSettlementStates(now) {
    if (now - (rt._reconciliationLastPrune || 0) < 3600000) return;
    rt._reconciliationLastPrune = now;
    try { await repository.pruneSettlementStates(dayKeyInTz(now - 31 * DAY_MS, "UTC"), 500, now - 31 * DAY_MS); } catch { /* 下一小时再清 */ }
  }

  async function ingestOwnLogRound(setting, enabled, ingest, store, now) {
    const wasOff = `${setting}WasOff`, pending = `${setting}PendingSkipIds`;
    const settings = rt.store.settings || {};
    const ids = settings[pending] || [];
    if (!enabled) {
      if (settings[wasOff] !== true || settings[pending] == null) {
        // 观察到关闭时留存站点范围，保留上次仍未处理的归档站。
        const saved = new Set(ids);
        for (const station of rt.store.list({ includeArchived: true, includeUnmonitored: true })) {
          if (station.isOwn && station.type === "newapi" && await store.getCursor(station.id)) saved.add(station.id);
        }
        await rt.store.updateSettings?.({ [wasOff]: true, [pending]: [...saved] }).catch(() => {});
      }
      return;
    }
    if (settings[wasOff] === true) {
      // 老版本只存了布尔值，升级后的首次开启找不到关闭时的站点范围，按原游标补读。
      await rt.store.updateSettings?.({ [wasOff]: false, [pending]: ids });
    }
    const own = ownStation();
    if (own) {
      const justTurnedOn = ids.includes(own.id);
      const result = await ingest.ingestOnce(own, { justTurnedOn }).catch((error) => {
        console.error("自营站点日志读取失败:", error?.message || String(error));
      });
      if (justTurnedOn && result?.skipChecked && !own.archivedAt) {
        await rt.store.updateSettings?.({ [pending]: ids.filter((id) => id !== own.id) });
      }
      if (setting === "expectedCost" && !own.archivedAt) {
        await backfillExpectedCost(own, { now }).catch((error) => console.error("应付成本补算失败:", error?.message || String(error)));
      }
    }
    await ingest.pruneIfDue();
  }

  const api = {
    // 日期选择只登记缺失的完整日，取数交给已有后台结账队列；已固定的账不重算。
    async requestHistory(rawInput = {}) {
      const own = ownStation();
      if (!own) return { queued: 0, pending: 0 };
      const now = Date.now(), tz = businessTimeZone();
      const input = await sinceInput(rawInput, { now, timezone: tz, ownStationId: own.id });
      if (input.preset === "custom" && Number(input.endMs) > now && Number(input.endMs) - now <= CLOCK_SKEW_MS) input.endMs = now;
      const known = currentAccountingRules(await repository.listRules({ includeArchived: true }));
      const rules = known.filter((rule) => rule.ownStationId === own.id && (rule.enabled || archivedSettleable(rule)));
      const businessWindow = input.preset !== "custom" || rawInput.preset === "since"
        ? resolveReconciliationWindow({ ...input, timezone: tz }, now) : null;
      const wanted = rules.map((rule) => ({ rule,
        days: splitWindowByDays(businessWindow ? profitRuleWindow(businessWindow, rule.timezone, now, true)
          : resolveReconciliationWindow({ ...input, timezone: rule.timezone }, now))
          .filter((day) => isSettleableWindow(day, now) && !afterArchive(rule, day) && !(rule.archivedAt && rotationBlocksWindow(rule, day))
            && (!(rule.archivedAt || rule.rotationStartMs != null) || day.endMs > (reconciliationAccountingStart(rule) ?? -Infinity))),
      }));
      const labels = wanted.flatMap(({ days }) => days.map(billDayOf)).sort();
      if (!labels.length) return { queued: 0, pending: 0 };
      const ids = rules.map((rule) => rule.id);
      const [facts, states] = await Promise.all([readAccountingFacts(rules, labels[0], labels.at(-1), known), repository.listSettlementStates(ids)]);
      if (ownStation()?.id !== own.id) return { queued: 0, pending: 0 };
      const booked = new Set(facts.map((fact) => `${fact.ruleId}|${fact.billDate}`));
      // 过期或非显式的旧请求不能占住一个用户刚选择的有效日期。
      const pending = new Set(states.filter((state) => state.manualReason != null || ["current_binding", "key_rotation"].includes(state.resettleReason)
        || (state.resettleReason === RESETTLE_REASON_SELECTED_HISTORY && state.resettleRequestedAt > now - SETTLE_LOOKBACK_MS))
        .map((state) => `${state.ruleId}|${state.billDate}`));
      const withActiveOwn = (apply) => {
        const guarded = () => ownStation()?.id === own.id ? apply() : null;
        return typeof rt.store.withStationLocks === "function" ? rt.store.withStationLocks([own.id], guarded) : guarded();
      };
      let queued = 0, missing = 0;
      for (const { rule, days } of wanted) {
        if (!days.length) continue;
        if (ownStation()?.id !== own.id) return { queued, pending: missing };
        const fromMs = days[0].startMs;
        const start = reconciliationAccountingStart(rule);
        if (rule.rotationStartMs == null && start != null && fromMs < start) {
          const extended = await withActiveOwn(async () => {
            await repository.extendHistory(rule.id, fromMs);
            clearBillingResults(rule.id);
            return true;
          });
          if (!extended || ownStation()?.id !== own.id) return { queued, pending: missing };
        }
        const absent = days.map(billDayOf).filter((day) => !booked.has(`${rule.id}|${day}`));
        const fresh = absent.filter((day) => !pending.has(`${rule.id}|${day}`));
        let ruleQueued = 0;
        for (let offset = 0; offset < fresh.length; offset += 200) {
          const added = await withActiveOwn(() => repository.requestResettle(rule.id, fresh.slice(offset, offset + 200), { reason: RESETTLE_REASON_SELECTED_HISTORY, now }));
          if (added == null) return { queued: queued + ruleQueued, pending: missing + (ruleQueued ? absent.length : 0) };
          ruleQueued += added;
        }
        queued += ruleQueued;
        missing += absent.length;
      }
      return { queued, pending: missing };
    },

    async getConfiguration({ forceChannels = false, includeArchived = false } = {}) {
      const own = ownStation();
      const rules = await repository.listRules({ includeArchived });
      const upstreams = rt.store.list({ includeUnmonitored: true }).filter((station) => billingStation(station) && !station.archivedAt).map(publicStation);
      let channels = [];
      let channelsError = null, channelsErrorCode = null;
      if (own) {
        try { channels = await ownChannelsFor(own, { force: forceChannels }); } catch (err) {
          // 上游错误原文可能回显令牌：只返回脱敏后的原文（进「查看详细原因」）和 code（界面按 code 归类，§8.2）。
          // 码由 ownStationErrorCode 给（lib/error-copy.js，§8.2），和别处读自营站点没成时一样：
          // 通用的繁忙、连不上和认不出的说「自营站点暂时读不到」，有自己那句话的码照旧。
          channelsError = connectionDiagnostic(err, own);
          console.error("本站渠道目录读取失败:", channelsError);
          channelsErrorCode = ownStationErrorCode(err);
        }
      }
      return { ownStation: publicStation(own), upstreams, channels, channelsError, channelsErrorCode, rules };
    },

    async getUpstreamKeys(stationId, { force = false, timezone, tokenId } = {}) {
      let zone;
      try {
        if (timezone != null && (typeof timezone !== "string" || !timezone.trim())) throw new Error();
        zone = canonicalTimeZone(timezone);
      } catch { throw codedError("INVALID_REQUEST", "时区不对"); }
      const selectedId = tokenId == null ? null : Number(tokenId);
      if (tokenId != null && (typeof tokenId !== "number" && (typeof tokenId !== "string" || !/^\d+$/.test(tokenId))
        || !Number.isSafeInteger(selectedId) || selectedId <= 0)) {
        throw codedError("INVALID_REQUEST", "Key ID 不对");
      }
      const station = upstreamStation(stationId);
      if (!billingStation(station)) throw codedError("UPSTREAM_NOT_FOUND", "找不到这个上游");
      const connection = structuredClone(station), resourceVersion = stationBusinessVersion(connection);
      if (station.type === "sub2api-password" || station.type === "sub2api" && station.s2Tokens?.refreshToken) connection.s2Tokens = (station.s2Tokens ||= {});
      if (!force && selectedId == null) return { ...publicMetadata(await metadataFor(connection, { timezone: zone })), identity: null, resourceVersion, probe: null };
      const credential = credentialFingerprint(connection);
      const assertCurrent = () => {
        if (stationBusinessVersion(upstreamStation(stationId)) !== resourceVersion
          || credentialFingerprint(upstreamStation(stationId) || {}) !== credential) {
          throw codedError("RESOURCE_CHANGED", "上游在这期间改过，请刷新后再试");
        }
      };
      let identity, metadata;
      try { identity = await queryAccountIdentity(withSub2SessionPersistence(connection)); }
      catch { assertCurrent(); throw codedError("KEY_PROBE_UNAVAILABLE", "上游暂时读不到，请稍后再试"); }
      assertCurrent();
      identity = { provider: identity.provider, baseUrl: identity.baseUrl, accountId: String(identity.accountId) };
      try { metadata = await metadataFor(connection, { force: true, timezone: zone }); }
      catch (error) {
        assertCurrent();
        if (error.code === "UPSTREAM_IDENTITY_CHANGED") throw codedError("RESOURCE_CHANGED", "上游在这期间改过，请刷新后再试");
        if (selectedId != null) throw codedError("KEY_METADATA_UNAVAILABLE", "读不到这个上游的 Key 列表");
        return { quotaPerUnit: null, version: "", groups: {}, tokens: [], platform: identity.provider,
          capability: { state: "unverified", currency: "USD", window: identity.provider === "newapi" ? "second" : "natural-day", reason: "KEY_METADATA_UNAVAILABLE" },
          billingTimezone: { state: "unverified", timezone: zone, reason: "KEY_METADATA_UNAVAILABLE" }, identity, resourceVersion, probe: null };
      }
      assertCurrent();
      if (metadata.platform !== identity.provider || onboardingBaseUrl(metadata.baseUrl) !== identity.baseUrl
        || String(metadata.accountId ?? metadata.userId) !== identity.accountId) {
        throw codedError("RESOURCE_CHANGED", "上游在这期间改过，请刷新后再试");
      }
      let probe = null;
      if (selectedId != null) {
        const token = metadata.tokens.find((item) => item.id === selectedId);
        if (!token || token.status !== 1 || !tokenNameIsUnique(metadata, token)) {
          throw codedError("INVALID_REQUEST", "请选一把名字不重复的 Key");
        }
        let stat;
        // 选定 Key 是用户显式发起的核验，核验结果写入账单能力表，重启后仍有效。
        try { stat = await queryKeyReconciliationStat(withSub2SessionPersistence(connection), { token, metadata, capabilityStore: billingCapabilityStore, ...completedBillingDayWindow(zone) }); }
        catch { assertCurrent(); throw codedError("KEY_PROBE_UNAVAILABLE", "上游暂时读不到，请稍后再试"); }
        assertCurrent();
        const number = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
        const capability = stat.capability || metadata.capability;
        probe = { tokenId: selectedId, state: stat.state, complete: stat.complete === true,
          window: { startMs: number(stat.window?.startMs), endMs: number(stat.window?.endMs), timezone: stat.window?.timezone ?? null },
          currency: stat.currency || capability?.currency || "USD", amountUsd: number(stat.amountUsd), knownAmountUsd: number(stat.knownAmountUsd),
          actualCostUsd: number(stat.actualCostUsd), quotaUnits: number(stat.quotaUnits), quotaPerUnit: number(stat.quotaPerUnit),
          capability: capability ? Object.fromEntries(["state", "currency", "window", "reason", "message"].filter((key) => capability[key] != null).map((key) => [key, capability[key]])) : null,
          billingTimezone: stat.billingTimezone ? Object.fromEntries(["state", "timezone", "reason"].filter((key) => stat.billingTimezone[key] != null).map((key) => [key, stat.billingTimezone[key]])) : null };
      }
      return { ...publicMetadata(metadata), identity, resourceVersion, probe };
    },

    createRule: saveRule,
    changeRuleKeyManual,
    rebindCurrentKey,
    releaseStoppedKeyIssue,
    checkKeyUsage,
    updateRule,
    appendChannels,
    previewKeyScope,
    createPreviewReadContext,
    listRules: (options = {}) => repository.listRules(options),
    // 定价只看已有的绑定和账户目录，缓存未命中也不请求上游。
    async cachedGroupPricingSources(own, namespaceKey, now = Date.now()) {
      const sources = new Map();
      for (const rule of await repository.listRules()) {
        if (!rule.enabled || rule.ownStationId !== own.id || rule.ownSource?.namespaceKey !== namespaceKey ||
          (reconciliationAccountingStart(rule) ?? 0) > now || (rule.rotationEndMs ?? Infinity) <= now) continue;
        const station = upstreamStation(rule.upstreamStationId);
        const source = { upstreamStationId: rule.upstreamStationId, upstreamName: station?.name ?? null,
          kind: "unknown", costCny: null, upstreamRatio: null, buyRate: null, observedAtMs: null, reason: null };
        if (sourceState(rule).status !== "confirmed" || !rule.canonicalKey || rule.keyIssue) source.reason = "渠道与上游还未确认";
        else if (!station || station.isOwn || station.archivedAt) source.reason = "找不到当前上游";
        else if (costBasisOf(station) === "fixed") source.kind = "fixed";
        else {
          const cached = metadataCache.get(`${station.id}:${canonicalTimeZone(rule.timezone)}`);
          const metadata = cached?.credential === credentialFingerprint(station) && now - cached.at < CATALOGUE_TTL_MS ? cached.value : null;
          const token = metadata?.tokens.find(token => token.id === rule.tokenId);
          if (!metadata || !token) source.reason = "还没有当前的上游分组价格";
          else if (canonicalBillingKey(station, metadata, token.id) !== rule.canonicalKey) source.reason = "上游账号或密钥已变更";
          else if (token.status !== 1 || !token.group || token.group === "auto" || token.crossGroupRetry) source.reason = "无法确定当前使用的上游分组";
          else {
            const ratio = metadata.platform === "sub2api" ? metadata.keyGroupRatios?.[token.group] : metadata.groups?.[token.group]?.ratio;
            const buyRate = Number(station.cnyPerUsd);
            if (station.quote) source.quote = station.quote;
            source.observedAtMs = metadata.readAt ?? cached.at;
            if (Number.isFinite(ratio) && ratio >= 0) source.upstreamRatio = ratio;
            if (Number.isFinite(buyRate) && buyRate > 0) source.buyRate = buyRate;
            if (source.upstreamRatio == null) source.reason = "上游未提供当前分组倍率";
            else if (source.buyRate == null) source.reason = station.quote ? "等待采购成本" : "未设置上游汇率";
            else if (Number.isFinite(ratio * buyRate)) Object.assign(source, { kind: "usage", costCny: ratio * buyRate });
            else source.reason = "上游参考价格超出范围";
          }
        }
        for (const channel of rule.channels) {
          const id = Number(channel.channelId);
          sources.set(id, sources.has(id) ? { upstreamStationId: null, upstreamName: null, kind: "unknown", costCny: null,
            upstreamRatio: null, buyRate: null, observedAtMs: null, reason: "这个渠道有多条上游关联" } : source);
        }
      }
      return sources;
    },
    // 上游资源用：Key 列表及当前倍率共用 5 分钟目录缓存；手动刷新可跳过，读不到是 null。
    async upstreamTokens(stationId, { force = false } = {}) {
      try {
        const metadata = await api.getUpstreamKeys(stationId, { force });
        return metadata.tokens.map((token) => ({ ...token, ratioReadAt: token.currentRatio != null ? metadata.readAt : null }));
      } catch { return null; }
    },
    // 自营业务和日报复用每日已保存的系数；只读本地账本，不请求上游、不重结。
    async financialFacts({ ownStationId, startMs, endMs, tz }) {
      const all = currentAccountingRules(await repository.listRules({ includeArchived: true }));
      const rules = all.filter((rule) => rule.ownStationId === ownStationId);
      const byId = new Map(rules.map((rule) => [rule.id, rule]));
      const facts = await readAccountingFacts(rules, dayKeyInTz(startMs, tz), dayKeyInTz(endMs - 1, tz), all);
      return facts.map(({ adminUsageUsd, ...fact }) => ({ ...fact, upstreamStationId: byId.get(fact.ruleId).upstreamStationId }));
    },
    // ---- 每日利润页 A（设计稿 #118 §9）：整页一次读；一行一天的计算明细点开才读 ----
    // 单日和多日都从账本或已确认的今日结果汇总，同一行的收入和成本使用同一批数据。
    async profitPage(rawInput = {}, { cacheOnly = false, passive = false, refreshToday = false, forceToday = false, nowMs = Date.now(), ownStationId } = {}) {
      const tz = businessTimeZone(), now = nowMs;
      const own = ownStationId == null ? ownStation() : upstreamStation(ownStationId);
      const input = await sinceInput(rawInput, { now, timezone: tz, ownStationId });
      // 浏览器的钟比服务器快一点（几分钟以内）不能整页报错：自选范围的终点当成「到现在」；快得多才是真的选了以后的时间
      if (input.preset === "custom" && Number.isFinite(Number(input.endMs)) && Number(input.endMs) > nowMs && Number(input.endMs) - nowMs <= CLOCK_SKEW_MS) input.endMs = nowMs;
      // 多天范围逐天相加（dailyProfitResults）；一天的范围（今天、昨天、选一天）照旧整窗读一次
      // 在绑的绑定 + 范围里解绑的（解绑那天在范围的第一天或以后）：解绑后以前的数留在页面里、算进合计（用户 10-30 定）
      const window = resolveReconciliationWindow({ ...input, timezone: tz }, now);
      const labels = dayLabelsOf(window, tz, now);
      const profitWindow = window.preset !== "custom" || rawInput.preset === "since" ? window : null;
      const windowOf = (rule) => profitWindow ? profitRuleWindow(profitWindow, rule.timezone, now)
        : resolveReconciliationWindow({ ...input, timezone: rule.timezone }, now);
      const allRules = currentAccountingRules(await repository.listRules({ includeArchived: true }));
      const stationRules = ownStationId == null ? allRules : allRules.filter((rule) => rule.ownStationId === ownStationId);
      const activeRules = stationRules.filter((rule) => !rule.archivedAt && rule.enabled);
      const archivedInRange = stationRules.filter((rule) => {
        if (!rule.archivedAt || rule.archivedAtMs == null || !archivedSettleable(rule)) return false;
        const w = profitWindow ? profitRuleWindow(profitWindow, rule.timezone, now, true) : windowOf(rule);
        return !!accountingWindow(rule, w);
      });
      const archivedRuleIds = archivedInRange.map((rule) => rule.id);
      const pageRules = [...activeRules, ...archivedInRange];
      // 页面现读只更新所选范围里的今天，历史仍取逐日账本。多个页面共用在读任务和一分钟结果，首屏缓存读取不等这里。
      if (refreshToday && !passive) {
        const liveRules = pageRules.filter((rule) => {
          const w = windowOf(rule);
          const today = dayStartInTz(dayKeyInTz(nowMs, rule.timezone), rule.timezone);
          return w.preset !== "yesterday" && dayKeyInTz(now, rule.timezone) === dayKeyInTz(now, tz)
            && w.startMs <= today && w.endMs >= nowMs - LIVE_END_SLACK_MS
            && !!accountingWindow(rule, { startMs: today, endMs: nowMs, timezone: rule.timezone });
        });
        if (liveRules.length) {
          markPageViewing();
          liveProfitView.at = Date.now();
          const ids = liveRules.map((rule) => rule.id).sort();
          await runBackground(`profit-live|${dayKeyInTz(now, tz)}|${ids.join(",")}`, () => api.queryRules({ preset: "today", ruleIds: ids }, {
            mode: "evaluate", force: forceToday, liveRevenue: true, origin: "page-live", archivedRuleIds, nowMs, ownStationId,
          }), { slot: false });
        }
      }
      const daily = await dailyProfitResults(input, pageRules, nowMs, { cacheOnly, passive, profitWindow, businessLabels: labels, allRules, ownStationId });
      // 「没算进利润的上游成本」只在单天范围显示：多天范围只读得到现读那几天，和页面别处对不上
      const response = daily?.response ?? await api.queryRules(input, { mode: "evaluate", force: true, origin: "manual", noLivePast: true, archivedRuleIds, cacheOnly, passive, nowMs, profitWindow, ownStationId });
      const candidates = daily ? daily.results : response.results;
      const blockedLedgerDays = new Set();
      const allDayFacts = daily?.dayFacts ?? (labels.length && candidates.length
        ? await readAccountingFacts(candidates.map((row) => row.rule), labels[0], labels.at(-1), allRules, blockedLedgerDays) : []);
      const excludedDays = daily?.excludedDays ?? new Map();
      const excludedStationIds = new Set();
      const results = candidates.filter(({ rule }) => {
        const today = dayKeyInTz(now, rule.timezone);
        if (!daily && labels.length === 1) {
          const fact = allDayFacts.find((item) => item.ruleId === rule.id);
          const included = fact ? fact.includedInProfit : profitInclusionOn(upstreamStation(rule.upstreamStationId), labels[0], rule.timezone, today);
          if (included === false) excludedDays.set(rule.id, new Set(labels));
        }
        const excluded = excludedDays.get(rule.id);
        if (!excluded?.size) return true;
        excludedStationIds.add(rule.upstreamStationId);
        const start = reconciliationAccountingStart(rule);
        const first = start == null ? labels[0] : dayKeyInTz(start, rule.timezone);
        const last = rule.rotationEndMs != null ? dayKeyInTz(rule.rotationEndMs - 1, rule.timezone) : rule.archivedAtMs == null ? labels.at(-1) : dayKeyInTz(rule.archivedAtMs, rule.timezone);
        return labels.some((day) => first <= day && day <= last && !excluded.has(day));
      });
      // 有没读到的行：让后台轮询早点轮到它们（轮询没在跑、离上一轮开始满 30 秒才踢；读取本身还是只在后台轮询那一路）
      if (cacheOnly && !passive && results.some((row) => row.todayReading)) rt._reconciliationPollKick?.();
      // 多天范围里没算进来的天（没固定、今天现读失败、半天）：页面写一句，不悄悄算少
      const notCountedDays = { count: daily ? new Set(daily.notCounted.map((item) => item.day)).size : 0 };
      const dayFacts = allDayFacts.filter((fact) => !excludedDays.get(fact.ruleId)?.has(fact.billDate));
      // 永远不固定的日子（KEY_CONFLICT_GAP、OWN_CONSUME_LOG_GAP 这类 sticky 原因，状态行记着）：整页按天、行的合计里「只去掉那几天」，不当成还在读取（审核 #133 第 4 轮 M3，和 R2「关过的日子」同口径）
      let stickyDays = daily?.stickyDays ?? new Map(), heldDays = daily?.heldDays ?? new Map();
      if (!daily && labels.length && results.length) {
        const classified = classifyDayStates(await repository.listSettlementStates(results.map((row) => row.rule.id), { billDates: labels }).catch(() => []));
        stickyDays = classified.sticky; heldDays = classified.held;
        for (const { rule } of results) for (const day of labels) {
          const fact = dayFacts.find((item) => item.ruleId === rule.id && item.billDate === day);
          const basis = blockedLedgerDays.has(`${rule.id}|${day}`) ? "usage" : fact?.costBasis;
          noteBlockedAccountingDay(stickyDays, rule, day, allRules, basis);
        }
      }
      // 每把 Key 分开算：已固定的日子读账本的 Key 行（reconciliation_ledger_keys，一条语句），每天记下的 Key（取 Key 名、没有 Key 行的老日子用）；今天用现读的
      let keyData = null;
      if (labels.length && results.length) {
        const ids = results.map((row) => row.rule.id), todayLabel = dayKeyInTz(now, tz);
        const fixedKeys = await repository.listLedgerKeys(ids, labels[0], labels.at(-1));
        const fixed = new Map();
        for (const key of fixedKeys) { const id = `${key.ruleId}|${key.billDate}`; fixed.set(id, [...(fixed.get(id) || []), { tokenId: key.tokenId, costUsd: key.costUsd, ratio: key.ratio, rawUsd: key.rawUsd }]); }
        const live = daily ? daily.liveKeys : new Map(labels.length === 1 && labels[0] === todayLabel ? results.filter((row) => row.upstreamKeys?.length).map((row) => [row.rule.id, row.upstreamKeys]) : []);
        keyData = { fixed, live };
      }
      const countedDaysByRule = new Map();
      const page = buildProfitPage({ results, dayFacts, window, now, tz, excludedDays, liveResults: daily?.liveResults, stationOf: upstreamStation, stickyDays, keyData, countedDaysByRule,
        heldDays, partialDays: daily ? daily.partialDays : new Map(),
        lastSaleOf: window.preset === "today" ? (ruleIds) => lastSaleAtOf(rt._saleSeen || new Map(), ruleIds, dayKeyInTz(now, tz)) : null });
      if (!daily && labels.length === 1 && labels[0] < page.today && page.rows.some((row) => !row.billingComplete)) notCountedDays.count = 1;
      if (rawInput.preset === "since") page.range = { ...page.range, preset: "since" };
      // 固定成本（lib/profit-page.js fixedCostOfRange，运营总览、自营业务以后也用它）：已固定的日子读 reconciliation_fixed_cost_days 里那天记下的金额和汇率，
      // 今天和还没固定的日子按现在的购买记录算；自营站点关着收费记录碰到的日子不扣（决定记录 58）；那天是按用量算的不另扣（审核 #126 M3）。
      const stationGroups = usageUpstreams(own);
      const fixedStations = stationGroups ? [...stationGroups.fixed, ...stationGroups.excluded.filter((station) => costBasisOf(station) === "fixed")] : [];
      const supplierOfRule = new Map(candidates.map(({ rule }) => [rule.id, rule.upstreamStationId]));
      const includedByDay = new Map();
      for (const fact of allDayFacts) {
        const stationId = supplierOfRule.get(fact.ruleId), sourceId = fixedCostSourceOf(fact);
        if (sourceId != null && sourceId !== stationId) continue;
        const key = `${stationId}:${fact.billDate}`;
        if (!includedByDay.has(key) || fact.includedInProfit != null) includedByDay.set(key, fact.includedInProfit ?? null);
      }
      const includedOn = (id, day) => {
        const key = `${id}:${day}`;
        return includedByDay.has(key) ? includedByDay.get(key) : profitInclusionOn(upstreamStation(id), day, tz, todayLabel);
      };
      let fixedDays = [];
      if (labels.length) {
        if (ownStationId == null) {
          fixedDays = await repository.listFixedCostDays(null, labels[0], labels.at(-1));
        } else {
          // 未归档的供应商（含暂停监控）延续全局口径；已归档退役供应商的采购只归入有本自营站关系的日子。
          const unarchivedSuppliers = new Set(
            rt.store.list({ includeUnmonitored: true })
              .filter((station) => !station.isOwn && !station.archivedAt)
              .map((station) => station.id),
          );
          const bySupplier = Map.groupBy(pageRules, (rule) => rule.upstreamStationId);
          const purchaseFacts = Map.groupBy(allDayFacts, (fact) => fact.purchaseStationId ?? fact.billedStationId);
          const supplierIds = [...new Set([...unarchivedSuppliers, ...bySupplier.keys(), ...purchaseFacts.keys()])].filter((id) => id != null);
          fixedDays = (await repository.listFixedCostDays(supplierIds, labels[0], labels.at(-1))).filter(({ stationId, billDate }) =>
            unarchivedSuppliers.has(stationId) || purchaseFacts.get(stationId)?.some((fact) => fact.billDate === billDate)
            || bySupplier.get(stationId)?.some((rule) => accountingWindow(rule, {
              startMs: dayStartInTz(billDate, tz), endMs: dayStartInTz(shiftDayLabel(billDate, 1), tz), timezone: rule.timezone,
            })));
        }
      }
      const todayLabel = dayKeyInTz(now, tz);
      const currentIncomeRate = rateSnapshotOf(own).cnyPerUsd;
      const incomeRateOfDay = (day) => {
        const fact = day < todayLabel ? allDayFacts.find((item) => item.billDate === day && item.revenueRate != null)
          ?? allDayFacts.find((item) => item.billDate === day) : null;
        return fact ? fact.revenueRate ?? 1 : currentIncomeRate;
      };
      const { usd: fixedCostUsd, cny: fixedCostCny, main: fixedCostMain, items: fixedCosts } = fixedCostOfRange({ stations: fixedStations, includedOn, nameOf: (id) => upstreamStation(id)?.name, results, labels, window, now, tz, dayFacts, fixedDays, stickyDays,
        incomeRateOfDay, purchaseSourceOf: fixedCostSourceOf, offPeriodsOf: (ownStationId) => upstreamStation(ownStationId)?.consumeLogOffPeriods });
      // 整站收入读不到：从各绑定的 health.issues 扫（不另发请求，运营总览走的是现读一次 computeProfit，这里只有结果里带着的问题可查，
      // 审核 #126 M5 要的「同一份」做不到不额外读站点；改法：自营站点侧的令牌类问题（ACCESS_TOKEN_*）也算进来，不只挑第一条、按最新一个）
      const ownIssues = results.flatMap((row) => row.health?.issues || []).filter((issue) =>
        (/^OWN_/.test(issue?.code || "") && reconciliationIssue(issue.code).kind === "reading") || (issue?.side === "own" && isAccessTokenError(issue?.code)));
      const ownIssue = ownIssues.at(-1);
      const counted = page.rows.filter((row) => row.counted);
      const r2 = (amount) => amount == null ? null : Math.round(amount * 100) / 100;
      const income = counted.length ? r2(counted.reduce((total, row) => total + row.incomeUsd, 0)) : null;
      const actual = counted.length ? r2(counted.reduce((total, row) => total + row.actualCostMain, 0)) : null;
      const gross = income != null && actual != null ? r2(income - actual) : null;
      const accountingTotals = { income, actual, gross, fixedCost: r2(fixedCostMain), net: gross == null ? null : r2(gross - r2(fixedCostMain)) };
      // 旧账只做影响预览，不改账本、不触发重结；旧快照中没记系数的部分固定按 1。
      const legacyInclusionReview = dayFacts.filter((fact) => fact.includedInProfit == null)
        .map((fact) => ({ ruleId: fact.ruleId, stationId: supplierOfRule.get(fact.ruleId), day: fact.billDate }));
      const legacyInclusionDays = [...new Set(legacyInclusionReview.map((item) => item.day))].sort();
      const legacy = dayFacts.filter((fact) => fact.revenueRate == null || (fact.costBasis !== "fixed" && fact.costRate == null));
      const historicalRatePreview = { entries: legacy.length, days: [...new Set(legacy.map((fact) => fact.billDate))].sort(), costBefore: 0, costAfter: 0 };
      for (const fact of legacy) {
        const rule = results.find((row) => row.rule.id === fact.ruleId)?.rule;
        const cost = fact.costBasis === "fixed" ? 0 : fact.costUsd ?? 0;
        historicalRatePreview.costBefore += costInMainUnit(cost, fact.costRate ?? rateSnapshotOf(upstreamStation(rule?.upstreamStationId)).cnyPerUsd, fact.revenueRate ?? rateSnapshotOf(upstreamStation(rule?.ownStationId)).cnyPerUsd);
        historicalRatePreview.costAfter += costInMainUnit(cost, fact.costRate ?? 1, fact.revenueRate ?? 1);
      }
      const todayResults = daily ? [...daily.liveResults.values()] : results;
      const current = labels.includes(todayLabel) ? todayResults.filter((row) => (row.rule.rotationEndMs == null || row.rule.rotationEndMs > now)
        && !row.todayReading && (!cacheOnly || row.todayReadAtMs != null || row.settledAt)) : [];
      const incomeThroughMs = current.length && current.every((row) => row.downstream?.state === "complete" && row.downstream.amountUsd != null)
        ? Math.min(...current.map((row) => row.downstream.dataThroughMs ?? row.todayReadAtMs ?? row.window.endMs)) : null;
      const costThroughMs = current.length && current.every((row) => row.rates?.costBasis === "fixed" || row.upstream?.state === "complete" && row.upstream.amountUsd != null)
        ? Math.min(...current.map((row) => row.upstream?.dataThroughMs ?? row.todayReadAtMs ?? row.window.endMs)) : null;
      const todayRequired = page.rows.some((row) => row.daily.some((day) => day.day === todayLabel && !["notStarted", "future"].includes(day.state)));
      const timing = { incomeThroughMs, costThroughMs, provisional: todayRequired };
      // 所选期间实际计入的渠道包括已解绑的历史渠道；当前绑定状态不代表历史金额范围。
      const includedResults = results.filter((result) => page.rows.some((row) => row.counted && row.ruleIds.includes(result.rule.id)));
      const channels = response.coverage.channels.map((channel) => {
        const matching = includedResults.filter((result) => result.rule.ownStationId === channel.ownStationId && result.rule.channels.some((item) => item.channelId === channel.channelId));
        if (!matching.length) return channel.status === "accounted" ? { ...channel, status: "billing_missing" } : channel;
        // 金额进度必须证明起止相同；跨时区、换绑定的多种时间不能当成同一整天。
        const first = matching[0].window;
        const window = matching.every((result) => result.window.startMs === first.startMs && result.window.endMs === first.endMs) ? first : null;
        return { ...channel, status: "accounted", issues: [], actions: [], window };
      });
      const accountedChannelCount = channels.filter((channel) => channel.status === "accounted").length;
      const coverage = { ...response.coverage, channels, accountedChannelCount,
        state: response.coverage.catalogueState !== "verified" ? "unknown" : accountedChannelCount === channels.length ? "complete_known" : "partial" };
      // 今日任一侧未读到时，不把查询时刻写成数据时刻；已结束且没有今日数据的范围保持固定结果。
      const asOf = todayRequired ? incomeThroughMs != null && costThroughMs != null ? new Date(Math.min(now, incomeThroughMs, costThroughMs)).toISOString() : null : response.generatedAt;
      // 自营业务、日报和利润页共用这份金额及成本明细，不再另外查询账号用量或余额。
      const incomeCny = counted.length && counted.every((row) => row.incomeCny != null) ? r2(counted.reduce((sum, row) => sum + row.incomeCny, 0)) : null;
      const upstreamCostCny = counted.length && counted.every((row) => row.actualCostCny != null) ? r2(counted.reduce((sum, row) => sum + row.actualCostCny, 0)) : null;
      const summary = incomeCny != null && upstreamCostCny != null ? summarizeProfit({ incomeCny, upstreamCostCny, fixedCostCny: r2(fixedCostCny) })
        : { grossProfitCny: null, netProfitCny: null, grossMarginPct: null, netMarginPct: null };
      const costs = new Map();
      for (const row of counted) {
        const parts = row.keys.length ? row.keys.map((key) => ({ upstream: key.upstream, cny: key.costCny })) : [{ upstream: row.upstream, cny: row.actualCostCny }];
        for (const { upstream, cny } of parts) {
          const id = upstream.stationId, item = costs.get(id) || { stationId: id, name: upstream.name, mode: "usage", channels: [], cny: 0 };
          for (const channel of row.channels) if (!item.channels.includes(channel.name)) item.channels.push(channel.name);
          item.cny = item.cny != null && cny != null ? item.cny + cny : null;
          costs.set(id, item);
        }
      }
      let cumulativeIncome = 0, previousCents = 0;
      const incomeDaily = page.dailyIncome.map(({ day, incomeCny: amount }) => {
        if (incomeCny == null || amount == null) return { date: day, incomeCny: null };
        cumulativeIncome += amount;
        const cents = Math.round(cumulativeIncome * 100), dailyCny = (cents - previousCents) / 100;
        previousCents = cents;
        return { date: day, incomeCny: dailyCny };
      });
      const adminParts = dayFacts.filter((fact) => fact.billDate < todayLabel && countedDaysByRule.get(fact.ruleId)?.has(fact.billDate))
        .map((fact) => fact.adminUsageUsd == null ? null : fact.adminUsageUsd * (fact.revenueRate ?? 1));
      if (labels.includes(todayLabel)) for (const result of todayResults) {
        if (!countedDaysByRule.get(result.rule.id)?.has(todayLabel)) continue;
        const amount = result.downstream?.adminUsageAmountUsd;
        adminParts.push(amount == null ? null : amount * (result.rates?.income?.cnyPerUsd ?? 1));
      }
      const adminUsageCny = adminParts.length && adminParts.every((amount) => amount != null) ? r2(adminParts.reduce((sum, amount) => sum + amount, 0)) : null;
      const complete = incomeCny != null && notCountedDays.count === 0 && page.rows.every((row) => row.billingComplete);
      const billingZones = new Set(includedResults.map(({ rule }) => rule.timezone));
      const differentBillingWindow = profitWindow && [...billingZones].some((zone) => !sameTimeZone(zone, tz) &&
        labels.some((day) => [day, shiftDayLabel(day, 1)].some((edge) => dayStartInTz(edge, zone) !== dayStartInTz(edge, tz))));
      const pendingPurchases = labels.includes(todayLabel) ? [...new Set(results
        .filter(({ rule, rates }) => rates?.cost?.source === "pending" && rates.costBasis === "usage" && !excludedDays.get(rule.id)?.has(todayLabel)
          && (rule.rotationEndMs ?? rule.archivedAtMs ?? Infinity) > dayStartInTz(todayLabel, rule.timezone))
        .map(({ rule }) => upstreamStation(rule.upstreamStationId).name))] : [];
      const financialSummary = { incomeCny, upstreamCostCny, fixedCostCny: r2(fixedCostCny), ...summary,
        totalCostCny: upstreamCostCny == null ? null : r2(upstreamCostCny + fixedCostCny), profitCny: summary.netProfitCny, marginPct: summary.netMarginPct,
        incomeDaily, adminUsageCny, resoldCny: null, resoldKeys: resoldAdminKeysOf(own).map((key) => ({ ...key, usd: null, cny: null })),
        costs: [...costs.values(), ...fixedCosts].map((item) => ({ ...item, cny: item.cny == null ? null : r2(item.cny) })).sort((a, b) => b.cny - a.cny),
        unmatched: [], excludedStationIds: [...excludedStationIds], rateUnsetStations: [],
        ...(legacyInclusionDays.length ? { legacyInclusionDays } : {}),
        warnings: [...pendingPurchases.map((name) => `${name} 等待采购成本，今天的利润尚未计入`), ...(!complete && incomeCny != null ? ["部分渠道账单未读全，金额仅含已确认部分"] : []),
          ...(differentBillingWindow ? ["部分渠道按各自账单时区的同一日期核算，起止时间与主站不同"] : [])],
        warningCodes: [...(pendingPurchases.length ? ["purchase_pending"] : []), ...(!complete && incomeCny != null ? ["partial_billing"] : []),
          ...(differentBillingWindow ? ["billing_timezones"] : [])], estimated: false, complete,
        windowDays: Math.round((window.endMs - window.startMs) / DAY_MS * 10) / 10,
        ...(incomeCny == null ? { incomeUnconfirmed: !results.length && excludedStationIds.size
          ? { errorCode: "NO_INCLUDED_GROUPS", error: "所选日期没有算进利润的上游绑定" }
          : { errorCode: ownIssue?.code || "WAITING_FOR_BILL", error: issueText(ownIssue?.code || "WAITING_FOR_BILL") } } : {}) };
      return { ...page, financialSummary, asOf, tz, pendingPurchases, displayCurrency: "CNY", fixedCostUsd, fixedCostCny, fixedCostMain, accountingTotals, coverage, timing, historicalRatePreview, legacyInclusionDays, legacyInclusionReview,
        netProfitUsd: page.pageTotals.grossProfitUsd != null && fixedCostUsd != null ? page.pageTotals.grossProfitUsd - fixedCostUsd : null,
        ownIncomeUnavailable: ownIssue ? { code: ownIssue.code } : null,
        unlinkedChannelCount: coverage.channels.filter((channel) => channel.status === "unlinked").length,
        unsupportedChannels: await unsupportedChannels({ cacheOnly, own }), notCountedDays,
        rateUnset: [], fixedOffProfitStations: response.fixedOffProfitStations || [] };
    },
    // 一行一天的计算明细：已固定的从账本行读（result + detail.expected）；没固定的（今天）现算一次、应付成本没有
    async profitDetail({ ruleIds = [], day } = {}) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) throw codedError("TIME_RANGE_INVALID", "日期不对");
      const ids = [...new Set((Array.isArray(ruleIds) ? ruleIds : [ruleIds]).map(String).filter(Boolean))];
      const allRules = currentAccountingRules(await repository.listRules({ includeArchived: true }));
      const rules = allRules.filter((rule) => ids.includes(rule.id));
      if (!rules.length) throw ruleNotFound();
      const pieces = [];
      const now = Date.now(), displayToday = dayKeyInTz(now, businessTimeZone());
      if (day > displayToday) throw codedError("TIME_RANGE_FUTURE", "不能选以后的时间");
      for (const rule of rules) {
        const startMs = dayStartInTz(day, rule.timezone), endMs = shiftedDayStartInTz(startMs, 1, rule.timezone);
        if (!accountingWindow(rule, { startMs, endMs, timezone: rule.timezone })) continue;
        const window = { preset: "custom", startMs, endMs, timezone: rule.timezone };
        const rotationReason = rotationBlocksWindow(rule, day) ? rule.keyIssue.code : null;
        const saved = rotationReason ? null : await repository.latestLedgerEntry(rule.id, window);
        const reason = rotationReason ?? (unattributedDayCost(rule, day, allRules, saved?.costBasis) ? "SUB2_KEY_DAY_UNATTRIBUTED" : null);
        if (reason) {
          const result = reason === "SUB2_KEY_DAY_UNATTRIBUTED" ? unattributedSub2Result(rule, window)
            : pendingResult(rule, window, issueText(reason), { code: reason });
          if (reason === RELEASED_ROTATION_ISSUE) {
            const { title, detail } = reconciliationIssue(reason);
            result.displayStatus = { code: reason, title, detail };
          }
          pieces.push({ rule, result, entry: null });
          continue;
        }
        const entry = saved && matchesAccountingBasis(rule, saved.accountingBasis, day) ? saved : null;
        if (entry) {
          // 这天每把 Key 的数：账本的 Key 行；这个功能以前固定的日子没有，这天只记了一把 Key（或没记）就都算在它上面，记了几把的拆不开（null：这天不分）
          const rows = (await repository.listLedgerKeys([rule.id], day, day).catch(() => [])).map((key) => ({ tokenId: key.tokenId, costUsd: key.costUsd, ratio: key.ratio, rawUsd: key.rawUsd }));
          const keys = rows.length ? rows : [{ tokenId: Number(entry.detail?.ruleEvidence?.tokenId ?? rule.tokenId), costUsd: entry.costBasis === "fixed" ? 0 : entry.costUsd ?? null, ratio: null, rawUsd: null }];
          pieces.push({ rule, result: entry.detail?.result || null, expected: entry.detail?.expected || null, entry, keys, costBasis: entry.costBasis ?? null });
          continue;
        }
        const today = day === displayToday && day === dayKeyInTz(now, rule.timezone);
        // 业务日已结束但规则日还没结束时，不能把那段实时数当作历史明细。
        if (!today && endMs > now) {
          const result = pendingResult(rule, window, issueText("WAITING_FOR_BILL"), { code: "WAITING_FOR_BILL" });
          pieces.push({ rule, result, entry: null });
          continue;
        }
        const live = await api.queryRules({ ruleIds: [rule.id], ...(today ? { preset: "today" } : { preset: "custom", startMs, endMs: Math.min(endMs, now) }) }, { mode: "evaluate", force: true, origin: "manual", noLivePast: true, archivedRuleIds: [rule.id] }); // 只有今天现读，过去没固定的天给「还在读取」和原因
        pieces.push({ rule, result: live.results[0] || null, expected: null, entry: null, keys: live.results[0]?.upstreamKeys?.length ? live.results[0].upstreamKeys : null });
      }
      return buildProfitDetail(pieces, { day, stationOf: upstreamStation });
    },
    async getConfirmedHistory(id, input = {}) {
      const options = normalizeConfirmedHistoryOptions(input);
      try {
        if (!await repository.getRule(id, { includeArchived: true })) throw ruleNotFound();
        return { ruleId: id, readOnly: true, ...await repository.listLedgerHistory(id, options) };
      } catch (error) {
        if (error.code === "RULE_NOT_FOUND" || error.code === "INVALID_REQUEST") throw error;
        throw codedError("HISTORY_UNAVAILABLE", "系统还没准备好，请稍后刷新");
      }
    },
    // 「用户停了」的渠道（k-plan 第七节）：停止算利润 = 归档这条绑定 + 同一个事务把它的渠道记成用户停的（optout: true）
    listChannelOptouts: (ownStationId = null) => repository.listChannelOptouts(ownStationId),
    // 最近解除的绑定：重新绑定时复用原有记录，账单仍按当前关系重算。
    listRecentlyArchivedRules: (sinceMs, options) => repository.listRecentlyArchivedRules(sinceMs, options),
    addChannelOptouts: (ownStationId, channelIds, atMs) => repository.addChannelOptouts(ownStationId, channelIds, atMs),
    removeChannelOptouts: (ownStationId, channelIds) => repository.removeChannelOptouts(ownStationId, channelIds),
    async archiveRule(id, { optout = false, channelIds = null } = {}) {
      return serializeWrite(async () => {
        const rule = await repository.getRule(id);
        if (!rule) throw ruleNotFound();
        if (channelIds?.some((channelId) => !rule.channels.some((channel) => channel.channelId === channelId))) throw staleScope();
        const billingSource = billingSourceState();
        const ok = await withObservationSourceLock(rule, currentSourceCredential(rule), async () => {
          if (channelIds && channelIds.length < rule.channels.length) {
            const nextId = await repository.bindingTransaction((tx) => detachRuleChannels(tx, rule, channelIds, Date.now()));
            clearBillingResults(id);
            clearBillingResults(nextId);
            rt._reconciliationPollKick?.();
            return true;
          }
          if (!isScopedBillingPolicy(rule.billingPolicy)) {
            const archived = await repository.archiveRule(id, { optout });
            if (archived) clearBillingResults(id);
            return archived;
          }
          const { saved } = await writeAccountedBinding(async (tx) => {
            const now = Date.now();
            if (!await tx.archiveRule(id, { now, optout })) return null;
            return { ...rule, enabled: false, archivedAt: new Date(now).toISOString(), archivedAtMs: now };
          }, rule);
          return !!saved;
        }, billingSource);
        if (ok === STALE_SCOPE) throw staleScope();
        if (!ok) throw ruleNotFound();
        return { ruleId: rule.id, tokenName: rule.tokenName, fixedGroup: rule.fixedGroup, releasedChannelCount: channelIds?.length ?? rule.channels.length };
      });
    },
    // 重新打开昨天或今天解绑的绑定（撤销解绑，k 规格 §二.1）：取消归档、重新占 Key 和渠道的唯一键、清「用户停的」记号，一个仓库事务；
    // 被别的在算的绑定占了就拒绝。Key 要换成别的由调用的人接着走 changeRuleKeyManual
    async reopenRule(id) {
      const rule = await repository.getRule(id, { includeArchived: true });
      if (!rule || !rule.archivedAt) throw ruleNotFound();
      return rebindCurrentKey({ ownStationId: rule.ownStationId, channelId: rule.channels[0].channelId });
    },
    async listSegments(id) {
      const rule = await repository.getRule(id, { includeArchived: true });
      if (!rule) throw ruleNotFound();
      return repository.listSegments(id);
    },
    async queryRules({ ruleIds = null, ...rawInput } = {}, options = {}) {
      const requestedAt = options.nowMs ?? Date.now(), { ownStationId } = options;
      const input = await sinceInput(rawInput, { now: requestedAt, ownStationId });
      const windowOf = (rule, now, wholeDays = false) => options.profitWindow ? profitRuleWindow(options.profitWindow, rule.timezone, now, wholeDays)
        : resolveReconciliationWindow({ ...input, timezone: rule.timezone }, now);
      // 减压 PR：页面来读实时窗口（今天/近 7 天/本月），就是「有人在看」的信号——不额外发请求，借用页面本来就有的轮询；
      // 空闲后第一次又来，at 刷成现在，下一轮轮询就不再当没人看，所有渠道都现问
      if (!options.passive && options.origin === "page" && isLiveReconciliationPreset(input.preset)) {
        const now = Date.now();
        lastTodayViewAt.at = now;
      }
      for (let attempt = 1; ; attempt += 1) {
        const allRules = await repository.listRules({ includeArchived: true });
        const accountingRules = currentAccountingRules(allRules);
        const inScope = (rule) => ownStationId == null || rule.ownStationId === ownStationId;
        const knownRules = allRules.filter(inScope);
        const rules = allRules.filter((rule) => !rule.archivedAt);
        const overlaps = (rule) => !hasRotation(rule) || !!accountingWindow(rule, windowOf(rule, requestedAt, true));
        const current = accountingRules.filter((rule) => inScope(rule) && !rule.archivedAt && overlaps(rule));
        // 每日利润页带上已解绑的绑定（解绑后以前的数留在页面里、算进合计）：只读计算，不观测、不写库
        const archivedPick = accountingRules.filter((rule) => inScope(rule) && rule.archivedAt && archivedSettleable(rule) && overlaps(rule)
          && (!ruleIds?.length || ruleIds.includes(rule.id))
          && (options.archivedRuleIds?.includes(rule.id) || rule.rotationEndMs != null));
        const selected = [...((Array.isArray(ruleIds) && ruleIds.length)
          ? current.filter((rule) => rule.enabled && ruleIds.includes(rule.id))
          : current.filter((rule) => rule.enabled)), ...archivedPick];
        const ownerRegistry = await ownerRegistryFor(rules, selected, { knownRules: allRules, observe: options.mode !== "evaluate", poll: options.origin === "page-live", cacheOnly: options.cacheOnly === true, accountingRules });
        const billingSource = ownerRegistry.billingSource;
        const now = requestedAt;
        const respond = async (rows) => {
          const scopedRules = rules.filter(inScope);
          await syncOptionUnreadableSince(scopedRules, { observe: options.mode !== "evaluate" });
          return readResponse(knownRules, scopedRules, await withSettlementNotices(rows, now), ownerRegistry, input, now, ownStationId);
        };
        // 手动重新读取已经结束的整天时，这几条绑定的状态行一次读出来（不按绑定逐条查）
        let manualStatesRead = null;
        const manualStates = () => (manualStatesRead ||= repository.listSettlementStates(selected.map((rule) => rule.id)).catch(() => []));
        const results = await mapWithConcurrency(selected, MAX_CONCURRENT_RULES, (rule) => {
          // 今天、近 7 天、本月截至取数时刻：规则排队轮到时才定截止点（同 refreshDue），排队久了 Sub2API 实时区间也不会过旧。
          const live = isLiveReconciliationPreset(input.preset);
          const window = windowOf(rule, live && options.nowMs == null ? Math.max(now, Date.now()) : now);
          if (options.profitWindow && (window.startMs >= window.endMs || window.preset === "yesterday" && window.endMs > now)) {
            return pendingResult(rule, window, issueText("WAITING_FOR_BILL"), { code: "WAITING_FOR_BILL" });
          }
          if (ownerRegistry.staleKeyIssues.has(rule.id)) return STALE_SCOPE;
          // 每日利润页：只有今天是实时的。过去的一整天只读账本，没固定就给「还在读取」和它的原因，不去现读上游和自营站点
          if (options.noLivePast && billDayOf(window) && window.endMs <= (options.nowMs ?? Date.now()) && reconciliationAccountingStart(rule) < window.endMs) {
            return settledResult(rule, window, ownerRegistry.accountingRules.values()).then(async (settled) => {
              if (settled) return settled;
              const stateRow = (await manualStates()).find((item) => item.ruleId === rule.id && item.billDate === billDayOf(window));
              if (rotationBlocksWindow(rule, window)) {
                const issue = { ...rule.keyIssue, detail: issueText(rule.keyIssue.code) };
                return pendingResult(rule, window, issue.detail, { issues: [issue], code: issue.code });
              }
              const code = stateRow?.manualReason || stateRow?.retryReason || "WAITING_FOR_BILL";
              return pendingResult(rule, window, issueText(code), { code });
            }).catch((err) => (err?.code === "HISTORY_UNAVAILABLE" ? storageFailedResult(rule, window, err.code) : null));
          }
          // 手动「重新读取」一个已经结束的整天：走结账（settle），和轮询回看同一条路；结不成只更新原因，不推后自动的退避（计划 C2a 2.5）
          const manualSettle = options.mode === "observe" && billDayOf(window) && isSettleableWindow(window, Date.now());
          if (manualSettle) {
            return manualStates()
              .then((states) => settleDay(rule, window, { origin: "manual", ownerRegistry, confirmed: options.confirmShrink === true, confirmedAfter: options.confirmedAfter ?? null,
                state: states.find((item) => item.ruleId === rule.id && item.billDate === billDayOf(window)) || null }))
              .catch((err) => { if (err?.code === "RULE_NOT_FOUND") return null; throw err; });
          }
          // 只读缓存：不去读，拿轮询最近一次读到的「今天」；没有（还没轮到、读还在路上、太旧）就给「还在读取」，页面过一会儿再来要
          if (options.cacheOnly) {
            if (unattributedDayCost(rule, window, ownerRegistry.accountingRules.values())) return unattributedSub2Result(rule, window);
            // 只含今天的范围（今天、每月 1 号的本月、绑定都是今天才绑的开始算以来、只选今天的自选）都按今天处理；别的没有可取的缓存
            const todayWindow = resolveReconciliationWindow({ preset: "today", timezone: rule.timezone }, now);
            if (window.startMs !== todayWindow.startMs || window.endMs < now - LIVE_END_SLACK_MS) return Promise.resolve(pendingResult(rule, window, issueText("PENDING")));
            if (!options.passive) markPageViewing();
            return Promise.resolve(todayFromPoll(rule, todayWindow, now) || readingResult(rule, window));
          }
          return inspectRule(rule.id, window, { ...(attempt === 1 ? options : { ...options, force: false }), ...(rule.archivedAt ? { mode: "evaluate" } : {}), ownerRegistry }).catch((err) => {
            // 列出规则后才被停止的规则从本轮结果中去掉，不能让整个多规则查询失败。
            if (err?.code === "RULE_NOT_FOUND") return null;
            if (["PERSISTENCE_FAILED", "HISTORY_UNAVAILABLE"].includes(err?.code)) return storageFailedResult(rule, window, err.code);
            throw err;
          });
        });
        if (billingSourceState().version === billingSource.version && !results.includes(STALE_SCOPE)) return respond(results.filter(Boolean));
        if (attempt >= MAX_SCOPE_ATTEMPTS) return respond(selected.map((rule) => pendingResult(rule,
          windowOf(rule, now), issueText("PENDING"))));
      }
    },
    // 每轮观测今天；每条规则按自己的时区，在昨天结束 15 分钟后结账昨天，直到算出毛利为止。
    // background：轮询用——今天的读和结账都放到后台各走各的，这一轮不等最慢的那条（测试和脚本不带，照旧等全部读完）
    async refreshDue(now = Date.now(), { background = false } = {}) {
      const { station: own, conflict } = selectOwnStation(rt);
      if (conflict) return;
      const startedAt = Date.now();
      const knownRules = await repository.listRules({ includeArchived: true });
      const allRules = knownRules.filter((rule) => !rule.archivedAt);
      const accountingRules = currentAccountingRules(knownRules);
      const rules = accountingRules.filter((rule) => rule.enabled && !rule.archivedAt && rule.ownStationId === own?.id);
      // 停用、删除了的绑定不会再写「今天」快照，它们的指纹不留
      const live = new Set(rules.map((rule) => rule.id));
      for (const key of observationWrites.keys()) if (!live.has(key.slice(0, key.indexOf(":")))) observationWrites.delete(key);
      // 先定这一轮要结哪些天（只读状态表和账本），要结的上游先全部重读一遍：写进账本的数一固定就不再变，quota_per_unit 这些不能用 30 分钟前的旧值
      // 最近解除的绑定也要结解除前的日子（回看 7 天内；解除得更早的没有可结的了）。只结账，不观测今天
      // 解除得更早的（32 天内）只在还有没办完的重结请求时带进来（以前被切开的日子重算），别的不多读
      const archivedSince = accountingRules.filter((rule) => rule.ownStationId === own?.id && archivedSettleable(rule));
      const archivedCut = now - (SETTLE_LOOKBACK_DAYS + 2) * DAY_MS;
      const archivedOlder = archivedSince.filter((rule) => rule.archivedAtMs < archivedCut);
      const recentArchiveIds = new Set(archivedOlder.filter((rule) => rule.archivedAtMs >= now - (RESETTLE_MAX_AGE_MS + DAY_MS)).map((rule) => rule.id));
      const oldRequests = archivedOlder.length ? await repository.listSettlementStates(archivedOlder.map((rule) => rule.id)) : [];
      const pendingOlder = new Set(oldRequests.filter((state) => state.resettleRequestedAt != null
        && (state.resettleReason === RESETTLE_REASON_SELECTED_HISTORY || recentArchiveIds.has(state.ruleId)
          || state.resettleReason === "key_rotation" && now - state.resettleRequestedAt < SETTLE_LOOKBACK_MS)).map((state) => state.ruleId));
      const archivedRules = [...archivedSince.filter((rule) => rule.archivedAtMs >= archivedCut), ...archivedOlder.filter((rule) => pendingOlder.has(rule.id))];
      const plan = await planSettlement([...rules, ...archivedRules], now);
      for (const id of plan.upstreams) staleMetadata.add(id);
      // 已解除的绑定只有这一轮真有要结、要重判的日子才进（读它们上游的元数据和身份、判重复占用）；没有就不多读（审核 C3 低-4）
      const archivedIds = new Set(archivedRules.map((rule) => rule.id));
      const archivedUsed = [...plan.yesterday, ...plan.older, ...plan.recheck].some((item) => archivedIds.has(item.rule.id));
      // 今天解绑的绑定：每日利润页把它今天的数留在页面里（只读缓存），所以轮询顺带只读计算它今天一次（不写库），和页面以前现读的是同一次读取
      const archivedToday = archivedSince.filter((rule) => accountingWindow(rule, resolveReconciliationWindow({ preset: "today", timezone: rule.timezone }, now)));
      const registryRules = new Map([...rules, ...(archivedUsed ? archivedRules : []), ...archivedToday].map((rule) => [rule.id, rule]));
      const ownerRegistry = await ownerRegistryFor(allRules, [...registryRules.values()], { knownRules, observe: true, poll: true, accountingRules });
      await markQuietOwnStations(rules, ownerRegistry);
      // 每条绑定的今天各读各的（上一次还没读完就不再起第二份）；规则排队轮到时才定今天的截止点：实时窗口截至取数时刻，不能用整轮开始时的旧时刻
      const todayReads = [
        ...rules.map((rule) => runBackground(`today|${rule.id}`, async () => {
          const at = now + Math.max(0, Date.now() - startedAt);
          await inspectRule(rule.id, resolveReconciliationWindow({ preset: "today", timezone: rule.timezone }, at), { mode: "observe", origin: "poll", ownerRegistry,
            liveRevenue: liveProfitView.at != null && Date.now() - liveProfitView.at < PAGE_VIEW_HOLD_MS }).catch(() => null);
        })),
        ...archivedToday.map((rule) => runBackground(`today-archived|${rule.id}`, async () => {
          const at = now + Math.max(0, Date.now() - startedAt);
          await inspectRule(rule.id, resolveReconciliationWindow({ preset: "today", timezone: rule.timezone }, at), { mode: "evaluate", origin: "poll", ownerRegistry,
            liveRevenue: liveProfitView.at != null && Date.now() - liveProfitView.at < PAGE_VIEW_HOLD_MS }).catch(() => null);
        })),
      ];
      if (!background) await Promise.all(todayReads);
      await syncOptionUnreadableSince(rules, { observe: true }); // 设置读不到的时刻从库里对一遍（重启后内存里是空的），结账和需处理都用它
      // 结账也放后台：上一次结账还没做完这一轮就不再起第二份，慢的那天接着在后台读，不挡这一轮
      const settling = runBackground("settleDue", () => settleDue(plan, ownerRegistry).catch((error) => { console.error("结账失败:", error?.message || String(error)); }), { slot: false });
      if (!background) await settling;
      await pruneSettlementStates(now);
      await autoStartRound();
      await settleFixedCostDays(now).catch((error) => console.error("固定成本按天固定失败:", error?.message || String(error)));
      if (ownLogIngest) {
        const expectedCostOn = rt.store?.settings?.expectedCost === true;
        const errorsOn = modelsModuleEnabled() && rt.store?.settings?.ownErrorLog !== false;
        await ingestOwnLogRound("expectedCost", expectedCostOn, ownLog, ownLogStore || rt._ownLogStore, now);
        await ingestOwnLogRound("ownErrorLog", errorsOn, ownErrorLog, ownErrorStore || rt._ownErrorStore, now);
      }
    },
    // 应付成本 V1-a：整站日志读取和上游价目表，给 V1-b 的结账和只读试算用
    ingestOwnLog: (own) => ownLog.ingestOnce(own),
    backfillExpectedCost,
    // 首页只读已经核验的同站额度单位，不因打开首页重新查询主站。
    cachedOwnStatus(stationId) {
      const own = upstreamStation(stationId);
      return own ? ownStatusCache.get(`${own.id}:${credentialFingerprint(own)}`)?.value || null : null;
    },
    ownLogBuckets: (stationId, fromSlotMs, toSlotMs) => (ownLogStore || rt._ownLogStore).listBuckets(stationId, fromSlotMs, toSlotMs),
    // 错误日志的小时计数（模型供需用，server/own-error-supply.js 在它上面汇总）
    ownErrorBuckets: (stationId, fromSlotMs, toSlotMs, options) => (ownErrorStore || rt._ownErrorStore).listBuckets(stationId, fromSlotMs, toSlotMs, options),
    // 站点的重试设置（错误日志读之前读到的，1 小时一读；没读到过是 null）：queryErrorSupply 的 retry 参数
    ownRetrySettings: (own) => cachedRetrySettings(rt, own),
    upstreamPricing: (station) => upstreamPricing.pricingFor(station),
    // 自营站点记不记收费记录的最近一次读取结果（{ state: on | off | denied | unavailable, reason? }），没读过是 null；设置页用
    consumeLogStatus: consumeLogStatusOf,
    // 马上再读一次站点设置（「重新检查」、设置页）；读完返回结果
    recheckConsumeLog: (own) => refreshConsumeLog(own, { force: true, always: true }),
    // 接入关联后立即在后台观测今天一次，不必等下一轮轮询。没有启动后台轮询（测试、脚本）时不观测。
    observeSoon(ruleIds) {
      if (!rt._reconciliationPollTimer || !ruleIds?.length) return null;
      return api.queryRules({ preset: "today", ruleIds }, { mode: "observe", origin: "onboarding" }).catch(() => null);
    },
    // 本站授权或渠道目录同步后，Key 目录、账号身份和结果缓存都要重新取；正在算的旧结果也作废。
    invalidateSources() {
      fixedCostFilledThrough = null;
      metadataCache.clear();
      identityCache.clear();
      keyUsageChecks.clear();
      metadataFailures.clear();
      latestToday.clear();
      // P1a 的两张表也清：渠道收费的沿用和「今天」快照的跳写都要从现读重新开始
      ownRevenueCache.clear();
      ownChannelActivity.clear(); // 减压 PR 沿用的渠道净额度记录也跟着清，不然清缓存以后还会沿用旧数据
      observationWrites.clear();
      clearBillingResults();
    },
    // 接入向导核验 Sub2API Key 时共用同一份能力存储：确认保存时按同一身份读到预览时的核验结果。
    billingCapabilityStore,
  };
  return api;
}

// 每轮结束后按当前设置排下一轮：改了刷新间隔不用重启，慢的一轮也不会和下一轮重叠。
export function startReconciliationPolling(rt, options = {}) {
  const module = (rt.reconciliation ||= createReconciliationModule(rt, options));
  if (rt._reconciliationPollTimer) return module;
  const schedule = (delayMs) => {
    rt._reconciliationPollTimer = setTimeout(tick, delayMs);
    rt._reconciliationPollTimer.unref?.();
  };
  let running = false, lastStartAt = 0;
  const tick = async () => {
    running = true;
    lastStartAt = Date.now();
    try { await module.refreshDue(undefined, { background: true }); } catch { /* 下一轮重试 */ }
    // 系统自己试读上游（身份、完整账单、时区）：到点的才读，失败按退避
    try { await (rt.autoVerify ||= createAutoVerifier(rt)).verifyDue(); } catch { /* 下一轮重试 */ }
    running = false;
    schedule(Math.max(60, Number(rt.store.settings?.refreshIntervalSec) || 60) * 1000);
  };
  // 每日利润页发现还有没读到的行：不等等待间隔走完，早点跑一轮。只在没在跑、离上一轮开始已满一个轮询间隔时踢——
  // 两轮的间隔不会比设置的刷新间隔更短，页面再怎么催、有一行一直读不到，也不会让后台多读
  rt._reconciliationPollKick = () => {
    if (running || Date.now() - lastStartAt < Math.max(60, Number(rt.store.settings?.refreshIntervalSec) || 60) * 1000) return false;
    clearTimeout(rt._reconciliationPollTimer);
    schedule(0);
    return true;
  };
  schedule(0);
  return module;
}
