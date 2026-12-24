// Start the local dev server first. Set PLAYWRIGHT_MODULE to a Playwright module
// path when it is bundled outside this project, and PLAYWRIGHT_CHANNEL=msedge
// when Chromium is unavailable locally.
import { financialSummaryFixture } from "../server/test-support/financial-summary-fixture.js";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import realTest from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import { deriveKnownChannelCoverage, summarizeReconciliationWindowGroups } from "../lib/reconciliation-view.js";
import { BINDING_COPY, CREDENTIAL_FIELDS, ONBOARDING_KEY_ONLY_MONITOR, ONBOARDING_PURPOSES, ONBOARDING_PURPOSE_HINT, ONBOARDING_PURPOSE_REQUIRED, SECRET_FIELD_TEXT, UPSTREAM_FORM_TEXT, UPSTREAM_TYPES, normalizeBatchInput } from "../lib/channel-onboarding.js";
import { ADMIN_UNMARKED, BALANCE_STATE_TEXT, EMPTY, basisText, FIXED_COST_TEXT, INCOME_UNREAD, MINUS, NO_UPSTREAM_TEXT, OWN_STATION_UNSET, OWN_STATION_UNSET_TITLE, RANGE_TEXT, formatAsOfTime, formatDayKey, RATE_UNSET_PARITY, RATE_UNSET_USD, SELL_PRICE_UNSET, formatCompact, formatRate, formatSellPrice, formatZonedDateTime, formatZonedTime, formatZonedWindow, formatMoney, refreshFailedText } from "../lib/format.js";
import { COVERAGE_ANSWERS, COVERAGE_QUESTION, INCOMPLETE_DAY_TEXT, coverageNeedsAnswer, fillIssueCopy, reconciliationChannelStatus, reconciliationIssue } from "../lib/reconciliation-contract.js";
import { DESTINATION_CHANGED, HISTORY_KEPT, testReadText, workflowAction, workflowActionMeta } from "../lib/workflow-actions.js";
import { CONSOLE_UNREACHABLE, NO_INCLUDED_GROUPS_TEXT, ERROR_CATEGORIES, describeError, errorText, failureSentence, failureText } from "../lib/error-copy.js";
import { NAV_LABELS, STATION_TABS } from "../lib/brand.js";
import { CHANNEL_TYPES } from "../lib/notify.js";
import { costBasisOf } from "../lib/profit.js";
// 成本估算、用量分析页上的字（页面文件不能导出，放在同目录的 copy.ts；node 直接读 .ts）
import { COPY as ANALYTICS_COPY } from "../app/(dashboard)/analytics/copy.ts";
import { COPY as USAGE_COPY } from "../app/(dashboard)/usage/copy.ts";
import { COPY as SETTINGS_COPY } from "../app/(dashboard)/settings/copy.ts";
import { COPY as NOTIFICATIONS_COPY } from "../app/(dashboard)/notifications/copy.ts";
import { COPY as LOGIN_COPY } from "../app/login/copy.ts";
import { COPY as USERS_COPY } from "../app/(dashboard)/users/copy.ts";
import { buildUserDetail, buildUsersView, dayGrid } from "../lib/user-ops-view.js";
import { buildChurnView, queryChurn } from "../lib/user-ops-churn.js";
import { usersResponse } from "../server/user-ops-page.js";
import { buildUserGroupPage, resolveUserGroupsWindow } from "../server/user-groups.js";
import { COPY as MODELS_COPY } from "../app/(dashboard)/models/copy.ts";
// 每日利润页上的字（一张对账表，app/(dashboard)/reconciliation/copy.ts）
import { COPY as PROFIT_COPY } from "../app/(dashboard)/reconciliation/copy.ts";

// 每一步操作的默认等待：CI 机器慢、几路同时跑时放宽到 10 秒（UI_STEP_TIMEOUT_MS），本地照旧 5 秒
const UI_STEP_TIMEOUT_MS = Number(process.env.UI_STEP_TIMEOUT_MS) || 5_000;
// 等用例自己造的 Promise（例如「页面已经发出这个请求」，在路由处理里 resolve）：Playwright 的等待管不到它，
// 页面那一下没发生就会一直等下去，整条用例卡到超时还看不出卡在哪。限时是每一步等待的 3 倍（本地 15 秒、CI 30 秒），到点报出在等什么
const WITHIN_MS = UI_STEP_TIMEOUT_MS * 3;
function within(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`等了 ${WITHIN_MS / 1000} 秒还没等到：${label}`)), WITHIN_MS); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 分几路同时跑（CI、本地测试台）：UI_SHARDS 路时按注册顺序轮流分，这一路只登记 UI_SHARD 那一份；不设就全跑
const UI_SHARD = Number(process.env.UI_SHARD || 0), UI_SHARDS = Number(process.env.UI_SHARDS || 1);
let shardIndex = 0;
const test = UI_SHARDS > 1
  ? new Proxy(realTest, { apply: (target, self, args) => (shardIndex++ % UI_SHARDS === UI_SHARD ? Reflect.apply(target, self, args) : undefined) })
  : realTest;

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
// 一个测试进程共用一个浏览器：每条用例开自己的 context（cookie、存储、时钟互不影响），用完关掉 context，
// 进程里的用例都跑完再关浏览器。原来每条用例都单独启动、关闭一次浏览器，这占了每条时间的一大块。
// 用例中途要关掉某个页面时关它的 context（page.context().close()），不要关浏览器
let sharedBrowser = null;
async function launchBrowser() {
  const current = await sharedBrowser?.catch(() => null);
  if (current?.isConnected()) return current;
  sharedBrowser = chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "chromium" });
  return sharedBrowser;
}
after(async () => { await (await sharedBrowser?.catch(() => null))?.close().catch(() => {}); });
// 走过加载的按钮：antd 按钮的加载图标退场动画常停在半截（机器忙、打包版里更常见），图标宽 0、透明，看不见，
// 却留在按钮里（aria-label="loading"），按钮已经不在加载了，无障碍名字却成了「loading 确认绑定」。
// settleButtonLookups 让 getByRole("button", { name: "…", exact: true }) 在原来的准确名字之外，只多认这一种：
// 名字是「loading 名字」、按钮又不在加载（没有 ant-btn-loading）。真在加载的按钮照旧找不到，和原来按准确名字找一样，
// 点击、isEnabled、waitFor 都会等到加载结束；用 aria-label 起名的按钮名字不受图标影响，照旧随时找得到。
// 每条用例开页面时调用（两处 newPage），新写的用例不用再记着；找按钮一律写准确名字，不另写正则
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
let buttonLookupsSettled = false;
function settleButtonLookups(page) {
  if (buttonLookupsSettled) return;
  buttonLookupsSettled = true;
  for (const proto of [Object.getPrototypeOf(page), Object.getPrototypeOf(page.locator("body")), Object.getPrototypeOf(page.frameLocator("iframe"))]) {
    const getByRole = proto.getByRole;
    proto.getByRole = function (role, options) {
      const exact = getByRole.call(this, role, options);
      if (role !== "button" || !options?.exact || typeof options.name !== "string") return exact;
      const stuck = getByRole.call(this, role, { ...options, name: new RegExp(`^loading ${escapeRegExp(options.name)}$`), exact: false });
      return exact.or(stuck.and(this.locator(":not(.ant-btn-loading)")));
    };
  }
}
const baseURL = process.env.RECONCILIATION_UI_BASE_URL || "http://127.0.0.1:3099";

for (const width of [1440, 390]) test(`上游登录续期提醒：${width}px 显示登录链接，正常和网络故障不误报`, async (t) => {
  const station = (id, code) => ({ id, name: id, type: 'sub2api-password', baseUrl: 'https://ccrouter.ai/', monitorEnabled: true,
    balance: code ? { ok: false, code, error: code, checkedAt: new Date().toISOString() } : { ok: true, remaining: 100, checkedAt: new Date().toISOString() } });
  const stations = [station('CCrouter', 'AUTHENTICATION_FAILED'), station('验证码上游', 'CAPTCHA_REQUIRED'),
    station('网络故障', 'NETWORK_UNREACHABLE'), station('正常上游')];
  const page = await openFixturePage(t, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') return fulfill(route, { username: 'fixture' });
    if (path === '/api/stations') return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === '/api/meta') return fulfill(route, { types: UPSTREAM_TYPES, rules: {} });
    if (path === '/api/reconciliation') return fulfill(route, { results: [], actions: [] });
    throw new Error('unexpected renewal fixture API: ' + path);
  }, { width, height: 900 }, false, route => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [] }), '/stations');
  const note = page.getByRole('note', { name: 'CCrouter 登录授权提醒', exact: true });
  await note.waitFor();
  await note.getByText('请登录上游后更新授权。', { exact: true }).waitFor();
  const link = note.getByRole('link', { name: '前往上游登录', exact: true });
  assert.equal(await link.getAttribute('href'), 'https://ccrouter.ai/login');
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.match(await link.getAttribute('rel'), /noopener/);
  await page.getByRole('note', { name: '验证码上游 登录授权提醒', exact: true }).waitFor();
  assert.equal(await page.getByRole('note', { name: '网络故障 登录授权提醒', exact: true }).count(), 0);
  assert.equal(await page.getByRole('note', { name: '正常上游 登录授权提醒', exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/renewal-${width}.png`, fullPage: true });
});

const window = { preset: "yesterday", startMs: 1791388800000, endMs: 1791475200000, timezone: "Asia/Shanghai" };
const billingSource = { stationId: "own-1", provider: "newapi", baseUrl: "https://own.test", accountId: "1", namespaceKey: "d1a1290bfda92d88694126df4ddb3d0f26a6cca87938341857157cd4cc399d83" };
const amountBasis = { id: "channel-billing-usd-v3", currency: "USD", billingSource: "channel-log-stat", calculationVersion: 3, conversion: "quota_per_unit" };

function rule(id, name, amount, resultWindow = window) {
  return {
    rule: { id, tokenName: name, upstreamStationId: "upstream-1", ownStationId: "own-1", ownSource: billingSource, enabled: true, billingPolicy: "immediate", costCoverage: "complete", coverageDeclaration: { answer: "none", otherUse: null, uncoveredOwnChannelIds: [] }, fixedGroup: "default", channels: [{ channelId: Number(id.slice(-1)), name: `Channel ${id}` }] },
    ownSource: billingSource, amountBasis, billingTimezone: { state: "verified", timezone: resultWindow.timezone }, scope: { scopeVersion: 1, billingEffectiveFromMs: 1791302400000, firstFullDayStartMs: 1791302400000, firstQueryableAtMs: 1791388800000 }, actions: [],
    requestedWindow: resultWindow,
    window: resultWindow,
    downstream: { state: "complete", calculationVersion: 3, billingSource: "channel-log-stat", amountUsd: amount, knownAmountUsd: amount, successfulCount: 1, expectedCount: 1, window: resultWindow, channels: [{ channelId: Number(id.slice(-1)), name: `Channel ${id}`, state: "enabled", billingState: "complete", amountUsd: amount, knownAmountUsd: amount }] },
    upstream: { state: "complete", calculationVersion: 3, amountUsd: 1, knownAmountUsd: 1, countedAmountUsd: 1, ownershipState: "unique", successfulCount: 1, expectedCount: 1, group: "default", window: resultWindow },
    calculation: { profitUsd: amount - 1, marginRate: (amount - 1) / amount },
    health: { code: "READY", issues: [] },
    lastSuccessfulAt: "2026-10-08T00:00:00.000Z",
  };
}

const configuration = {
  ownStation: { id: "own-1", cnyPerUsd: null },
  upstreams: [{ id: "upstream-1", name: "Fixture upstream" }],
  channels: [],
  rules: [rule("rule-1", "Rule A", 10).rule, rule("rule-2", "Rule B", 20).rule, rule("rule-3", "Rule C", 30).rule],
};

function response(results) {
  const rules = results.map((row) => row.rule), channels = [...new Map(rules.flatMap((row) => row.channels).map((channel) => [channel.channelId, { ...channel, status: 1 }])).values()];
  const catalogue = { ownSource: billingSource, stale: false, totalValidated: true, catalogueTotal: channels.length, channels };
  const isCompletedWindow = (range) => range.preset !== "today" && range.endMs - range.startMs >= 23 * 3600000;
  const coverage = deriveKnownChannelCoverage(catalogue, rules, results, { isCompletedWindow });
  const grouped = summarizeReconciliationWindowGroups(results, { isCompletedWindow, coverageFor: (range) => deriveKnownChannelCoverage(catalogue, rules, results, { window: range, isCompletedWindow }) });
  return { generatedAt: "2026-10-09T03:00:00.000Z", results, ...grouped, coverage, actions: [] };
}

// ---- 每日利润（一张对账表，app/(dashboard)/reconciliation）的夹具：POST /api/reconciliation/profit 的整页响应、GET …/profit/detail 的计算明细 ----
// 一行一个渠道，渠道名就叫 Rule A / Rule B…（openFixturePage 等第一行出来时找的也是它）。日子按业务时区：今天 10月9日，昨天 10月8日
const PROFIT_TZ = "Asia/Shanghai", PROFIT_TODAY = "2026-10-09", PROFIT_YESTERDAY = "2026-10-08", PROFIT_AS_OF = "2026-10-09T03:00:00.000Z";
const profitDayStart = (label) => Date.parse(`${label}T00:00:00+08:00`);
function profitRow(id, name, o = {}) {
  const channels = o.channels || [{ channelId: Number(id.slice(-1)), name }];
  const income = o.income ?? 2.5, cost = o.cost ?? 1;
  return {
    rowKey: `upstream-1:${id}`, ruleIds: [id], channels, upstream: { stationId: "upstream-1", name: "Fixture upstream", provider: "newapi" },
    key: { name, groupName: "default", groupRatio: 1, upstreamKeyUrl: null }, rates: { income: null, cost: null, costBasis: "usage" },
    startedOn: o.startedOn ?? null, startedAt: null, counted: !o.attention,
    incomeUsd: o.attention ? null : income, actualCostUsd: o.attention ? null : cost, grossProfitUsd: o.attention ? null : income - cost, uncountedIncomeUsd: o.attention ? income : null,
    attention: o.attention || null, excludedDays: o.attention ? 1 : 0,
    // 每天的小格：近 7 天——前 6 天已固定，最后一格今天
    daily: o.daily || [...["2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", PROFIT_YESTERDAY].map((day) => ({ day, state: "fixed", incomeUsd: o.dayIncome ?? 2, actualCostUsd: o.dayCost ?? 1, grossUsd: (o.dayIncome ?? 2) - (o.dayCost ?? 1) })),
      { day: PROFIT_TODAY, state: "today", incomeUsd: o.attention ? null : income, actualCostUsd: o.attention ? null : cost, grossUsd: o.attention ? null : income - cost }],
  };
}
// preset：today（默认）/ yesterday / 7d；整页的数由各行加出来，和接口一样只加算进来的行、算得出差额的行
function profitPage(rows, o = {}) {
  const preset = o.preset || "today", today = preset === "today" || preset === "7d";
  const range = preset === "yesterday" ? { preset, startMs: profitDayStart(PROFIT_YESTERDAY), endMs: profitDayStart(PROFIT_TODAY), timezone: PROFIT_TZ }
    : preset === "7d" ? { preset, startMs: profitDayStart("2026-10-03"), endMs: Date.parse(PROFIT_AS_OF), timezone: PROFIT_TZ }
    : { preset: o.customPreset || preset, startMs: o.startMs ?? profitDayStart(PROFIT_TODAY), endMs: o.endMs ?? Date.parse(PROFIT_AS_OF), timezone: PROFIT_TZ };
  const counted = rows.filter((row) => row.counted);
  const sum = (list, pick) => list.reduce((total, item) => total + (pick(item) || 0), 0);
  const channelCount = (list) => sum(list, (row) => row.channels.length);
  const incomeUsd = counted.length ? sum(counted, (row) => row.incomeUsd) : null, actualCostUsd = counted.length ? sum(counted, (row) => row.actualCostUsd) : null;
  return {
    range, today: PROFIT_TODAY, dayCounts: preset === "yesterday" ? { fixed: 1, reading: 0, today: 0 } : preset === "7d" ? { fixed: 6, reading: 0, today: 1 } : { fixed: 0, reading: 0, today: 1 },
    pageTotals: { incomeUsd, actualCostUsd, grossProfitUsd: incomeUsd == null ? null : incomeUsd - actualCostUsd, grossMarginRate: incomeUsd ? (incomeUsd - actualCostUsd) / incomeUsd : null },
    counts: { channels: channelCount(rows), countedChannels: channelCount(counted), attentionChannels: channelCount(rows.filter((row) => row.attention)) },
    gapThreshold: { usd: 0.05, rate: 0.02 }, rows, asOf: o.asOf || PROFIT_AS_OF, tz: PROFIT_TZ, displayCurrency: "USD", fixedCostUsd: o.fixedCostUsd ?? 0.5, netProfitUsd: incomeUsd == null ? null : incomeUsd - actualCostUsd - (o.fixedCostUsd ?? 0.5),
    ownIncomeUnavailable: o.ownIncomeUnavailable || null, unlinkedChannelCount: o.unlinked ?? 0, rateUnset: o.rateUnset || [], fixedOffProfitStations: [],
  };
}
function profitDetail(o = {}) {
  return { day: PROFIT_YESTERDAY, settled: true, income: { usd: 2.5, adminUsage: { usd: 0.12, deducted: "all" }, byChannel: [{ channelId: 1, usd: 2.5 }] },
    expected: { usd: 1, reason: null, groupName: "default", groupRatio: 1, segments: [], byModel: [{ model: "gpt-4o", upstreamModel: null, requests: 3, inputTokens: 600000, outputTokens: 120000, cacheReadTokens: 0, cacheWriteTokens: 0, pricesPerMillion: { input: 2.5, output: 10, cacheRead: null, cacheWrite: null }, beforeRatioUsd: 1, usd: 1 }], missingPriceModels: [], byChannel: [], tokens: 720000 },
    actual: { usd: 1.2, keyName: "Rule A" }, gap: { usd: 0.2, rate: 0.2, state: "over" }, grossProfitUsd: 1.3, fixedAt: "2026-10-09T00:05:00.000Z", revisions: 1, ...o };
}
// 昨天（全固定）的三行（差额对不对得上在计算明细里看，见 profitDetail）
const yesterdayRows = () => [profitRow("rule-1", "Rule A", { cost: 1.2 }), profitRow("rule-2", "Rule B", { cost: 1.01 }), profitRow("rule-3", "Rule C", { cost: 0.9 })];
const todayRows = () => [profitRow("rule-1", "Rule A"), profitRow("rule-2", "Rule B"),
  // 今天 9:30 才开始算的新渠道：昨天还没开始算
  { ...profitRow("rule-3", "Rule C"), startedOn: PROFIT_TODAY, startedAt: Date.parse("2026-10-09T01:30:00.000Z") }];
const profitConfiguration = (rows) => ({ ...configuration, ownStation: { id: "own-1", cnyPerUsd: 7 }, rules: rows.map((row) => ({ id: row.ruleIds[0], tokenName: row.key.name, upstreamStationId: "upstream-1", ownStationId: "own-1", enabled: true, archivedAt: null, timezone: PROFIT_TZ, channels: row.channels })) });
// 打开每日利润页：记下整页请求的 body（profitReads）、/query 的 body（queries）、计算明细的参数（detailReads）；pageOf(body) 按请求的范围给整页
async function openDailyPage(t, options = {}) {
  const profitReads = [], queries = [], detailReads = [], historyRequests = [], rows = options.rows || todayRows();
  const pageOf = options.pageOf || ((body) => body.preset === "yesterday" ? profitPage(yesterdayRows(), { preset: "yesterday" }) : profitPage(rows, { preset: body.preset === "7d" || body.preset === "month" ? "7d" : "today", customPreset: body.preset, ...(body.preset === "custom" ? { startMs: body.startMs, endMs: body.endMs } : {}), ...options.pageOptions }));
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/reconciliation/configuration") return options.readConfig ? options.readConfig(route) : fulfill(route, options.configuration || profitConfiguration(rows));
    if (url.pathname === "/api/settings") return fulfill(route, { settings: {}, tz: PROFIT_TZ, ownLog: options.ownLog ?? null });
    // 侧栏数需处理的条数
    if (url.pathname === "/api/reconciliation" && method === "GET") return fulfill(route, { actions: [] });
    if (url.pathname === "/api/reconciliation/profit") { const body = route.request().postDataJSON(); profitReads.push(body); return options.profit ? options.profit(route, body, profitReads.length) : fulfill(route, pageOf(body)); }
    if (url.pathname === "/api/reconciliation/history") { const body = route.request().postDataJSON(); historyRequests.push(body); return options.history ? options.history(route, body) : fulfill(route, { queued: 0, pending: 0 }); }
    if (url.pathname === "/api/reconciliation/query") { const body = route.request().postDataJSON(); queries.push(body); return options.query ? options.query(route, body) : fulfill(route, { results: [] }); }
    if (url.pathname === "/api/reconciliation/profit/detail") { const params = Object.fromEntries(url.searchParams); detailReads.push(params); return options.detail ? options.detail(route, params) : fulfill(route, profitDetail({ day: params.day })); }
    // 手动选 Key：默认没有（目录没读到），用例里传 channelOptions 才出下拉框
    if (url.pathname === "/api/reconciliation/channels/options") return fulfill(route, options.channelOptions || { ok: false, code: "CHANNEL_CATALOGUE_STALE" });
    if (options.extraAPI) return options.extraAPI(route, url.pathname);
    throw new Error("unexpected daily fixture API: " + url.pathname);
  }, options.viewport, options.clock, null, options.path, options.supplierView, options.startWithError);
  return { page, profitReads, queries, detailReads, historyRequests };
}
test("每日利润可查看缺少上游开关记录的业务日，显示历史账单原值", async t => {
  const { page } = await openDailyPage(t, { pageOf: () => ({ ...profitPage(todayRows()), legacyInclusionDays: ["2026-10-07", "2026-10-08"] }) });
  const income = page.locator(".jy-profit-metric__value").first();
  const before = await income.innerText();
  assert.equal(before, "$7.50");
  await page.getByRole("button", { name: "有 2 天的「算进利润」设置待核", exact: true }).click();
  await page.getByText("2026-10-07、2026-10-08", { exact: true }).waitFor();
  await page.getByText(PROFIT_COPY.notice.legacyAmounts, { exact: true }).waitFor();
  assert.equal(await income.innerText(), before);
});

test("每日利润首次读配置失败，重试后恢复范围、手动刷新和前台轮询", async t => {
  let configs = 0;
  const { page, profitReads } = await openDailyPage(t, { startWithError: true, clock: Date.parse(PROFIT_AS_OF),
    readConfig: route => ++configs === 1 ? failJSON(route, 503, { error: "配置未就绪" }) : fulfill(route, profitConfiguration(todayRows())) });
  await page.getByRole("button", { name: REFRESH, exact: true }).click();
  await page.locator(".jy-profit-metric").first().waitFor();
  assert.equal(configs, 2);
  await page.getByRole("button", { name: "选择时间范围", exact: true }).waitFor();
  const manual = page.waitForResponse(res => res.url().includes("/api/reconciliation/profit") && res.request().postDataJSON()?.forceToday === true);
  await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  await manual;
  const auto = page.waitForResponse(res => res.url().includes("/api/reconciliation/profit") && res.request().postDataJSON()?.refreshToday === true && !res.request().postDataJSON()?.forceToday);
  await page.clock.fastForward(120000);
  await auto;
  assert.ok(profitReads.length >= 3);
});

test("退出登录请求失败时保留当前页面，重试成功后打开登录页", async t => {
  let attempts = 0;
  const { page } = await openDailyPage(t, { extraAPI: (route, path) => {
    if (path !== "/api/auth/logout") throw new Error("unexpected API: " + path);
    assert.equal(route.request().method(), "POST");
    return ++attempts === 1 ? failJSON(route, 503, { error: "未能退出" }) : fulfill(route, { ok: true });
  } });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.getByRole("button", { name: "账号菜单，当前账号 fixture", exact: true }).click();
    await page.getByRole("menuitem", { name: "退出登录", exact: true }).click();
    if (attempt === 1) {
      await page.locator(".ant-message").getByText(/退出登录失败/).waitFor();
      assert.equal(new URL(page.url()).pathname, "/reconciliation");
    }
  }
  await page.waitForURL(url => url.pathname === "/login");
  assert.equal(attempts, 2);
});

test("会话已过期时退出直接打开登录页", async t => {
  const { page } = await openDailyPage(t, { extraAPI: (route, path) => {
    if (path !== "/api/auth/logout") throw new Error("unexpected API: " + path);
    return failJSON(route, 401, { error: "未登录" });
  } });
  await page.getByRole("button", { name: "账号菜单，当前账号 fixture", exact: true }).click();
  await page.getByRole("menuitem", { name: "退出登录", exact: true }).click();
  await page.waitForURL(url => url.pathname === "/login");
  await page.getByRole("heading", { name: LOGIN_COPY.title }).waitFor();
});

// 页面上的字都来自 copy.ts（页面文件不能导出）和共用的常量，这里只填夹具的数
const metricOf = (page, title) => page.locator(".jy-profit-metric").filter({ has: page.getByText(title, { exact: true }) });
const rowOf = (page, name) => page.locator(`.jy-profit-row[data-row-key]`).filter({ has: page.locator(".jy-profit-row__line strong", { hasText: name }) });
const cardOf = (page, name) => page.locator(".jy-profit-card").filter({ has: page.locator(".jy-profit-card__head strong", { hasText: name }) });
// 渠道名字后面的感叹号和点开的气泡
const bangOf = (scope, name) => scope.getByRole("button", { name: new RegExp(`^${escapeRegExp(name)}：`) });
const presets = (page) => page.getByRole("group", { name: PROFIT_COPY.rangeLabel, exact: true });

for (const viewport of [undefined, { width: 768, height: 900 }, { width: 390, height: 844 }]) {
  test(`供应商合计先显示，展开查看三组 Key；刷新当前范围且保留展开（${viewport ? `屏宽 ${viewport.width}` : "桌面"}）`, async (t) => {
    const { page, profitReads, queries } = await openDailyPage(t, { supplierView: true, viewport });
    const supplier = page.locator('[data-supplier-id="upstream-1"]');
    await supplier.getByText("$7.50", { exact: true }).waitFor();
    await supplier.getByText("$3.00", { exact: true }).waitFor();
    const toggle = supplier.getByRole("button", { name: /Fixture upstream/ });
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    assert.equal(await page.locator(viewport ? ".jy-profit-supplier-items > li" : ".jy-profit-supplier-item").count(), 3);
    await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.jy-refresh.is-loading'));
    assert.deepEqual(profitReads.at(-1), { preset: "today", refreshToday: true, forceToday: true });
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.deepEqual(queries, [], "刷新不提交历史重结");
    if (viewport) {
      await page.getByRole("combobox", { name: "对账排序", exact: true }).click();
      await page.getByText("收入 ↑", { exact: true }).click();
      await page.getByRole("combobox", { name: "对账排序", exact: true }).click();
      await page.getByText("收入 ↓", { exact: true }).click();
      assert.ok((await page.locator('.jy-profit-mobile-sort').innerText()).includes("收入 ↓"));
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "页面不横向溢出");
  });
}

test("今日现读较慢时先显示缓存，读完替换金额并显示两侧真实截止时间", async (t) => {
  let release = () => {}, started = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const reading = new Promise((resolve) => { started = resolve; });
  const cached = profitPage(todayRows());
  cached.timing = { provisional: true, incomeThroughMs: Date.parse(PROFIT_AS_OF) - 7 * 60000, costThroughMs: Date.parse(PROFIT_AS_OF) - 2 * 60000 };
  const { page, profitReads } = await openDailyPage(t, { supplierView: true, profit: async (route, body) => {
    if (!body.refreshToday) return fulfill(route, cached);
    started(); await gate;
    const fresh = profitPage(todayRows().map((row) => ({ ...row, incomeUsd: 10, grossProfitUsd: 9 })));
    fresh.timing = { provisional: true, incomeThroughMs: Date.parse(PROFIT_AS_OF), costThroughMs: Date.parse(PROFIT_AS_OF) };
    return fulfill(route, fresh);
  } });
  await within(reading, "今日最新汇总开始读取");
  await metricOf(page, "收入").getByText("$7.50", { exact: true }).waitFor();
  await page.locator(".jy-profit-timing").getByText(/收入截至/).waitFor();
  release();
  await metricOf(page, "收入").getByText("$30.00", { exact: true }).waitFor();
  assert.deepEqual(profitReads, [{ preset: "today" }, { preset: "today", refreshToday: true }]);
});
const pickPreset = async (page, label) => {
  await page.getByRole("button", { name: "选择时间范围", exact: true }).click();
  await presets(page).getByRole("button", { name: label, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: PROFIT_COPY.customRangeLabel, exact: true });
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
};

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 800 }]) {
  test(`日期弹窗：快捷范围和手动时间确认后才查询，取消不改变当前范围（${viewport.width}）`, async (t) => {
    const { page, profitReads, historyRequests } = await openDailyPage(t, { viewport });
    const trigger = page.getByRole("button", { name: "选择时间范围", exact: true });
    await trigger.getByText("2026-10-09", { exact: true }).first().waitFor();
    const before = profitReads.length;
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: PROFIT_COPY.customRangeLabel, exact: true });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "昨天", exact: true }).click();
    assert.equal(profitReads.length, before, "快捷选项只改变草稿");
    assert.deepEqual(historyRequests, []);
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(profitReads.length, before);
    await trigger.click();
    assert.equal(await dialog.getByLabel("起始时间", { exact: true }).inputValue(), "2026-10-09T00:00");
    await dialog.getByLabel("起始时间", { exact: true }).fill("2026-10-07T00:00");
    await dialog.getByLabel("结束时间", { exact: true }).fill("2026-10-09T00:00");
    assert.equal(profitReads.length, before);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "打开弹窗不横向溢出");
    await page.waitForFunction(() => {
      const root = document.querySelector('.jy-time-range-popup'), panel = root?.querySelector('[role="dialog"]');
      return root && getComputedStyle(root).opacity === "1" && panel?.getBoundingClientRect().width > 200;
    });
    const box = await dialog.boundingBox();
    assert.ok(box.width > 200 && box.height > 150 && box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height, `弹窗完整留在屏幕内 ${JSON.stringify(box)}`);
    if (process.env.UI_SHOT_DIR) {
      await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-date-open-${viewport.width}.png` });
    }
    await dialog.getByRole("button", { name: "确认", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    const expected = { preset: "custom", startMs: profitDayStart("2026-10-07"), endMs: profitDayStart(PROFIT_TODAY) };
    assert.deepEqual(profitReads.at(-1), expected);
    assert.deepEqual(historyRequests, [expected]);
  });
}

test("日期弹窗：错误起止时间就近提示；Esc 关闭并返回范围按钮，原查询继续自动更新", async (t) => {
  const { page, profitReads } = await openDailyPage(t, { clock: Date.parse(PROFIT_AS_OF) });
  const trigger = page.getByRole("button", { name: "选择时间范围", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: PROFIT_COPY.customRangeLabel, exact: true });
  await dialog.getByLabel("起始时间", { exact: true }).fill("2026-10-09T10:00");
  await dialog.getByLabel("结束时间", { exact: true }).fill("2026-10-09T09:00");
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await dialog.getByRole("alert").getByText("请选择有效的起止时间，结束时间须晚于开始时间。", { exact: true }).waitFor();
  assert.equal(profitReads.length, 1);
  const polled = page.waitForResponse((response) => response.url().endsWith("/api/reconciliation/profit") && response.request().postDataJSON()?.refreshToday === true);
  await page.clock.fastForward(61000); await polled;
  assert.equal(await dialog.getByLabel("起始时间", { exact: true }).inputValue(), "2026-10-09T10:00", "自动刷新不重置正在编辑的草稿");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
  await page.locator('.jy-freshness[title="数据每 1 分钟自动刷新"]').waitFor();
});

test("每日利润默认打开今天：整页一次 POST /profit；页顶一句；四个数；今天不画柱状图；渠道表五列、按毛利从高到低、亏钱标红；合计等于顶上的数；最底下一句没绑定的渠道", async (t) => {
  const rows = [profitRow("rule-1", "Rule A", { income: 2.5, cost: 1 }), profitRow("rule-2", "Rule B", { income: 5, cost: 1 }), profitRow("rule-3", "Rule C", { income: 1, cost: 2 })];
  const { page, profitReads, queries } = await openDailyPage(t, { rows, pageOptions: { unlinked: 2 } });
  assert.deepEqual(profitReads, [{ preset: "today" }]); assert.equal(queries.length, 0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".jy-profit-caption").getByText("10月9日 0:00–11:00 · " + PROFIT_COPY.todayCaption, { exact: true }).waitFor();
  // 四个数：收入、上游成本、毛利、毛利率（和合计行同一份）
  const four = async () => page.locator(".jy-profit-metric").evaluateAll((nodes) => nodes.map((node) => [node.querySelector("dt").textContent, node.querySelector("dd").textContent]));
  assert.deepEqual(await four(), [["收入", "$8.50"], ["上游成本", "$4.00"], ["毛利", "$4.50"], ["毛利率", "52.9%"]]);
  assert.equal(await page.locator(".jy-profit-chart").count(), 0, "只有今天：不画每天的毛利");
  const headers = await page.locator(".jy-profit-table thead th").allInnerTexts();
  assert.deepEqual(headers.map((text) => text.replace(/\s+/g, "")), ["渠道", "收入", "上游成本", "毛利", "毛利率", ""], "没点过表头不画箭头；看一天最后一列是「计算明细」（表头不写字）");
  assert.deepEqual(await page.locator(".jy-profit-row__line strong").allInnerTexts(), ["Rule B", "Rule A", "Rule C"], "默认按毛利从高到低");
  assert.deepEqual(await page.locator(".jy-profit-group__title").allInnerTexts(), [PROFIT_COPY.table.groupIdle(3)], "今天分组：这几个渠道最近 1 小时都没收入");
  // 名字下面小字写「上游 · Key ×倍率」；没有分组、差额、选 Key
  await rowOf(page, "Rule A").getByText("Fixture upstream · Rule A ×1.0", { exact: true }).waitFor();
  assert.equal(await page.getByText(/Key|分组|差额|应付成本|对不上/).count(), 0);
  // 亏钱的毛利、毛利率标红
  assert.equal(await rowOf(page, "Rule C").locator(".jy-profit-neg").count(), 2); assert.equal(await rowOf(page, "Rule B").locator(".jy-profit-neg").count(), 0);
  const totals = page.locator(".jy-profit-totals");
  assert.deepEqual((await totals.locator("td").allInnerTexts()).map((text) => text.trim()), [PROFIT_COPY.table.totals(3), "$8.50", "$4.00", "$4.50", "52.9%", ""]);
  await page.locator(".jy-profit-notes").getByText(PROFIT_COPY.notice.unlinked(2), { exact: false }).waitFor();
  assert.equal(await page.locator(".jy-profit-notes").getByRole("link", { name: PROFIT_COPY.table.goUpstreams, exact: true }).getAttribute("href"), "/stations");
  // 没有以前的东西：每日记录按钮、选 Key、还没算利润的渠道
  assert.equal(await page.getByRole("button", { name: "以前的每日记录", exact: true }).count(), 0); assert.equal(await page.getByText("还没算利润的渠道", { exact: true }).count(), 0);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-today-1440x900.png` });
});

test("近 7 天：每天的毛利小柱状图（今天浅色、悬停看那天四个数）；多天的行点不开；点表头换排法", async (t) => {
  const rows = [profitRow("rule-1", "Rule A", { income: 2.5, cost: 1 }), profitRow("rule-2", "Rule B", { income: 5, cost: 1 }), profitRow("rule-3", "Rule C", { income: 1, cost: 2 })];
  const { page, detailReads, profitReads } = await openDailyPage(t, { rows, pageOf: (body) => profitPage(rows, { preset: "7d", customPreset: body.preset }) });
  await pickPreset(page, PROFIT_COPY.presets["7d"]);
  await page.locator(".jy-profit-caption").getByText(`10月3日–10月9日 · ${PROFIT_COPY.daysFixed(6)}，${PROFIT_COPY.todayLive}`, { exact: true }).waitFor();
  assert.deepEqual(profitReads.at(-1), { preset: "7d" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const chart = page.locator(".jy-profit-chart"); await chart.getByText(PROFIT_COPY.chart.title, { exact: true }).waitFor(); await chart.getByText(PROFIT_COPY.chart.legend, { exact: true }).waitFor();
  const bars = chart.locator("g[data-day]"); assert.equal(await bars.count(), 7);
  assert.deepEqual(await bars.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-light"))), ["0", "0", "0", "0", "0", "0", "1"], "已固定的 6 天深色，今天浅色");
  // 悬停 10月8日：四个数是各渠道这天的相加（每个渠道这天收入 $2.00、成本 $1.00）
  await bars.nth(5).hover();
  const tip = page.getByRole("tooltip"); await tip.getByText("10月8日 周四 · 已固定", { exact: true }).waitFor();
  assert.deepEqual((await tip.locator(".t-row").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim()), ["收入 $6.00", "上游成本 $3.00", "毛利 $3.00", "毛利率 50.0%"]);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-7d-1440x900.png` });
  await page.mouse.move(5, 5);
  // 多天：没有小表、没有「计算明细」，行点不了；没有分组标题
  assert.equal(await page.locator(".jy-profit-row.is-clickable").count(), 0); assert.equal(await page.locator(".jy-profit-days").count(), 0);
  assert.equal(await page.getByRole("button", { name: new RegExp(PROFIT_COPY.table.day.detail) }).count(), 0); assert.equal(await page.locator(".jy-profit-group__title").count(), 0);
  await rowOf(page, "Rule B").click(); assert.equal(await page.getByRole("dialog").count(), 0); assert.deepEqual(detailReads, []);
  // 点表头换排法：上游成本从大到小、再点从小到大；点了表头就是平铺排
  const order = () => page.locator(".jy-profit-row__line strong").allInnerTexts();
  assert.deepEqual(await order(), ["Rule B", "Rule A", "Rule C"]);
  await page.locator(".jy-profit-table > thead").getByRole("button", { name: PROFIT_COPY.table.col.actual }).click();
  assert.deepEqual(await order(), ["Rule C", "Rule A", "Rule B"], "成本 2、1、1：C 在前，一样的按名字");
  await page.locator(".jy-profit-table > thead").getByRole("button", { name: new RegExp(PROFIT_COPY.table.col.actual) }).click();
  assert.equal(await page.locator(".jy-profit-table > thead th").filter({ hasText: PROFIT_COPY.table.col.actual }).getAttribute("aria-sort"), "ascending");
  assert.equal(profitReads.length, 2, "排序不再请求");
});

test("需处理的渠道：名字后面一个感叹号（点它不打开计算明细），点开写原因加按钮，按钮和文案从问题码来；收入照写、别的写「—」、不进合计；页顶一句点出有几个渠道没算进来；「重新读取」只读这一行再读整页", async (t) => {
  const attention = { code: "KEY_INVALID_OR_DENIED", title: reconciliationIssue("KEY_INVALID_OR_DENIED").title, detail: reconciliationIssue("KEY_INVALID_OR_DENIED").detail, action: workflowAction("update_authorization", { stationId: "upstream-1" }), fromDay: "2026-10-01", moreCount: 1 };
  const retryable = { ...attention, code: "OWN_BILLING_UNAVAILABLE", title: reconciliationIssue("OWN_BILLING_UNAVAILABLE").title, detail: "", action: workflowAction("retry_bill", { ruleId: "rule-3", window }, { code: "WAITING_FOR_BILL" }), moreCount: 0 };
  const rows = [profitRow("rule-1", "Rule A", { cost: 1.2 }), profitRow("rule-2", "Rule B", { attention }), profitRow("rule-3", "Rule C", { attention: retryable })];
  const { page, queries, profitReads } = await openDailyPage(t, { rows, pageOf: () => profitPage(rows, { preset: "yesterday" }) });
  await pickPreset(page, PROFIT_COPY.presets.yesterday);
  await page.locator(".jy-profit-caption").getByText("10月8日 周四 · " + PROFIT_COPY.fixed + " · " + PROFIT_COPY.caption.attention(2), { exact: true }).waitFor();
  const rowA = rowOf(page, "Rule A"), rowB = rowOf(page, "Rule B");
  assert.equal(await bangOf(rowA, "Rule A").count(), 0, "没有需处理的渠道没有感叹号");
  // 收入照写，上游成本、毛利、毛利率写「—」；合计只有算进来的那一个
  await rowB.getByText("$2.50", { exact: true }).waitFor(); assert.equal(await rowB.locator(".jy-profit-num").filter({ hasText: EMPTY }).count(), 3);
  const totals = page.locator(".jy-profit-totals"); await totals.getByText(PROFIT_COPY.table.totals(1), { exact: true }).waitFor();
  // 点感叹号：不展开这一行；气泡里是标题、说明（和还有几个问题）、按钮
  await bangOf(rowB, "Rule B").click();
  const pop = page.locator(".jy-issue-pop"); await pop.waitFor();
  if (process.env.UI_SHOT_DIR) { await page.setViewportSize({ width: 1440, height: 900 }); await page.mouse.move(700, 700); await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-attention-1440x900.png` }); }
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await pop.locator("b").innerText(), attention.title); await pop.getByText(`${attention.detail}。${PROFIT_COPY.attention.more(1)}`, { exact: true }).waitFor();
  assert.equal(await pop.getByRole("link", { name: `${UPDATE_AUTH} Rule B`, exact: true }).getAttribute("href"), attention.action.href);
  await page.locator(".jy-profit-caption").click(); await pop.waitFor({ state: "hidden" });
  // 「重新读取」：只带这一行的绑定、带 observe，然后再读整页
  await bangOf(page.locator(".jy-profit-row[data-row-key]").filter({ hasText: "Rule C" }), "Rule C").click();
  await page.locator(".jy-issue-pop").getByRole("button", { name: `${RETRY} Rule C`, exact: true }).click(); await page.waitForFunction(() => !document.querySelector(".ant-btn-loading"));
  assert.deepEqual(queries, [{ preset: "custom", startMs: window.startMs, endMs: window.endMs, ruleIds: ["rule-3"], observe: true }]); assert.ok(profitReads.length >= 2);
});

test("空和出错：还没有在算利润的渠道时表的位置写一句加「去上游资源」（没设置自营站点时是「设置自营站点」）；刷新失败页顶一条、下面照旧显示上次的数；读不到自营站点的收入时页顶一条", async (t) => {
  const empty = await openDailyPage(t, { rows: [], pageOf: () => profitPage([]), path: "/reconciliation" });
  await empty.page.getByText(PROFIT_COPY.table.emptyTitle, { exact: true }).waitFor(); await empty.page.getByText(PROFIT_COPY.table.emptyDesc, { exact: true }).waitFor();
  assert.equal(await empty.page.getByRole("link", { name: PROFIT_COPY.table.goUpstreams, exact: true }).getAttribute("href"), "/stations"); assert.equal(await empty.page.locator(".jy-profit-summary").count(), 0);
  const unset = await openDailyPage(t, { rows: [], pageOf: () => profitPage([]), configuration: { ...configuration, ownStation: null, rules: [] }, path: "/reconciliation" });
  await unset.page.getByRole("link", { name: PROFIT_COPY.table.setupOwnStation, exact: true }).waitFor();
  // 刷新失败：第一次读到，刷新时 503
  let fail = false;
  const failing = await openDailyPage(t, { profit: (route, body) => fail ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "fixture reload failed" }) }) : fulfill(route, profitPage(todayRows())) });
  fail = true; await failing.page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  await failing.page.locator(".jy-banner").getByText(refreshFailedText(Date.parse(PROFIT_AS_OF), PROFIT_TZ), { exact: true }).waitFor(); await rowOf(failing.page, "Rule A").getByText("$2.50", { exact: true }).waitFor();
  assert.deepEqual(failing.queries, []);
  assert.deepEqual(failing.profitReads.at(-1), { preset: "today", refreshToday: true, forceToday: true });
  // 读不到自营站点的收入：和运营总览同一句，收入、毛利写「—」，上游成本照常
  const rows = todayRows().map((row) => ({ ...row, incomeUsd: null, grossProfitUsd: null }));
  const unread = await openDailyPage(t, { rows, pageOf: () => ({ ...profitPage(rows, { ownIncomeUnavailable: { code: "OWN_INCOME_UNCONFIRMED" } }), pageTotals: { incomeUsd: null, actualCostUsd: 3, grossProfitUsd: null, grossMarginRate: null }, netProfitUsd: null }) });
  await unread.page.locator(".jy-banner").getByText(`${INCOME_UNREAD.title}：${describeError({ code: "OWN_INCOME_UNCONFIRMED" }).text}。`, { exact: true }).waitFor();
  await rowOf(unread.page, "Rule A").getByText("$1.00", { exact: true }).waitFor(); assert.equal(await rowOf(unread.page, "Rule A").locator(".jy-profit-num").filter({ hasText: EMPTY }).count(), 3); // 收入读不到：收入、毛利、毛利率三格「—」
});

test("表下面一行：还没算利润的渠道、没设置汇率、收费记录读到哪儿了（落后 1 小时以上才写，链到系统设置）", async (t) => {
  const { page } = await openDailyPage(t, { pageOptions: { unlinked: 2, rateUnset: [{ id: "upstream-1", name: "Fixture upstream" }] }, ownLog: { coveredToMs: Date.parse(PROFIT_AS_OF) - 2 * 3600000, behindMs: 2 * 3600000 } });
  const notes = page.locator(".jy-profit-notes"); await notes.locator("span", { hasText: PROFIT_COPY.notice.unlinked(2) }).waitFor(); assert.equal(await notes.getByText(RATE_UNSET_USD, { exact: true }).count(), 0);
  await notes.locator("span", { hasText: /自营站点的收费记录读得慢，只读到 (10月9日 )?9:00，这以后的应付成本还没算。/ }).waitFor(); assert.equal(await notes.getByRole("link", { name: PROFIT_COPY.notice.goSettings, exact: true }).getAttribute("href"), "/settings");
  const fresh = await openDailyPage(t, { ownLog: { coveredToMs: Date.parse(PROFIT_AS_OF) - 60000, behindMs: 60000 } }); await rowOf(fresh.page, "Rule A").waitFor(); assert.equal(await fresh.page.locator(".jy-profit-notes").count(), 0);
});

test("手机 375：四个数两个一排；柱状图；一个渠道一张卡片（收入、上游成本、毛利、毛利率）；看一天时点整张卡片打开计算明细（整屏）；不横向滚动", async (t) => {
  const rows = [profitRow("rule-1", "Rule A", { income: 2.5, cost: 1 }), profitRow("rule-2", "Rule B", { income: 5, cost: 1 })];
  const { page, detailReads } = await openDailyPage(t, { rows, viewport: { width: 375, height: 812 }, pageOf: (body) => profitPage(rows, { preset: body.preset === "yesterday" ? "yesterday" : "7d", customPreset: body.preset }) });
  await pickPreset(page, PROFIT_COPY.presets["7d"]);
  await page.locator(".jy-profit-chart").waitFor(); assert.equal(await page.locator(".jy-profit-table").count(), 0);
  const metrics = await page.locator(".jy-profit-metric").evaluateAll((nodes) => nodes.map((node) => { const r = node.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; }));
  assert.equal(metrics[0][1], metrics[1][1], "第一排两个"); assert.equal(metrics[2][1], metrics[3][1], "第二排两个"); assert.ok(metrics[2][1] > metrics[0][1]);
  const cardB = cardOf(page, "Rule B"); await cardB.getByText("$4.00", { exact: true }).waitFor(); await cardB.getByText("$5.00", { exact: true }).waitFor(); await cardB.getByText("$1.00", { exact: true }).waitFor(); await cardB.getByText("80.0%", { exact: true }).waitFor(); await cardB.getByText("Fixture upstream · Rule B ×1.0", { exact: true }).waitFor();
  assert.deepEqual(await page.locator(".jy-profit-card__head strong").allInnerTexts(), ["Rule B", "Rule A"], "按毛利从高到低");
    assert.equal(await page.getByRole("button", { name: new RegExp(PROFIT_COPY.table.day.detail) }).count(), 0, "多天：卡片上没有「计算明细」"); assert.equal(await page.locator(".jy-profit-card__chev").count(), 0, "多天：没有「›」、卡片点不开");
  await pickPreset(page, PROFIT_COPY.presets.yesterday);
  await cardOf(page, "Rule B").locator(".jy-profit-card__head strong").click(); // 看一天时点整张卡片
  const drawer = page.getByRole("dialog", { name: PROFIT_COPY.detail.title("Rule B", "10月8日"), exact: true }); await drawer.waitFor();
  assert.deepEqual(detailReads, [{ ruleIds: "rule-2", day: PROFIT_YESTERDAY }]);
  assert.ok((await page.locator(".ant-drawer-content-wrapper").filter({ has: drawer }).boundingBox()).width >= 374);
  await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px document root overflows horizontally");
  if (process.env.UI_SHOT_DIR) { await cardB.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-375x812-expand.png` }); await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-375x812.png` }); }
});


// ---- 按 Key 算利润（PR3 接口形状：渠道一行，keys[] 一把一项；夹具先写死，接口合并后换成真的）----
const fixtureKey = (name, o = {}) => ({ tokenId: name, name, upstream: { stationId: "upstream-1", name: "Fixture upstream", provider: "newapi" }, state: "active", firstDay: PROFIT_TODAY, lastDay: PROFIT_TODAY, days: 1, ratio: 0.5, ratioKind: "group",
  costUsd: 1, rawUsd: 2, incomeUsd: 2.5, incomeBasis: "single", grossProfitUsd: 1.5, grossMarginRate: 0.6, pendingDays: 0, ...o });
const keyedRows = () => [
  { ...profitRow("rule-1", "Rule A", { income: 2.5, cost: 1 }), bound: true, activeNow: true, keys: [fixtureKey("oai-A")] },
  // Rule B 今天用了两把 Key：原价用量 2 : 3，收入 6 按 40% / 60% 分，成本 = 原价用量 × 倍率
  { ...profitRow("rule-2", "Rule B", { income: 6, cost: 3.4 }), bound: true, activeNow: false, keys: [fixtureKey("oai-16", { incomeUsd: 2.4, costUsd: 1, rawUsd: 2, grossProfitUsd: 1.4, incomeBasis: "raw" }), fixtureKey("oai-01", { state: "swapped", ratio: 0.8, incomeUsd: 3.6, costUsd: 2.4, rawUsd: 3, grossProfitUsd: 1.2, incomeBasis: "raw" })] },
  { ...profitRow("rule-3", "Rule C", { income: 1, cost: 0.5 }), bound: false, unboundOn: PROFIT_TODAY, activeNow: false, keys: [fixtureKey("oai-C", { state: "unbound", incomeUsd: 1, costUsd: 0.5 })] },
];
const keyRowsBackground = (page) => page.locator(".jy-profit-keyrow td").first().evaluate((node) => getComputedStyle(node).backgroundColor);
const keyedDetail = () => profitDetail({ day: PROFIT_TODAY, keyChangeRatioDiffers: true, swappedUpstream: false,
  income: { usd: 6, adminUsage: { usd: 0, deducted: "all" }, byChannel: [{ channelId: 2, usd: 6 }] }, actual: { usd: 3.4, keyName: "oai-16" }, grossProfitUsd: 2.6,
  keys: [fixtureKey("oai-16", { incomeUsd: 2.4, costUsd: 1, rawUsd: 2, grossProfitUsd: 1.4 }), fixtureKey("oai-01", { ratio: 0.8, incomeUsd: 3.6, costUsd: 2.4, rawUsd: 3, grossProfitUsd: 1.2 })], split: { basis: "raw", shares: [{ tokenId: "oai-16", percent: 40 }, { tokenId: "oai-01", percent: 60 }] } });

test("按 Key 算利润（电脑）：今天分「有收入 / 没收入 / 已解绑」三组；只有一把 Key 的写小字、两把以上下面挂 Key 行（在用 / 已换掉）；已解绑的渠道最后一把不标；计算明细里一把 Key 一行", async (t) => {
  const rows = keyedRows();
  const { page, detailReads } = await openDailyPage(t, { rows, viewport: { width: 1440, height: 900 }, detail: (route, params) => fulfill(route, keyedDetail()) });
  assert.deepEqual(await page.locator(".jy-profit-group__title").allInnerTexts(), [PROFIT_COPY.table.groupActive(1), PROFIT_COPY.table.groupIdle(1), PROFIT_COPY.table.groupUnbound(1)]);
  assert.deepEqual(await page.locator(".jy-profit-row__line strong").allInnerTexts(), ["Rule A", "Rule B", "Rule C"]);
  await rowOf(page, "Rule A").getByText("Fixture upstream · oai-A ×0.5", { exact: true }).waitFor();
  assert.equal(await rowOf(page, "Rule C").locator(".jy-profit-unbound-tag").innerText(), PROFIT_COPY.table.unboundTag);
  await rowOf(page, "Rule B").getByText("Fixture upstream", { exact: true }).waitFor(); // 两把以上 Key：名字下面写上游名
  assert.deepEqual(await page.locator(".jy-profit-key-tag").evaluateAll((nodes) => nodes.map((node) => node.className.includes("jy-tag--info"))), [true, false], "在用浅蓝、已换掉灰");
  assert.equal(await keyRowsBackground(page), "rgba(0, 0, 0, 0)", "Key 行不加灰底");
  const keyRows = page.locator(".jy-profit-keyrow");
  assert.deepEqual((await keyRows.evaluateAll((nodes) => nodes.map((node) => node.querySelector("td").innerText.replace(/\s+/g, " ").trim()))), ["oai-16 ×0.5在用", "oai-01 ×0.8已换掉"]);
  assert.equal(await keyRows.first().evaluate((node) => node.dataset.keyOf), "upstream-1:rule-2", "Key 行只挂在用过两把 Key 的渠道下面");
  assert.equal(await page.locator(".jy-profit-row.is-clickable").count(), 3);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-keys-today-1440x900.png` });
  await rowOf(page, "Rule B").click();
  const drawer = page.getByRole("dialog", { name: PROFIT_COPY.detail.title("Rule B", "10月9日"), exact: true }); await drawer.waitFor();
  assert.deepEqual(detailReads, [{ ruleIds: "rule-2", day: PROFIT_TODAY }]);
  await drawer.getByText(PROFIT_COPY.detail.keys.intro(2), { exact: true }).waitFor();
  assert.deepEqual((await drawer.locator(".jy-profit-keystable thead th").allInnerTexts()).map((text) => text.trim()), Object.values(PROFIT_COPY.detail.keys.col));
  assert.equal(await drawer.locator(".jy-profit-keystable tbody tr").count(), 2);
  await drawer.getByText(PROFIT_COPY.detail.keys.splitRaw(2, "oai-16 分 40%，oai-01 分 60%"), { exact: true }).waitFor();
  await drawer.getByText(PROFIT_COPY.detail.keys.from(2), { exact: true }).waitFor();
  await drawer.getByText(PROFIT_COPY.detail.verify.keyRatioDiffers, { exact: true }).waitFor();
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(600); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-keys-detail-1440x900.png` }); }
});

test("按 Key 算利润（手机 375）：分组小标题；卡片里 Key 两行小字（Key 和标签 + 毛利率、收入和成本）；页面不横向滚动", async (t) => {
  const { page } = await openDailyPage(t, { rows: keyedRows(), viewport: { width: 375, height: 812 } });
  assert.deepEqual(await page.locator(".jy-profit-group__title").allInnerTexts(), [PROFIT_COPY.table.groupActive(1), PROFIT_COPY.table.groupIdle(1), PROFIT_COPY.table.groupUnbound(1)]);
  const cardB = cardOf(page, "Rule B");
  assert.deepEqual((await cardB.locator(".jy-profit-key__head").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim()), ["oai-16 ×0.5在用 58.3%", "oai-01 ×0.8已换掉 33.3%"]);
  await cardB.getByText(PROFIT_COPY.table.mobileKeyLine("$2.40", "$1.00"), { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px document root overflows horizontally");
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-keys-today-375x812.png` });
});

test("按 Key 算利润（近 7 天）：换过 Key 的渠道标签带日子；换过上游的渠道 Key 行前面加上游名；已解绑的放最后、带「已解绑 · N」；行点不开", async (t) => {
  const other = { stationId: "upstream-2", name: "云帆", provider: "newapi" };
  const week = { firstDay: "2026-10-03", lastDay: PROFIT_TODAY };
  const rows = [
    { ...profitRow("rule-1", "Rule A", { income: 8, cost: 3 }), bound: true, keys: [fixtureKey("oai-A", { ...week, days: 7, incomeUsd: 8, costUsd: 3, rawUsd: 6, grossProfitUsd: 5 })] },
    // 近 7 天里 10月6日换了 Key（换 Key 那天新旧两把都算，旧的最后一天 = 新的第一天）
    { ...profitRow("rule-2", "Rule B", { income: 10, cost: 4 }), bound: true, keys: [
      fixtureKey("oai-16", { firstDay: "2026-10-06", lastDay: PROFIT_TODAY, days: 4, incomeUsd: 6, costUsd: 2.4, rawUsd: 4.8, grossProfitUsd: 3.6, incomeBasis: "raw" }),
      fixtureKey("oai-01", { state: "swapped", firstDay: "2026-10-03", lastDay: "2026-10-06", days: 4, ratio: 0.8, incomeUsd: 4, costUsd: 1.6, rawUsd: 2, grossProfitUsd: 2.4, incomeBasis: "raw" })] },
    // 换过上游
    { ...profitRow("rule-3", "Rule C", { income: 6, cost: 2 }), bound: true, keys: [
      fixtureKey("sk-new", { upstream: other, firstDay: "2026-10-07", lastDay: PROFIT_TODAY, days: 3, incomeUsd: 3, costUsd: 1, rawUsd: 2, grossProfitUsd: 2, incomeBasis: "raw" }),
      fixtureKey("sk-old", { state: "swapped", firstDay: "2026-10-03", lastDay: "2026-10-07", days: 5, incomeUsd: 3, costUsd: 1, rawUsd: 2, grossProfitUsd: 2, incomeBasis: "raw" })] },
    { ...profitRow("rule-4", "Rule D", { income: 1, cost: 0.4 }), bound: false, unboundOn: "2026-10-05", keys: [fixtureKey("oai-D", { state: "unbound", firstDay: "2026-10-03", lastDay: "2026-10-05", days: 3, incomeUsd: 1, costUsd: 0.4, rawUsd: 0.8, grossProfitUsd: 0.6 })] },
  ];
  const { page } = await openDailyPage(t, { rows, viewport: { width: 1440, height: 900 }, clock: Date.parse(PROFIT_AS_OF), pageOf: (body) => profitPage(rows, { preset: body.preset === "7d" ? "7d" : "today", customPreset: body.preset }) });
  await pickPreset(page, PROFIT_COPY.presets["7d"]);
  await page.locator(".jy-profit-caption").getByText(`10月3日–10月9日 · ${PROFIT_COPY.daysFixed(6)}，${PROFIT_COPY.todayLive}`, { exact: true }).waitFor();
  assert.deepEqual(await page.locator(".jy-profit-group__title").allInnerTexts(), [PROFIT_COPY.table.groupUnbound(1)], "多天只有「已解绑」一行");
  assert.deepEqual(await page.locator(".jy-profit-row__line strong").allInnerTexts(), ["Rule B", "Rule A", "Rule C", "Rule D"], "绑着的按毛利排、已解绑最后");
  assert.deepEqual((await page.locator(".jy-profit-keyrow td:first-child").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim()), [
    "oai-16 ×0.5在用 · 6日起", "oai-01 ×0.8已换掉 · 用了 3日–6日", "云帆 · sk-new ×0.5在用 · 7日起", "Fixture upstream · sk-old ×0.5已换掉 · 用了 3日–7日"]);
  await rowOf(page, "Rule C").locator("small").getByText("云帆", { exact: true }).waitFor(); // 换过上游：小字写在用那把 Key 的上游
  const left = (locator) => locator.evaluate((node) => node.getBoundingClientRect().left);
  const indent = (await left(page.locator(".jy-profit-keyrow__name span").first())) - (await left(rowOf(page, "Rule B").locator(".jy-profit-row__line strong")));
  assert.ok(indent >= 14 && indent <= 18, `Key 行比渠道名缩进约 16px，实际 ${indent}`);
  assert.equal(await page.locator(".jy-profit-row.is-clickable").count(), 0);
  await page.mouse.move(5, 5);
  if (process.env.UI_SHOT_DIR) { await rowOf(page, "Rule D").scrollIntoViewIfNeeded(); await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-keys-7d-1440x900.png` }); }
});

test("每日利润小毛病：人民币时顶上四个数不折行、四格一样高；还在读取的行没有「计算明细」（电脑不出链接，手机点不开、没有「›」），手机上只写一次「还在读取」", async (t) => {
  const cny = { income: 7, cost: 7, costBasis: "usage" };
  const rows = [{ ...profitRow("rule-1", "Rule A", { income: 178.78, cost: 61.2 }), rates: cny }, { ...profitRow("rule-2", "Rule B", { income: 5, cost: 1 }), rates: cny, reading: true, counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null }];
  const pageOf = () => ({ ...profitPage(rows), displayCurrency: "CNY", financialSummary: financialSummaryFixture({ incomeCny: 1251.46, upstreamCostCny: 428.4, fixedCostCny: 3.5 }) });
  const { page } = await openDailyPage(t, { rows, pageOf, viewport: { width: 1440, height: 900 } });
  const boxes = () => page.locator(".jy-profit-metric").evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
  const heights = await boxes(); assert.equal(new Set(heights).size, 1, `四格一样高：${heights}`);
  const lines = await page.locator(".jy-profit-metric__value").evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight))));
  assert.deepEqual(lines, [1, 1, 1, 1], "每个数一行");
  assert.equal(await page.locator(".jy-profit-metric__value").first().innerText(), "¥1,251.46");
  assert.equal(await rowOf(page, "Rule B").getByRole("button", { name: new RegExp(PROFIT_COPY.table.day.detail) }).count(), 0, "读取中的行没有「计算明细」");
  assert.equal((await rowOf(page, "Rule B").getAttribute("class")).includes("is-clickable"), false);
  assert.equal(await rowOf(page, "Rule A").getByRole("button", { name: new RegExp(PROFIT_COPY.table.day.detail) }).count(), 1, "读好的行照旧有");
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-small-1440x900.png` });
  const phone = await openDailyPage(t, { rows, pageOf, viewport: { width: 375, height: 812 } }).then((opened) => opened.page);
  const phoneBoxes = () => phone.locator(".jy-profit-metric").evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
  const cardB = cardOf(phone, "Rule B"); await cardB.waitFor();
  assert.equal(await cardB.getByText(PROFIT_COPY.gap.reading, { exact: true }).count(), 1, "手机上只写一次");
  assert.equal(await cardB.locator(".jy-profit-card__chev").count(), 0); assert.equal((await cardB.getAttribute("class")).includes("is-clickable"), false);
  assert.equal(await cardOf(phone, "Rule A").locator(".jy-profit-card__chev").count(), 1);
  assert.equal(new Set(await phoneBoxes()).size <= 2, true, "手机两排各自一样高");
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px document root overflows horizontally");
  if (process.env.UI_SHOT_DIR) await phone.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-small-375x812.png` });
});

// ---- 模型供需页（v5「缺货失败」，design models-v5/copy.md）：夹具照接口形状（app/(dashboard)/models/headroom-types.ts 的 v5 一节）手写，数和字表里的例子一样（汇率 7，钱按人民币写） ----
const MODELS_TZ = "Asia/Shanghai", MODELS_NOW = Date.parse("2026-11-02T16:50:00+08:00");
function modelsFixture({ mode = "ok", headroomNull = false } = {}) {
  const q = (kind, value = null) => ({ kind, value });
  const zero = { rate_limit: 0, upstream: 0, auth_quota: 0 };
  const ku = (...names) => ({ count: names.length, top: names.map((name, i) => ({ userId: 41 + i, name, blocked: 100 - i })) });
  const up = (id, name) => ({ upstreamId: id, name });
  const row = (name, week, extra) => ({ name, weekUsd: week / 7, lost24: 0, lostMoney24: 0, mainCause: null, mainUpstream: null, upstreamCount: 1, estimated: false, outSince: null, peakFailHours: null, tomorrowLost: 0, reco: { kind: "none" }, keyUsers: { count: 0, top: [] }, ...extra });
  const rows = mode !== "ok" ? [] : [
    row("claude-sonnet-4.6", 711.79, { lost24: 186, lostMoney24: 17 / 7, mainCause: "rate_limit", mainUpstream: up("main", "主力上游"), upstreamCount: 2, peakFailHours: { hours: [21, 22, 23] }, tomorrowLost: 203, reco: { kind: "rateLimit", upstreamId: "main", name: "主力上游", accountLimited: false, addKeys: { n: 2, perKey: 3000 }, moveTo: up("c", "上游丙") }, keyUsers: ku("orange-lab", "wu-team") }),
    row("gemini-2.5-pro", 203.19, { lost24: 120, lostMoney24: 3, mainCause: "auth_quota", mainUpstream: up("main", "主力上游"), peakFailHours: { hours: [20, 21] }, tomorrowLost: 125, reco: { kind: "topup", upstreamId: "main", name: "主力上游", hoursLeft: 5 } }),
    row("claude-haiku-4.5", 52.54, { lost24: 40, lostMoney24: 1, mainCause: "upstream", mainUpstream: up("backup", "备用上游"), peakFailHours: { hours: [23, 0] }, tomorrowLost: 0.2, reco: { kind: "fault", upstreamId: "backup", name: "备用上游", moveTo: up("c", "上游丙") } }),
    row("gpt-5", 340.14, { lost24: 74, lostMoney24: 2, mainCause: "rate_limit", mainUpstream: up("main", "主力上游"), peakFailHours: null, tomorrowLost: 70, reco: { kind: "rateLimit", upstreamId: "main", name: "主力上游", accountLimited: true, addKeys: null, moveTo: null } }),
    // 断货的模型：一个开着的渠道都没有，断货前每天还在卖——没有失败次数，少收是按天估的
    row("glm-4.6", 12.79, { lost24: null, estimated: true, outSince: "2026-10-30", lostMoney24: 12 / 7, mainCause: "no_channel", mainUpstream: null, tomorrowLost: 12, reco: { kind: "openChannel" } }),
  ];
  const upstreams = [
    { upstreamId: "main", name: "主力上游", hoursLeft: 5, limit: q("measured", 9000), peakUsed: 9000, room: 0, full: true, accountLimited: false, blocked24: null, lost24: { rate_limit: 1452, upstream: 0, auth_quota: 120 }, models: { count: 12, names: ["claude-sonnet-4.6", "gemini-2.5-pro", "claude-haiku-4.5"] }, actions: ["topup", "addKey"] },
    { upstreamId: "backup", name: "备用上游", hoursLeft: 432, limit: q("atLeast", 5200), peakUsed: 4100, room: 1100, full: false, accountLimited: false, blocked24: null, lost24: { rate_limit: 0, upstream: 486, auth_quota: 0 }, models: { count: 5, names: ["gpt-5", "claude-sonnet-4.6"] }, actions: ["weights"] },
    { upstreamId: "c", name: "上游丙", hoursLeft: 960, limit: q("accumulating"), peakUsed: null, room: null, full: false, accountLimited: false, blocked24: null, lost24: { ...zero }, models: { count: 8, names: ["deepseek-v3", "gpt-5-mini"] }, actions: ["topup"] },
  ];
  const off = mode === "nolog" || mode === "norecords";
  const status = off ? "noErrorLog" : mode === "nofail" ? "noFailures" : "ok";
  const lost = {
    status, noErrorLogReason: mode === "nolog" ? "switchOff" : mode === "norecords" ? "noRecords" : null,
    kpis: {
      tomorrow: off ? null : mode === "nofail" ? { count: 0, lost: 0, outOfStockCount: 0, top: null } : { count: 5, lost: 1300, outOfStockCount: 1, top: { name: "claude-sonnet-4.6", lost: 203 } },
      last24: off ? null : mode === "nofail" ? { lost: 0, lostUsd: 0, keyUsers: 0, outOfStockCount: 0 } : { lost: 420, lostUsd: 50 / 7, keyUsers: 4, outOfStockCount: 1 },
      topup: { count: 1, first: { upstreamId: "main", name: "主力上游", hoursLeft: 5 } },
    },
    rows, quietCount: mode === "ok" ? 2 : 0, smallCount: mode === "ok" ? 3 : 0, quiet: mode === "ok" ? [{ name: "deepseek-v3", weekUsd: 110.13 / 7 }, { name: "gpt-5-mini", weekUsd: 81.58 / 7 }] : [],
  };
  const headroom = { state: "ok", noErrorLogReason: null, errorLog: { coveredDays: 9, needDays: 7, daysLeft: 0 }, consumeLog: true, peak: null, kpis: {}, rows: [], upstreams: upstreams.map((item) => (off ? { ...item, lost24: null } : item)), numbers: {}, links: { own: "https://own.example", upstreams: { main: { baseUrl: "https://main.example", type: "newapi" }, backup: { baseUrl: "https://backup.example", type: "newapi" }, c: { baseUrl: "https://c.example", type: "sub2api" } } }, lost };
  const data = { asOf: MODELS_NOW, tz: MODELS_TZ, rate: 7, critDays: 3, headroom: headroomNull ? null : headroom };
  const longReason = "status code 401: Invalid token (request id: 202611010930123456789) — 上游说这个 Key 已经被停用，请到上游后台重新生成一个 Key，再把新的 Key 填到这个渠道上。".repeat(6);
  const runway = (days, extra = {}) => ({ days, noSpend: false, level: days != null && days <= 3 ? "crit" : "good", text: days == null ? "—" : `约 ${days} 天`, failed: false, ...extra });
  const detail = (name) => {
    const r = rows.find((item) => item.name === name) ?? null;
    const hours = Array.from({ length: 24 }, (_, i) => (17 + i) % 24);
    const last24 = hours.map((hour, i) => ({ slotMs: MODELS_NOW - (24 - i) * 3600000, hour, success: 0, blocked: { rate_limit: 0, upstream: 0, auth_quota: 0, other: 0 }, notBought: 0, lost: hour >= 21 && hour <= 23 ? { rate_limit: 50, upstream: 5, auth_quota: 7 } : { ...zero } }));
    const clock7d = Array.from({ length: 24 }, (_, hour) => ({ hour, success: 0, blocked: { rate_limit: 0, upstream: 0, auth_quota: 0, other: 0 }, lost: hour >= 21 && hour <= 23 ? { rate_limit: 30, upstream: 3, auth_quota: 0 } : { ...zero } }));
    const channel = (channelId, nameText, state, limit, lost24, mainCause, upstream) => ({ channelId, name: nameText, upstream, state, limit, peakUsed: null, room: null, status: "unmeasured", lost24, mainCause });
    return {
      name, rate: 7, tz: MODELS_TZ, asOf: MODELS_NOW, critDays: 3,
      headroom: {
        name, asOf: MODELS_NOW, tz: MODELS_TZ, rate: 7, peak: null, need: null, supply: q("measured", 8812), margin: { value: null, status: "none", kind: "unavailable" }, reco: { kind: "none" }, notBought: null,
        lost: r, hourly: { last24, clock7d }, limitLine: q("measured", 8812), facts: { overLimitHours: [], topReason: null, notBought24: 0, typicalRoom: null },
        users: { top: [["orange-lab", 41, true, 412], ["wu-team", 42, true, 296], ["wang-lab", 43, true, 170], ["sun_dev", 44, false, 52], ["u5", 45, false, 40]].map(([nameText, userId, key, blocked]) => ({ userId, name: nameText, blocked: blocked * 3, blockedRequests: blocked, key })), others: { count: 18, blocked: 900, blockedRequests: 326 } },
        channels: [
          channel(1, "高速 A", "on", q("measured", 5000), 120, "rate_limit", { id: "main", name: "主力上游" }),
          channel(2, "标准 B", "on", q("atLeast", 3812), 66, "auth_quota", { id: "backup", name: "备用上游" }),
          channel(3, "高速 C", "auto", q("measured", 3000), 0, null, { id: "main", name: "主力上游" }),
        ],
        finderRoom: {},
      },
      channels: [{ channelId: 1, name: "高速 A", state: "on" }, { channelId: 2, name: "标准 B", state: "on" }, { channelId: 3, name: "高速 C", state: "auto", stopReason: longReason, stopTime: Date.parse("2026-11-01T09:30:00+08:00") }],
      finder: [
        { upstreamId: "c", name: "上游丙", price: { kind: "ratio", value: 0.8 }, readable: true, supplying: false, runway: runway(40), bindable: true, main: false, compare: { kind: "cheaper", pct: 0.2 } },
        { upstreamId: "backup", name: "备用上游", price: { kind: "ratio", value: 0.95 }, readable: true, supplying: true, runway: runway(18), bindable: true, main: false, compare: { kind: "cheaper", pct: 0.05 } },
        { upstreamId: "main", name: "主力上游", price: { kind: "ratio", value: 1 }, readable: true, supplying: true, runway: runway(2), bindable: true, main: true, compare: null },
      ],
    };
  };
  return { data, detail };
}
async function openModelsPage(t, { viewport, search = "", mode = "ok", headroomNull = false } = {}) {
  const fixture = modelsFixture({ mode, headroomNull }), requests = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/models") { requests.push(url.pathname); return fulfill(route, fixture.data); }
    if (url.pathname === "/api/models/detail") { const name = url.searchParams.get("name"); requests.push(`${url.pathname}?name=${name}`); return fulfill(route, fixture.detail(name)); }
    throw new Error("unexpected models fixture API: " + url.pathname);
  }, viewport, MODELS_NOW, null, `/models${search ? `?${search}` : ""}`);
  await page.getByText(headroomNull ? MODELS_COPY.none.notComputed : MODELS_COPY.kpi.tomorrow, { exact: true }).first().waitFor();
  return { page, requests };
}
const modelRow = (page, name) => page.locator("tbody tr").filter({ has: page.getByRole("button", { name: MODELS_COPY.rowOpen(name), exact: true }) });
// 页面上不该出现的话（讲算法、讲测法、v4 的词）：v5 页面只写结论、数字、该做什么
const BANNED_WORDS = ["至少", "积累", "怎么算的", "被挡", "没买到", "余量", "缺口", "上限", "今晚", "能给", "高峰"];

test("模型供需（电脑）：一屏、顶上三个数、八列主表（只列近 24 小时缺货的模型）、建议按原因给、收起的其余模型、按上游看；整页不滚、两块各自在框里滚、表头固定；页面上没有讲算法的话", { skip: "模块隐藏中（lib/features.js 的 modelsModule）" }, async (t) => {
  const { page } = await openModelsPage(t, {});
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await page.getByText(MODELS_COPY.asOf("16:50"), { exact: true }).isVisible(), false, "电脑上顶栏有「数据截至」，三个数下面不再写第二次");
  const kpi = (title) => page.locator(".jy-models-kpis > div").filter({ has: page.getByText(title, { exact: true }) });
  assert.match(await kpi(MODELS_COPY.kpi.tomorrow).innerText(), /5 个模型[\s\S]*不处理的话，明天约 1,300 次失败 · 最多的是 claude-sonnet-4\.6/);
  const second = await kpi(MODELS_COPY.kpi.last24).innerText();
  assert.match(second, /420 次[\s\S]*少收约 ¥50 · 影响 4 个重点用户 · 1 个模型断货/);
  assert.equal(await kpi(MODELS_COPY.kpi.last24).getByRole("link", { name: "影响 4 个重点用户" }).getAttribute("href"), "/users");
  assert.match(await kpi(MODELS_COPY.kpi.topup).innerText(), /1 家[\s\S]*主力上游 5 小时后没钱/);
  // 表：表名、表名下一行小字（全页唯一一处解释）、八列
  await page.getByRole("heading", { name: MODELS_COPY.tableTitle }).waitFor();
  await page.getByText(MODELS_COPY.tableCaption, { exact: true }).waitFor();
  assert.deepEqual(await page.locator("thead th").allInnerTexts(), ["模型", "缺货失败", "少收", "主要原因", "出在哪家上游", "最多的时段", "明天预计", "建议"]);
  const names = () => page.locator("tbody .jy-models-name").allInnerTexts();
  assert.deepEqual(await names(), ["claude-sonnet-4.6", "gemini-2.5-pro", "claude-haiku-4.5", "gpt-5", "glm-4.6"], "按接口排好的次序（少收从多到少）");
  const cells = (name) => modelRow(page, name).locator("td").allInnerTexts();
  const sonnet = await cells("claude-sonnet-4.6");
  assert.match(sonnet[0], /claude-sonnet-4\.6\s*近 7 天 ¥711\.79/);
  assert.deepEqual(sonnet.slice(1, 7), ["186 次", "约 ¥17", "限流", "主力上游 等 2 家", "21–24 点", "约 200 次"]);
  assert.equal(sonnet[7], "给主力上游加约 2 把 Key，或把量挪到上游丙");
  const gemini = await cells("gemini-2.5-pro");
  assert.deepEqual([gemini[3], gemini[7]], ["没钱", "先给主力上游充值"]);
  const haiku = await cells("claude-haiku-4.5");
  assert.deepEqual([haiku[3], haiku[4], haiku[5], haiku[6], haiku[7]], ["故障", "备用上游", "23–1 点", "不缺", "备用上游在出错，先把量挪到上游丙"]);
  const gpt = await cells("gpt-5");
  assert.deepEqual([gpt[5], gpt[7]], ["—", "找主力上游提额度"], "失败太散挑不出时段写「—」；按账号限的找它提额度");
  // 断货的行：缺货失败写「断货中」加从哪天起，少收写「估计每天」，明天预计写「仍断货」，上游和时段写「—」
  const glm = await cells("glm-4.6");
  assert.deepEqual(glm.slice(1).map((cell) => cell.split("\n")), [["断货中", "10月30日起"], ["估计每天 ¥12"], ["没渠道"], ["—"], ["—"], ["仍断货"], ["这个模型没有开着的渠道，去开一个"]]);
  // 每一格的字都在格子里，不被切（断货行的「断货中」「估计每天 ¥12」曾被切掉）
  const clipped = await page.locator("tbody tr").evaluateAll((trs) => trs.flatMap((tr) => [...tr.cells].filter((td) => td.scrollWidth > td.clientWidth + 1).map((td) => `${tr.cells[0].innerText.split("\n")[0]}：${td.innerText}`)));
  assert.equal(await page.locator(".jy-headroom-scroll").evaluate((node) => node.scrollWidth <= node.clientWidth), true, "1440 上表正好放得下，不出横向滚动条");
  assert.deepEqual(clipped, [], "主表里没有被切的格子");
  // 1440 上数和单位不拆成两行：缺货失败、少收、主要原因、最多的时段、明天预计的每一段字只占一行；「等 2 家」整段在一行（名字可以折）
  const split = await page.locator("tbody tr").evaluateAll((trs) => trs.flatMap((tr) => [1, 2, 3, 5, 6].flatMap((i) => {
    const out = [], walker = document.createTreeWalker(tr.cells[i], NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      if (range.getClientRects().length > 1) out.push(`${tr.cells[0].innerText.split("\n")[0]}：${node.textContent}`);
    }
    return out;
  }).concat([...tr.querySelectorAll(".jy-nowrap")].filter((el) => { const range = document.createRange(); range.selectNodeContents(el); return range.getClientRects().length > 1; }).map((el) => `${tr.cells[0].innerText.split("\n")[0]}：${el.textContent}`))));
  assert.deepEqual(split, [], "数和单位、「等 N 家」不拆成两行");
  // 表有最小宽度：比 1440 窄的屏在框里横向滚动，不把字切掉
  assert.ok(await page.locator("table.jy-models-headroom").evaluate((table) => parseFloat(getComputedStyle(table).minWidth) >= 800));
  // 收起的其余模型
  await page.getByText(MODELS_COPY.quietNote(2), { exact: true }).waitFor();
  await page.getByText(MODELS_COPY.smallNote(3), { exact: true }).waitFor();
  // 一屏：1440×900 整页不出滚动条；左右两块占满剩下的高度，左 9 右 3
  const fits = () => page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight);
  assert.equal(await fits(), true, "1440×900 整页不出滚动条");
  const grid = await page.locator(".jy-models-grid").boundingBox(), left = await page.locator(".jy-models-panel").boundingBox(), right = await page.locator(".jy-models-upstreams").boundingBox();
  assert.ok(left.width / right.width > 2.5 && left.width / right.width < 3.5, `左 9 列右 3 列：${left.width} / ${right.width}`);
  assert.ok(Math.abs(left.height - grid.height) < 2 && Math.abs(right.height - grid.height) < 2, "两块一样高、占满剩下的高度");
  // 按上游看：上游名、余额还能撑多久、近 24 小时限流 / 故障 / 没钱、影响几个模型、带 ↗ 的链接
  const main = page.locator("#jy-up-main"), backup = page.locator("#jy-up-backup"), third = page.locator("#jy-up-c");
  assert.match(await main.innerText(), /主力上游[\s\S]*约 5 小时[\s\S]*近 24 小时：限流 1,452 · 故障 0 · 没钱 120[\s\S]*每小时最多接约 9,000 次[\s\S]*影响 12 个模型：claude-sonnet-4\.6、gemini-2\.5-pro、claude-haiku-4\.5 等/);
  assert.match(await backup.innerText(), /近 24 小时：限流 0 · 故障 486 · 没钱 0/);
  assert.doesNotMatch(await backup.innerText(), /每小时最多接/, "没测到的上限整行不写");
  assert.match(await third.innerText(), /近 24 小时没有失败/);
  assert.equal(await main.getByRole("link", { name: MODELS_COPY.upstream.actions.topup }).getAttribute("href"), "https://main.example/console/topup");
  assert.equal(await main.getByRole("link", { name: MODELS_COPY.upstream.actions.addKey }).getAttribute("href"), "https://main.example/console/token");
  assert.equal(await backup.getByRole("link", { name: MODELS_COPY.upstream.actions.weights }).getAttribute("href"), "https://own.example/console/channel");
  assert.equal(await third.getByRole("link", { name: MODELS_COPY.upstream.actions.topup }).count(), 0, "Sub2API 上游不给链接");
  await third.getByText(MODELS_COPY.upstream.actions.topup, { exact: true }).waitFor();
  await page.getByText(MODELS_COPY.upstream.foot, { exact: true }).waitFor();
  // 页面上没有讲算法、讲测法的话（v4 的词都不再出现）
  const text = await page.locator("main").innerText();
  for (const word of BANNED_WORDS) assert.equal(text.includes(word), false, `页面上不该出现「${word}」`);
  // 点开收起的其余模型：多出 2 行，缺货失败写 0 次，别的写「—」；整页仍不滚
  await page.getByRole("button", { name: MODELS_COPY.restShow(2), exact: true }).click();
  assert.deepEqual(await names(), ["claude-sonnet-4.6", "gemini-2.5-pro", "claude-haiku-4.5", "gpt-5", "glm-4.6", "deepseek-v3", "gpt-5-mini"]);
  assert.deepEqual((await cells("deepseek-v3")).slice(1), ["0 次", "—", "—", "—", "—", "不缺", "—"]);
  assert.equal(await fits(), true);
  await page.getByRole("button", { name: MODELS_COPY.restHide(2), exact: true }).click();
  // 矮一点的屏：表在框里自己滚、表头固定；整页仍不滚
  await page.setViewportSize({ width: 1440, height: 520 });
  const scrolled = await page.locator(".jy-headroom-scroll").evaluate((node) => { node.scrollTop = node.scrollHeight; const head = node.querySelector("thead th").getBoundingClientRect(), frame = node.getBoundingClientRect(), last = node.querySelector("tbody tr:last-child").getBoundingClientRect(); return { overflow: node.scrollHeight > node.clientHeight, headTop: Math.round(head.top - frame.top), lastInside: last.bottom <= frame.bottom + 1 }; });
  assert.deepEqual([scrolled.overflow, scrolled.headTop <= 1, scrolled.lastInside], [true, true, true], JSON.stringify(scrolled));
  await page.setViewportSize({ width: 1440, height: 900 });
  if (process.env.UI_SHOT_DIR) { await page.mouse.move(5, 5); await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/models-page-1440x900.png` }); }
});

test("模型供需（电脑）：点开一个模型——宽 760 的抽屉：四个数、每小时缺货失败（按原因分色、可切近 7 天）、哪些渠道在失败、受影响的用户、找货帮手", { skip: "模块隐藏中（lib/features.js 的 modelsModule）" }, async (t) => {
  const { page, requests } = await openModelsPage(t, {});
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: MODELS_COPY.rowOpen("claude-sonnet-4.6"), exact: true }).click();
  const drawer = page.locator(".jy-models-drawer");
  await drawer.getByText(MODELS_COPY.drawer.chartTitle, { exact: true }).waitFor();
  assert.deepEqual(requests.filter((r) => r.startsWith("/api/models/detail")), ["/api/models/detail?name=claude-sonnet-4.6"]);
  assert.match(page.url(), /model=claude-sonnet-4\.6/);
  assert.ok(Math.abs((await page.locator(".ant-drawer-content-wrapper").boundingBox()).width - 760) < 2, "抽屉宽 760");
  await drawer.getByText("近 24 小时缺货失败 186 次", { exact: true }).waitFor();
  const k = drawer.locator(".jy-models-drawer-kpis > div");
  assert.match(await k.nth(0).innerText(), /缺货失败[\s\S]*186 次[\s\S]*近 24 小时/);
  assert.match(await k.nth(1).innerText(), /少收[\s\S]*约 ¥17/);
  assert.match(await k.nth(2).innerText(), /主要原因[\s\S]*限流 · 主力上游/);
  assert.match(await k.nth(3).innerText(), /明天预计[\s\S]*约 200 次/);
  // 图：24 根柱子按原因叠色（限流橙、没钱粉、故障紫），没有成交柱、上限线、高峰框；图例只列有的原因
  assert.equal(await drawer.locator(".jy-hbar-col").count(), 24);
  const fills = await drawer.locator(".jy-hbar-col").nth(4).locator("path").evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).fill));
  assert.deepEqual(fills, ["rgb(235, 104, 52)", "rgb(232, 123, 164)", "rgb(138, 63, 184)"]);
  assert.equal(await drawer.locator(".jy-hlimit, .jy-hpeak").count(), 0);
  assert.deepEqual(await drawer.locator(".jy-hlegend li").allInnerTexts(), ["限流", "没钱", "故障"]);
  await drawer.getByText("失败多在 21–24 点，主要是主力上游限流。", { exact: true }).waitFor();
  await drawer.getByRole("button", { name: MODELS_COPY.drawer.clock7d, exact: true }).click();
  assert.equal(await drawer.locator(".jy-hbar-col").count(), 24);
  // 哪些渠道在失败：渠道、上游、缺货失败、主要原因、状态；测到上限的渠道名下面一行灰字；被自动停用的写时间和原因
  const channels = drawer.locator("table").first();
  assert.deepEqual(await channels.locator("thead th").allInnerTexts(), ["渠道", "上游", "缺货失败", "主要原因", "状态"]);
  const cellsOf = async (i) => channels.locator("tbody tr").nth(i).locator("td").evaluateAll((tds) => tds.map((td) => td.innerText.split("\n")));
  const first = await cellsOf(0), second = await cellsOf(1), third = await cellsOf(2);
  assert.deepEqual([first[0], first[1][0], first[2][0], first[3][0], first[4][0]], [["高速 A", "每小时最多接约 5,000 次"], "主力上游", "120 次", "限流", "启用"]);
  assert.deepEqual([second[0], second[3][0]], [["标准 B"], "没钱"], "没测到的上限整行不写");
  assert.deepEqual([third[0], third[2][0], third[3][0], third[4][0]], [["高速 C", "每小时最多接约 3,000 次"], "0 次", "—", "被自动停用 · 11月1日 9:30"]);
  const reason = channels.locator("tbody tr").nth(2).locator(".jy-models-reason");
  assert.match(await reason.getAttribute("title"), /^status code 401: Invalid token[\s\S]*重新生成一个 Key/);
  assert.equal(await reason.evaluate((node) => node.scrollWidth > node.clientWidth), true, "一行放不下，截短显示");
  const fit = await channels.evaluate((table) => {
    const frame = table.getBoundingClientRect(), wrap = table.parentElement;
    return [...table.querySelectorAll("tbody tr")].map((tr) => {
      const range = document.createRange(); range.selectNodeContents(tr.cells[0]);
      const last = tr.cells[4].getBoundingClientRect();
      return { nameWidth: Math.round(tr.cells[0].getBoundingClientRect().width), lastInside: last.right <= frame.right + 1 && last.width > 60, scrolls: wrap.scrollWidth > wrap.clientWidth };
    });
  });
  for (const item of fit) assert.deepEqual([item.nameWidth >= 80, item.lastInside, item.scrolls], [true, true, false], JSON.stringify(item));
  // 受影响的用户：写「受影响 N 次」（含后来重试买到的，不写失败）；重点用户带标签
  await drawer.getByText("受影响 412 次", { exact: true }).waitFor();
  assert.equal(await drawer.getByRole("link", { name: "orange-lab" }).getAttribute("href"), "/users?user=41");
  assert.equal(await drawer.locator(".jy-models-users .jy-tag").count(), 3);
  await drawer.getByText("其他 18 个人受影响 326 次", { exact: true }).waitFor();
  // 找货帮手：没有「高峰空多少」那一列；还没在供的有「去绑定渠道」
  const finder = drawer.locator("table").nth(1);
  assert.deepEqual(await finder.locator("thead th").allInnerTexts(), ["上游", "价格（倍率）", "和现在用的比", "余额够用", "在不在供", "去绑定渠道"]);
  assert.equal(await finder.getByRole("link", { name: /去绑定渠道：上游丙/ }).getAttribute("href"), "/stations?action=channels&stationId=c&bind=1");
  const finderFit = await finder.evaluate((table) => {
    const frame = table.getBoundingClientRect(), wrap = table.parentElement;
    return [...table.querySelectorAll("tbody tr")].map((tr) => {
      const range = document.createRange(); range.selectNodeContents(tr.cells[0]);
      const last = tr.cells[4].getBoundingClientRect();
      return { nameLines: range.getClientRects().length, lastInside: last.right <= frame.right + 1, scrolls: wrap.scrollWidth > wrap.clientWidth };
    });
  });
  for (const item of finderFit) assert.deepEqual([item.nameLines, item.lastInside, item.scrolls], [1, true, false], JSON.stringify(item));
  const finderClipped = await finder.locator("tbody tr").evaluateAll((trs) => trs.flatMap((tr) => [...tr.cells].filter((td) => td.scrollWidth > td.clientWidth + 1).map((td) => `${tr.cells[0].innerText}：${td.innerText}`)));
  assert.deepEqual(finderClipped, [], "找货帮手表里没有被切的格子（「约 40 天」「去绑定渠道」）");
  assert.equal(await drawer.locator(".jy-models-users .bar i").first().evaluate((node) => getComputedStyle(node).backgroundColor !== "rgb(235, 104, 52)"), true, "用户条不是橙色（和「限流」撞色）");
  await drawer.getByText(MODELS_COPY.drawer.finderNote, { exact: true }).waitFor();
  const text = await drawer.innerText();
  for (const word of BANNED_WORDS) assert.equal(text.includes(word), false, `抽屉里不该出现「${word}」`);
  if (process.env.UI_SHOT_DIR) { await page.mouse.move(5, 5); await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/models-drawer-1440x900.png` }); }
});

test("模型供需（手机 375）：顶上三个数两两一排、一个模型一张卡片（四行）、不横向滚动；抽屉整屏、渠道和找货帮手是卡片", { skip: "模块隐藏中（lib/features.js 的 modelsModule）" }, async (t) => {
  const { page } = await openModelsPage(t, { viewport: { width: 375, height: 812 } });
  const cards = page.locator(".jy-models-card");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 5);
  await page.getByText(MODELS_COPY.asOf("16:50"), { exact: true }).waitFor();
  await page.getByText(MODELS_COPY.quietNote(2), { exact: true }).waitFor();
  assert.deepEqual((await cards.first().innerText()).split("\n"), ["claude-sonnet-4.6", "失败 186 次", "少收约 ¥17 · 限流 · 主力上游 等 2 家 · 21–24 点", "明天预计约 200 次", "建议：给主力上游加约 2 把 Key，或把量挪到上游丙"]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px 不横向滚动");
  const kpis = await page.locator(".jy-models-kpis > div").evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().width)));
  assert.ok(kpis[2] > kpis[0] * 1.6, `第三格占满一行：${kpis}`);
  await page.getByRole("button", { name: MODELS_COPY.restShow(2), exact: true }).click();
  assert.equal(await cards.count(), 7);
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/models-page-375x812.png` }); }
  await cards.first().click();
  const drawer = page.locator(".jy-models-drawer");
  await drawer.getByRole("heading", { name: MODELS_COPY.drawer.finderTitle }).waitFor();
  assert.ok((await page.locator(".ant-drawer-content-wrapper").boundingBox()).width >= 374);
  assert.equal(await drawer.locator("table").count(), 0);
  const channelCards = drawer.locator(".jy-models-subcards").first().locator("> li");
  assert.equal(await channelCards.count(), 3);
  assert.match(await channelCards.first().innerText(), /高速 A\s*120 次[\s\S]*每小时最多接约 5,000 次[\s\S]*主力上游 · 限流 · 启用/);
  assert.match(await channelCards.nth(2).innerText(), /高速 C\s*0 次[\s\S]*主力上游 · 被自动停用 · 11月1日 9:30[\s\S]*status code 401/);
  assert.match(await drawer.locator(".jy-models-subcards").nth(1).locator("> li").first().innerText(), /上游丙[\s\S]*还没在供[\s\S]*0\.80 倍 · 便宜 20%[\s\S]*去绑定渠道/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "抽屉打开也不横向滚动");
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/models-drawer-375x812.png` }); }
});

test("模型供需：断货的模型（一个开着的渠道都没有）——手机卡片三行、抽屉不画柱子、写一句话、用户写「断货中，数不出受影响的用户。」", { skip: "模块隐藏中（lib/features.js 的 modelsModule）" }, async (t) => {
  const { page } = await openModelsPage(t, { viewport: { width: 375, height: 812 } });
  const card = page.locator(".jy-models-card").filter({ hasText: "glm-4.6" });
  assert.deepEqual((await card.innerText()).split("\n"), ["glm-4.6", "断货中", "估计每天少收 ¥12 · 没渠道", "明天预计仍断货", "建议：这个模型没有开着的渠道，去开一个"]);
  await card.click();
  const drawer = page.locator(".jy-models-drawer");
  await drawer.getByText(MODELS_COPY.drawer.outChart, { exact: true }).waitFor();
  assert.equal(await drawer.locator(".jy-hbar-col").count(), 0, "不画柱子");
  await drawer.getByText(MODELS_COPY.drawer.outUsers, { exact: true }).waitFor();
  assert.equal((await drawer.locator(".ant-drawer-title .jy-hshort").innerText()), "断货中");
  const k = drawer.locator(".jy-models-drawer-kpis > div");
  assert.match(await k.nth(0).innerText(), /缺货失败[\s\S]*断货中[\s\S]*10月30日起/);
  assert.match(await k.nth(1).innerText(), /少收[\s\S]*估计每天 ¥12/);
  assert.match(await k.nth(3).innerText(), /明天预计[\s\S]*仍断货/);
});

test("模型供需：拿不到数据时只写一句话、放在表的位置：没开错误日志、控制台关了读取（带「去打开」）、近 24 小时没有失败、这次没算出来；没有提示条", { skip: "模块隐藏中（lib/features.js 的 modelsModule）" }, async (t) => {
  const noLog = await openModelsPage(t, { mode: "norecords" });
  await noLog.page.setViewportSize({ width: 1440, height: 900 });
  await noLog.page.getByText(MODELS_COPY.none.noLog, { exact: true }).waitFor();
  const kpi = (page, title) => page.locator(".jy-models-kpis > div").filter({ has: page.getByText(title, { exact: true }) });
  for (const title of [MODELS_COPY.kpi.tomorrow, MODELS_COPY.kpi.last24]) assert.deepEqual((await kpi(noLog.page, title).innerText()).split("\n"), [title, "—"], "大字写「—」，不写下一行");
  assert.match(await kpi(noLog.page, MODELS_COPY.kpi.topup).innerText(), /1 家[\s\S]*主力上游 5 小时后没钱/, "第三格照常");
  assert.equal(await noLog.page.locator(".jy-banner").count(), 0, "没有提示条");
  const switchOff = await openModelsPage(t, { mode: "nolog" });
  const note = switchOff.page.locator("p[role=status]", { hasText: MODELS_COPY.none.switchOff });
  await note.waitFor();
  assert.equal(await note.getByRole("link", { name: MODELS_COPY.none.switchOffLink }).getAttribute("href"), "/settings");
  const noFail = await openModelsPage(t, { mode: "nofail" });
  await noFail.page.getByText(MODELS_COPY.none.noFailures, { exact: true }).first().waitFor();
  assert.match(await kpi(noFail.page, MODELS_COPY.kpi.tomorrow).innerText(), /0 个模型[\s\S]*照现在的样子，明天不缺/);
  assert.match(await kpi(noFail.page, MODELS_COPY.kpi.last24).innerText(), /0 次[\s\S]*近 24 小时没有缺货失败/);
  assert.match(await noFail.page.locator("#jy-up-main").innerText(), /主力上游/, "按上游看照常");
  const nullPage = await openModelsPage(t, { headroomNull: true });
  assert.equal(await nullPage.page.locator(".jy-models-panel").count(), 0);
  for (const { page } of [noLog, switchOff, noFail, nullPage]) {
    const text = await page.locator("main").innerText();
    for (const word of ["积累", "怎么算的", "今晚", "余量"]) assert.equal(text.includes(word), false, `不该出现「${word}」`);
  }
});

test("模型供需模块隐藏中：/models 显示「找不到这个页面」（接口是真 404，见 routes-hidden.test.js；页面走 Next 的 notFound，流式输出时 HTTP 状态码是 200，用户看到的是 404 页；导航里没有这一项由 lib/nav 的单测和 app/api/models/routes-hidden.test.js 管，侧栏就是读那一份）", async (t) => {
  for (const viewport of [undefined, { width: 375, height: 812 }]) {
    const page = await openFixturePage(t, async (route) => {
      if (new URL(route.request().url()).pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
      return fulfill(route, {});
    }, viewport, MODELS_NOW, null, "/models");
    await page.getByText("找不到这个页面。", { exact: true }).waitFor();
    assert.equal(await page.getByText(MODELS_COPY.tableTitle, { exact: false }).count(), 0);
  }
});

test("模型供需模块隐藏中：系统设置里没有「读取错误日志」开关和它下面的提示，别的开关照旧", async (t) => {
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
    if (url.pathname === "/api/settings") return fulfill(route, { ...settingsFixture(), errorLogQuiet: true });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture());
    throw new Error("unexpected settings fixture API: " + url.pathname);
  }, undefined, false, null, "/settings");
  await page.getByText(SETTINGS_COPY.expectedCost, { exact: true }).first().waitFor();
  assert.equal(await page.getByText(SETTINGS_COPY.errorLog, { exact: true }).count(), 0);
  assert.equal(await page.getByText(SETTINGS_COPY.errorLogQuiet, { exact: false }).count(), 0);
  assert.equal(await page.getByText(SETTINGS_COPY.errorLogHint, { exact: false }).count(), 0);
});

test("后台标签页不刷新：页面在后台时定时刷新一个请求都不发（成本估算页每 30 秒的刷新、侧栏每分钟的需处理计数），切回前台立刻刷一次", async (t) => {
  const rows = [profitRow("rule-1", "Rule A", { income: 5, cost: 2 })];
  const seen = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname;
    seen.push(path);
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/settings") return fulfill(route, { settings: {}, tz: PROFIT_TZ });
    if (path === "/api/reconciliation/profit") return fulfill(route, { ...profitPage(rows), dailyCost: [] });
    throw new Error("unexpected cost fixture API: " + path);
  }, undefined, true, null, "/analytics");
  await page.getByRole("region", { name: ANALYTICS_COPY.panel.mix, exact: true }).waitFor();
  const polled = () => seen.filter((path) => path === "/api/reconciliation/profit" || path === "/api/stations").length;
  const setHidden = (hidden) => page.evaluate((value) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => value }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
  // 前台：快进 2 分钟，刷新照常发
  // 请求发出去要一点真实时间（机器忙时更久）：等到数变了为止，最多 5 秒，不靠固定睡 300 毫秒
  const until = async (condition) => { for (let i = 0; i < 50 && !condition(); i += 1) await page.waitForTimeout(100); };
  // 等请求数「稳住」：连续 600 毫秒没有新增才算前台这一批都落地了。快进 2 分钟会同时触发好几个定时刷新（页面的、侧栏的），
  // 它们的响应一个接一个回来；只等「数变了」就切后台，后面落地的会被算进后台（CI 上出现过 3 !== 2）
  const settle = async () => { let last = -1, steady = 0; for (let i = 0; i < 100 && steady < 6; i += 1) { await page.waitForTimeout(100); const now = polled(); steady = now === last ? steady + 1 : 0; last = now; } };
  await settle();
  const before = polled();
  await page.clock.fastForward(120000); await until(() => polled() > before); await settle();
  assert.ok(polled() > before, "前台照常刷新");
  // 后台：快进 1 小时，一个都不发
  await setHidden(true);
  await settle();
  const hiddenAt = polled();
  await page.clock.fastForward(3600000); await page.waitForTimeout(300);
  assert.equal(polled(), hiddenAt, `后台一小时一个刷新请求都不发（多出来的是：${seen.slice(-4).join("、")}）`);
  // 切回前台：立刻刷一次
  await setHidden(false); await until(() => polled() > hiddenAt);
  assert.ok(polled() > hiddenAt, "切回前台立刻刷一次");
});

const shellFallback = { "/api/meta": { types: [], rules: {}, settings: {} }, "/api/stations": { stations: [], settings: {} }, "/api/reconciliation/channels/options": { ok: false, code: "CHANNEL_CATALOGUE_STALE" } };
// 每个页面收到的渠道接入请求，供只读断言使用
const onboardingRequests = new WeakMap();
async function openFixturePage(t, handler, viewport, clock = false, onboardingHandler = null, path = "/reconciliation", supplierView = false, startWithError = false) {
  const browser = await launchBrowser();
  const context = await browser.newContext({ serviceWorkers: "block", ...(viewport ? { viewport, isMobile: true, hasTouch: true } : {}) });
  t.after(() => context.close());
  const page = await context.newPage(), onboardingCalls = [];
  settleButtonLookups(page);
  onboardingRequests.set(page, onboardingCalls);
  // clock 是毫秒数时把浏览器的「现在」钉在那一刻（页面里「同月不带月份」这类判断看浏览器的现在，不钉就跟着真实日期走，过了月底夹具的 10 月就变成上个月）
  if (clock) await page.clock.install(typeof clock === "number" ? { time: clock } : undefined);
  page.setDefaultTimeout(UI_STEP_TIMEOUT_MS);
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith("/api/channel-onboarding")) {
      onboardingCalls.push({ method: route.request().method(), pathname });
      if (onboardingHandler) return onboardingHandler(route);
      // 没有声明接入处理的用例只允许读
      if (route.request().method() !== "GET") throw new Error("unexpected onboarding write: " + route.request().method() + " " + pathname);
      return fulfill(route, { ownStation: null, channels: [], upstreams: [], rules: [], stale: false });
    }
    try { return await handler(route); }
    catch (error) {
      // 外壳侧栏在每个页面读这两个接口算待处理条数；用例没有声明时给空数据，其余未声明的接口照常失败
      if (shellFallback[pathname] && route.request().method() === "GET" && /^unexpected /.test(error?.message || "")) return fulfill(route, shellFallback[pathname]);
      // 告警中心「用户」一组要读重点用户名单；用例没有声明时当作没设置自营站点（400），这一组就不出现，别的断言照旧
      if (pathname === "/api/users/big" && route.request().method() === "GET" && /^unexpected /.test(error?.message || "")) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "还没设置自营站点", code: "OWN_STATION_UNSET" }) });
      throw error;
    }
  });
  await page.goto(`${baseURL}${path}`, { timeout: 30000 });
  // 核算页等第一行出来；其他页面（上游资源）由调用方等自己的就绪标志
  if (path.startsWith("/reconciliation") && !startWithError) {
    const channels = page.getByRole("button", { name: "渠道明细", exact: true });
    await channels.or(page.getByText(PROFIT_COPY.table.emptyTitle, { exact: true })).or(page.getByText(NO_INCLUDED_GROUPS_TEXT, { exact: true })).first().waitFor();
    if (!supplierView && await channels.count()) {
      if (path.includes("ruleId=")) await page.waitForFunction(() => [...document.querySelectorAll('button')].some((button) => button.textContent === "渠道明细" && button.getAttribute("aria-pressed") === "true"));
      else await channels.click();
    }
  }
  return page;
}

async function fulfill(route, body) {
  await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
}

// 从提醒或上游账单的链接进来：链接里的日期对不上、绑定已解除、地址坏了，都在页面顶上写一句话（§8.1）
const destinationAlert = (page, title) => page.locator(".ant-alert").filter({ has: page.getByText(title, { exact: true }) });
const DESTINATION_EXPIRED = `${ERROR_CATEGORIES.expired.text}。`, DESTINATION_REMOVED = "这条绑定已解除";

test("workflow retry destination opens the linked day with that row's detail, and retries only that row before re-reading the page", async (t) => {
  const path = `/reconciliation?action=retry&ruleId=rule-1&startMs=${window.startMs}&endMs=${window.endMs}&timezone=Asia%2FShanghai`;
  const { page, profitReads, queries, detailReads } = await openDailyPage(t, { path, pageOf: (body) => profitPage(yesterdayRows(), { preset: "yesterday", customPreset: body.preset }) });
  assert.deepEqual(profitReads[0], { preset: "custom", startMs: window.startMs, endMs: window.endMs });
  const drawer = page.getByRole("dialog", { name: PROFIT_COPY.detail.title("Rule A", "10月8日"), exact: true }); await drawer.waitFor(); assert.deepEqual(detailReads, [{ ruleIds: "rule-1", day: PROFIT_YESTERDAY }]);
  await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
  // 顶上写这条和链接那天，放「重新读取」
  await destinationAlert(page, `Rule A · ${formatZonedWindow(window)}`).getByRole("button", { name: RETRY, exact: true }).click();
  await page.waitForFunction(() => !document.querySelector(".ant-btn-loading"));
  assert.deepEqual(queries, [{ preset: "custom", startMs: window.startMs, endMs: window.endMs, ruleIds: ["rule-1"], observe: true }]); assert.equal(profitReads.length, 2);
});

test("提示类的感叹号（今天提醒换 Key）：渠道名后面一个感叹号，这一行的数照常算进合计；点开写这句话、说明、按钮「去换 Key」", async (t) => {
  const notice = { code: "CHANNEL_KEY_IDLE_TODAY", text: "今天有收入，但绑的 Key 一直没用量，可能换了 Key", detail: "今天这个渠道的成本可能少算了。", action: workflowAction("go_swap_key", { stationId: "upstream-1", channelIds: [1] }) };
  const rows = [{ ...profitRow("rule-1", "Rule A", { income: 2.5, cost: 1 }), notice }, profitRow("rule-2", "Rule B", { income: 5, cost: 1 })];
  const { page } = await openDailyPage(t, { rows });
  const rowA = rowOf(page, "Rule A");
  await rowA.getByText("$1.50", { exact: true }).waitFor(); assert.equal(await page.locator(".jy-profit-totals").getByText("$5.50", { exact: true }).count(), 1, "算进合计：毛利 1.5 + 4.0");
  assert.equal(await bangOf(rowOf(page, "Rule B"), "Rule B").count(), 0);
  await bangOf(rowA, "Rule A").click();
  const pop = page.locator(".jy-issue-pop"); assert.equal(await pop.locator("b").innerText(), notice.text); await pop.getByText(notice.detail, { exact: true }).waitFor();
  assert.equal(await pop.getByRole("link", { name: /^去换 Key/ }).getAttribute("href"), notice.action.href);
  assert.equal(await page.locator(".jy-profit-caption").getByText(/需处理/).count(), 0, "不是需处理：页顶那句不接「需处理，没算进来」");
  await page.locator(".jy-profit-caption").getByText(new RegExp(PROFIT_COPY.caption.notice(1) + "$")).waitFor();
  assert.ok((await bangOf(rowA, "Rule A").getAttribute("class")).includes("is-info"), "提示（照常算进来）是蓝色，需处理（这天不算）是橙色");
});

test("按天挡：一个渠道中间一天需处理时，这一行照样写算进来那几天的数、名字后面亮感叹号，点开那天写「—」和「需处理」，页顶写几个渠道有几天需处理", async (t) => {
  const attention = { code: "CHANNEL_KEY_NO_USAGE", title: "「Rule A」10月5日有收入，但绑的 Key 这天一点用量都没有", detail: "可能渠道换了 Key，这天先不固定。", action: workflowAction("go_swap_key", { stationId: "upstream-1", channelIds: [1] }), fromDay: "2026-10-05", moreCount: 0 };
  const base = profitRow("rule-1", "Rule A", { income: 2.5, cost: 1 });
  const row = { ...base, attention, excludedDays: 1, daily: base.daily.map((cell) => cell.day === "2026-10-05" ? { ...cell, state: "attention", reason: "CHANNEL_KEY_NO_USAGE", incomeUsd: null, actualCostUsd: null, grossUsd: null } : cell) };
  const { page } = await openDailyPage(t, { rows: [row, profitRow("rule-2", "Rule B", { income: 5, cost: 1 })], pageOf: (body) => profitPage([row, profitRow("rule-2", "Rule B", { income: 5, cost: 1 })], { preset: "7d", customPreset: body.preset }) });
  await pickPreset(page, PROFIT_COPY.presets["7d"]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".jy-profit-caption").getByText(PROFIT_COPY.caption.attentionDays(1, 1), { exact: false }).waitFor();
  const rowA = rowOf(page, "Rule A");
  await rowA.getByText("$1.50", { exact: true }).waitFor(); assert.equal(await rowA.locator(".jy-profit-num").filter({ hasText: EMPTY }).count(), 0, "这一行有算进来的数，不写「—」");
  await bangOf(rowA, "Rule A").click(); await page.locator(".jy-issue-pop").getByRole("link", { name: /^去换 Key/ }).waitFor(); await page.locator(".jy-profit-caption").click(); await page.locator(".jy-issue-pop").waitFor({ state: "hidden" }); await page.waitForTimeout(400);
  assert.equal((await rowA.getAttribute("class")).includes("is-clickable"), false, "多天的行点不开");
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-per-day-block-1440x900.png` });
});

test("整日排除的利润页说明范围，模型价格缺失时小计显示未知", async t => {
  const excluded = await openDailyPage(t, { pageOf: () => ({ ...profitPage([]), financialSummary: {
    incomeUnconfirmed: { errorCode: "NO_INCLUDED_GROUPS" }, incomeCny: null, upstreamCostCny: null, grossProfitCny: null, netProfitCny: null, fixedCostCny: 0 } }) });
  await excluded.page.getByText(NO_INCLUDED_GROUPS_TEXT, { exact: true }).waitFor();
  const sample = profitDetail(), model = sample.expected.byModel[0];
  const { page } = await openDailyPage(t, { pageOf: () => profitPage(yesterdayRows(), { preset: "yesterday" }),
    detail: (route, params) => fulfill(route, { ...sample, gap: null, expected: { ...sample.expected, usd: null, reason: "UPSTREAM_RESPONSE_INVALID",
      byModel: params.ruleIds === "rule-2" ? [] : [model, { ...model, model: "缺少价格的模型", beforeRatioUsd: null, usd: null }] } }) });
  for (const name of ["Rule A", "Rule B"]) {
    await rowOf(page, name).getByRole("button", { name: new RegExp(PROFIT_COPY.table.day.detail) }).click();
    const modal = page.locator(".jy-profit-drawer");
    await modal.getByText("上游未返回有效的额度换算单位", { exact: true }).waitFor();
    await modal.getByRole("button", { name: new RegExp(PROFIT_COPY.detail.verify.title) }).click();
    if (name === "Rule A") {
      assert.deepEqual(await modal.locator(".jy-profit-models tbody tr > td:nth-child(3)").allInnerTexts(), ["$1.00", EMPTY]);
      assert.equal(await modal.locator(".jy-profit-models tfoot tr > td:nth-child(3)").innerText(), EMPTY);
    } else await modal.locator(".jy-profit-detail__sec").getByText("上游未返回有效的额度换算单位", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
  }
});

test("计算明细：上面收入、上游成本、毛利三节；下面「核对上游扣费」可收起，右边一句结论；对不上的那天默认展开，对得上的收起；没有「改时间」", async (t) => {
  const { page } = await openDailyPage(t, { pageOf: () => profitPage(yesterdayRows(), { preset: "yesterday" }),
    detail: (route, params) => fulfill(route, params.ruleIds === "rule-2" ? profitDetail({ gap: { usd: 0.01, rate: 0.01, state: "within" } }) : profitDetail()) });
  await pickPreset(page, PROFIT_COPY.presets.yesterday);
  // 对不上（Rule A 多扣 $0.20）：默认展开，里面是应付成本、差额、倍率
  await rowOf(page, "Rule A").getByRole("button", { name: new RegExp(PROFIT_COPY.table.day.detail) }).click();
  const drawer = page.getByRole("dialog", { name: PROFIT_COPY.detail.title("Rule A", "10月8日"), exact: true }); await drawer.waitFor();
  await drawer.locator(".jy-profit-verify").waitFor();
  assert.deepEqual(await drawer.locator(".jy-profit-detail > .jy-profit-detail__sec h3").allInnerTexts(), [PROFIT_COPY.detail.income, PROFIT_COPY.detail.actual, PROFIT_COPY.detail.gross]);
  const verify = drawer.locator(".jy-profit-verify"); assert.equal(await verify.getAttribute("data-open"), "1");
  await verify.getByRole("button", { name: new RegExp(PROFIT_COPY.detail.verify.title) }).getByText("多扣 $0.20，对不上", { exact: true }).waitFor();
  assert.deepEqual(await verify.locator(".jy-profit-detail__sec h3").allInnerTexts(), [PROFIT_COPY.detail.expected, PROFIT_COPY.detail.gap]);
  await verify.getByText(PROFIT_COPY.detail.ratioSame("default 分组 ×1.0"), { exact: true }).waitFor();
  assert.equal(await drawer.getByText(/改时间|倍率变化的时间是系统估的/).count(), 0);
  // 点标题收起、再点展开
  const head = verify.getByRole("button", { name: new RegExp(PROFIT_COPY.detail.verify.title) }); await head.click(); assert.equal(await verify.getAttribute("data-open"), "0"); assert.equal(await verify.locator(".jy-profit-models").count(), 0);
  await head.click(); await verify.locator(".jy-profit-models").waitFor();
  await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
  // 对得上（Rule B）：默认收起，右边写「对得上」
  await rowOf(page, "Rule B").click(); // 点这一行也一样
  const drawerB = page.getByRole("dialog", { name: PROFIT_COPY.detail.title("Rule B", "10月8日"), exact: true }); await drawerB.waitFor();
  const verifyB = drawerB.locator(".jy-profit-verify"); assert.equal(await verifyB.getAttribute("data-open"), "0");
  await verifyB.getByText(PROFIT_COPY.detail.verify.match, { exact: true }).waitFor(); assert.equal(await verifyB.locator(".jy-profit-models").count(), 0);
});

test("每日利润 is read-only: no create or edit entry; the attention row's fix links back to 上游资源 and nothing is written", async (t) => {
  const attention = { code: "CANONICAL_KEY_CONFLICT", title: reconciliationIssue("CANONICAL_KEY_CONFLICT").title, detail: reconciliationIssue("CANONICAL_KEY_CONFLICT").detail, action: workflowAction("review_conflict", { ruleId: "rule-1" }), fromDay: null, moreCount: 0 };
  const rows = [profitRow("rule-1", "Rule A", { attention }), profitRow("rule-2", "Rule B", { cost: 1.01 })];
  const { page, queries } = await openDailyPage(t, { rows, pageOf: () => profitPage(rows, { preset: "yesterday" }) }), writeLike = new RegExp(`^(添加|编辑|停止|更换|操作|${[EDIT_BINDING, CONNECT, workflowActionMeta("swap_key").label, workflowActionMeta("unbind").label].join("|")})`);
  const FIX = workflowActionMeta("review_conflict").label;
  await bangOf(rowOf(page, "Rule A"), "Rule A").click();
  await page.locator(".jy-issue-pop").getByText(`${attention.detail}`, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: writeLike }).count(), 0); assert.equal(await page.getByRole("dialog", { name: CONNECT }).count(), 0);
  assert.equal(await page.getByRole("link", { name: `${FIX} Rule A`, exact: true }).getAttribute("href"), "/stations?action=conflict&ruleId=rule-1");
  assert.equal(await rowOf(page, "Rule B").locator('a[href^="/stations"]').count(), 0); assert.equal(queries.length, 0);
  // 每日利润不再嵌渠道接入：不读接入目录，也没有任何接入写请求
  const calls = onboardingRequests.get(page); assert.equal(calls.filter((call) => call.pathname === "/api/channel-onboarding").length, 0); assert.deepEqual(calls.filter((call) => call.method !== "GET"), []);
});

test("日期选择登记所选历史，今天和本月每分钟更新今日汇总，固定的昨天不轮询", async (t) => {
  // 浏览器时钟被快进后，响应的取数时刻跟着走，免得「数据截至」被判成过期而换掉提示文案
  let skewMs = 0;
  const { page, profitReads, queries, historyRequests } = await openDailyPage(t, { clock: true, pageOf: (body) => ({ ...(body.preset === "yesterday" ? profitPage(yesterdayRows(), { preset: "yesterday" }) : profitPage(todayRows(), { preset: body.preset === "month" ? "7d" : "today", customPreset: body.preset })), asOf: new Date(Date.now() + skewMs).toISOString() }) });
  const advance = async (ms) => { skewMs += ms; await page.clock.fastForward(ms); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  const freshness = (title) => page.locator(`.jy-freshness[title="${title}"]`).waitFor();
  await freshness("数据每 1 分钟自动刷新"); assert.deepEqual(profitReads, [{ preset: "today" }]);
  await advance(61000); await settle(); assert.deepEqual(profitReads.slice(1), [{ preset: "today", refreshToday: true }]); assert.equal(queries.length, 0);
  await Promise.all([page.waitForResponse((response) => new URL(response.url()).pathname === "/api/reconciliation/profit" && response.request().postDataJSON()?.preset === "yesterday"), pickPreset(page, PROFIT_COPY.presets.yesterday)]); await freshness("当前时间范围不自动刷新，可点右侧刷新"); assert.deepEqual(profitReads.at(-1), { preset: "yesterday" });
  await advance(310000); await settle(); assert.equal(profitReads.length, 3);
  assert.deepEqual(historyRequests, [{ preset: "yesterday" }]);
  await Promise.all([page.waitForResponse((response) => new URL(response.url()).pathname === "/api/reconciliation/profit" && response.request().postDataJSON()?.preset === "month"), pickPreset(page, PROFIT_COPY.presets.month)]); await freshness("数据每 1 分钟自动刷新"); assert.deepEqual(profitReads.at(-1), { preset: "month" });
  // 浏览器的钟仍随真实操作时间走，给日期弹窗和响应留余量，再跨过一分钟检查刷新。
  await advance(50000); await settle(); assert.equal(profitReads.length, 4); await advance(11000); await settle(); assert.deepEqual(profitReads.at(-1), { preset: "month", refreshToday: true }); assert.equal(profitReads.length, 5);
  await page.getByRole("button", { name: "选择时间范围", exact: true }).click();
  await presets(page).getByRole("button", { name: PROFIT_COPY.presets.custom, exact: true }).click();
  await freshness("数据每 1 分钟自动刷新");
  await advance(20000); await settle(); assert.equal(profitReads.length, 5); assert.equal(queries.length, 0);
  await page.getByRole("dialog", { name: PROFIT_COPY.customRangeLabel, exact: true }).getByRole("button", { name: "取消", exact: true }).click();
  assert.deepEqual(historyRequests, [{ preset: "yesterday" }, { preset: "month" }], "编辑草稿和取消不提交历史查询");
});

test("上游编辑页的 Esc 先收起展开的日期面板，再交给抽屉关闭", async (t) => {
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "fixed", label: "固定成本", needs: [] }, { value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    // 侧栏待办计数读昨天的账单
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  await page.getByText(NO_UPSTREAM_TEXT, { exact: true }).waitFor();
  await page.getByRole("button", { name: UPSTREAM_FORM_TEXT.create, exact: true }).first().click();
  const drawer = page.getByRole("dialog", { name: UPSTREAM_FORM_TEXT.create, exact: true });
  await drawer.waitFor();
  // 加上游默认只有地址和令牌：固定成本在「更多设置」里选类型
  await drawer.getByText("更多设置", { exact: true }).click();
  await drawer.getByRole("combobox", { name: "类型", exact: true }).click();
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option").filter({ hasText: "固定成本" }).click();
  await drawer.getByRole("button", { name: "再记一笔", exact: true }).click();
  await drawer.getByRole("group", { name: "第 2 笔固定成本记录", exact: true }).getByPlaceholder("开始日期").click();
  const panel = page.locator(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)");
  await panel.waitFor();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  // A zero-size appear frame can look hidden before the picker has actually closed.
  await page.waitForFunction(() => Array.from(document.querySelectorAll(".ant-picker-dropdown")).every((node) =>
    node.classList.contains("ant-picker-dropdown-hidden") || Array.from(node.classList).some((name) => name.endsWith("-leave"))));
  assert.equal(await drawer.isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "放弃修改", exact: true }).count(), 0);
  // 第二次 Esc 交给抽屉：有没保存的固定成本记录，先确认是否放弃
  await page.keyboard.press("Escape");
  const discard = page.getByRole("button", { name: "放弃修改", exact: true });
  await discard.waitFor();
  assert.equal(await drawer.isVisible(), true);
  await discard.click();
  await drawer.waitFor({ state: "hidden" });
});

test("上游列表：所有上游都旧了（后台刷新卡住）时每一行都标「数据截至」，按服务端此刻比，不按别的上游比", async (t) => {
  const now = Date.now(), hourAgo = new Date(now - 3600000).toISOString();
  const station = (id, name) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, cnyPerUsd: 7,
    balance: { ok: true, remaining: 100, checkedAt: hourAgo }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" }, spark: [] });
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [station("st-a", "A 上游"), station("st-b", "B 上游")], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date(now).toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {}, settings: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: new Date(now).toISOString() }), "/stations");
  const table = page.locator(".jy-stations-table");
  for (const name of ["A 上游", "B 上游"]) await table.locator("tbody tr", { hasText: name }).first().locator("td").nth(1).getByText(/^数据截至 (\d{1,2}月\d{1,2}日 )?\d{1,2}:\d{2}$/).waitFor();
});

test("上游列表：测试读取不写库，读成功的那一行在下次刷新列表之前不标「数据截至」，刷新列表以后照常按读取时刻判断", async (t) => {
  const now = Date.now(), hourAgo = new Date(now - 3600000).toISOString(); const tests = [];
  const station = { id: "st-x", name: "X 上游", type: "newapi", baseUrl: "https://st-x.test", monitorEnabled: true, cnyPerUsd: 7,
    balance: { ok: false, error: "HTTP 503", code: "UPSTREAM_REQUEST_FAILED", checkedAt: hourAgo }, prediction: null, spark: [] };
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [station], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date(now).toISOString() });
    if (path === "/api/stations/test") { tests.push(route.request().postDataJSON()); return fulfill(route, { ok: true, latencyMs: 12, account: "x-account", remaining: 50, currency: null }); }
    if (path === "/api/refresh") return fulfill(route, { stations: [] });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {}, settings: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: new Date(now).toISOString() }), "/stations");
  const table = page.locator(".jy-stations-table");
  const row = table.locator("tbody tr", { hasText: "X 上游" }).first();
  // 读不到余额：下面一行说原因，带「测试读取」
  await row.getByRole("button", { name: /X 上游：读不到/ }).click();
  await page.locator(".jy-issue-pop").getByRole("button", { name: TEST_READ }).click();
  await row.getByText("$50.00", { exact: true }).waitFor();
  assert.deepEqual(tests, [{ stationId: "st-x", type: "newapi" }]);
  // 读取时刻还是一小时前的（不拿浏览器的时刻），但显示的是刚读到的余额，这一行不标「数据截至」
  assert.equal(await row.locator("td").nth(1).getByText(/数据截至/).count(), 0);
  // 下一次刷新列表：服务端那边读得到了，读取时刻仍是一小时前，这一行照常标「数据截至」
  station.balance = { ok: true, remaining: 40, account: "x-account", checkedAt: hourAgo };
  await page.getByRole("button", { name: REFRESH, exact: true }).first().click();
  await row.getByText("$40.00", { exact: true }).waitFor();
  await row.locator("td").nth(1).getByText(/^数据截至 (\d{1,2}月\d{1,2}日 )?\d{1,2}:\d{2}$/).waitFor();
});

// 读不到余额：名字后面的红色感叹号（行高不变）；「另有 N 件」在列表下面
async function openIssuePage(t, viewport, { code = "AUTHENTICATION_FAILED", retained = {} } = {}) {
  const now = Date.now(), tests = [];
  const ok = (id, name) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, hasAccessToken: true, balance: { ok: true, remaining: 100, checkedAt: new Date(now).toISOString() }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" }, spark: [] });
  const stations = [ok("a", "主力上游"), { id: "bad", name: "邮箱密码登录", type: "sub2api-password", baseUrl: "https://mail.example.io", monitorEnabled: true,
    balance: { ...retained, ok: false, code, error: 'POST /api/v1/auth/login → 401 {"code":"INVALID_CREDENTIALS"}', checkedAt: new Date(now - 60000).toISOString() }, prediction: null, spark: [] }];
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date(now).toISOString() });
    if (path === "/api/stations/test") { tests.push(route.request().postDataJSON()); return fulfill(route, { ok: true, latencyMs: 12, account: "x", remaining: 50, currency: null }); }
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "sub2api-password", label: "Sub2API 账号（邮箱密码）", needs: ["email", "password"] }, { value: "newapi", label: "New API 账号", needs: ["accessToken", "userId"] }], rules: {}, settings: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [{ id: "c1", kind: "review_conflict", label: "处理重复", stationId: null, ruleId: "r", channelIds: [], href: "/stations?action=conflict&ruleId=r" }] });
    throw new Error("unexpected API: " + path);
  }, viewport, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: new Date(now).toISOString() }), "/stations");
  return { page, tests };
}

test("上游列表在桌面和手机标明最后成功的余额和时间", async t => {
  const { page } = await openIssuePage(t, undefined, { code: "UPSTREAM_REQUEST_FAILED", retained: { remaining: 12.5, lastSuccessfulAt: "2026-11-21T07:15:00Z" } });
  for (const [width, selector] of [[1440, ".jy-stations-table tbody tr"], [375, ".jy-stations-m li"]]) {
    await page.setViewportSize({ width, height: 900 });
    const row = page.locator(selector).filter({ hasText: "邮箱密码登录" }).first();
    await row.getByText("¥12.50", { exact: true }).waitFor();
    await row.getByText(`上次成功 ${formatAsOfTime("2026-11-21T07:15:00Z", "Asia/Shanghai")}`, { exact: true }).waitFor();
    assert.equal(await row.getByRole("button", { name: /邮箱密码登录：读不到/ }).isVisible(), true);
  }
});

test("上游列表：读不到余额的问题收进名字后面的感叹号，登录问题补充续期跳转，气泡保留详细原因和更新入口", async (t) => {
  const { page, tests } = await openIssuePage(t, undefined);
  await page.setViewportSize({ width: 1440, height: 900 });
  const table = page.locator(".jy-stations-table");
  const row = table.locator("tbody tr", { hasText: "邮箱密码登录" }).first(), other = table.locator("tbody tr", { hasText: "主力上游" }).first();
  await row.waitFor();
  assert.equal(await table.locator(".jy-stations-issue").count(), 0, "不再另起一行写原因");
  assert.equal(await table.locator("tbody tr").count(), 2, "没有多出来的说明行");
  const bang = row.getByRole("button", { name: /邮箱密码登录：读不到/ });
  assert.equal(await row.getByRole("link", { name: "前往上游登录", exact: true }).isVisible(), true);
  assert.equal(await other.getByRole("link", { name: "前往上游登录", exact: true }).count(), 0);
  await bang.hover();
  const tip = page.getByRole("tooltip").getByText(/^读不到：登录信息不对或过期了 · 数据截至/); await tip.waitFor();
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/issue-hover-1440x900.png` });
  await bang.click();
  const pop = page.locator(".jy-issue-pop"); await pop.waitFor();
  assert.match(await pop.locator("b").innerText(), /^读不到：登录信息不对或过期了$/);
  await pop.getByText(/^数据截至/).waitFor(); await pop.getByText("查看详细原因").waitFor();
  await pop.getByRole("button", { name: "测试读取" }).waitFor();
  if (process.env.UI_SHOT_DIR) { await page.mouse.move(700, 600); await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/issue-pop-1440x900.png` }); }
  await pop.getByRole("button", { name: "测试读取" }).click();
  await page.waitForFunction(() => !document.querySelector(".jy-issue-pop"), null, { timeout: 5000 }).catch(() => {});
  assert.deepEqual(tests, [{ stationId: "bad", type: "sub2api-password" }]);
});

test("上游列表：登录信息、权限、人机验证这类问题的气泡多一个「更新登录信息」，打开编辑抽屉、停在登录那一栏；别的问题没有这个按钮", async (t) => {
  const { page } = await openIssuePage(t, undefined);
  await page.setViewportSize({ width: 1440, height: 900 });
  const row = page.locator(".jy-stations-table tbody tr", { hasText: "邮箱密码登录" }).first();
  await row.getByRole("button", { name: /邮箱密码登录：读不到/ }).click();
  await page.locator(".jy-issue-pop").getByRole("button", { name: "更新登录信息" }).click();
  const drawer = page.getByRole("dialog"); await drawer.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "password" || document.activeElement?.getAttribute("id")?.endsWith("password"), null, { timeout: 5000 });
});

test("上游列表：不是登录问题（连不上）的气泡没有「更新登录信息」；「另有 N 件」在列表下面、手机卡片的感叹号也在名字后面", async (t) => {
  const { page } = await openIssuePage(t, undefined, { code: "UPSTREAM_REQUEST_FAILED" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".jy-stations-table tbody tr", { hasText: "邮箱密码登录" }).first().getByRole("button", { name: /邮箱密码登录：读不到/ }).click();
  await page.locator(".jy-issue-pop").waitFor();
  assert.equal(await page.locator(".jy-issue-pop").getByRole("button", { name: "更新登录信息" }).count(), 0);
  await page.keyboard.press("Escape");
  await page.goto(page.url().split("?")[0] + "?filter=attention");
  const note = page.getByText(/另有 \d+ 件需处理的事不在某一个上游上/);
  await note.waitFor();
  const table = await page.locator(".jy-stations-table").boundingBox(), noteBox = await note.boundingBox();
  assert.ok(noteBox.y >= table.y + table.height - 1, "「另有 N 件」在列表下面");
  const mobile = await openIssuePage(t, { width: 375, height: 812 });
  const card = mobile.page.locator(".jy-stations-m li", { hasText: "邮箱密码登录" }).first();
  await card.getByRole("button", { name: /邮箱密码登录：读不到/ }).click();
  await mobile.page.locator(".jy-issue-pop").waitFor();
  assert.equal(await mobile.page.locator(".jy-stations-issue").count(), 0);
  if (process.env.UI_SHOT_DIR) { await mobile.page.waitForTimeout(500); await mobile.page.screenshot({ path: `${process.env.UI_SHOT_DIR}/issue-pop-375x812.png` }); }
});

test("上游列表：默认 1:1 只显示余额，手机和电脑不重复提示没设置汇率；设置过的换算照常显示", async (t) => {
  const now = Date.now();
  const station = (id, name, cnyPerUsd) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, cnyPerUsd,
    balance: { ok: true, remaining: 12.3, checkedAt: new Date(now).toISOString() }, prediction: { etaDays: 30, burnPerDay: 0.4, basis: "近 3 小时" }, spark: [] });
  const mobile = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [station("st-unset", "Unset 上游", null), station("st-set", "Set 上游", 7.2)], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {}, settings: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    throw new Error("unexpected API: " + path);
  }, { width: 390, height: 844 }, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: new Date(now).toISOString() }), "/stations");
  const card = (name) => mobile.locator(".jy-stations-m li", { hasText: name }).first();
  const rates = mobile.getByRole("region", { name: "上游汇率" });
  await rates.getByRole("button", { name: /实时汇率/ }).click();
  await mobile.getByText("中国银行现汇卖出价").waitFor();
  await rates.getByRole("button", { name: /币安卖出/ }).click();
  await rates.getByRole("link", { name: "币安 C2C 卖出 USDT" }).waitFor();
  assert.equal(await rates.getByText("中国银行现汇卖出价").count(), 0);
  const settlement = rates.getByRole("button", { name: /结算汇率/ });
  await settlement.click();
  await rates.getByText(/外汇局公布的中间价/).waitFor();
  await settlement.click();
  assert.equal(await rates.getByRole("button", { expanded: true }).count(), 0);
  await card("Unset 上游").getByText("币种未设置").waitFor();
  await card("Unset 上游").getByText(formatMoney(12.3), { exact: true }).waitFor();
  assert.equal(await mobile.locator('.jy-stations-m').getByText(/没设置汇率/).count(), 0);
  await card("Set 上游").getByText("$12.30", { exact: true }).waitFor();
  await mobile.setViewportSize({ width: 1440, height: 900 });
  const table = mobile.locator('.jy-stations-table');
  await table.getByText("$12.30", { exact: true }).waitFor();
  assert.equal(await table.getByText(/没设置汇率/).count(), 0);
  await table.getByText("约 ¥88.56", { exact: true }).waitFor();
  assert.equal(await table.getByText("币种未设置").count(), 2);
});

test("删除上游要输入这个上游的名字：不一致时按钮不能点、回车也不删，一致后才发出删除", async (t) => {
  const deletes = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations/del-1" && method === "DELETE") { deletes.push({ query: url.search, body: route.request().postDataJSON() }); return fulfill(route, { ok: true }); }
    if (path === "/api/stations") return fulfill(route, { stations: deletes.length ? [] : [{ id: "del-1", name: "Alpha 上游", type: "newapi", baseUrl: "https://alpha.test", monitorEnabled: true, balance: { ok: true, remaining: 10, checkedAt: "2026-10-09T07:00:00.000Z" }, prediction: null, spark: [] }], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  await page.getByRole("button", { name: "Alpha 上游 的更多操作", exact: true }).first().click();
  await page.getByRole("menuitem", { name: `${workflowActionMeta("delete_upstream").label}…` }).click();
  const dialog = page.getByRole("dialog", { name: `${workflowActionMeta("delete_upstream").label}「Alpha 上游」？`, exact: true });
  await dialog.waitFor();
  const input = dialog.getByLabel(`输入「Alpha 上游」确认${workflowActionMeta("delete_upstream").label}`, { exact: true });
  const ok = dialog.getByRole("button", { name: workflowActionMeta("delete_upstream").label, exact: true });
  assert.equal(await ok.isDisabled(), true);
  // 以前要输入 DELETE；现在输入名字，DELETE 和只输一半都不算
  for (const typed of ["DELETE", "Alpha"]) {
    await input.fill(typed);
    assert.equal(await ok.isDisabled(), true);
    await input.press("Enter");
  }
  assert.equal(deletes.length, 0);
  // 前后空格不算；回车和点按钮一样
  await input.fill("  Alpha 上游 ");
  assert.equal(await ok.isEnabled(), true);
  await input.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(deletes, [{ query: "?purge=true", body: { confirm: "DELETE" } }]);
  await page.getByText(NO_UPSTREAM_TEXT, { exact: true }).waitFor();
});

const BUSINESS_TZ = "Asia/Shanghai";
const shanghaiDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const shiftDay = (key, n) => { const d = new Date(key + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
test("成本估算：只有「上游成本构成」和「每天的上游成本」两块，数读每日利润同一份；只有近 7 天、近 30 天和自定义；页顶有「每日利润」链接", async (t) => {
  const observations = [];
  const rows = [profitRow("rule-1", "Rule A", { income: 5, cost: 2 }), profitRow("rule-2", "Rule B", { income: 3, cost: 1 })];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/settings") return fulfill(route, { settings: {}, tz: PROFIT_TZ });
    if (path === "/api/reconciliation/query") { observations.push(route.request().postDataJSON()); return fulfill(route, {}); }
    if (path === "/api/reconciliation/profit") return fulfill(route, { ...profitPage(rows),
      dailyCost: [{ day: "2026-10-07", actualCostUsd: 2 }, { day: PROFIT_TODAY, actualCostUsd: 1 }] });
    throw new Error("unexpected cost fixture API: " + path);
  }, undefined, false, null, "/analytics");
  await page.getByRole("region", { name: ANALYTICS_COPY.panel.mix, exact: true }).waitFor();
  await page.getByRole("region", { name: ANALYTICS_COPY.panel.daily, exact: true }).waitFor();
  assert.equal(await page.getByRole("region").filter({ hasText: ANALYTICS_COPY.panel.heat }).count(), 0, "花费时段已删");
  await page.getByText(ANALYTICS_COPY.todayLegend, { exact: false }).first().waitFor();
  await page.getByRole("link", { name: "每日利润", exact: true }).first().waitFor();
  assert.equal(await page.getByRole("button", { name: "近 90 天", exact: true }).count(), 0, "没有近 90 天");
  await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  assert.equal(observations.length, 1);
  assert.equal(observations[0].observe, true);
  assert.equal(observations[0].preset, "custom", "刷新使用当前选定范围");
});

const failJSON = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

for (const path of ["/my", "/usage", "/analytics"]) for (const width of [1440, 390]) {
  test(`统一时间组件：${path} 只在确认后按原查询范围读取，取消保留原范围（${width}）`, async (t) => {
    const reads = [];
    const target = path === "/analytics" ? "7d" : "30d";
    const endpoint = path === "/my" ? "/api/own/analytics" : path === "/usage" ? "/api/usage" : "/api/reconciliation/profit";
    const page = await openFixturePage(t, async (route) => {
      const url = new URL(route.request().url()), name = url.pathname;
      if (name === "/api/auth/me") return fulfill(route, { username: "fixture" });
      if (name === "/api/settings") return fulfill(route, { tz: BUSINESS_TZ });
      if (name === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
      if (name === endpoint) {
        const now = Date.now(), range = url.searchParams.get("range") || "7d";
        if (path === "/my") { reads.push({ range }); return fulfill(route, myLayoutAnalytics(range)); }
        if (path === "/usage") { reads.push({ range }); return fulfill(route, { range, tz: BUSINESS_TZ, startMs: now - 86400000, endMs: now, granularity: "day", stations: [], generatedAt: new Date(now).toISOString() }); }
        const input = route.request().postDataJSON(); reads.push(input);
        return fulfill(route, { ...profitPage([]), range: { ...input, timezone: BUSINESS_TZ }, dailyCost: [] });
      }
      throw Error("unexpected range fixture API: " + name);
    }, { width, height: 900 }, false, null, path);
    const trigger = page.getByRole("button", { name: "选择时间范围", exact: true });
    await trigger.waitFor();
    await page.waitForFunction(() => !document.querySelector('.jy-page[aria-busy="true"]'));
    const before = reads.length;
    assert.ok(before > 0);
    await trigger.click();
    const picker = page.locator(".jy-time-range-panel");
    await picker.waitFor();
    await page.waitForFunction(() => { const p = document.querySelector('.jy-time-range-popup'); return p && p.getBoundingClientRect().width > 200 && getComputedStyle(p).opacity === '1'; });
    if (path === "/analytics") {
      assert.equal(await picker.getByLabel("结束日期", { exact: true }).getAttribute("readonly"), "");
      assert.equal(await picker.getByRole("button", { name: "今天", exact: true }).count(), 0);
    } else {
      assert.equal(await picker.getByLabel("起始时间", { exact: true }).getAttribute("readonly"), "");
      assert.equal(await picker.getByRole("button", { name: "自定义", exact: true }).count(), 0, "不开放该页不能查询的自定义时间");
    }
    await picker.getByRole("button", { name: RANGE_TEXT[target], exact: true }).click();
    assert.equal(reads.length, before, "编辑草稿不发查询");
    await page.waitForFunction(() => { const p = document.querySelector('.jy-time-range-popup'); return p && p.getBoundingClientRect().width > 200 && getComputedStyle(p).opacity === '1'; });
    const popup = await page.locator(".jy-time-range-popup").boundingBox();
    await shot(page, `time-range-${path.slice(1)}-${width}`);
    const layout = await page.evaluate(() => ({ scrollY, trigger: document.querySelector('.jy-time-range-trigger')?.getBoundingClientRect().toJSON() }));
    assert.ok(popup.y >= -1 && popup.y + popup.height <= 901, "时间弹窗完整留在视口内 " + JSON.stringify({popup,layout}));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot(page, `time-range-${path.slice(1)}-${width}`);
    await picker.getByRole("button", { name: "取消", exact: true }).click(); await picker.waitFor({ state: "hidden" });
    assert.equal(reads.length, before);
    const response = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);
    await pickPreset(page, RANGE_TEXT[target]); await response;
    if (path !== "/analytics") assert.equal(reads.at(-1).range, target);
    else {
      assert.equal(reads.at(-1).preset, "custom");
      assert.equal(shanghaiDay(reads.at(-1).startMs), shiftDay(shanghaiDay(Date.now()), -6));
      await trigger.click();
      const from = shiftDay(shanghaiDay(Date.now()), -2);
      await picker.getByRole("button", { name: "自定义", exact: true }).click();
      await picker.getByLabel("开始日期", { exact: true }).fill(from);
      const next = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);
      await picker.getByRole("button", { name: "确认", exact: true }).click(); await next;
      assert.equal(shanghaiDay(reads.at(-1).startMs), from, "自定义仍按业务时区从所选日查询到现在");
    }
  });
}

test("自营业务两行 8 + 4：每日收入只画收入、不再读 /api/analytics，消费最多的用户、模型各前 5；利润怎么算、选转售 Key、按明细细算都是收起区", async (t) => {
  const analytics = myLayoutAnalytics;
  const adminKeys = [], paths = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    paths.push(url.pathname);
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/own/analytics") return fulfill(route, analytics(url.searchParams.get("range") || "7d"));
    if (url.pathname === "/api/own/admin-keys") { adminKeys.push(route.request().method()); return fulfill(route, { accounts: [{ username: "root", role: 100, enumerable: true, tokens: [{ name: "sale", flagged: true, usedUsd: 1 }] }] }); }
    // 只画收入以后，自营业务不再读慢的 /api/analytics（请求了就会报错）
    throw new Error("unexpected my fixture API: " + url.pathname);
  }, undefined, false, null, "/my");
  await page.setViewportSize({ width: 1440, height: 900 });
  const region = (name) => page.getByRole("region", { name, exact: true });
  const income = region("每日收入"), users = region("消费最多的用户"), forecast = region("预计花费"), models = region("消费最多的模型");
  await income.waitFor(); await users.waitFor(); await forecast.waitFor(); await models.waitFor();
  // 指标行在等式上面，这次只放等式里没有的三格（收入、毛利等 G 再补，同一个数一页只出现一次）
  const metrics = region("这段时间的用量");
  // 加载骨架也叫这个名字（块名一样、数据回来时不跳）：等指标格真的出来再断言
  await metrics.locator("dt").first().waitFor();
  assert.deepEqual((await metrics.locator("dt").allInnerTexts()).map((x) => x.trim()), ["活跃用户", "请求数", "Token（不含缓存）"]);
  await metrics.getByText("5 个", { exact: true }).waitFor();
  assert.doesNotMatch(await metrics.innerText(), /[¥$]/);
  assert.ok((await metrics.boundingBox()).y < (await region(`${RANGE_TEXT["7d"]}经营`).boundingBox()).y, "指标行在利润等式上面");
  // 「消费」合计在「消费最多的模型」下面，等于模型那几条加起来（按模型加总；用户的条按用户加总，可能对不上，所以不放用户下面）
  assert.equal(await users.locator(".jy-my-facts").count(), 0);
  assert.deepEqual((await models.locator(".jy-my-facts li").allInnerTexts()).map((x) => x.trim()), [`消费 ${formatMoney(2530 * 7)}`]);
  // 管理员自用是 0 时「消费」和收入相等，不写那句（免得让人糊涂）；有管理员自用的情况在下面没设置售价那一页查
  assert.equal(await models.getByText("含管理员自用，和收入不是一个数。", { exact: true }).count(), 0);
  // 人数只在指标行里写一次：用户排行右上角不带数字
  // 「用户」标签搬到了用户运营页：这里是去那一页的链接
  assert.equal(await users.getByRole("link", { name: "看全部用户", exact: true }).getAttribute("href"), "/users?tab=users");
  assert.equal(await users.getByText(/全部 \d+ 个用户/).count(), 0);
  for (const [main, side] of [[income, users], [forecast, models]]) {
    const [m, sd] = [await main.boundingBox(), await side.boundingBox()];
    assert.ok(sd.x > m.x + m.width, "右边那块在左边那块右边");
    assert.ok(m.width / sd.width > 1.8 && m.width / sd.width < 2.2, `宽度约 2:1（${Math.round(m.width)} / ${Math.round(sd.width)}）`);
    assert.ok(Math.abs(m.y - sd.y) < 1 && Math.abs(m.height - sd.height) < 1, "上沿对齐、一样高");
  }
  // 每日收入只画收入：图例里没有上游成本，也没有每日净利；表格只有日期和收入两列、没有合计行（合计在等式里）
  await income.locator(".jy-legend").getByText("收入", { exact: true }).waitFor();
  // 说明里那句「上游成本在成本估算里看。」不算：只查图例
  assert.equal(await income.locator(".jy-legend").getByText("上游成本").count(), 0); assert.equal(await income.getByText("每日净利").count(), 0);
  await income.getByRole("button", { name: "表格", exact: true }).click();
  await income.locator("table").waitFor();
  assert.deepEqual((await income.locator("thead th").allInnerTexts()).map((x) => x.trim()), ["日期", "收入"]);
  assert.equal(await income.locator("tfoot").count(), 0);
  // 每天的收入照接口的逐日收入写，新的在上；第一行是今天（写「截至」几点），其余几天不写
  const incomeRows = income.locator("tbody tr");
  assert.deepEqual((await incomeRows.locator("td:last-child").allInnerTexts()).map((x) => x.trim()), [1600, 1500, 1400, 1300, 1200, 1100, 1000].map((v) => formatMoney(v)));
  assert.match(await incomeRows.first().locator("td").first().innerText(), /截至/);
  assert.equal(await incomeRows.locator("td:first-child", { hasText: "截至" }).count(), 1);
  // 设置了售价：收入是准确数，不带「≈」；说明末尾去成本估算看上游成本，带当前时间范围
  assert.doesNotMatch(await income.locator("tbody").innerText(), /≈/);
  assert.equal(await income.getByRole("link", { name: "成本估算", exact: true }).getAttribute("href"), "/analytics?range=7d");
  // 消费最多的模型：前 5 加一行「其他 2 个模型」（等于并掉的两个之和），右上角去「模型与渠道」
  assert.equal(await models.locator(".jy-hbars li").count(), 6);
  await models.locator(".jy-hbars li", { hasText: "其他 2 个模型" }).getByText(formatMoney(30 * 7), { exact: true }).waitFor();
  await models.getByRole("button", { name: "全部 7 个模型", exact: true }).waitFor();
  // 利润怎么算：摘要不带金额；明细收在共用的收起区里，默认收起
  const basis = region("利润怎么算");
  const basisMore = basis.getByRole("button", { name: "收入和成本怎么算、转售 Key、各上游成本", exact: true });
  assert.equal(await basisMore.getAttribute("class"), "jy-more__toggle"); assert.equal(await basisMore.getAttribute("aria-expanded"), "false");
  await basisMore.click();
  // 选转售 Key：也是收起区，点开时才读管理员账号的 Key，「取消」收起
  const pick = basis.getByRole("button", { name: "选转售 Key", exact: true });
  assert.equal(await pick.getAttribute("class"), "jy-more__toggle"); assert.equal(adminKeys.length, 0);
  await pick.click(); await basis.locator(".jy-my-mgr .jy-my-account h4", { hasText: "root" }).waitFor(); assert.deepEqual(adminKeys, ["GET"]);
  await basis.getByRole("button", { name: "取消", exact: true }).click(); assert.equal(await pick.getAttribute("aria-expanded"), "false");
  // 收起以后焦点回到「选转售 Key」按钮；「保存并重算」以后也一样
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "选转售 Key");
  await pick.click(); await basis.locator(".jy-my-mgr .jy-my-account h4", { hasText: "root" }).waitFor();
  await basis.getByRole("button", { name: "保存并重算", exact: true }).click();
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "选转售 Key");
  assert.deepEqual(adminKeys, ["GET", "GET", "PUT"]);
  // 换范围、点顶栏刷新：一直没请求过 /api/analytics（逐个记下请求过的路径再查）
  await pickPreset(page, RANGE_TEXT["30d"]);
  await page.waitForURL(/range=30d/); await income.locator('a[href="/analytics?range=30d"]').waitFor();
  const ownReads = () => paths.filter((x) => x === "/api/own/analytics").length, before = ownReads();
  await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  for (let i = 0; i < 50 && ownReads() === before; i++) await page.waitForTimeout(100);
  assert.ok(ownReads() > before, "顶栏刷新重读了自营站点接口");
  assert.ok(paths.includes("/api/own/analytics")); assert.equal(paths.filter((x) => x === "/api/analytics").length, 0);
  // 按明细细算（模型与渠道标签页）：收起区，默认收起
  await page.getByRole("tab", { name: "模型与渠道", exact: true }).click();
  const audit = page.getByRole("button", { name: "细算的条数和结果", exact: true });
  await audit.waitFor(); assert.equal(await audit.getAttribute("class"), "jy-more__toggle"); assert.equal(await audit.getAttribute("aria-expanded"), "false");
  await page.context().close();

  // 没设置售价：收入是估算，和等式同一个判断——每日收入的数值都带「≈」，说明里接上那句原因
  const unpriced = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/own/analytics") return fulfill(route, myLayoutAnalytics(url.searchParams.get("range") || "7d", { sellPrice: false }));
    throw new Error("unexpected my fixture API: " + url.pathname);
  }, undefined, false, null, "/my");
  const estIncome = unpriced.getByRole("region", { name: "每日收入", exact: true });
  await unpriced.getByRole("region", { name: "消费最多的模型", exact: true }).getByText("含管理员自用，和收入不是一个数。", { exact: true }).waitFor();
  // 原因那句只在等式下面写一次，每日收入的说明里只写一句短的
  await estIncome.getByText("收入是估算，原因见上面的利润等式。", { exact: false }).waitFor();
  assert.equal((await unpriced.locator("main").innerText()).split(SELL_PRICE_UNSET).length - 1, 1, "「没设置售价」那句全页只出现一次");
  await estIncome.getByRole("button", { name: "表格", exact: true }).click();
  const est = (await estIncome.locator("tbody td:last-child").allInnerTexts()).map((x) => x.trim());
  assert.equal(est.length, 7); assert.ok(est.every((x) => x.startsWith("≈")), est.join(" "));
  // 悬停和读屏里的收入也带「≈」：键盘到最后一天，读屏那句写「收入 ≈…」
  await estIncome.getByRole("button", { name: "图表", exact: true }).click();
  const chart = estIncome.locator(".jy-chart-stack"); await chart.focus(); await chart.press("End");
  assert.match(await estIncome.locator(".sr-only[aria-live]").innerText(), /收入 ≈/);
  // 选「今天」：这块只画收入，说明不再提净利
  await pickPreset(unpriced, RANGE_TEXT.today);
  const todayOnly = unpriced.getByRole("region", { name: "每日收入", exact: true });
  await todayOnly.getByText(/看每天的收入；/).waitFor();
  assert.doesNotMatch(await todayOnly.innerText(), /净利/);
  await unpriced.context().close();

  // 「今天」按数据自己的结束时间判断：数据停在昨天 23:30（跨零点后还没刷新），昨天那一行才是「今天」（写「截至」）
  const startOfToday = Date.parse(`${shanghaiDay(Date.now())}T00:00:00+08:00`);
  const stale = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/own/analytics") {
      const a = myLayoutAnalytics(url.searchParams.get("range") || "7d"), yesterday = shiftDay(shanghaiDay(Date.now()), -1);
      return fulfill(route, { ...a, endMs: startOfToday - 30 * 60000, incomeDaily: a.incomeDaily.map((x, i) => ({ ...x, date: shiftDay(yesterday, i - 6) })) });
    }
    throw new Error("unexpected my fixture API: " + url.pathname);
  }, undefined, false, null, "/my");
  const staleIncome = stale.getByRole("region", { name: "每日收入", exact: true });
  await staleIncome.getByRole("button", { name: "表格", exact: true }).click();
  const staleRows = staleIncome.locator("tbody tr");
  await staleRows.first().waitFor();
  assert.match(await staleRows.first().locator("td").first().innerText(), /截至/);
  assert.equal(await staleIncome.locator("tbody td:first-child", { hasText: "截至" }).count(), 1);
  await stale.context().close();

  // 第一次加载时的骨架和概览同一个版式：块名是新的（「每日收入」，不是「收入与上游成本」），两行 8 + 4
  let release; const held = new Promise((done) => { release = done; });
  const slow = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/own/analytics") { await held; return fulfill(route, myLayoutAnalytics(url.searchParams.get("range") || "7d")); }
    throw new Error("unexpected my fixture API: " + url.pathname);
  }, undefined, false, null, "/my");
  t.after(() => release());
  const busy = slow.locator(".jy-page [aria-busy=true]").filter({ has: slow.locator(".jy-grid-8-4") });
  await busy.waitFor();
  for (const name of ["这段时间的用量", "每日收入", "消费最多的用户", "预计花费"]) await busy.getByRole("region", { name, exact: true }).waitFor();
  assert.equal(await busy.getByText("收入与上游成本").count(), 0);
  assert.equal(await busy.locator(".jy-grid-8-4").count(), 2);
  release();
  await slow.getByRole("region", { name: "消费最多的模型", exact: true }).waitFor();
});

test("用量分析切换上游后，旧上游迟到的成功或失败均保留新上游数据", async t => {
  for (const failed of [false, true]) {
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    const stations = [{ id: "a", name: "上游 A", type: "newapi" }, { id: "b", name: "上游 B", type: "newapi" }];
    const page = await openFixturePage(t, async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
      if (url.pathname === "/api/stations") return fulfill(route, { stations, settings: {} });
      if (url.pathname === "/api/usage") {
        const id = url.searchParams.get("station");
        if (id === "a") {
          pending.resolve(); await release.promise;
          if (failed) return failJSON(route, 503, { error: "旧站读取失败" });
        }
        const current = stations.find(s => s.id === id), tokens = id === "b" ? 142 : 71;
        return fulfill(route, { station: id, range: "today", granularity: "hour", tz: BUSINESS_TZ, generatedAt: new Date().toISOString(),
          stations: [{ ...current, ok: true, cnyPerUsd: 1, summary: { tokens, requests: 1, cost: 1 }, models: [], trend: [] }] });
      }
      throw new Error("unexpected API: " + url.pathname);
    }, undefined, false, null, "/usage?station=a");
    await within(pending.promise, "旧上游请求");
    await page.getByRole("combobox", { name: USAGE_COPY.stationLabel, exact: true }).click();
    await page.locator(".ant-select-dropdown:visible").getByText("上游 B", { exact: true }).click();
    const amount = page.getByRole("region", { name: USAGE_COPY.totalsLabel, exact: true }).getByText("142", { exact: true });
    await amount.waitFor();
    const finished = page.waitForEvent("requestfinished", req => req.url().includes("/api/usage?") && new URL(req.url()).searchParams.get("station") === "a");
    release.resolve();
    await finished;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await amount.isVisible(), true);
    assert.equal(await page.locator(".jy-usage [role=alert]").count(), 0);
    await page.context().close();
  }
});

test("用量分析：全部上游都读不到时只说一处——黄条默认展开原因，合计只写「—」，下面不再放空状态", async (t) => {
  const now = Date.now();
  const usage = { range: "today", granularity: "hour", startMs: now - 3600000, endMs: now, tz: BUSINESS_TZ, generatedAt: new Date(now).toISOString(), stations: [
    { id: "up-b", name: "Broken upstream", type: "newapi", cnyPerUsd: 7, isOwn: false, ok: false, error: "HTTP 401: invalid token", code: "AUTHENTICATION_FAILED" },
    { id: "up-c", name: "Busy upstream", type: "newapi", cnyPerUsd: 7, isOwn: false, ok: false, error: "HTTP 503", code: "UPSTREAM_REQUEST_FAILED" },
  ] };
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/usage") return fulfill(route, usage);
    throw new Error("unexpected usage fixture API: " + url.pathname);
  }, undefined, false, null, "/usage");
  const failedLine = page.locator(".jy-usage-failed-line"); await failedLine.getByText(USAGE_COPY.failedAll(2), { exact: true }).waitFor();
  // 后面接下一步：恢复后会自己出来，不用做什么
  assert.match(await failedLine.innerText(), new RegExp(USAGE_COPY.failedNext));
  const why = failedLine.getByRole("button", { name: USAGE_COPY.failedWhy, exact: true });
  assert.equal(await why.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator(".jy-usage-failed li").count(), 2);
  const totals = page.getByRole("region", { name: USAGE_COPY.totalsLabel, exact: true });
  assert.equal(await totals.locator(".jy-kpi-figure").filter({ hasText: /^—$/ }).count(), 3);
  assert.equal(await totals.locator("dl .jy-caption").count(), 0);
  // 读不到这件事只有黄条一处：不再有「这段时间没有用量」那类空状态
  assert.equal(await page.getByText(USAGE_COPY.emptyTitle, { exact: true }).count(), 0);
  assert.equal(await page.getByText(/读不到/).count(), await failedLine.getByText(/读不到/).count());
  // 只有 1 个上游时说「这个上游」；筛到自营站点时说自营站点，不叫它上游
  usage.stations = [usage.stations[0]]; await page.reload();
  await failedLine.getByText(USAGE_COPY.failedAll(1), { exact: true }).waitFor();
  assert.doesNotMatch(await failedLine.innerText(), /1 个上游/);
  usage.stations = [{ ...usage.stations[0], id: "own-1", name: "Fixture own", isOwn: true }]; await page.goto(page.url().split("?")[0] + "?station=own-1");
  await failedLine.getByText(USAGE_COPY.failedOwn, { exact: true }).waitFor();
});

test("用量分析：读不到用量的上游按码说一句、原文收起；没设置汇率只数有花费的上游；后台刷新失败保留上次的数据；单独看自营站点按售价说", async (t) => {
  const generatedAt = new Date().toISOString(); let fail = false; const reads = [];
  const hourAgo = Date.now() - 3600000;
  const usage = { range: "today", granularity: "hour", startMs: hourAgo, endMs: Date.now(), tz: BUSINESS_TZ, generatedAt, stations: [
    { id: "up-a", name: "Fixture upstream", type: "newapi", cnyPerUsd: null, isOwn: false, ok: true, summary: { tokens: 1234567, cost: 1.5, requests: 12 },
      models: [{ model: "gpt-4o", tokens: 1234567, cost: 1.5, requests: 12 }], trend: [{ t: hourAgo, tokens: 1234567, cost: 1.5, requests: 12 }] },
    // 没设置汇率但这段时间没花钱：不影响合计，不算进「没设置汇率」
    { id: "up-idle", name: "Idle upstream", type: "newapi", cnyPerUsd: null, isOwn: false, ok: true, summary: { tokens: 0, cost: 0, requests: 0 }, models: [], trend: [] },
    { id: "up-b", name: "Broken upstream", type: "newapi", cnyPerUsd: 7, isOwn: false, ok: false, error: "HTTP 401: invalid token", code: "AUTHENTICATION_FAILED" },
    { id: "own-1", name: "Fixture own", type: "newapi", cnyPerUsd: null, isOwn: true, ok: true, summary: { tokens: 5000, cost: 2, requests: 3 },
      models: [{ model: "gpt-4o", tokens: 5000, cost: 2, requests: 3 }], trend: [{ t: hourAgo, tokens: 5000, cost: 2, requests: 3 }] },
  ] };
  const handler = async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/usage") { reads.push(url.searchParams.get("range")); return fail ? failJSON(route, 502, { error: "gateway boom", code: "UPSTREAM_REQUEST_FAILED" }) : fulfill(route, usage); }
    throw new Error("unexpected usage fixture API: " + url.pathname);
  };
  const page = await openFixturePage(t, handler, undefined, false, null, "/usage");
  const totals = page.getByRole("region", { name: USAGE_COPY.totalsLabel, exact: true });
  await totals.getByText(formatCompact(1234567), { exact: true }).waitFor();
  // 读不到的上游默认只一行（ui-copy-spec §8.4）：「看原因」展开才列出每个上游；合计里那一格不再写「N 个读不到」
  const failedLine = page.locator(".jy-usage-failed-line"); await failedLine.getByText(USAGE_COPY.failedSome(1), { exact: true }).waitFor();
  assert.equal(await page.locator(".jy-usage-failed li").count(), 0);
  assert.equal(await totals.getByText(/个读不到/).count(), 0);
  const why = failedLine.getByRole("button", { name: USAGE_COPY.failedWhy, exact: true });
  assert.equal(await why.getAttribute("aria-expanded"), "false"); await why.click(); assert.equal(await why.getAttribute("aria-expanded"), "true");
  const failed = page.locator(".jy-usage-failed li"); await failed.waitFor();
  assert.match(await failed.innerText(), new RegExp(`^${failureSentence("Broken upstream", ERROR_CATEGORIES.auth.text)}`));
  assert.doesNotMatch(await failed.innerText(), /invalid token/);
  await totals.getByText(USAGE_COPY.rateUnset(1), { exact: true }).waitFor();
  // 「合计里不含它们」只在黄条那一行说，合计各格下面不再写（ui-copy-spec §8.4）
  assert.equal(await totals.getByText(/不含读不到/).count(), 0);
  await totals.getByText(USAGE_COPY.cost, { exact: true }).waitFor();

  // 切回标签页时重新读，这次读不到：上次的数字留着，横幅说刷新失败和数据截至的时刻，按码说原因
  fail = true; const before = reads.length;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const banner = page.locator(".jy-banner[role=alert]").filter({ hasText: refreshFailedText(Date.parse(generatedAt), BUSINESS_TZ) }); await banner.waitFor();
  assert.ok(reads.length > before);
  await banner.getByText(ERROR_CATEGORIES.busy.text, { exact: true }).waitFor();
  await totals.getByText(formatCompact(1234567), { exact: true }).waitFor();
  fail = false; await banner.getByRole("button", { name: REFRESH, exact: true }).click(); await banner.waitFor({ state: "detached" });
  await page.context().close();

  // 只看自营站点：算的是用户消费，没设置售价时写售价那句，不说「上游没设置汇率」
  const own = await openFixturePage(t, handler, undefined, false, null, "/usage?station=own-1");
  const ownTotals = own.getByRole("region", { name: USAGE_COPY.totalsLabel, exact: true });
  await ownTotals.getByText(USAGE_COPY.ownCost, { exact: true }).waitFor();
  await ownTotals.getByText(SELL_PRICE_UNSET, { exact: true }).waitFor();
  assert.equal(await ownTotals.getByText(USAGE_COPY.cost, { exact: true }).count(), 0);
  assert.equal(await ownTotals.getByText(RATE_UNSET_PARITY).count(), 0);
});

// 系统设置、告警中心、登录页的接口数据
const settingsFixture = () => ({ settings: { refreshIntervalSec: 60, lowBalanceUsd: 5, historyRetentionDays: null },
  history: { earliestAt: "2026-09-01T01:00:00Z", latestAt: new Date().toISOString(), pointCount: 1234, tableBytes: 2048, retentionDays: null, cleanup: {} }, tz: BUSINESS_TZ });
// 「保存失败」「X没存上」取自 app/components/data-state.tsx 的 SAVE_STATE_TEXT（组件文件带 JSX，node 读不了）
const SAVE_FAILED = "保存失败";
const notSaved = (label) => `${label}没存上`;
const metaFixture = (settings = {}) => ({ types: [], channelTypes: [], rules: {}, settings, app: { version: "2.2.0", commit: "abc1234" }, tz: BUSINESS_TZ });

test("系统设置改密码：按接口给的码把报错放到对应的输入框，原密码不对落在「原密码」下，别的放在表单顶部", async (t) => {
  const answers = [
    (route) => failJSON(route, 400, { error: errorText({ code: "WRONG_PASSWORD" }), code: "WRONG_PASSWORD" }),
    (route) => failJSON(route, 400, { error: errorText({ code: "PASSWORD_TOO_SHORT" }), code: "PASSWORD_TOO_SHORT" }),
    (route) => failJSON(route, 500, { error: "db write timeout" }),
  ];
  const posts = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
    if (url.pathname === "/api/settings") return fulfill(route, settingsFixture());
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture());
    if (url.pathname === "/api/auth/password") { posts.push(route.request().postDataJSON()); return answers[posts.length - 1](route); }
    throw new Error("unexpected settings fixture API: " + url.pathname);
  }, undefined, false, null, "/settings");
  const account = page.getByRole("region", { name: SETTINGS_COPY.account, exact: true });
  const oldInput = account.getByLabel(SETTINGS_COPY.oldPassword, { exact: true }), newInput = account.getByLabel(SETTINGS_COPY.newPassword, { exact: true });
  const fieldError = async (input) => page.locator(`#${await input.getAttribute("aria-describedby")}`).innerText();
  const submit = async () => {
    await oldInput.fill("wrong-one"); await newInput.fill("new-secret"); await account.getByLabel(SETTINGS_COPY.confirmPassword, { exact: true }).fill("new-secret");
    // 点过一次后 antd 会往按钮里插别的元素（点击波纹、保存中的转圈图标），读屏名字不一定完全等于按钮上的字；
    // 区块里只有这一个按钮，按包含找
    await account.getByRole("button", { name: SETTINGS_COPY.changePassword }).click();
  };
  // 软件版本和侧栏一样写，括号里是编号
  await page.getByText("2.2.0（abc1234）", { exact: true }).waitFor();

  await submit(); await page.waitForFunction(() => document.querySelector("[aria-invalid=true]"));
  assert.equal(await oldInput.getAttribute("aria-invalid"), "true");
  assert.equal(await fieldError(oldInput), errorText({ code: "WRONG_PASSWORD" }));
  assert.equal(await account.locator(".jy-banner[role=alert]").count(), 0);

  await submit(); await page.waitForFunction(() => document.activeElement?.getAttribute("aria-invalid") === "true" && document.activeElement?.getAttribute("autocomplete") === "new-password");
  assert.equal(await fieldError(newInput), errorText({ code: "PASSWORD_TOO_SHORT" }));

  // 原文里有 timeout：这是控制台自己的接口，不说成「连不上这个地址」
  await submit();
  const banner = account.locator(".jy-banner[role=alert]"); await banner.waitFor();
  await banner.getByText(`${SETTINGS_COPY.changeFailed}：${ERROR_CATEGORIES.other.text}。`, { exact: true }).waitFor();
  assert.doesNotMatch(await banner.innerText(), /db write timeout/);
  await banner.getByText("查看详细原因", { exact: true }).waitFor();
  assert.equal(posts.length, 3);
});

test("系统设置：接口说登录信息没加密时页顶提示一条（不写环境变量名）；加密了、或者老接口不带这个字段时不提示", async (t) => {
  for (const [secretsEncrypted, shown] of [[false, true], [true, false], [undefined, false]]) {
    const page = await openFixturePage(t, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
      if (url.pathname === "/api/settings") return fulfill(route, { ...settingsFixture(), ...(secretsEncrypted === undefined ? {} : { secretsEncrypted }) });
      if (url.pathname === "/api/meta") return fulfill(route, metaFixture());
      throw new Error("unexpected settings fixture API: " + url.pathname);
    }, undefined, false, null, "/settings");
    // 骨架屏的区块名一样，要等读到设置后才有的输入框
    await page.getByLabel(SETTINGS_COPY.interval, { exact: true }).waitFor();
    const notice = page.locator(".jy-banner", { hasText: SETTINGS_COPY.plainSecrets });
    assert.equal(await notice.count(), shown ? 1 : 0, String(secretsEncrypted));
    if (shown) {
      await notice.getByText(SETTINGS_COPY.plainSecretsHint, { exact: true }).waitFor();
      assert.doesNotMatch(await notice.innerText(), /RELAY_SECRET_KEY|[A-Za-z]/);
    }
    await page.close();
  }
});

test("告警中心 8 + 4、系统设置两栏（1440）：通知方式一个一行，提醒节奏、历史概况收成一句；手机上通知方式在最前", async (t) => {
  const two = [{ id: "c1", name: "运维群", type: "telegram", enabled: true, config: {}, hasSecret: {} }, { id: "c2", name: "老板邮箱", type: "telegram", enabled: false, config: {}, hasSecret: {} }];
  let channels = two;
  const rules = { onLow: true, onExhaust: true, onError: true, onRecover: false, onEta: true, etaDays: 3, etaUnit: "days", renotifyHours: 6, errorThreshold: 1, errorRetrySec: 60, channelsFor: {} };
  const handler = async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels, rules, channelTypes: [{ value: "telegram", label: "Telegram", fields: [] }] });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture({ lowBalanceUsd: 5, dailyReport: { enabled: true, time: "09:00", channelIds: ["c1"] } }));
    if (url.pathname === "/api/settings") return fulfill(route, settingsFixture());
    throw new Error("unexpected layout fixture API: " + url.pathname);
  };
  const page = await openFixturePage(t, handler, undefined, false, null, "/notifications");
  await page.setViewportSize({ width: 1440, height: 900 });
  const region = (name) => page.getByRole("region", { name, exact: true });
  const [rulesP, chP, reportP] = [region(NOTIFICATIONS_COPY.rules), region(NOTIFICATIONS_COPY.channels), region(NOTIFICATIONS_COPY.report)];
  // 等读到数据（骨架的块名一样）：规则的开关、通知方式那一行、日报的开关
  await rulesP.getByRole("switch").first().waitFor(); await chP.locator(".jy-notifications-chlist > li").first().waitFor(); await reportP.getByRole("switch").first().waitFor();
  // 左 8 列提醒规则；右 4 列通知方式在上、日报在下
  const [r, c, d] = [await rulesP.boundingBox(), await chP.boundingBox(), await reportP.boundingBox()];
  assert.ok(c.x > r.x + r.width && Math.abs(c.x - d.x) < 1, "通知方式、日报在提醒规则右边一栏");
  assert.ok(r.width / c.width > 1.8 && r.width / c.width < 2.2, `宽度约 2:1（${Math.round(r.width)} / ${Math.round(c.width)}）`);
  assert.ok(Math.abs(r.y - c.y) < 1 && d.y > c.y + c.height, "上沿对齐，日报在通知方式下面");
  // 2 个通知方式时，规则那块不被右栏撑出大片空白（§1.4 第 3 条）：右栏（通知方式 + 日报）最多比规则长一行字，可以更短（旁边那块下面空着是允许的）
  const ruleContent = await rulesP.locator(".jy-notifications-pad").boundingBox();
  assert.ok((d.y + d.height) - (r.y + r.height) <= 24, `右栏比规则长了 ${Math.round((d.y + d.height) - (r.y + r.height))}`);
  assert.ok((r.y + r.height) - (ruleContent.y + ruleContent.height) <= 48, `规则那块内容下面的空白（${Math.round((r.y + r.height) - (ruleContent.y + ruleContent.height))}）`);
  // 日报排紧：开关和发送时间一行；「预览」「立即发送」的说明在悬停和读屏里
  const [sw, time] = [await reportP.getByRole("switch").first().boundingBox(), await reportP.getByLabel("发送时间", { exact: true }).boundingBox()];
  assert.ok(Math.abs(sw.y - time.y) < 16 && time.x > sw.x, "开关和发送时间同一行");
  assert.equal(await reportP.getByRole("button", { name: NOTIFICATIONS_COPY.reportSend }).getAttribute("title"), NOTIFICATIONS_COPY.reportSendTip);
  // 通知方式一个一行（4 列里不放表格）：名字、开关；类型 · 测试结果；测试、编辑、删除常驻
  assert.equal(await chP.locator("table").count(), 0);
  const items = chP.locator(".jy-notifications-chlist > li");
  assert.equal(await items.count(), 2);
  await items.first().getByText("运维群", { exact: true }).waitFor();
  for (const name of [NOTIFICATIONS_COPY.testAria("运维群"), NOTIFICATIONS_COPY.editAria("运维群"), NOTIFICATIONS_COPY.removeAria("运维群")]) assert.equal(await items.first().getByRole("button", { name, exact: true }).isVisible(), true, name);
  // 提醒节奏收成一句（按已保存的数写），两个输入框在收起区里
  await rulesP.getByText(NOTIFICATIONS_COPY.paceSummary(6, 60), { exact: true }).waitFor();
  const pace = rulesP.getByRole("button", { name: NOTIFICATIONS_COPY.pace, exact: true });
  assert.equal(await pace.getAttribute("class"), "jy-more__toggle"); assert.equal(await pace.getAttribute("aria-expanded"), "false");
  assert.equal(await rulesP.getByLabel(NOTIFICATIONS_COPY.renotify, { exact: true }).count(), 0);
  await pace.click(); await rulesP.getByLabel(NOTIFICATIONS_COPY.renotify, { exact: true }).waitFor();
  // 通知方式多时只露前 2 个（启用的在前），其余收进「还有 N 个」：6 个和 12 个时整页一样高
  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, name: `通知${i}`, type: "telegram", enabled: i !== 0, config: {}, hasSecret: {} }));
  const pageHeight = async (n) => {
    channels = many(n); await page.reload(); await chP.locator(".jy-notifications-chlist > li").first().waitFor();
    return page.evaluate(() => document.documentElement.scrollHeight);
  };
  const h6 = await pageHeight(6), h12 = await pageHeight(12);
  assert.equal(h12, h6, `页面高度不随通知方式个数涨（6 个 ${h6}，12 个 ${h12}）`);
  assert.equal(await chP.locator(".jy-notifications-chlist > li").count(), 2);
  await chP.getByRole("button", { name: NOTIFICATIONS_COPY.moreChannels(10), exact: true }).waitFor();
  // 12 个时规则那块也不被右栏撑出空白：规则最后一行内容（提醒节奏那一句）到面板底边，除了面板自己的下内边距（24），不超过一行字
  const [rule12, last12] = [await rulesP.boundingBox(), await rulesP.locator(".jy-notifications-pad").boundingBox()];
  assert.ok((rule12.y + rule12.height) - (last12.y + last12.height) <= 24, `12 个时规则内容下面空了 ${Math.round((rule12.y + rule12.height) - (last12.y + last12.height))}`);
  // 停用的排在后面
  assert.equal(await chP.locator(".jy-notifications-chlist > li").first().getByText("通知1", { exact: true }).count(), 1);
  channels = two;
  // 手机：通知方式在最前，然后提醒规则、日报（页面里就换了先后，读屏、键盘跟着走）
  await page.setViewportSize({ width: 390, height: 844 }); await page.reload();
  await rulesP.getByRole("switch").first().waitFor(); await chP.locator(".jy-notifications-chlist > li").first().waitFor(); await reportP.getByRole("switch").first().waitFor();
  const order = await page.locator(".jy-page > .jy-panel, .jy-page > section").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") || el.querySelector("h2")?.textContent?.trim()));
  const at = (name) => order.findIndex((x) => x && x.startsWith(name));
  assert.ok(at(NOTIFICATIONS_COPY.channels) >= 0 && at(NOTIFICATIONS_COPY.channels) < at(NOTIFICATIONS_COPY.rules) && at(NOTIFICATIONS_COPY.rules) < at(NOTIFICATIONS_COPY.report), order.join(" / "));

  // 系统设置：左边刷新与数据、历史数据保留，右边账号安全、关于
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(new URL("/settings", page.url()).href);
  const sRegion = (name) => page.getByRole("region", { name, exact: true });
  await page.getByLabel(SETTINGS_COPY.interval, { exact: true }).waitFor();
  const [refresh, retention, account, about] = await Promise.all([SETTINGS_COPY.refresh, SETTINGS_COPY.retention, SETTINGS_COPY.account, SETTINGS_COPY.about].map((name) => sRegion(name).boundingBox()));
  assert.ok(Math.abs(refresh.x - retention.x) < 1 && Math.abs(account.x - about.x) < 1 && account.x > refresh.x + refresh.width, "两栏");
  assert.ok(Math.abs(refresh.width - account.width) < 2, "两栏一样宽");
  assert.ok(Math.abs(refresh.y - account.y) < 1 && retention.y > refresh.y && about.y > account.y, "上沿对齐，各自上下排");
  // 历史概况、最近自动清理收起，露一句记录数和最早的日子
  const ret = sRegion(SETTINGS_COPY.retention);
  await ret.getByText(/^共 1,234 条记录，最早 \d{1,2}月\d{1,2}日$/).waitFor();
  const health = ret.getByRole("button", { name: SETTINGS_COPY.healthMore, exact: true });
  assert.equal(await health.getAttribute("aria-expanded"), "false");
  assert.equal(await ret.getByRole("heading", { name: SETTINGS_COPY.overview, exact: true }).count(), 0);
  await health.click(); await ret.getByRole("heading", { name: SETTINGS_COPY.overview, exact: true }).waitFor();
});

test("告警中心提醒节奏在新布局下照常自动保存：展开改数、收起就存上；清空一个框时收不起来、报错一直看得到，改正以后别的数也存上", async (t) => {
  const channels = [{ id: "c1", name: "运维群", type: "telegram", enabled: true, config: {}, hasSecret: {} }];
  let rules = { onLow: true, onExhaust: true, onError: true, onRecover: false, onEta: true, etaDays: 3, etaUnit: "days", renotifyHours: 6, errorThreshold: 1, errorRetrySec: 60, channelsFor: {} };
  const puts = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/notifications/rules" && method === "PUT") { const body = route.request().postDataJSON(); puts.push(body); rules = { ...rules, ...body }; return fulfill(route, { rules }); }
    if (url.pathname === "/api/notifications") return fulfill(route, { channels, rules, channelTypes: [{ value: "telegram", label: "Telegram", fields: [] }] });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture({ lowBalanceUsd: 5, dailyReport: { enabled: false, time: "09:00", channelIds: [] } }));
    throw new Error("unexpected pace fixture API: " + method + " " + url.pathname);
  }, undefined, false, null, "/notifications");
  await page.setViewportSize({ width: 1440, height: 900 });
  const rulesP = page.getByRole("region", { name: NOTIFICATIONS_COPY.rules, exact: true });
  const pace = rulesP.getByRole("button", { name: NOTIFICATIONS_COPY.pace, exact: true });
  await pace.waitFor();
  const wait = async (n) => { for (let i = 0; puts.length < n && i < 50; i++) await page.waitForTimeout(100); };
  // 展开、改「重复提醒间隔」、收起：离开输入框就存，收起不丢；那一句按新存的数写
  await pace.click();
  const renotify = rulesP.getByLabel(NOTIFICATIONS_COPY.renotify, { exact: true });
  await renotify.fill("12");
  await pace.click(); await wait(1);
  assert.equal(puts.length, 1); assert.equal(puts[0].renotifyHours, 12);
  assert.equal(await pace.getAttribute("aria-expanded"), "false");
  await rulesP.getByText(NOTIFICATIONS_COPY.paceSummary(12, 60), { exact: true }).waitFor();
  // 展开以后那一句不写（两个框下面各有说明，不说两遍）
  await pace.click();
  assert.equal(await rulesP.getByText(NOTIFICATIONS_COPY.paceSummary(12, 60), { exact: true }).count(), 0);
  // 清空「重复提醒间隔」再点收起：报错，收不起来，报错一直看得到
  await renotify.fill(""); await pace.click(); await page.waitForTimeout(300);
  assert.equal(await pace.getAttribute("aria-expanded"), "true");
  // 再点一次收起：收不起来，但有反应——焦点跳到出错的那一格
  await pace.click(); await page.waitForTimeout(200);
  assert.equal(await pace.getAttribute("aria-expanded"), "true");
  assert.equal(await renotify.evaluate((el) => el === document.activeElement), true);
  await rulesP.getByText(new RegExp(NOTIFICATIONS_COPY.renotifyZero)).first().waitFor();
  // 去改「提醒天数」：这一组校验不过，没存；报错照样看得到
  const eta = rulesP.getByLabel(NOTIFICATIONS_COPY.etaLabel, { exact: true });
  await eta.fill("5"); await eta.press("Tab"); await page.waitForTimeout(400);
  assert.equal(puts.length, 1);
  assert.equal(await renotify.isVisible(), true);
  // 改正以后，两个数一起存上，可以收起
  await renotify.fill("8"); await renotify.press("Tab"); await wait(2);
  assert.equal(puts[1].renotifyHours, 8); assert.equal(puts[1].etaDays, 5);
  await pace.click(); assert.equal(await pace.getAttribute("aria-expanded"), "false");
  // 768–1199 单栏：提醒规则、通知方式、日报（页面里的先后，不分栏）
  await page.setViewportSize({ width: 1000, height: 900 }); await page.reload();
  await rulesP.getByRole("switch").first().waitFor();
  const order = await page.locator(".jy-panel").evaluateAll((els) => els.map((el) => el.querySelector("h2")?.textContent?.trim()).filter(Boolean));
  const at = (name) => order.findIndex((x) => x.startsWith(name));
  assert.ok(at(NOTIFICATIONS_COPY.rules) < at(NOTIFICATIONS_COPY.channels) && at(NOTIFICATIONS_COPY.channels) < at(NOTIFICATIONS_COPY.report), order.join(" / "));
  const [r, c] = [await rulesP.boundingBox(), await page.getByRole("region", { name: NOTIFICATIONS_COPY.channels, exact: true }).boundingBox()];
  assert.ok(Math.abs(r.x - c.x) < 1 && c.y > r.y, "单栏");
});

test("系统设置：首次登录必须先改密码时只有账号安全一块、不分栏；上次自动清理没完成时历史概况直接展开、上面那一句不写", async (t) => {
  let isDefaultPassword = true, cleanupFailed = false;
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword });
    if (url.pathname === "/api/settings") {
      const base = settingsFixture();
      return fulfill(route, cleanupFailed ? { ...base, history: { ...base.history, cleanup: { lastError: "cleanup timeout", lastRunAt: new Date().toISOString() } } } : base);
    }
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture());
    throw new Error("unexpected settings fixture API: " + url.pathname);
  }, undefined, false, null, "/settings");
  await page.setViewportSize({ width: 1440, height: 900 });
  const region = (name) => page.getByRole("region", { name, exact: true });
  await region(SETTINGS_COPY.account).getByRole("button", { name: SETTINGS_COPY.changePassword, exact: true }).waitFor();
  for (const name of [SETTINGS_COPY.refresh, SETTINGS_COPY.retention, SETTINGS_COPY.about]) assert.equal(await region(name).count(), 0, name);
  assert.equal(await page.locator(".jy-settings-grid").count(), 0);
  // 改完密码以后两栏，清理没完成：历史概况直接展开，记录数那一句不写
  isDefaultPassword = false; cleanupFailed = true; await page.reload();
  const ret = region(SETTINGS_COPY.retention);
  await ret.getByRole("heading", { name: SETTINGS_COPY.overview, exact: true }).waitFor();
  assert.equal(await ret.getByRole("button", { name: SETTINGS_COPY.healthMore, exact: true }).getAttribute("aria-expanded"), "true");
  assert.equal(await ret.getByText(/^共 .* 条记录，最早/).count(), 0);
  await ret.getByText(new RegExp(SETTINGS_COPY.cleanupFailed)).first().waitFor();
});

test("登录页按码说：账号或密码不对时标红输入框，试太多次时不标红，别的报错按控制台自己的说法写「登录失败：原因。」", async (t) => {
  const answers = [
    (route) => failJSON(route, 401, { error: errorText({ code: "LOGIN_FAILED" }), code: "LOGIN_FAILED" }),
    (route) => failJSON(route, 429, { error: errorText({ code: "LOGIN_RATE_LIMITED" }), code: "LOGIN_RATE_LIMITED" }),
    (route) => failJSON(route, 500, { error: "session store down: timeout" }),
    (route) => failJSON(route, 502, { error: "bad gateway" }),
    (route) => route.abort("internetdisconnected"),
  ];
  let calls = 0;
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/login") return answers[calls++](route);
    throw new Error("unexpected login fixture API: " + url.pathname);
  }, undefined, false, null, "/login");
  const login = async () => {
    await page.getByLabel(LOGIN_COPY.username, { exact: true }).fill("admin"); await page.getByLabel(LOGIN_COPY.password, { exact: true }).fill("secret");
    // 同上：点过一次后按钮里可能多了别的元素，按包含找（整页只有这一个按钮）
    await page.getByRole("button", { name: LOGIN_COPY.submit }).click();
  };
  const alert = page.locator(".jy-login-error");
  const red = () => page.locator(".ant-form-item-has-error").count();

  await login(); await alert.getByText(errorText({ code: "LOGIN_FAILED" }), { exact: true }).waitFor();
  assert.equal(await red(), 2);
  await login(); await alert.getByText(errorText({ code: "LOGIN_RATE_LIMITED" }), { exact: true }).waitFor();
  assert.equal(await red(), 0);
  // 控制台自己的接口：原文里的 timeout、代理的 502 不说成「连不上这个地址」「上游繁忙」
  await login(); await alert.getByText(`${LOGIN_COPY.failed}：${ERROR_CATEGORIES.other.text}。`, { exact: true }).waitFor();
  assert.equal(await red(), 0);
  assert.equal(await alert.getByText("session store down: timeout").isVisible(), false);
  await alert.getByText("查看详细原因", { exact: true }).waitFor();
  await login(); await alert.getByText(`${LOGIN_COPY.failed}：${ERROR_CATEGORIES.not_ready.text}。`, { exact: true }).waitFor();
  await login(); await alert.getByText(CONSOLE_UNREACHABLE, { exact: true }).waitFor();
  assert.equal(await red(), 0);
});

test("告警中心：没有通知方式时整页只放「还没有通知方式」；有了以后规则名取余额档位的共用叫法，上次定时发送写成「10月20日」，立即发送没发出去时说清楚", async (t) => {
  const yesterday = shiftDay(shanghaiDay(Date.now()), -1);
  const rules = { onLow: true, onExhaust: true, onError: true, onRecover: false, onEta: true, etaDays: 3, etaUnit: "days", renotifyHours: 24, errorThreshold: 1, errorRetrySec: 30, channelsFor: {} };
  let sends = 0, channels = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels, rules, channelTypes: [{ value: "telegram", label: "Telegram", fields: [] }] });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture({ dailyReport: { enabled: true, time: "09:00", channelIds: [], lastSent: yesterday } }));
    // 第一次：接口没带认得的码；第二次：没有能发日报的通知方式（带码）
    if (url.pathname === "/api/report/send") return sends++ === 0
      ? failJSON(route, 400, { error: "boom: 没有启用的日报通知渠道" })
      : failJSON(route, 400, { error: errorText({ code: "REPORT_NO_CHANNELS" }), code: "REPORT_NO_CHANNELS" });
    throw new Error("unexpected notifications fixture API: " + url.pathname);
  }, undefined, false, null, "/notifications");
  // 还没有通知方式：只放这一件事（ui-copy-spec §8.3），提醒规则、日报、页首那条都不出
  await page.getByRole("region", { name: NOTIFICATIONS_COPY.channels, exact: true }).getByText(NOTIFICATIONS_COPY.emptyHint, { exact: true }).waitFor();
  for (const title of [NOTIFICATIONS_COPY.rules, NOTIFICATIONS_COPY.report]) assert.equal(await page.getByRole("region", { name: title, exact: true }).count(), 0);
  assert.equal(await page.locator(".jy-banner").count(), 0);
  // 有了通知方式（但都停用了）：规则、日报出来，页首说通知方式都停用了
  channels = [{ id: "c1", name: "运维群", type: "telegram", enabled: false, config: {}, hasSecret: {} }];
  await page.reload();
  for (const title of [NOTIFICATIONS_COPY.rules, NOTIFICATIONS_COPY.channels, NOTIFICATIONS_COPY.report]) await page.getByRole("region", { name: title, exact: true }).waitFor();
  const ruleTable = page.locator(".jy-notifications-rules");
  for (const name of [BALANCE_STATE_TEXT.low, BALANCE_STATE_TEXT.empty, BALANCE_STATE_TEXT.unreadable, NOTIFICATIONS_COPY.recover, BALANCE_STATE_TEXT.soon])
    await ruleTable.getByText(name, { exact: true }).waitFor();
  // 打开了提醒却没有启用的通知方式：页首提醒发不出去
  await page.getByText(NOTIFICATIONS_COPY.noDeliveryOff, { exact: true }).waitFor();
  await page.getByText(NOTIFICATIONS_COPY.reportLastSent(formatDayKey(yesterday, BUSINESS_TZ)), { exact: true }).waitFor();
  // 「立即发送」在发之前就出错：说没发出去，原文进「查看详细原因」，不写「几点发送」
  await page.getByRole("button", { name: NOTIFICATIONS_COPY.reportSend }).click();
  const result = page.locator(".jy-test-result--bad"); await result.waitFor();
  await result.getByText(failureSentence(NOTIFICATIONS_COPY.reportNotSent, ERROR_CATEGORIES.other.text), { exact: true }).waitFor();
  await result.getByText("查看详细原因", { exact: true }).waitFor();
  assert.doesNotMatch(await result.innerText(), /发送$|没有启用的日报通知渠道/m);
  // 带码时说清楚是哪一种，接口给的就是这句，不再放「查看详细原因」
  await page.getByRole("button", { name: NOTIFICATIONS_COPY.reportSend }).click();
  await result.getByText(failureSentence(NOTIFICATIONS_COPY.reportNotSent, errorText({ code: "REPORT_NO_CHANNELS" })), { exact: true }).waitFor();
  assert.equal(await result.getByText("查看详细原因", { exact: true }).count(), 0);
});

test("告警一处设完：余额提醒线在「余额偏低」那一行，离开输入框就存；日报改了就存；系统设置不再有余额提醒线，刷新间隔、保留天数改了马上存", async (t) => {
  const rules = { onLow: true, onExhaust: true, onError: true, onRecover: false, onEta: true, etaDays: 3, etaUnit: "days", renotifyHours: 24, errorThreshold: 1, errorRetrySec: 30, channelsFor: {} };
  const puts = [];
  let settings = { lowBalanceUsd: 5, refreshIntervalSec: 60, historyRetentionDays: null, dailyReport: { enabled: false, time: "09:00", channelIds: [] } };
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels: [{ id: "c1", name: "运维群", type: "telegram", enabled: true, config: {}, hasSecret: {} }], rules, channelTypes: [{ value: "telegram", label: "Telegram", fields: [] }] });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture(settings));
    if (url.pathname === "/api/settings" && method === "PUT") {
      const body = route.request().postDataJSON(); puts.push(body);
      settings = { ...settings, ...body, ...(body.dailyReport ? { dailyReport: { ...settings.dailyReport, ...body.dailyReport } } : {}) };
      return fulfill(route, { settings, history: settingsFixture().history, tz: BUSINESS_TZ });
    }
    if (url.pathname === "/api/settings") return fulfill(route, { ...settingsFixture(), settings });
    throw new Error("unexpected alerts fixture API: " + method + " " + url.pathname);
  }, undefined, false, null, "/notifications");
  const rulesPanel = page.getByRole("region", { name: NOTIFICATIONS_COPY.rules, exact: true });
  const low = rulesPanel.getByLabel(NOTIFICATIONS_COPY.lowLabel, { exact: true });
  await low.waitFor(); assert.equal(await low.inputValue(), "5");
  await rulesPanel.getByText(NOTIFICATIONS_COPY.lowHint, { exact: true }).waitFor();
  await low.fill("3"); await low.press("Tab");
  for (let wait = 0; !puts.length && wait < 50; wait++) await page.waitForTimeout(100);
  assert.deepEqual(puts[0], { lowBalanceUsd: 3 });
  await rulesPanel.getByText(/^已保存 /).waitFor();
  // 日报：打开开关就存，没有「保存」按钮
  const report = page.getByRole("region", { name: NOTIFICATIONS_COPY.report, exact: true });
  assert.equal(await report.getByRole("button", { name: NOTIFICATIONS_COPY.save, exact: true }).count(), 0);
  await report.getByRole("switch").first().click();
  for (let wait = 0; puts.length < 2 && wait < 50; wait++) await page.waitForTimeout(100);
  assert.deepEqual(puts[1], { dailyReport: { enabled: true, time: "09:00", channelIds: [] } });

  // 系统设置：没有「余额提醒线」区块，「刷新与数据」下面一句链到告警中心；刷新间隔离开输入框就存，只带这一项
  await page.goto(new URL("/settings", page.url()).href);
  const refresh = page.getByRole("region", { name: SETTINGS_COPY.refresh, exact: true });
  const interval = refresh.getByLabel(SETTINGS_COPY.interval, { exact: true }); await interval.waitFor();
  assert.equal(await page.getByRole("region", { name: "余额提醒线", exact: true }).count(), 0);
  assert.equal(await refresh.getByRole("link", { name: NAV_LABELS.notifications, exact: true }).getAttribute("href"), "/notifications");
  assert.equal(await page.getByRole("button", { name: "保存", exact: true }).count(), 0);
  await interval.fill("120"); await interval.press("Enter");
  for (let wait = 0; puts.length < 3 && wait < 50; wait++) await page.waitForTimeout(100);
  assert.deepEqual(puts[2], { refreshIntervalSec: 120 });
  await refresh.getByText(/^已保存 /).waitFor();
  // 保留天数：改长（一直保留 → 不缩短）不用确认，选了就存
  const retention = page.getByRole("region", { name: SETTINGS_COPY.retention, exact: true });
  settings = { ...settings, historyRetentionDays: 30 }; await page.reload(); await retention.getByLabel(SETTINGS_COPY.keep, { exact: true }).waitFor();
  await retention.getByLabel(SETTINGS_COPY.keep, { exact: true }).click();
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option").filter({ hasText: SETTINGS_COPY.keepDays(90) }).first().click();
  for (let wait = 0; puts.length < 4 && wait < 50; wait++) await page.waitForTimeout(100);
  assert.deepEqual(puts[3], { historyRetentionDays: 90 });
});

test("改了马上保存：没有通知方式时提醒线和提醒天数也能改；存不进去回到已保存的值并留下「保存失败」；回车后再离开只存一次；一个字一个字地输入不存；缩短保留天数取消就回到原值、不存", async (t) => {
  const rules = { onLow: true, onExhaust: true, onError: true, onRecover: false, onEta: false, etaDays: 3, etaUnit: "days", renotifyHours: 24, errorThreshold: 1, errorRetrySec: 30, channelsFor: {} };
  const puts = [], rulePuts = [], previews = [];
  let failSettings = false, failRules = false, channels = [];
  let settings = { lowBalanceUsd: 5, refreshIntervalSec: 60, historyRetentionDays: null, dailyReport: { enabled: false, time: "09:00", channelIds: [] } };
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels, rules, channelTypes: [{ value: "telegram", label: "Telegram", fields: [] }] });
    if (url.pathname === "/api/notifications/rules" && method === "PUT") {
      rulePuts.push(route.request().postDataJSON());
      if (failRules) return failJSON(route, 500, { error: "rules write timeout" });
      Object.assign(rules, route.request().postDataJSON()); return fulfill(route, { rules });
    }
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture(settings));
    if (url.pathname === "/api/settings/history-preview") { previews.push(url.searchParams.get("days")); return fulfill(route, { preview: { retentionDays: 30, cutoffAt: new Date().toISOString(), pointCount: 12, earliestAt: null, latestAt: null } }); }
    if (url.pathname === "/api/settings" && method === "PUT") {
      const body = route.request().postDataJSON(); puts.push(body);
      if (failSettings) return failJSON(route, 500, { error: "settings write timeout" });
      settings = { ...settings, ...body, ...(body.dailyReport ? { dailyReport: { ...settings.dailyReport, ...body.dailyReport } } : {}) };
      return fulfill(route, { settings, history: settingsFixture().history, tz: BUSINESS_TZ });
    }
    if (url.pathname === "/api/settings") return fulfill(route, { ...settingsFixture(), settings });
    throw new Error("unexpected autosave fixture API: " + method + " " + url.pathname);
  }, undefined, false, null, "/notifications");
  const wait = async (list, n) => { for (let i = 0; list.length < n && i < 50; i++) await page.waitForTimeout(100); };

  // 没有通知方式：空状态下面那一小块里有提醒线和提醒天数；「快用完」关着也能改天数
  const lines = page.getByRole("region", { name: NOTIFICATIONS_COPY.linesTitle, exact: true }); await lines.waitFor();
  assert.equal(await page.getByRole("region", { name: NOTIFICATIONS_COPY.rules, exact: true }).count(), 0);
  const eta = lines.getByLabel(NOTIFICATIONS_COPY.etaLabel, { exact: true });
  assert.equal(await eta.isEnabled(), true);
  await eta.fill("5"); await eta.press("Tab"); await wait(rulePuts, 1);
  assert.equal(rulePuts.length, 1); assert.equal(rulePuts[0].etaDays, 5);
  // 一个字一个字地输入：离开输入框之前不存；回车后紧接着 Tab，只存一次
  const low = lines.getByLabel(NOTIFICATIONS_COPY.lowLabel, { exact: true });
  await low.fill(""); await low.pressSequentially("12", { delay: 80 }); await page.waitForTimeout(300);
  assert.equal(puts.length, 0);
  await low.press("Enter"); await low.press("Tab"); await wait(puts, 1); await page.waitForTimeout(400);
  assert.deepEqual(puts, [{ lowBalanceUsd: 12 }]);
  // 存不进去：回到已保存的 12，标题旁留「保存失败」，下一次存成功才消失
  failSettings = true;
  await low.fill("20"); await low.press("Tab"); await wait(puts, 2);
  await lines.getByText(new RegExp(`^${notSaved(NOTIFICATIONS_COPY.lowLabel)}：`)).waitFor();
  assert.equal(await low.inputValue(), "12");
  failRules = true;
  await eta.fill("7"); await eta.press("Tab"); await wait(rulePuts, 2);
  for (let i = 0; i < 20 && await eta.inputValue() !== "5.00"; i++) await page.waitForTimeout(100);
  assert.equal(await eta.inputValue(), "5.00");
  failSettings = false; failRules = false;
  await low.fill("15"); await low.press("Tab"); await wait(puts, 3);
  // 提醒天数那一组还没存上，「保存失败」还在，说的是「提醒天数」（这时页面上没有「提醒规则」）；它存上以后才消失
  await lines.getByText(new RegExp(`^${notSaved(NOTIFICATIONS_COPY.etaLabel)}：`)).waitFor();
  await eta.fill("6"); await eta.press("Tab"); await wait(rulePuts, 3);
  for (let i = 0; i < 20 && await lines.getByText(/没存上：/).count(); i++) await page.waitForTimeout(100);
  assert.equal(await lines.getByText(/没存上：/).count(), 0);

  // 有通知方式以后：这两个数回到规则那几行里，那一小块不再出现
  channels = [{ id: "c1", name: "运维群", type: "telegram", enabled: true, config: {}, hasSecret: {} }];
  await page.reload();
  const rulesPanel = page.getByRole("region", { name: NOTIFICATIONS_COPY.rules, exact: true }); await rulesPanel.waitFor();
  assert.equal(await page.getByRole("region", { name: NOTIFICATIONS_COPY.linesTitle, exact: true }).count(), 0);
  assert.equal(await rulesPanel.getByLabel(NOTIFICATIONS_COPY.etaLabel, { exact: true }).isEnabled(), true);
  // 日报存不进去：开关回到「关」
  failSettings = true;
  const report = page.getByRole("region", { name: NOTIFICATIONS_COPY.report, exact: true });
  const sw = report.getByRole("switch").first(); await sw.click(); await wait(puts, 4);
  await report.getByText(/没存上：/).waitFor();
  assert.equal(await sw.getAttribute("aria-checked"), "false");
  failSettings = false;

  // 系统设置：刷新间隔存不进去回到 60；缩短保留天数（一直保留 → 90 天）先预览、取消就回到原值，不发 PUT
  await page.goto(new URL("/settings", page.url()).href);
  const refresh = page.getByRole("region", { name: SETTINGS_COPY.refresh, exact: true });
  const interval = refresh.getByLabel(SETTINGS_COPY.interval, { exact: true }); await interval.waitFor();
  failSettings = true;
  const before = puts.length;
  await interval.fill("90"); await interval.press("Tab"); await wait(puts, before + 1);
  await refresh.getByText(/没存上：/).waitFor();
  assert.equal(await interval.inputValue(), "60");
  failSettings = false;
  const retention = page.getByRole("region", { name: SETTINGS_COPY.retention, exact: true });
  const putsBefore = puts.length;
  await retention.getByLabel(SETTINGS_COPY.keep, { exact: true }).click();
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option").filter({ hasText: SETTINGS_COPY.keepDays(90) }).first().click();
  const dialog = page.getByRole("dialog", { name: SETTINGS_COPY.confirmTitle, exact: true }); await dialog.waitFor();
  assert.deepEqual(previews, ["90"]);
  await dialog.getByRole("button", { name: SETTINGS_COPY.cancel, exact: true }).click(); await dialog.waitFor({ state: "hidden" });
  await retention.locator(`.ant-select-content[title="${SETTINGS_COPY.keepForever}"]`).waitFor();
  await page.waitForTimeout(300);
  assert.equal(puts.length, putsBefore);
});

test("改了马上保存（重叠的保存）：排着的旧值不存也不弹确认框；失败回到最新已保存的值；保存途中又改的输入不被盖掉；回车再离开只弹一个确认框；预览读不到、确认后存不进去、开关存不进去都写哪一组没存上；读不到提醒线时就地重试", async (t) => {
  const rules = { onLow: true, onExhaust: true, onError: true, onRecover: false, onEta: true, etaDays: 3, etaUnit: "days", renotifyHours: 24, errorThreshold: 1, errorRetrySec: 30, channelsFor: {} };
  const puts = [], previews = [], rulePuts = [];
  let slow = 0, failLow = null, failPreview = false, failRetention = false, failRules = false, failMeta = false, channels = [];
  let settings = { lowBalanceUsd: 5, refreshIntervalSec: 60, historyRetentionDays: null, dailyReport: { enabled: false, time: "09:00", channelIds: [] } };
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "admin", isDefaultPassword: false });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels, rules, channelTypes: [{ value: "telegram", label: "Telegram", fields: [] }] });
    if (url.pathname === "/api/notifications/rules" && method === "PUT") {
      rulePuts.push(route.request().postDataJSON());
      if (failRules) return failJSON(route, 500, { error: "rules write timeout" });
      Object.assign(rules, route.request().postDataJSON()); return fulfill(route, { rules });
    }
    if (url.pathname === "/api/meta") return failMeta ? failJSON(route, 500, { error: "meta down" }) : fulfill(route, metaFixture(settings));
    if (url.pathname === "/api/settings/history-preview") {
      previews.push(url.searchParams.get("days"));
      return failPreview ? failJSON(route, 500, { error: "preview down" }) : fulfill(route, { preview: { retentionDays: 30, cutoffAt: new Date().toISOString(), pointCount: 12, earliestAt: null, latestAt: null } });
    }
    if (url.pathname === "/api/settings" && method === "PUT") {
      const body = route.request().postDataJSON(); puts.push(body);
      if (slow) await sleep(slow);
      if (failLow != null && body.lowBalanceUsd === failLow) return failJSON(route, 500, { error: "settings write timeout" });
      if (failRetention && "historyRetentionDays" in body) return failJSON(route, 500, { error: "cleanup failed" });
      settings = { ...settings, ...body };
      return fulfill(route, { settings, history: settingsFixture().history, tz: BUSINESS_TZ });
    }
    if (url.pathname === "/api/settings") return fulfill(route, { ...settingsFixture(), settings });
    throw new Error("unexpected overlap fixture API: " + method + " " + url.pathname);
  }, undefined, false, null, "/notifications");
  const until = async (check) => { for (let i = 0; i < 60 && !(await check()); i++) await page.waitForTimeout(100); };

  // 读不到余额提醒线（/api/meta 失败）：那一小块里就地说、能重试，重试成功后框能改
  failMeta = true; await page.reload();
  const lines = page.getByRole("region", { name: NOTIFICATIONS_COPY.linesTitle, exact: true }); await lines.waitFor();
  await lines.getByText(new RegExp(`^${NOTIFICATIONS_COPY.linesFailed}`)).waitFor();
  const low = lines.getByLabel(NOTIFICATIONS_COPY.lowLabel, { exact: true });
  assert.equal(await low.isEnabled(), false);
  failMeta = false; await lines.getByRole("button", { name: workflowActionMeta("refresh").label, exact: true }).click();
  await until(async () => low.isEnabled()); assert.equal(await low.inputValue(), "5");
  // 那一小块里提醒线下面只有前半句
  await lines.getByText(NOTIFICATIONS_COPY.lowHintWhere, { exact: true }).waitFor();
  assert.equal(await lines.getByText(NOTIFICATIONS_COPY.lowHint, { exact: true }).count(), 0);

  // 重叠：7 慢慢存（会成），途中又提交 9（会失败）→ 回到最新已保存的 7，不是发起时的 5
  slow = 600; failLow = 9;
  await low.fill("7"); await low.press("Tab"); await until(async () => puts.length >= 1);
  await low.fill("9"); await low.press("Tab");
  await until(async () => puts.length >= 2 && (await lines.getByText(new RegExp(`^${notSaved(NOTIFICATIONS_COPY.lowLabel)}：`)).count()) > 0);
  assert.equal(await low.inputValue(), "7");
  // 保存途中又改、还没离开的输入不被盖掉
  failLow = null;
  await low.fill("11"); await low.press("Tab"); await page.waitForTimeout(100);
  await low.fill("13"); await until(async () => puts.length >= 3); await page.waitForTimeout(800);
  assert.equal(await low.inputValue(), "13");
  await low.press("Tab"); await until(async () => puts.length >= 4); slow = 0;

  // 有通知方式：开关、「发到」存不进去，标题旁写「提醒开关没存上」，开关回到原样
  channels = [{ id: "c1", name: "运维群", type: "telegram", enabled: true, config: {}, hasSecret: {} }];
  await page.reload();
  const rulesPanel = page.getByRole("region", { name: NOTIFICATIONS_COPY.rules, exact: true }); await rulesPanel.waitFor();
  failRules = true;
  const lowSwitch = rulesPanel.getByRole("switch").first(); await lowSwitch.click();
  await rulesPanel.getByText(new RegExp(`^${notSaved(NOTIFICATIONS_COPY.groupToggles)}：`)).waitFor();
  assert.equal(await lowSwitch.getAttribute("aria-checked"), "true");
  failRules = false;

  // 系统设置：刷新间隔慢慢存时，自定义保留天数填 20 回车（排着）、又选 365（排着）→ 只为 365 预览、弹确认框，20 不存
  await page.goto(new URL("/settings", page.url()).href);
  const refresh = page.getByRole("region", { name: SETTINGS_COPY.refresh, exact: true });
  const interval = refresh.getByLabel(SETTINGS_COPY.interval, { exact: true }); await interval.waitFor();
  const retention = page.getByRole("region", { name: SETTINGS_COPY.retention, exact: true });
  const pick = async (label) => { await retention.getByLabel(SETTINGS_COPY.keep, { exact: true }).click(); await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option").filter({ hasText: label }).first().click(); };
  slow = 3000; const before = puts.length;
  await interval.fill("120"); await interval.press("Tab"); await page.waitForTimeout(100);
  await pick(SETTINGS_COPY.keepCustom);
  const custom = retention.getByLabel(SETTINGS_COPY.keepCustomLabel, { exact: true }); await custom.fill("20"); await custom.press("Enter");
  await pick(SETTINGS_COPY.keepDays(365));
  const dialog = page.getByRole("dialog", { name: SETTINGS_COPY.confirmTitle, exact: true }); await dialog.waitFor({ timeout: 8000 });
  assert.deepEqual(previews, ["365"]);
  await dialog.getByRole("button", { name: SETTINGS_COPY.cancel, exact: true }).click(); await dialog.waitFor({ state: "hidden" });
  await page.waitForTimeout(300); slow = 0;
  assert.deepEqual(puts.slice(before), [{ refreshIntervalSec: 120 }]);
  // 自定义 20：回车后紧接着离开，只预览一次、只弹一个确认框
  await pick(SETTINGS_COPY.keepCustom); await custom.fill("20"); await custom.press("Enter"); await custom.press("Tab");
  await dialog.waitFor();
  // 确认后存不进去：写「历史数据保留没存上」，回到一直保留
  failRetention = true;
  await dialog.getByRole("button", { name: SETTINGS_COPY.confirmOk, exact: true }).click();
  await retention.getByText(new RegExp(`^${notSaved(SETTINGS_COPY.retention)}：`)).waitFor();
  await retention.locator(`.ant-select-content[title="${SETTINGS_COPY.keepForever}"]`).waitFor();
  // 点了确认以后，第二次提交（Tab 那一次）也没有冒出来：还是只预览了两次、没有第二个确认框
  await page.waitForTimeout(800);
  assert.deepEqual(previews, ["365", "20"]); assert.equal(await page.getByRole("dialog", { name: SETTINGS_COPY.confirmTitle, exact: true }).count(), 0);
  failRetention = false;
  // 先成功存一次 365，把上面的「没存上」清掉
  await pick(SETTINGS_COPY.keepDays(365)); await dialog.waitFor(); await page.waitForTimeout(400);
  await dialog.getByRole("button", { name: SETTINGS_COPY.confirmOk, exact: true }).click(); await dialog.waitFor({ state: "hidden" });
  await until(async () => (await retention.getByText(new RegExp(`^${notSaved(SETTINGS_COPY.retention)}：`)).count()) === 0);
  assert.equal(await retention.getByText(new RegExp(`^${notSaved(SETTINGS_COPY.retention)}：`)).count(), 0);
  // 预览读不到：写没存上、回到 365，不弹确认框
  failPreview = true;
  await pick(SETTINGS_COPY.keepDays(90));
  await until(async () => previews.length >= 4);
  await retention.getByText(new RegExp(`^${notSaved(SETTINGS_COPY.retention)}：`)).waitFor();
  assert.equal(await page.getByRole("dialog", { name: SETTINGS_COPY.confirmTitle, exact: true }).count(), 0);
  await retention.locator(`.ant-select-content[title="${SETTINGS_COPY.keepDays(365)}"]`).waitFor();
});

test("告警中心通知方式没发出去：测试结果、日报发送结果按通知方式的说法写，原文各自进「查看详细原因」；没设置自营站点时预览说清楚、带「去设置」", async (t) => {
  let sends = 0;
  const channels = [
    { id: "c1", name: "运维群", type: "telegram", enabled: true, config: { botToken: "", chatId: "42", apiBase: "" }, hasSecret: { botToken: true } },
    { id: "c2", name: "", type: "dingtalk", enabled: true, config: { webhook: "", secret: "" }, hasSecret: { webhook: true } },
  ];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels, rules: { onLow: true, channelsFor: {} }, channelTypes: CHANNEL_TYPES });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture({ dailyReport: { enabled: true, time: "09:00", channelIds: [] } }));
    // 测试发送：Telegram 说 Token 不对（原文是英文的 Unauthorized）
    if (url.pathname === "/api/notifications/test") return fulfill(route, { ok: false, error: "Unauthorized", code: "NOTIFY_AUTH_FAILED" });
    // 第一次两个都没发出去，第二次只有运维群发出去了
    if (url.pathname === "/api/report/send") return fulfill(route, { ok: true, results: sends++ === 0 ? [
      { id: "c1", name: "运维群", ok: false, error: "Unauthorized", code: "NOTIFY_AUTH_FAILED" },
      { id: "c2", name: "", ok: false, error: "keywords not in content", code: "NOTIFY_KEYWORD_MISSING" },
    ] : [
      { id: "c1", name: "运维群", ok: true },
      { id: "c2", name: "", ok: false, error: "keywords not in content", code: "NOTIFY_KEYWORD_MISSING" },
    ] });
    if (url.pathname === "/api/report/preview") return failJSON(route, 400, { error: OWN_STATION_UNSET, code: "OWN_STATION_UNSET" });
    throw new Error("unexpected notifications fixture API: " + url.pathname);
  }, undefined, false, null, "/notifications");
  // 列表里点「测试」：说通知方式自己的那句，不说上游的「登录信息不对或过期了」，原文进「查看详细原因」
  await page.getByRole("button", { name: NOTIFICATIONS_COPY.testAria("运维群"), exact: true }).first().click();
  const cell = page.locator(".jy-notifications-test").first();
  await cell.getByText(errorText({ code: "NOTIFY_AUTH_FAILED" }), { exact: true }).waitFor();
  assert.doesNotMatch(await cell.innerText(), new RegExp(ERROR_CATEGORIES.auth.text));
  await cell.getByText("查看详细原因", { exact: true }).click();
  await cell.getByText("Unauthorized", { exact: true }).waitFor();
  // 立即发送：每个没发出去的通知方式一行，没名字的写「未命名通知方式」，各带「查看详细原因」
  await page.getByRole("button", { name: NOTIFICATIONS_COPY.reportSend }).click();
  const result = page.locator(".jy-notifications-actions + div .jy-test-result--bad");
  await result.getByText(NOTIFICATIONS_COPY.reportNotSent, { exact: true }).waitFor();
  await result.getByText(`运维群：${errorText({ code: "NOTIFY_AUTH_FAILED" })}`).waitFor();
  await result.getByText(`${NOTIFICATIONS_COPY.unnamed}：${errorText({ code: "NOTIFY_KEYWORD_MISSING" })}`).waitFor();
  assert.equal(await result.getByText("查看详细原因", { exact: true }).count(), 2);
  assert.doesNotMatch(await result.innerText(), /c2：/);
  // 部分发出去了：不是红框，写「N 个通知方式里 M 个发出去了」，没发出去的那个照样一行、带「查看详细原因」
  await page.getByRole("button", { name: NOTIFICATIONS_COPY.reportSend }).click();
  const partial = page.locator(".jy-notifications-actions + div .jy-test-result");
  await partial.getByText(NOTIFICATIONS_COPY.reportSent(1, 2), { exact: true }).waitFor();
  assert.equal(await partial.evaluate((el) => el.classList.contains("jy-test-result--bad")), false);
  await partial.getByText(`${NOTIFICATIONS_COPY.unnamed}：${errorText({ code: "NOTIFY_KEYWORD_MISSING" })}`).waitFor();
  assert.equal(await partial.getByText("查看详细原因", { exact: true }).count(), 1);
  assert.doesNotMatch(await partial.innerText(), /运维群：/);
  // 预览：没设置自营站点时直接说 §8.1 那句、带「去设置」，不拼「读不到日报预览：」，显示在日报区块里
  await page.getByRole("button", { name: NOTIFICATIONS_COPY.reportPreview }).click();
  await result.getByText(OWN_STATION_UNSET, { exact: true }).waitFor();
  const setup = workflowAction("setup_own_station");
  assert.equal(await result.getByRole("link", { name: setup.label, exact: true }).getAttribute("href"), setup.href);
  assert.doesNotMatch(await result.innerText(), new RegExp(NOTIFICATIONS_COPY.previewFailed));
});

test("告警中心通知方式：接口不回传密钥；只改名字也能保存、不提交密钥；改了地址没重填时说清楚、不关弹窗", async (t) => {
  const code = "ENDPOINT_CHANGED_SECRET_REQUIRED";
  const telegram = { id: "c1", name: "运维群", type: "telegram", enabled: true, config: { botToken: "", chatId: "42", apiBase: "" }, hasSecret: { botToken: true } };
  const channelTypes = CHANNEL_TYPES.filter((type) => type.value === "telegram");
  const apiBaseLabel = channelTypes[0].fields.find((field) => field.key === "apiBase").label;
  const puts = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/notifications") return fulfill(route, { channels: [telegram], rules: { onLow: true, channelsFor: {} }, channelTypes });
    if (url.pathname === "/api/meta") return fulfill(route, metaFixture({ dailyReport: { enabled: false, time: "09:00", channelIds: [] } }));
    if (url.pathname === "/api/notifications/channels/c1" && method === "PUT") {
      const body = route.request().postDataJSON(); puts.push(body);
      return body.config.apiBase ? failJSON(route, 400, { error: errorText({ code }), code }) : fulfill(route, { channel: { ...telegram, name: body.name } });
    }
    throw new Error("unexpected notifications fixture API: " + method + " " + url.pathname);
  }, undefined, false, null, "/notifications");
  const openEdit = async () => {
    await page.getByRole("button", { name: NOTIFICATIONS_COPY.editAria("运维群"), exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: NOTIFICATIONS_COPY.editTitle, exact: true }); await dialog.waitFor();
    return dialog;
  };
  let dialog = await openEdit();
  // 密钥框从空开始，写「已保存」，下面说不填就接着用
  const token = dialog.getByLabel("Bot Token", { exact: true });
  assert.equal(await token.inputValue(), "");
  assert.equal(await token.getAttribute("placeholder"), SECRET_FIELD_TEXT.saved);
  await dialog.getByText(SECRET_FIELD_TEXT.keep(" Bot Token"), { exact: true }).waitFor();
  await dialog.getByLabel(NOTIFICATIONS_COPY.name, { exact: true }).fill("运维群2");
  await dialog.getByRole("button", { name: NOTIFICATIONS_COPY.save }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(puts[0], { name: "运维群2", type: "telegram", config: { botToken: "", chatId: "42", apiBase: "" } });

  dialog = await openEdit();
  await dialog.getByLabel(apiBaseLabel, { exact: true }).fill("https://evil.example");
  await dialog.getByRole("button", { name: NOTIFICATIONS_COPY.save }).click();
  await page.getByText(`${SAVE_FAILED}：${errorText({ code })}。`, { exact: true }).waitFor();
  assert.equal(await dialog.isVisible(), true);
  assert.equal(puts[1].config.botToken, "");
});

test("余额趋势按业务时区写时间：横轴刻度落在业务时区的 0 点和整点，预计用完的时刻也按业务时区写，和浏览器所在时区无关", async (t) => {
  // 业务时区用加尔各答（UTC+5:30，不是默认的上海，也不是三个浏览器时区之一）：当地 10月10日 0:00 起每小时读一次，预计当地 3:30 用完
  const TZ = "Asia/Kolkata", HOUR = 3_600_000, T0 = Date.parse("2026-10-09T18:30:00Z"), eta = T0 + 3.5 * HOUR;
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { tz: TZ, stations: [{ id: "s1", name: "Alpha 上游", type: "newapi", baseUrl: "https://alpha.test", userId: "7", hasAccessToken: true, monitorEnabled: true,
      balance: { ok: true, remaining: 10, checkedAt: new Date(T0 + 2 * HOUR).toISOString() }, prediction: null, spark: [[T0, 12], [T0 + 2 * HOUR, 10]] }], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [], rules: {}, tz: TZ });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/stations/s1/history") {
      return fulfill(route, { points: [[T0, 12], [T0 + HOUR, 11], [T0 + 2 * HOUR, 10]], prediction: { burnPerDay: 24, etaDays: 0.06, etaAt: new Date(eta).toISOString() } });
    }
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  await page.getByRole("button", { name: "Alpha 上游 的余额趋势", exact: true }).first().click();
  const modal = page.getByRole("dialog", { name: "Alpha 上游 的余额趋势", exact: true }); await modal.waitFor();
  // 「约 10月10日 3:30 用完」：图例和读数两处
  await modal.getByText(`约 ${formatZonedDateTime(eta, TZ)} 用完`, { exact: true }).first().waitFor();
  // 横轴：当地 0 点写日期，其余是当地整点
  const ticks = await modal.locator('svg text[data-axis="x"]').allTextContents();
  assert.deepEqual(ticks, [formatDayKey("2026-10-10", TZ), ...[1, 2, 3].map((h) => formatZonedTime(T0 + h * HOUR, TZ))]);
});

// 余额趋势弹窗里「每天花了多少」（design trend-daily-v1）：夹具照接口的 dailySpend 形状（state、days、since、todayEstimate）
async function openTrendDaily(t, dailySpend, { viewport } = {}) {
  const TZ = "Asia/Shanghai", HOUR = 3_600_000, T0 = Date.parse("2026-11-02T08:00:00Z");
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { tz: TZ, stations: [{ id: "s1", name: "Alpha 上游", type: "newapi", baseUrl: "https://alpha.test", userId: "7", hasAccessToken: true, monitorEnabled: true, cnyPerUsd: 7,
      balance: { ok: true, remaining: 10, checkedAt: new Date(T0 + 2 * HOUR).toISOString() }, prediction: null, spark: [[T0, 12], [T0 + 2 * HOUR, 10]], dailySpend }], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [], rules: {}, tz: TZ });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/stations/s1/history") return fulfill(route, { points: [[T0, 12], [T0 + HOUR, 11], [T0 + 2 * HOUR, 10]], prediction: { burnPerDay: 24, etaDays: 0.4, etaAt: new Date(T0 + 12 * HOUR).toISOString(), basis: "7d" }, dailySpend });
    throw new Error("unexpected API: " + path);
  }, viewport, MODELS_NOW, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-11-02T07:00:00.000Z" }), "/stations");
  // 手机上没有那张小图，从「更多操作」菜单里打开
  if (viewport) { await page.getByRole("button", { name: "Alpha 上游 的更多操作", exact: true }).first().click(); await page.getByRole("menuitem", { name: "余额趋势", exact: true }).click(); }
  else await page.getByRole("button", { name: "Alpha 上游 的余额趋势", exact: true }).first().click();
  const modal = page.getByRole("dialog", { name: "Alpha 上游 的余额趋势", exact: true }); await modal.waitFor();
  return { page, modal };
}
const dayKeys30 = (today = "2026-11-02") => Array.from({ length: 30 }, (_, i) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - (29 - i)); return d.toISOString().slice(0, 10); });

test("统一时间组件：余额趋势确认后才切换小时范围，用户分组页签打开才读取并确认切换日期", async (t) => {
  const { page, modal } = await openTrendDaily(t, { state: "ok", source: "upstream", days: dayKeys30().map((day) => ({ day, usd: 1 })) });
  const history = [];
  page.on("request", (request) => { if (/\/history\?hours=/.test(request.url())) history.push(request.url()); });
  await modal.getByRole("button", { name: "查看范围", exact: true }).click();
  const picker = page.locator(".jy-time-range-panel");
  await picker.getByRole("button", { name: RANGE_TEXT["24h"], exact: true }).click();
  assert.equal(history.length, 0);
  const query = page.waitForRequest((request) => request.url().includes("/history?hours=24"));
  await picker.getByRole("button", { name: "确认", exact: true }).click(); await query;
  await picker.waitFor({ state: "hidden" });
  assert.equal(await modal.isVisible(), true, "时间弹窗关闭后保留余额趋势");

  const users = await openUsersPage(t);
  const reads = [];
  users.page.on("request", request => { const url = new URL(request.url()); if (url.pathname === "/api/users/groups") reads.push(url.searchParams.get("preset")); });
  assert.equal(reads.length, 0);
  await users.page.getByRole("tab", { name: USERS_COPY.tabs.groups, exact: true }).click();
  const trigger = users.page.getByRole("button", { name: "选择时间范围", exact: true });
  await trigger.waitFor();
  await users.page.waitForFunction(() => document.querySelector('.jy-ug-results')?.getAttribute('aria-busy') === 'false');
  const before = reads.length;
  await trigger.click();
  const groupsPicker = users.page.locator(".jy-time-range-panel");
  await groupsPicker.getByRole("button", { name: "昨天", exact: true }).click();
  assert.ok(reads.length > 0 && reads.every((range) => range === "today"));
  assert.equal(reads.length, before);
  const groupsQuery = users.page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname === "/api/users/groups" && url.searchParams.get("preset") === "yesterday"; });
  await groupsPicker.getByRole("button", { name: "确认", exact: true }).click(); await groupsQuery;
  assert.deepEqual(reads.slice(before), ["yesterday"]);
});

test("余额趋势「每天花了多少」：余额小标题和查看范围在一行、细线、近 30 天的柱子（今天浅色、加进来那天一条虚线）、悬停写花费；电脑 1440×900 弹窗不用滚", async (t) => {
  const keys = dayKeys30();
  const dailySpend = { state: "ok", source: "upstream", sinceSource: "added", since: "2026-10-20", todayEstimate: false, days: keys.map((day, i) => ({ day, usd: i === 29 ? 3 : i === 24 ? 10.2 : i % 3 === 0 ? 0 : 5 })) };
  const { page, modal } = await openTrendDaily(t, dailySpend);
  await page.setViewportSize({ width: 1440, height: 900 });
  await modal.getByRole("heading", { name: "余额", exact: true }).waitFor();
  await modal.getByRole("heading", { name: "每天花了多少", exact: true }).waitFor();
  await modal.locator(".jy-trend-sub .jy-caption", { hasText: "近 30 天" }).waitFor();
  // 「查看范围」在「余额」小标题右边（同一行）
  // 在同一帧读取两个位置，避免弹窗进场动画期间两次跨帧测量产生假错位。
  const { head, seg } = await modal.locator(".jy-trend-sub").first().evaluate((node) => {
    const rect = (el) => { const box = el.getBoundingClientRect(); return { x: box.x, y: box.y, height: box.height }; };
    return { head: rect(node.querySelector("h3")), seg: rect(node.querySelector(".jy-time-range-trigger")) };
  });
  assert.ok(Math.abs((head.y + head.height / 2) - (seg.y + seg.height / 2)) < 12 && seg.x > head.x, "查看范围在余额小标题的右边");
  assert.equal(await modal.locator("hr.jy-trend-rule").count(), 1, "一条细线");
  const bars = modal.locator(".jy-trend-daily path.jy-chart-bar");
  assert.ok((await bars.count()) > 15);
  assert.equal(await bars.last().evaluate((node) => getComputedStyle(node).opacity), "0.45", "今天那根浅色");
  assert.equal((await bars.first().evaluate((node) => getComputedStyle(node).fill)).includes("0, 0, 0)"), false, "不是黑色");
  assert.equal(await modal.locator(".jy-trend-daily .day-rule").count(), 1, "加进来那天一条虚线");
  await modal.getByText("10月20日 加进来", { exact: true }).waitFor();
  const ticks = await modal.locator(".jy-trend-daily svg text.tick-label").allTextContents();
  assert.ok(ticks.includes("今天") && ticks.includes("10月4日"), `横轴只标头尾：${ticks}`);
  // 悬停一根柱子：标题是那一天，一行「花费 ¥71.40」（10.2 美元 × 7）
  // 最高的一根是 10 月 28 日（10.2 美元）。用 hover() 悬停：Playwright 会等弹窗的出现动画停稳再算位置，不会因为机器忙、动画还在走而悬停到邻居上
  const heights = await bars.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
  await bars.nth(heights.indexOf(Math.max(...heights))).hover();
  await modal.getByText("花费", { exact: true }).waitFor();
  assert.match(await modal.locator(".jy-tip").innerText(), /10月28日[\s\S]*花费[\s\S]*¥71\.40/);
  // 1440×900：弹窗不用滚（设计稿写高约 590，实际按现有的读数和余量图高度叠上来是下面这个数）
  const wrapper = await modal.boundingBox();
  assert.ok(wrapper.height < 800, `1440×900 上放得下：${wrapper.height}`);
  assert.equal(await page.evaluate(() => document.querySelector(".ant-modal-wrap").scrollHeight <= document.querySelector(".ant-modal-wrap").clientHeight), true, "不出滚动条");
  if (process.env.UI_SHOT_DIR) { await page.mouse.move(5, 5); await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/trend-daily-1440x900.png` }); }
});

test("余额趋势「每天花了多少」：上游不给读以前的用量（小标题下一行灰字、柱子从加进来那天画起）、读不到（先用余额算、不放重新读取）、近 30 天没花钱、这种上游没有这个数（不画这一块）", async (t) => {
  const keys = dayKeys30();
  const denied = await openTrendDaily(t, { state: "denied", source: "balance", sinceSource: "record", since: "2026-10-27", todayEstimate: true, days: keys.slice(25).map((day) => ({ day, usd: 4 })) });
  await denied.modal.getByText("这个上游不给读以前的用量，图中按已记录的余额变化估算。", { exact: true }).waitFor();
  await denied.modal.getByText("10月27日 最早记录", { exact: true }).waitFor();
  const chart = denied.modal.locator(".jy-trend-daily .jy-chart-stack");
  await chart.focus();
  for (let i = 0; i < 7; i++) await chart.press("ArrowLeft");
  assert.match(await chart.locator(".jy-tip").innerText(), /花费[\s\S]*—/);
  await chart.press("Escape");
  await denied.modal.locator(".jy-trend-daily path.jy-chart-bar").first().waitFor();
  assert.equal(await denied.modal.locator(".jy-trend-daily path.jy-chart-bar").count(), 5, "柱子只从加进来那天起画");
  const pending = await openTrendDaily(t, { state: "pending", source: "balance", sinceSource: "added", since: "2026-10-30", todayEstimate: true, days: keys.slice(27).map((day) => ({ day, usd: 2 })) });
  await pending.modal.getByText("正在读取上游以前的用量，图中先按已记录的余额变化估算。", { exact: true }).waitFor();
  await pending.modal.locator(".jy-trend-daily path.jy-chart-bar").first().waitFor();
  assert.equal(await pending.modal.locator(".jy-trend-daily").getByRole("button").count(), 0, "不放「重新读取」");
  const none = await openTrendDaily(t, { state: "ok", source: "upstream", sinceSource: "added", since: "2026-09-01", todayEstimate: false, days: keys.map((day) => ({ day, usd: 0 })) });
  await none.modal.getByText("近 30 天没有花费。", { exact: true }).waitFor();
  const absent = await openTrendDaily(t, { state: "none", source: null, since: null, todayEstimate: false, days: [] });
  await absent.modal.getByRole("heading", { name: "余额", exact: true }).waitFor();
  assert.equal(await absent.modal.getByText("每天花了多少", { exact: true }).count(), 0, "自营站点、固定成本这类没有这个数，不画");
});

test("余额趋势「每天花了多少」：「加进来」的字在图顶上专门留的一行里、不压在柱子上（柱子很高、线靠右也一样）；横轴只有头尾两个刻度", async (t) => {
  const keys = dayKeys30();
  // 柱子很高，加进来是 3 天前：线在最右边
  const { page, modal } = await openTrendDaily(t, { state: "ok", source: "balance", sinceSource: "added", since: "2026-10-30", todayEstimate: false, days: keys.map((day) => ({ day, usd: 40 })) });
  const label = modal.locator(".jy-trend-daily .jy-bars-marker");
  await label.waitFor();
  await modal.locator(".jy-trend-daily path.jy-chart-bar").first().waitFor();
  // 等弹窗的出现动画停稳再比位置
  await modal.evaluate((el) => new Promise((resolve) => { let last = ""; let same = 0; const tick = () => { const r = JSON.stringify(el.getBoundingClientRect()); same = r === last ? same + 1 : 0; last = r; same >= 5 ? resolve(null) : requestAnimationFrame(tick); }; tick(); }));
  const text = await label.boundingBox();
  const barBoxes = await modal.locator(".jy-trend-daily path.jy-chart-bar").evaluateAll((nodes) => nodes.map((node) => { const r = node.getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right }; }));
  const overlap = barBoxes.filter((bar) => bar.top < text.y + text.height && bar.right > text.x && bar.left < text.x + text.width);
  assert.deepEqual(overlap, [], "字和柱子不重叠");
  // 线离右边不到 120px：字右对齐、放在线的左边
  const rule = await modal.locator(".jy-trend-daily .day-rule").boundingBox();
  assert.ok(text.x + text.width <= rule.x + 1, "字在线的左边");
  // 横轴只有头尾
  const xTicks = await modal.locator(".jy-trend-daily svg text.tick-label:not(.jy-bars-marker)").allTextContents();
  assert.deepEqual(xTicks.filter((tick) => /日$|今天$/.test(tick)), ["10月4日", "今天"], `横轴只标头尾：${xTicks}`);
  // 线靠左时字在线的右边
  const left = await openTrendDaily(t, { state: "ok", source: "upstream", sinceSource: "added", since: "2026-10-12", todayEstimate: false, days: keys.map((day) => ({ day, usd: 40 })) });
  const leftLabel = left.modal.locator(".jy-trend-daily .jy-bars-marker"); await leftLabel.waitFor();
  await left.modal.evaluate((el) => new Promise((resolve) => { let last = ""; let same = 0; const tick = () => { const r = JSON.stringify(el.getBoundingClientRect()); same = r === last ? same + 1 : 0; last = r; same >= 5 ? resolve(null) : requestAnimationFrame(tick); }; tick(); }));
  assert.ok((await leftLabel.boundingBox()).x >= (await left.modal.locator(".jy-trend-daily .day-rule").boundingBox()).x - 1, "线靠左时字在线的右边");
});

test("余额趋势「每天花了多少」（手机 375）：弹窗整屏、柱子高 132、往下滚能看到", async (t) => {
  const keys = dayKeys30();
  const { page, modal } = await openTrendDaily(t, { state: "ok", source: "upstream", sinceSource: "added", since: "2026-10-20", todayEstimate: false, days: keys.map((day, i) => ({ day, usd: i % 4 === 0 ? 0 : 6 })) }, { viewport: { width: 375, height: 812 } });
  await modal.getByRole("heading", { name: "每天花了多少", exact: true }).scrollIntoViewIfNeeded();
  await modal.locator(".jy-trend-daily .jy-chart svg").waitFor();
  assert.equal(await modal.locator(".jy-trend-daily .jy-chart").evaluate((node) => node.clientHeight), 132);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "不横向滚动");
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/trend-daily-375x812.png` }); }
});

test("编辑上游改了地址的站点：留空的令牌不带过去，测试读取说「换了地址…请重新填」", async (t) => {
  const code = "ENDPOINT_CHANGED_SECRET_REQUIRED";
  const tests = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [{ id: "s1", name: "Alpha 上游", type: "newapi", baseUrl: "https://alpha.test", userId: "7", hasAccessToken: true, monitorEnabled: true, balance: { ok: true, remaining: 10, checkedAt: "2026-10-09T07:00:00.000Z" }, prediction: null, spark: [] }], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/stations/test" && method === "POST") {
      tests.push(route.request().postDataJSON());
      return fulfill(route, { ok: false, code, category: "other", message: errorText({ code }), action: null });
    }
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations?edit=s1");
  const drawer = page.getByRole("dialog", { name: UPSTREAM_FORM_TEXT.editTitle("Alpha 上游"), exact: true }); await drawer.waitFor();
  await drawer.getByLabel(CREDENTIAL_FIELDS.baseUrl.label, { exact: true }).fill("https://evil.test");
  await drawer.getByRole("button", { name: TEST_READ }).click();
  await drawer.getByText(testReadText({ ok: false, reason: errorText({ code }) }), { exact: true }).waitFor();
  assert.equal(tests[0].baseUrl, "https://evil.test");
  assert.equal(tests[0].accessToken, "");
});

test("编辑固定成本的上游：用不到的汇率、余额提醒线、其他地址藏起来，保存时照原值带上，改回按用量算时还在；不再续费照旧写 false", async (t) => {
  const saves = [];
  const fixed = { id: "box", name: "服务器", type: "fixed", baseUrl: "", includeInProfit: true, costAliases: ["10.0.0.9:8080"], lowBalanceUsd: 3, noRenewal: true, cnyPerUsd: 7.2, monitorEnabled: true,
    fixedPurchases: [{ amount: 300, days: 30, startDate: "2026-10-01" }], balance: null, prediction: null, spark: [] };
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [fixed], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }, { value: "fixed", label: "固定成本", needs: [] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/stations/box" && method === "PUT") { saves.push(route.request().postDataJSON()); return fulfill(route, { ok: true }); }
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations?edit=box");
  const drawer = page.getByRole("dialog", { name: UPSTREAM_FORM_TEXT.editTitle("服务器"), exact: true }); await drawer.waitFor();
  assert.equal(await drawer.getByLabel("采购系数", { exact: true }).isVisible(), false); assert.equal(await drawer.getByLabel("余额提醒线", { exact: true }).isVisible(), false);
  assert.equal(await drawer.getByLabel("渠道里用的其他地址", { exact: true }).count(), 0); assert.equal(await drawer.getByText("不再续费", { exact: true }).isVisible(), false);
  // 改成按用量算：原来的值照旧填着（藏起来时没丢）
  const pickType = async (label) => { await drawer.getByRole("combobox", { name: "类型", exact: true }).click(); await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option").filter({ hasText: label }).first().click(); };
  await pickType("New API"); await drawer.getByLabel("采购系数", { exact: true }).waitFor();
  await drawer.getByText("关掉后只看余额。从当前业务日起，这个上游绑定渠道的收入和对应成本都不算进利润。", { exact: true }).waitFor();
  assert.equal(await drawer.getByLabel("采购系数", { exact: true }).inputValue(), "7.2"); assert.equal(await drawer.getByLabel("余额提醒线", { exact: true }).inputValue(), "3");
  // 改回固定成本、改一笔金额后保存：汇率、余额提醒线、其他地址照原值带上；不再续费一律 false（会关掉到期提醒，固定成本的表单里没有这个开关）
  await pickType("固定成本"); await drawer.getByLabel("第 1 笔金额（¥）", { exact: true }).fill("320");
  await drawer.getByRole("button", { name: "保存", exact: true }).click();
  for (let wait = 0; !saves.length && wait < 50; wait++) await page.waitForTimeout(100);
  assert.equal(saves.length, 1); assert.equal(saves[0].type, "fixed"); assert.equal(saves[0].fixedPurchases[0].amount, "320");
  assert.equal(saves[0].cnyPerUsd, "7.2"); assert.equal(saves[0].lowBalanceUsd, "3"); assert.equal("costAliases" in saves[0], false, "其他地址不在表单里，不带过去（已存的照旧）"); assert.equal(saves[0].noRenewal, false);
});

test("编辑自营站点：「汇率」那一格叫「售价」，只对上游有用的设置藏起来，保存时照旧带上原来的值", async (t) => {
  const saves = [];
  const own = { id: "own", name: "我的站", type: "newapi", baseUrl: "https://own.test", userId: "1", hasAccessToken: true, isOwn: true, includeInProfit: true, costAliases: ["10.0.0.8:8080"], lowBalanceUsd: 3, noRenewal: true, cnyPerUsd: 7.5, monitorEnabled: true, balance: { ok: true, remaining: 10, checkedAt: "2026-10-09T07:00:00.000Z" }, prediction: null, spark: [] };
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: [own], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/stations/own" && method === "PUT") { saves.push(route.request().postDataJSON()); return fulfill(route, { ok: true }); }
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations?edit=own");
  const drawer = page.getByRole("dialog", { name: UPSTREAM_FORM_TEXT.editTitle("我的站"), exact: true }); await drawer.waitFor();
  // 自营站点那一格叫「售价」（ui-copy-spec §7），说明照售价写，不说余额提醒
  assert.equal(await drawer.getByLabel("售价", { exact: true }).inputValue(), "7.5"); await drawer.getByText(`${formatSellPrice(7.5)}。`, { exact: true }).waitFor();
  assert.equal(await drawer.getByLabel("采购系数", { exact: true }).count(), 0);
  // 「算进利润」「渠道里用的其他地址」藏起来；「余额提醒线」「不再续费」照旧显示（自营站点的余额也推送提醒）
  assert.equal(await drawer.getByText("算进利润", { exact: true }).isVisible(), false); assert.equal(await drawer.getByLabel("渠道里用的其他地址", { exact: true }).isVisible(), false);
  assert.equal(await drawer.getByLabel("余额提醒线", { exact: true }).inputValue(), "3"); assert.equal(await drawer.getByText("不再续费", { exact: true }).isVisible(), true);
  // 改售价后保存：藏起来的设置照旧带上原来的值，不清空（ui-design-spec §5.2）
  await drawer.getByLabel("售价", { exact: true }).fill("8"); await drawer.getByRole("button", { name: "保存", exact: true }).click();
  for (let wait = 0; !saves.length && wait < 50; wait++) await page.waitForTimeout(100);
  assert.equal(saves.length, 1); assert.equal(saves[0].cnyPerUsd, "8"); assert.equal(saves[0].isOwn, true); assert.equal(saves[0].includeInProfit, true);
  assert.equal("costAliases" in saves[0], false); assert.equal(saves[0].lowBalanceUsd, "3"); assert.equal(saves[0].noRenewal, true);
});

test("加上游只填地址和访问令牌：离开令牌栏就试读，下面写「类型 · 名字 · 余额」，读到了才能新增；要用户 ID 的才露出那一栏", async (t) => {
  const detects = [], creates = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations" && method === "GET") return fulfill(route, { stations: [], settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 } });
    if (path === "/api/stations" && method === "POST") { creates.push(route.request().postDataJSON()); return fulfill(route, { station: { id: "n1" } }); }
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API 账号", needs: ["accessToken", "userId"] }, { value: "fixed", label: "固定成本", needs: [] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/stations/detect") {
      const body = route.request().postDataJSON(); detects.push(body);
      return fulfill(route, body.userId ? { ok: true, type: "newapi", name: "演示·主力账号", account: "演示·主力账号", remaining: 158.72, currency: "USD" } : { ok: false, needsUserId: true, type: "newapi" });
    }
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations?edit=new");
  const drawer = page.getByRole("dialog", { name: UPSTREAM_FORM_TEXT.create, exact: true }); await drawer.waitFor();
  const save = drawer.getByRole("button", { name: UPSTREAM_FORM_TEXT.create, exact: true });
  assert.equal(await save.isDisabled(), true, "还没读到：不能新增");
  await drawer.getByLabel("站点地址", { exact: true }).fill("https://api.example.com");
  await drawer.getByLabel("访问令牌", { exact: true }).fill("pat-123"); await drawer.getByLabel("站点地址", { exact: true }).click();
  const userId = drawer.getByLabel("用户 ID", { exact: false }); await userId.waitFor();
  assert.deepEqual(detects.map((d) => [d.baseUrl, d.token, d.userId]), [["https://api.example.com", "pat-123", ""]]);
  await userId.fill("7"); await drawer.getByLabel("站点地址", { exact: true }).click();
  await drawer.getByText("New API 账号 · 演示·主力账号 · 余额", { exact: false }).waitFor();
  await page.waitForFunction(() => !document.querySelector(".ant-drawer .ant-btn-primary[disabled]"));
  await save.click();
  for (let wait = 0; !creates.length && wait < 50; wait++) await page.waitForTimeout(100);
  assert.deepEqual([creates[0].type, creates[0].name, creates[0].accessToken, creates[0].userId, creates[0].baseUrl], ["newapi", "演示·主力账号", "pat-123", "7", "https://api.example.com"]);
});

test("上游资源：参考成本在渠道弹窗展示，按上游倍率乘单位成本；零值和缺失区分，刷新更新（桌面、平板和手机）", async (t) => {
  const at = Date.now(), reads = [];
  let refreshed = false;
  const up = (id, name) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, balance: { ok: true, remaining: 100, checkedAt: new Date().toISOString() } });
  const stations = [{ ...up("own", "我的站"), isOwn: true }, { ...up("up1", "共用 Key 上游"), cnyPerUsd: 2.4 }, { ...up("up2", "不同倍率上游"), cnyPerUsd: 2 }, up("up3", "零倍率上游")];
  const channel = (channelId, upstreamStationId, tokenId, tokenRatio) => ({ channelId, name: `渠道 ${channelId}`, upstreamStationId, tokenId, tokenName: `Key ${tokenId}`, tokenGroup: "default", tokenRatio, tokenRatioReadAt: tokenRatio == null ? null : at, ruleId: `r${channelId}`, sinceDay: "2026-11-22" });
  const channels = () => [channel(1, "up1", 9, refreshed ? 1.1 : 1), channel(2, "up1", 9, refreshed ? 1.1 : 1), channel(3, "up2", 10, 1.4), channel(4, "up2", 11, null), channel(5, "up3", 12, 0)];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: [] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/refresh") return fulfill(route, { stations });
    if (path === "/api/reconciliation/channels/options") {
      reads.push(url.searchParams.get("force"));
      if (url.searchParams.get("force") === "true") refreshed = true;
      return fulfill(route, { ok: true, channels: channels(), upstreams: stations.slice(1) });
    }
    throw Error("unexpected API: " + path);
  }, { width: 1440, height: 900 }, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [] }), "/stations");
  const cell = (name) => page.locator(".jy-stations-table tbody tr", { hasText: name }).first().locator("td").nth(2);
  await cell("共用 Key 上游").getByText("2 个", { exact: true }).waitFor();
  assert.equal((await cell("不同倍率上游").innerText()).trim(), "2 个");
  assert.equal(await page.locator(".jy-stations-table .jy-key-ratio, .jy-stations-m .jy-key-ratio").count(), 0, "列表只保留渠道数量");
  await shot(page, "stations-key-ratios-1440");
  await cell("共用 Key 上游").getByRole("button").click();
  const shared = page.getByRole("dialog", { name: "共用 Key 上游的渠道" });
  await shared.getByText("参考成本 ¥2.40", { exact: true }).first().waitFor();
  assert.equal(await shared.getByText("参考成本 ¥2.40", { exact: true }).count(), 2, "同一把 Key 的渠道使用同一个采购系数");
  await shared.getByText("上游倍率 1.00× × 单位成本 ¥2.40", { exact: true }).first().waitFor();
  await page.keyboard.press("Escape"); await shared.waitFor({ state: "hidden" });
  await cell("不同倍率上游").getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: "不同倍率上游的渠道" });
  await drawer.getByText("参考成本 ¥2.80", { exact: true }).waitFor();
  await drawer.getByText("参考成本 —", { exact: true }).waitFor();
  await drawer.getByText("上游倍率 1.40× × 单位成本 ¥2.00", { exact: true }).waitFor();
  assert.match(await drawer.innerText(), /Key 10.*读取于/s);
  assert.match(await drawer.locator(".jy-key-ratio").first().getAttribute("title"), /上游当前分组配置/);
  await page.waitForFunction(() => { const r = document.querySelector(".jy-channels-drawer")?.getBoundingClientRect(); return r && r.width > 250 && r.right <= innerWidth + 1; });
  await shot(page, "stations-purchase-ratio-drawer-1440");
  await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
  await cell("零倍率上游").getByRole("button").click();
  const zero = page.getByRole("dialog", { name: "零倍率上游的渠道" });
  await zero.getByText("参考成本 ¥0.00", { exact: true }).waitFor();
  await zero.getByText("上游倍率 0.00× × 单位成本 ¥1.00", { exact: true }).waitFor();
  await page.keyboard.press("Escape"); await zero.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  await cell("共用 Key 上游").getByRole("button").click();
  await shared.getByText("参考成本 ¥2.64", { exact: true }).first().waitFor();
  assert.ok(reads.includes("true"));
  await page.keyboard.press("Escape"); await shared.waitFor({ state: "hidden" });
  for (const width of [768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const container = width < 768 ? page.locator(".jy-stations-m li", { hasText: "不同倍率上游" }).first() : cell("不同倍率上游");
    assert.equal(await container.locator(".jy-key-ratio").count(), 0);
    await container.getByRole("button", { name: "不同倍率上游的渠道", exact: true }).click();
    await drawer.getByText("参考成本 ¥2.80", { exact: true }).waitFor();
    await drawer.getByText("上游倍率 1.40× × 单位成本 ¥2.00", { exact: true }).waitFor();
    await page.waitForFunction(() => { const r = document.querySelector(".jy-channels-drawer")?.getBoundingClientRect(); return r && r.width > 250 && r.right <= innerWidth + 1 && r.left >= -1; });
    await shot(page, `stations-key-ratio-drawer-${width}`);
    await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px 页面不能横向溢出`);
    await shot(page, `stations-key-ratios-${width}`);
  }
});

test("上游资源：「渠道」一列写几个或「没有渠道」，不能挂渠道的类型写「—」；点开右边抽屉，绑定渠道（渠道默认选第一个、Key 只剩一把替你选好）发 select-key", async (t) => {
  const posts = [];
  const up = (id, name, extra = {}) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, hasAccessToken: true, balance: { ok: true, remaining: 100, checkedAt: new Date().toISOString() }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" }, ...extra });
  const stations = [{ id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true }, up("up1", "主力上游"), up("up2", "没有渠道上游"), up("up3", "备用上游三"), up("up4", "备用上游四"), up("kk", "只用 Key", { type: "newapi-key" })];
  const channels = [
    { channelId: 1, name: "高速 A", address: "up1.test", ruleId: "r1", upstreamStationId: "up1", tokenId: 9, tokenName: "oai", tokenGroup: "default", sinceDay: "2026-10-12", suggestedUpstreamId: null },
    { channelId: 5, name: "新模型 P", address: "elsewhere.test", ruleId: null, upstreamStationId: null, tokenId: null, tokenName: null, tokenGroup: null, sinceDay: null, suggestedUpstreamId: null },
    { channelId: 6, name: "长文本 Q", address: "up1.test", ruleId: null, upstreamStationId: null, tokenId: null, tokenName: null, tokenGroup: null, sinceDay: null, suggestedUpstreamId: "up1" }];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: [{ id: "up1", name: "主力上游" }], channels });
    if (path === "/api/reconciliation/upstreams/up1/keys") return fulfill(route, { platform: "newapi", tokens: [{ id: 9, name: "oai", status: 1, group: "default" }, { id: 30, name: "oai-16", status: 1, group: "default" }, { id: 31, name: "停用的", status: 2 }] });
    if (path === "/api/reconciliation/channels/select-key") { posts.push(route.request().postDataJSON()); return fulfill(route, { changed: true }); }
    if (path === "/api/reconciliation/channels/key-usage") return fulfill(route, { checked: false, idle: false });
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  const table = page.locator(".jy-stations-table");
  const cell = (name) => table.locator("tbody tr", { hasText: name }).first().locator("td").nth(2);
  await cell("主力上游").getByText("1 个", { exact: true }).waitFor();
  await cell("没有渠道上游").getByText("没有渠道", { exact: true }).waitFor();
  assert.equal(await cell("只用 Key").innerText(), "—", "不能挂渠道的类型写「—」");
  await cell("主力上游").getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: /主力上游的渠道/ }); await drawer.waitFor();
  assert.deepEqual(await drawer.locator("thead th").allInnerTexts(), ["渠道", "Key", "绑定日期", "操作"]);
  await drawer.getByText("oai · 分组 default", { exact: true }).waitFor();
  await drawer.getByText("10月12日", { exact: true }).waitFor();
  assert.equal(await drawer.getByText(/利润|开始算|停止算/).count(), 0, "上游资源里不出现利润");
  await drawer.getByRole("button", { name: "＋ 绑定渠道" }).click();
  await page.getByRole("dialog", { name: "绑定渠道", exact: true }).getByText("主力上游 · up1.test", { exact: true }).waitFor();
});

test("上游资源：绑定渠道选中一把 Key 时核用量：渠道有收入、Key 没用量 → 下拉框下面提醒一句，「绑定」照样能点；有用量、没查成（接口失败）都不提醒", async (t) => {
  const keys = [{ id: 9, name: "oai", status: 1, group: "default" }, { id: 30, name: "oai-07", status: 1, group: "default" }];
  const hint = "这把 Key 最近 24 小时在上游没有用量，可「云帆-claude4.6-1.5」这 24 小时有收入，可能选错了。到 New API 里看「云帆-claude4.6-1.5」填的是不是这把；如果是刚换上、还没开始用，就不用管。";
  const idle = await openBindModal(t, { upstream: "云帆", host: "api.yunfan-ai.com", matching: [100], keys, keyUsage: { checked: true, idle: true } });
  await pickChannelKey(idle.bind, "oai-07 · 分组 default");
  await idle.bind.getByText(hint, { exact: true }).waitFor();
  assert.equal(await idle.bind.getByText(hint, { exact: true }).locator("svg, img").count(), 0, "前面不加图标");
  assert.equal(await idle.bind.getByRole("button", { name: "绑定", exact: true }).isEnabled(), true, "提醒不拦「绑定」");
  assert.ok(idle.usageReads.length >= 1 && idle.usageReads.every((query) => /channelId=100/.test(query) && /upstreamStationId=up1/.test(query) && /tokenId=\d+/.test(query)), "问的是这个渠道和选中的这把 Key：" + idle.usageReads.join(" "));
  await shot(idle.page, "bind-key-idle-1440x900");
  for (const keyUsage of [{ checked: true, idle: false }, { checked: false, idle: false }, "fail"]) {
    const quiet = await openBindModal(t, { upstream: "云帆", host: "api.yunfan-ai.com", matching: [100], keys, keyUsage });
    await pickChannelKey(quiet.bind, "oai · 分组 default");
    await quiet.page.waitForTimeout(400);
    assert.ok(quiet.usageReads.length >= 1, "选中 Key 后问过一次");
    assert.equal(await quiet.bind.getByText("可能选错了").count(), 0, "不该提醒：" + JSON.stringify(keyUsage));
    assert.equal(await quiet.bind.getByRole("button", { name: "绑定", exact: true }).isEnabled(), true);
  }
});

test("上游资源：别的列的数字很长时，「渠道」一列的「2 个」「没有渠道」「—」仍各占一行（1280、1440、1920、2560 宽）", async (t) => {
  const now = Date.now();
  const spark = Array.from({ length: 24 }, (_, i) => [now - (24 - i) * 3600e3, 35101 + (24 - i) * 6700]);
  const long = { balance: { ok: true, remaining: 35101.28, checkedAt: new Date().toISOString() }, prediction: { etaDays: 2, burnPerDay: 161091, basis: "近 3 小时" }, spark, todayUsed: 56124, todayIsEstimate: true };
  const up = (id, name, extra = {}) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, hasAccessToken: true, ...long, ...extra });
  const stations = [{ id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true }, up("up1", "主力上游"), up("up2", "没有渠道上游"), up("up3", "备用上游三"), up("up4", "备用上游四"), up("kk", "只用 Key", { type: "newapi-key" })];
  const chan = (channelId, name) => ({ channelId, name, address: "up1.test", ruleId: `r${channelId}`, upstreamStationId: "up1", tokenId: channelId, tokenName: "oai", tokenGroup: "default", sinceDay: "2026-10-12", suggestedUpstreamId: null });
  const channels = [chan(1, "高速 A"), chan(2, "高速 B")];
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: [{ id: "up1", name: "主力上游" }], channels });
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  const table = page.locator(".jy-stations-table");
  for (const [width, height] of [[768, 900], [1280, 800], [1440, 900], [1920, 1080], [2560, 1440]]) {
    await page.setViewportSize({ width, height });
    await table.locator("tbody tr", { hasText: "主力上游" }).first().locator("td").nth(2).getByText("2 个", { exact: true }).waitFor();
    for (const [name, text] of [["主力上游", "2 个"], ["没有渠道上游", "没有渠道"], ["只用 Key", "—"]]) {
      const cell = table.locator("tbody tr", { hasText: name }).first().locator("td").nth(2);
      assert.equal((await cell.innerText()).trim(), text);
      const box = await cell.getByText(text, { exact: true }).boundingBox();
      assert.ok(box.height <= 24, `${width} 宽：「${text}」应占一行，实际高 ${box.height}`);
    }
    assert.ok((await table.locator("thead th").nth(2).locator("xpath=.").boundingBox()).height <= 48, "表头不折行");
    const fit = await page.evaluate(() => {
      const w = document.querySelector(".jy-table-wrap"), t = document.querySelector(".jy-stations-table"), sub = t.querySelector("tbody .jy-stations-sub > span");
      return { wrap: w.clientWidth, table: t.scrollWidth, subLines: Math.round(sub.getBoundingClientRect().height / parseFloat(getComputedStyle(sub).lineHeight)), overflow: document.documentElement.scrollWidth > innerWidth };
    });
    assert.equal(fit.overflow, false, `${width} 宽：表格内部横向滚动不能撑宽整页`);
    if (width >= 1440) assert.ok(fit.table <= fit.wrap, `${width} 宽下表格不该要左右拖（表 ${fit.table}，容器 ${fit.wrap}），「约 N 天」不能被右边固定的操作列盖住`);
    else if (process.env.UI_SHOT_DIR) console.log(`${width} 宽：表 ${fit.table}，容器 ${fit.wrap}，要左右拖 ${fit.table - fit.wrap}px`);
    if (width >= 1920) assert.equal(fit.subLines, 1, `${width} 宽位置够，状态小字该一行放下`);
    if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/stations-${width}x${height}.png` });
    if (width >= 1920 && process.env.UI_SHOT_DIR) {
      await table.locator("tbody tr", { hasText: "主力上游" }).first().getByRole("button", { name: /主力上游的渠道/ }).click();
      await page.getByRole("dialog", { name: /主力上游的渠道/ }).waitFor();
      await page.waitForTimeout(700);
      await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/drawer-${width}x${height}.png` });
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: /主力上游的渠道/ }).waitFor({ state: "hidden" });
    }
    if (width === 1440) {
      const long = "「高速 A」有收入，但选的 Key 没用量，请到每日利润页换一把 Key 或者先解绑这个渠道，再回来看这一行";
      const lines = await page.evaluate((text) => { const span = document.querySelector(".jy-stations-table tbody .jy-stations-sub > span"); span.textContent = text; const r = span.getBoundingClientRect(); return Math.round(r.height / parseFloat(getComputedStyle(span).lineHeight)); }, long);
      assert.equal(lines, 2, "状态小字最多两行，多的省略");
      if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/stations-long-title-1440x900.png` });
      await page.reload(); await table.locator("tbody tr", { hasText: "主力上游" }).first().waitFor();
    }
  }
});

// 「绑定渠道」小窗口：和线上一样多的渠道（30 个左右，名字多是网址，6 个已禁用）
async function openBindModal(t, { upstream, host, keys, matching, viewport, keyUsage = { checked: false, idle: false } }) {
  const posts = [], keyReads = [], usageReads = [];
  const names = ["https://api.lumen-cloud.com.cn", "http://10.8.3.21:3000/", "https://relay.example-hub.com/keys/claude-sonnet-premium-pool-overseas-backup", "星河-sonnet4.6-1.6", "https://gw.tianqi-ai.cn/keys", "碎-az-美西A2-1.9", "k7", "aws-东京-gpt5-1.2", "zz-azure-欧洲-2.0", "备用线路-03"];
  const channels = Array.from({ length: 30 }, (_, i) => {
    const channelId = 100 + i, name = i < 10 ? names[i] : `渠道-${i}-${["gpt", "claude", "gemini"][i % 3]}`;
    return { channelId, name, address: i === 5 ? "hub.example-relay.com" : i === 8 ? "az.bridge-cloud.net" : `h${i}.example.net`, enabled: i < 24, ruleId: null, upstreamStationId: null, tokenId: null, tokenName: null, tokenGroup: null, sinceDay: null, suggestedUpstreamId: null };
  });
  channels.push({ channelId: 200, name: "az-备用-0.8", address: "az.bridge-cloud.net", enabled: false, ruleId: null, upstreamStationId: null, tokenId: null, tokenName: null, tokenGroup: null, sinceDay: null, suggestedUpstreamId: null });
  channels.push({ channelId: 1, name: "已绑的", address: host, enabled: true, ruleId: "r1", upstreamStationId: "up1", tokenId: 9, tokenName: "oai", tokenGroup: "default", sinceDay: "2026-10-12", suggestedUpstreamId: null });
  for (const [index, id] of matching.entries()) Object.assign(channels.find((item) => item.channelId === id), { suggestedUpstreamId: "up1", ...(index === 0 ? { name: `${upstream}-claude4.6-1.5`, address: host } : {}) });
  const stations = [{ id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true },
    { id: "up1", name: upstream, type: "newapi", baseUrl: `https://${host}`, monitorEnabled: true, hasAccessToken: true, balance: { ok: true, remaining: 100, checkedAt: new Date().toISOString() }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" } }];
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: [{ id: "up1", name: upstream }], channels });
    if (path === "/api/reconciliation/upstreams/up1/keys") { keyReads.push(new URL(route.request().url()).search); return fulfill(route, { platform: "newapi", tokens: keys }); }
    if (path === "/api/reconciliation/channels/select-key") { posts.push(route.request().postDataJSON()); return fulfill(route, { changed: true }); }
    if (path === "/api/reconciliation/channels/key-usage") { usageReads.push(new URL(route.request().url()).search); return keyUsage === "fail" ? route.fulfill({ status: 500, contentType: "application/json", body: "{}" }) : fulfill(route, keyUsage); }
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  await page.setViewportSize({ width: viewport?.width ?? 1440, height: viewport?.height ?? 900 });
  await page.locator(".jy-stations-table tbody tr", { hasText: upstream }).first().locator("td").nth(2).getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: new RegExp(`${upstream}的渠道`) }); await drawer.waitFor();
  await drawer.getByRole("button", { name: "＋ 绑定渠道" }).click();
  const bind = page.getByRole("dialog", { name: "绑定渠道", exact: true }); await bind.waitFor();
  await page.waitForTimeout(500);
  return { page, bind, posts, keyReads, usageReads };
}
async function pickChannelKey(modal, label) {
  await modal.getByRole("combobox", { name: /^(?:新 Key|Key)$/ }).click();
  await modal.locator(".ant-select-item-option").getByText(label, { exact: true }).click();
}
const shot = async (page, name) => { if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/${name}.png` }); };
// 弹窗什么都不超出去：弹窗在屏幕里，渠道列表框、搜索框在弹窗里
async function assertBindModalFits(page, bind) {
  const viewport = page.viewportSize(), box = (await bind.boundingBox());
  assert.ok(box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height, `弹窗放得进 ${viewport.width}×${viewport.height}：${JSON.stringify(box)}`);
  for (const selector of [".jy-bind-search", ".jy-bind-list", ".ant-select"]) {
    const inner = await bind.locator(selector).first().boundingBox();
    assert.ok(inner.x >= box.x && inner.x + inner.width <= box.x + box.width + 0.5, `${selector} 不超出弹窗 ${JSON.stringify([box, inner])}`);
  }
  const phone = viewport.width < 768;
  assert.equal(Math.round((await bind.locator(".jy-bind-list").boundingBox()).height), phone ? 260 : 300, "渠道列表框固定高：电脑 300，手机 260");
  if (phone) assert.equal(Math.round(box.width), viewport.width - 24, "手机上弹窗宽 = 屏宽减 24");
  else assert.equal(Math.round(box.width), 520);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "页面没有横向滚动");
}

test("上游资源：绑定渠道（地址对得上一个）：对得上的一组在前、默认选好，Key 只剩一把也选好，「绑定」能点，提交的是这个渠道和这把 Key", async (t) => {
  const { page, bind, posts } = await openBindModal(t, { upstream: "云帆", host: "api.yunfan-ai.com", matching: [100], keys: [{ id: 9, name: "oai", status: 2, group: "default" }, { id: 30, name: "oai-07", status: 1, group: "default" }, { id: 31, name: "停用的", status: 2 }] });
  await bind.getByText("云帆 · api.yunfan-ai.com", { exact: true }).waitFor();
  assert.deepEqual(await bind.locator(".jy-bind-group").allInnerTexts(), ["地址对得上这个上游", "其他渠道"]);
  assert.equal(await bind.getByRole("radio", { name: /云帆-claude4.6-1.5/ }).isChecked(), true, "只有一个启用的渠道对得上，默认选好");
  assert.equal(await bind.getByText("已禁用", { exact: true }).count(), 0, "已禁用的默认不列");
  await bind.getByText("显示已禁用的 7 个", { exact: true }).waitFor();
  assert.equal(await bind.getByText(/没有渠道的地址对得上/).count(), 0);
  await bind.getByText("这个上游只有一把可选的 Key，已经替你选好", { exact: true }).waitFor();
  assert.equal(await bind.getByRole("button", { name: "绑定", exact: true }).isEnabled(), true);
  assert.equal(await bind.getByText(/利润/).count(), 0, "小窗口里不出现「利润」");
  await assertBindModalFits(page, bind);
  await shot(page, "bind-match-1440x900");
  await page.setViewportSize({ width: 375, height: 812 }); await page.waitForTimeout(400);
  await assertBindModalFits(page, bind);
  const rows = await bind.locator(".jy-bind-row").first().boundingBox(), line = await bind.locator(".jy-bind-row .jy-bind-name").first().boundingBox(), addr = await bind.locator(".jy-bind-row .jy-bind-addr").first().boundingBox();
  assert.ok(addr.y > line.y + line.height - 2, "手机上地址在名字下面一行");
  assert.ok(rows.height > 40);
  await shot(page, "bind-match-375x812");
  await bind.getByRole("button", { name: "绑定", exact: true }).click();
  for (let i = 0; i < 60 && !posts.length; i++) await page.waitForTimeout(100);
  assert.deepEqual(posts[0], { ownStationId: "own", channelId: 100, upstreamStationId: "up1", tokenId: 30 });
});

test("上游资源：绑定小窗口打开时现读一次 Key 列表（force=true）；同名 Key 灰着点不了、后面写原因；已绑的仍可合用；已停用 / 已过期 / 额度用完；能选的在前", async (t) => {
  const keys = [{ id: 11, name: "jyuan", status: 1, group: "default" }, { id: 12, name: "jyuan", status: 1, group: "default" }, { id: 13, name: "jyuan", status: 1, group: "default" }, { id: 14, name: "jyuan", status: 1, group: "default" },
    { id: 9, name: "oai", status: 1, group: "default" }, { id: 15, name: "测试", status: 2 }, { id: 16, name: "旧的", status: 3 }, { id: 17, name: "没额度", status: 4 }, { id: 30, name: "oai-16", status: 1, group: "default" }];
  const { page, bind, keyReads } = await openBindModal(t, { upstream: "碎", host: "api.sui.example", matching: [100], keys });
  assert.deepEqual(keyReads, ["?force=true"], "打开小窗口读一次，不吃缓存");
  await bind.locator(".ant-select").click();
  const items = page.locator(".ant-select-dropdown .ant-select-item-option");
  const texts = (await items.allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  assert.deepEqual(texts.slice(0, 2), ["oai · 分组 default", "oai-16 · 分组 default"], "可共用的 Key 和未绑定的 Key 都能选");
  assert.equal(texts.length, 9);
  assert.ok(texts.includes("jyuan · 分组 default 上游里有 4 把叫「jyuan」，系统分不清，到上游把要用的那把改个不重复的名字"));
  assert.notEqual(await items.first().getAttribute("aria-disabled"), "true");
  assert.ok(texts.includes("测试 已停用") && texts.includes("旧的 已过期") && texts.includes("没额度 额度用完了"));
  assert.equal(await items.filter({ hasText: "上游里有 4 把" }).first().getAttribute("aria-disabled"), "true", "点不了");
  assert.equal(await page.locator(".jy-key-none").count(), 0, "有能选的：顶上不写那句");
  if (!(await page.locator(".ant-select-dropdown:visible").count())) await bind.locator(".ant-select").click();
  await page.waitForTimeout(300);
  await shot(page, "keys-reasons-1440x900");
});

test("上游资源：一把能选的都没有时，下拉顶上写「这个上游里没有能选的 Key，原因写在每一把后面」，不能选的照样列出来；读不到写「读不到这个上游的 Key 列表」", async (t) => {
  const keys = [{ id: 11, name: "jyuan", status: 1 }, { id: 12, name: "jyuan", status: 1 }, { id: 9, name: "oai", status: 2 }];
  const { page, bind } = await openBindModal(t, { upstream: "碎", host: "api.sui.example", matching: [100], keys });
  await bind.locator(".ant-select").click();
  await page.locator(".jy-key-none").getByText("这个上游里没有能选的 Key，原因写在每一把后面", { exact: true }).waitFor();
  assert.equal(await page.locator(".ant-select-dropdown .ant-select-item-option").count(), 3, "不能选的照样列出来");
  assert.equal(await bind.getByText("这个上游只有一把可选的 Key，已经替你选好", { exact: true }).count(), 0);
  assert.equal(await bind.getByRole("button", { name: "绑定", exact: true }).isDisabled(), true);
  await page.setViewportSize({ width: 375, height: 812 }); await page.waitForTimeout(400);
  await shot(page, "keys-reasons-375x812");
});

test("上游资源：绑定渠道（一个都对不上）：有提示、什么都不选、「绑定」灰着；搜得到名字或地址；搜不到有提示；已禁用的点开才列、带「已禁用」标签", async (t) => {
  const { page, bind, posts } = await openBindModal(t, { upstream: "星港", host: "platform.xinggang.ai", matching: [], keys: [{ id: 30, name: "oai-07", status: 1, group: "default" }, { id: 31, name: "oai-08", status: 1, group: "default" }] });
  await bind.getByText("没有渠道的地址对得上这个上游，用上面的搜索按名字或地址找。", { exact: true }).waitFor();
  assert.equal(await bind.locator(".jy-bind-group").count(), 0, "只有一组，不写标题");
  assert.equal(await bind.getByRole("radio", { checked: true }).count(), 0, "对不上就什么都不选");
  assert.equal(await bind.getByRole("button", { name: "绑定", exact: true }).isDisabled(), true, "选好之前「绑定」是灰的");
  await assertBindModalFits(page, bind);
  await bind.getByRole("searchbox").or(bind.getByPlaceholder("搜渠道名或地址")).first().fill("az");
  assert.deepEqual(await bind.locator(".jy-bind-name").allInnerTexts(), ["碎-az-美西A2-1.9", "zz-azure-欧洲-2.0"], "搜渠道名或地址");
  assert.equal(await bind.getByText("已禁用", { exact: true }).count(), 0);
  await bind.getByText("显示已禁用的 1 个", { exact: true }).click();
  await bind.getByText("收起已禁用的", { exact: true }).waitFor();
  assert.deepEqual(await bind.locator(".jy-bind-name").last().innerText(), "az-备用-0.8", "已禁用的排最后");
  await bind.locator(".jy-bind-off").waitFor();
  assert.equal(await bind.locator(".jy-bind-off").innerText(), "已禁用");
  await shot(page, "bind-none-1440x900");
  await bind.getByPlaceholder("搜渠道名或地址").fill("没有这个名字");
  await bind.getByText("没有这个名字或地址的渠道", { exact: true }).waitFor();
  await bind.getByPlaceholder("搜渠道名或地址").fill("az");
  await bind.getByRole("radio", { name: /碎-az-美西A2-1.9/ }).check();
  assert.equal(await bind.getByRole("button", { name: "绑定", exact: true }).isDisabled(), true, "Key 没选之前还是灰的");
  await bind.locator(".ant-select").click(); await page.getByTitle("oai-08 · 分组 default").click();
  assert.equal(await bind.getByRole("button", { name: "绑定", exact: true }).isEnabled(), true);
  await bind.getByPlaceholder("搜渠道名或地址").fill("zz");
  assert.equal(await bind.getByRole("button", { name: "绑定", exact: true }).isDisabled(), true, "选的渠道被搜索挡住了，不算选着");
  await bind.getByPlaceholder("搜渠道名或地址").fill("");
  await page.setViewportSize({ width: 375, height: 812 }); await page.waitForTimeout(400);
  await assertBindModalFits(page, bind);
  await shot(page, "bind-none-375x812");
  assert.equal(posts.length, 0);
});

// 上游列表的默认排法：线上那种大数字。A 约 5 小时、B 7 小时、C 23 小时，Q 没在花钱，「不再续费」和自营在最下面
async function openOrderPage(t, viewport) {
  const day = 24;
  const up = (id, name, remaining, hoursLeft, extra = {}) => ({ id, name, type: "newapi", baseUrl: `https://${id}.test`, monitorEnabled: true, hasAccessToken: true,
    balance: { ok: true, remaining, checkedAt: new Date().toISOString() },
    prediction: hoursLeft == null ? { etaDays: null, burnPerDay: 0, basis: "近 3 小时" } : { etaDays: Math.round(hoursLeft / day * 10) / 10, burnPerDay: remaining / hoursLeft * day, basis: "近 3 小时" },
    spark: Array.from({ length: 24 }, (_, i) => [Date.now() - (24 - i) * 3600e3, remaining + (24 - i) * 6700]), todayUsed: 56124, todayIsEstimate: true, ...extra });
  const state = { stations: [
    { id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true },
    up("c", "C 上游", 20413, 23), up("a", "A 上游", 35101.28, 35101.28 / 161091.13 * day), up("b", "B 上游", 23585, 7), up("q", "Q 没在花钱", 80000, null), up("n", "N 不再续费", 9000, 2, { noRenewal: true }),
  ] };
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations: state.stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: state.stations.filter((x) => !x.isOwn).map((x) => ({ id: x.id, name: x.name })), channels: [] });
    throw new Error("unexpected API: " + path);
  }, viewport, !viewport, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  return { page, state };
}
const orderOf = (page, mobile) => page.locator(mobile ? ".jy-stations-m li .m-top" : ".jy-stations-table tbody .jy-stations-name-line > button.link").allInnerTexts();

test("上游列表默认排法：照还能撑多久排（A 5 小时、B 7 小时、C 23 小时），没在花钱的在后面，不再续费和自营在最下；开着抽屉时数据变了顺序不动，关掉以后才变", async (t) => {
  const { page, state } = await openOrderPage(t, undefined);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".jy-stations-table tbody tr", { hasText: "A 上游" }).first().waitFor();
  assert.deepEqual(await orderOf(page), ["A 上游", "B 上游", "C 上游", "Q 没在花钱", "我的站", "N 不再续费"]);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/order-1440x900.png` });
  await page.locator(".jy-stations-table tbody tr", { hasText: "C 上游" }).first().locator("td").nth(2).getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: /C 上游的渠道/ }); await drawer.waitFor();
  // 给 A 充值：A 余额变成 ¥135,101，撑得比 B、C 都久；自动刷新来了，但抽屉开着，顺序不动
  const a = state.stations.find((x) => x.id === "a"); a.balance.remaining = 135101.28; a.prediction = { etaDays: 0.8, burnPerDay: 161091.13, basis: "近 3 小时" };
  const refreshed = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/stations");
  await page.clock.fastForward(61000); await refreshed; await page.waitForTimeout(300);
  assert.deepEqual(await orderOf(page), ["A 上游", "B 上游", "C 上游", "Q 没在花钱", "我的站", "N 不再续费"], "抽屉开着，顺序不动");
  await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector(".jy-stations-table tbody tr")?.textContent?.includes("B 上游"));
  assert.deepEqual(await orderOf(page), ["B 上游", "A 上游", "C 上游", "Q 没在花钱", "我的站", "N 不再续费"], "关掉以后按新顺序：B、A、C");
});

test("上游列表默认排法：手机卡片的顺序和电脑一样", async (t) => {
  const { page } = await openOrderPage(t, { width: 375, height: 812 });
  await page.locator(".jy-stations-m li").first().waitFor();
  assert.deepEqual(await orderOf(page, true), ["A 上游", "B 上游", "C 上游", "Q 没在花钱", "我的站", "N 不再续费"]);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/order-375x812.png` });
});

test("上游列表排序：余额和日均花费沿用换算系数，零余额正常排序、未知余额始终在后，刷新和返回默认均有效", async (t) => {
  const { page, state } = await openOrderPage(t);
  const update = (id, remaining, rate = 1) => Object.assign(state.stations.find((s) => s.id === id), { cnyPerUsd: rate, balance: { ok: true, remaining, checkedAt: new Date().toISOString() } });
  update("a", 10, 2); update("b", 15); update("c", 0); update("n", -5);
  state.stations.find((s) => s.id === "q").balance = { ok: false, code: "UPSTREAM_UNREACHABLE" };
  await page.reload();
  const head = page.locator(".jy-stations-table thead");
  const balance = head.getByRole("button", { name: "余额", exact: true });
  await balance.click(); await page.waitForURL(/sort=balance/);
  assert.deepEqual((await orderOf(page)).slice(0, 4), ["N 不再续费", "C 上游", "B 上游", "A 上游"], "10 × 2 排在 15 后面");
  assert.equal(await head.locator('th[aria-sort="ascending"]').innerText(), "余额");
  await balance.click(); await page.waitForURL(/sort=-balance/);
  assert.deepEqual((await orderOf(page)).slice(0, 4), ["A 上游", "B 上游", "C 上游", "N 不再续费"]);
  assert.deepEqual(new Set((await orderOf(page)).slice(-2)), new Set(["我的站", "Q 没在花钱"]));
  await page.reload();
  await page.locator(".jy-stations-table tbody .jy-stations-name-line > button.link").first().waitFor();
  assert.deepEqual((await orderOf(page)).slice(0, 4), ["A 上游", "B 上游", "C 上游", "N 不再续费"]);
  await head.getByRole("button", { name: "日均花费", exact: true }).click();
  await page.waitForURL(/sort=-burn/);
  assert.deepEqual((await orderOf(page)).slice(0, 4), ["A 上游", "N 不再续费", "B 上游", "C 上游"]);
  await head.getByRole("button", { name: "可用天数", exact: true }).click();
  await page.waitForURL(/sort=days/);
  assert.equal(await head.locator('th[aria-sort="ascending"]').innerText(), "可用天数");
  await page.getByRole("combobox", { name: "上游排序", exact: true }).click();
  await page.locator('.ant-select-item-option[title="主力优先"]').click();
  await page.waitForURL((url) => !url.searchParams.has("sort"));
  assert.equal(await head.locator('th[aria-sort="ascending"],th[aria-sort="descending"]').count(), 0);
});

test("上游列表排序：手机下拉可选余额和可用时间，刷新保留选择，窄屏不横向滚动", async (t) => {
  const { page } = await openOrderPage(t, { width: 375, height: 812 });
  const choose = async (name) => {
    await page.getByRole("combobox", { name: "上游排序", exact: true }).click();
    await page.locator(`.ant-select-item-option[title="${name}"]`).click();
  };
  await choose("余额从低到高"); await page.waitForURL(/sort=balance/);
  assert.deepEqual((await orderOf(page, true)).slice(0, 3), ["N 不再续费", "C 上游", "B 上游"]);
  await choose("可用时间从短到长"); await page.waitForURL(/sort=days/);
  assert.equal((await orderOf(page, true))[0], "N 不再续费");
  await page.reload();
  await page.locator(".jy-stations-m li").first().waitFor();
  assert.equal((await orderOf(page, true))[0], "N 不再续费");
  await page.setViewportSize({ width: 320, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/stations-sort-320.png` });
  await page.setViewportSize({ width: 768, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "平板仅表格内部滚动，整页不横向滚动");
});

test("上游资源：「去上游资源」的地址（/stations?action=channels&stationId=）打开那个上游的渠道抽屉，地址栏的参数去掉", async (t) => {
  const stations = [{ id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true },
    { id: "up1", name: "主力上游", type: "newapi", baseUrl: "https://up1.test", monitorEnabled: true, hasAccessToken: true, balance: { ok: true, remaining: 100, checkedAt: new Date().toISOString() }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" } }];
  const channels = [{ channelId: 1, name: "高速 A", address: "up1.test", enabled: true, ruleId: "r1", upstreamStationId: "up1", tokenId: 9, tokenName: "oai", tokenGroup: "default", sinceDay: "2026-10-12", suggestedUpstreamId: null }];
  const page = await openFixturePage(t, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: [{ id: "up1", name: "主力上游" }], channels });
    throw new Error("unexpected API: " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations?action=channels&stationId=up1");
  const drawer = page.getByRole("dialog", { name: /主力上游的渠道/ }); await drawer.waitFor();
  await drawer.getByText("高速 A", { exact: true }).waitFor();
  await page.waitForFunction(() => !location.search.includes("action="));
});

// 「换 Key」：渠道抽屉每行「换 Key」「解绑」；小窗口只剩一把新 Key 时替你选好；提交走 select-key（已绑定的渠道选新 Key）；换好的提示按后台返回的字段拼
async function openSwapPage(t, { result = {}, viewport, path = "/stations", keys, rotation, keyUsage = { checked: false, idle: false } } = {}) {
  const posts = [];
  const stations = [{ id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true },
    { id: "up1", name: "云帆", type: "newapi", baseUrl: "https://up1.test", monitorEnabled: true, hasAccessToken: true, balance: { ok: true, remaining: 100, checkedAt: new Date().toISOString() }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" } }];
  const channels = [
    { channelId: 1, name: "高速 A", address: "up1.test", enabled: true, rotation, ruleId: "r1", upstreamStationId: "up1", tokenId: 9, tokenName: "oai-01", tokenGroup: "default", sinceDay: "2026-10-12", suggestedUpstreamId: null },
    { channelId: 2, name: "长文本 C", address: "up1.test", enabled: true, ruleId: "r2", upstreamStationId: "up1", tokenId: 10, tokenName: "oai-03", tokenGroup: "default", sinceDay: "2026-10-14", suggestedUpstreamId: null }];
  const tokens = keys || [{ id: 9, name: "oai-01", status: 1, group: "default" }, { id: 10, name: "oai-03", status: 1, group: "default" }, { id: 30, name: "oai-16", status: 1, group: "default" }, { id: 31, name: "停用的", status: 2 }];
  const page = await openFixturePage(t, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (p === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (p === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (p === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (p === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: [{ id: "up1", name: "云帆" }, { id: "up2", name: "其他上游" }], channels });
    if (p === "/api/reconciliation/upstreams/up2/keys") return fulfill(route, { platform: "newapi", tokens: [{ id: 9, name: "同号新 Key", status: 1, group: "default" }] });
    if (p === "/api/reconciliation/upstreams/up1/keys") return fulfill(route, { platform: "newapi", tokens });
    if (p === "/api/reconciliation/channels/key-usage") return fulfill(route, keyUsage);
    if (p === "/api/reconciliation/channels/select-key") { posts.push(route.request().postDataJSON()); await new Promise((resolve) => setTimeout(resolve, 600)); return fulfill(route, { changed: true, ruleId: "r1", ...result }); }
    throw new Error("unexpected API: " + p);
  }, viewport, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), path);
  return { page, posts };
}
const openSwapDrawer = async (page) => {
  await page.locator(".jy-stations-table tbody tr", { hasText: "云帆" }).first().locator("td").nth(2).getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: /云帆的渠道/ }); await drawer.waitFor(); return drawer;
};

test("上游资源：确认跨上游换 Key 的观察时间；更正绑错时才重算历史", async (t) => {
  for (const mode of ["rotate", "correct"]) {
    const observedByMs = Date.UTC(2026, 9, 8, 4, 0);
    const rotation = { upstreamStationId: "up2", tokenId: 9, observedByMs, lastConfirmedAtMs: observedByMs - 3600000 };
    const { page, posts } = await openSwapPage(t, { rotation, path: "/stations?action=swap-key&stationId=up1&channelId=1" });
    const modal = page.getByRole("dialog", { name: "换 Key", exact: true });
    await modal.getByText("同号新 Key · 分组 default", { exact: true }).waitFor();
    await modal.getByText(/最后确认旧 Key/).waitFor();
    await modal.getByText(/首次发现新 Key/).waitFor();
    const field = modal.locator('input[type="datetime-local"]');
    assert.equal(await field.inputValue(), "");
    assert.equal(await modal.getByRole("button", { name: "换 Key", exact: true }).isEnabled(), false);
    if (mode === "correct") {
      await modal.getByRole("radio", { name: "更正以前绑错的 Key" }).check();
      assert.equal(await field.count(), 0);
      await modal.getByRole("button", { name: "确认更正" }).click();
    } else {
      const displayed = await modal.getByText(/首次发现新 Key/).innerText();
      const end = displayed.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)[0].replace(" ", "T");
      await field.fill(end.slice(0, 10) + "T23:59");
      assert.equal(await modal.getByRole("button", { name: "换 Key", exact: true }).isEnabled(), false);
      await field.fill(end.replace(/:00$/, ""));
      await modal.getByRole("button", { name: "换 Key", exact: true }).click();
    }
    await modal.waitFor({ state: "hidden" });
    assert.deepEqual(posts, [{ ownStationId: "own", channelId: 1, upstreamStationId: "up2", tokenId: 9,
      changeMode: mode, expectedRuleId: "r1", ...(mode === "rotate" && { effectiveAtMs: observedByMs }) }]);
  }
});

test("上游资源：抽屉每行「换 Key」「解绑」；换 Key 小窗口写现在的 Key，新 Key 只剩一把时替你选好，点「换 Key」转圈并写「正在更换 Key」，提交 select-key，只确认操作成功", async (t) => {
  const { page, posts } = await openSwapPage(t, { result: { queuedDays: 2 }, keys: [{ id: 9, name: "oai-01", status: 1 }, { id: 30, name: "oai-16", status: 1, group: "default" }, { id: 31, name: "停用的", status: 2 }] });
  await page.setViewportSize({ width: 1440, height: 900 });
  const drawer = await openSwapDrawer(page);
  assert.deepEqual(await drawer.locator("tbody tr").first().getByRole("button").allInnerTexts(), ["换 Key", "解绑"]);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/swap-drawer-1440x900.png` });
  await drawer.getByRole("button", { name: "换 Key 高速 A", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "换 Key", exact: true }); await modal.waitFor();
  await modal.getByText("高速 A · 云帆", { exact: true }).waitFor();
  assert.equal(await modal.locator(".jy-swap-current").innerText(), "oai-01 · 分组 default");
  await modal.getByText("这个上游只有一把可选的 Key，已经替你选好", { exact: true }).waitFor();
  await modal.getByText("oai-16 · 分组 default", { exact: true }).waitFor();
  assert.equal(await modal.locator(".jy-swap-note").count(), 0, "不显示内部核算机制说明");
  assert.equal(await modal.getByText(/利润/).count(), 0, "上游资源里不出现利润");
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/swap-modal-1440x900.png` }); }
  await modal.getByRole("button", { name: "换 Key", exact: true }).click();
  await modal.getByText("正在更换 Key", { exact: true }).waitFor();
  for (let i = 0; i < 60 && !posts.length; i++) await page.waitForTimeout(100);
  const { effectiveAtMs, ...request } = posts[0];
  assert.ok(Math.abs(Date.now() - effectiveAtMs) < 120000);
  assert.deepEqual(request, { ownStationId: "own", channelId: 1, upstreamStationId: "up1", tokenId: 30, changeMode: "rotate", expectedRuleId: "r1" });
  await page.locator(".ant-message").getByText("已换成 oai-16", { exact: true }).waitFor();
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/swap-toast-1440x900.png` });
});

test("上游资源：换好的提示只确认操作成功，重算排队不冒充已补算", async (t) => {
  const run = async (result, expected, { persistent = false } = {}) => {
    const { page } = await openSwapPage(t, { result });
    const drawer = await openSwapDrawer(page);
    await drawer.getByRole("button", { name: "换 Key 高速 A", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "换 Key", exact: true }); await pickChannelKey(modal, "oai-16 · 分组 default");
    await modal.getByRole("button", { name: "换 Key", exact: true }).click();
    const note = persistent ? page.locator(".ant-notification-notice").filter({ hasText: expected }) : page.locator(".ant-message").getByText(expected, { exact: true });
    await note.waitFor();
    if (persistent) { await page.waitForTimeout(5500); assert.equal(await note.count(), 1, "5 秒以后还在"); await note.locator(".ant-notification-notice-close").click(); await note.waitFor({ state: "hidden" }); }
  };
  await run({}, "已换成 oai-16");
  await run({ queuedDays: 2 }, "已换成 oai-16");

});

test("上游资源：换 Key 小窗口选中新 Key 时核用量：渠道有收入、新 Key 没用量 → 下拉框下面提醒一句，「换 Key」照样能点；有用量不提醒", async (t) => {
  for (const [keyUsage, shown] of [[{ checked: true, idle: true }, true], [{ checked: true, idle: false }, false]]) {
    const { page } = await openSwapPage(t, { keyUsage });
    await page.setViewportSize({ width: 1440, height: 900 });
    const drawer = await openSwapDrawer(page);
    await drawer.getByRole("button", { name: "换 Key 高速 A", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "换 Key", exact: true }); await modal.waitFor();
    await pickChannelKey(modal, "oai-16 · 分组 default");
    if (shown) await modal.getByText("这把 Key 最近 24 小时在上游没有用量，可「高速 A」这 24 小时有收入，可能选错了。到 New API 里看「高速 A」填的是不是这把；如果是刚换上、还没开始用，就不用管。", { exact: true }).waitFor();
    else { await page.waitForTimeout(400); assert.equal(await modal.getByText("可能选错了", { exact: false }).count(), 0); }
    assert.equal(await modal.getByRole("button", { name: "换 Key", exact: true }).isEnabled(), true, "提醒不拦「换 Key」");
  }
});

test("上游资源：/stations?action=swap-key&stationId=&channelId= 打开这个上游的抽屉、直接弹出这个渠道的「换 Key」小窗口，地址栏的参数去掉", async (t) => {
  // 地址就是每日利润感叹号和需处理里「去换 Key」（go_swap_key）按钮的地址
  const href = workflowAction("go_swap_key", { stationId: "up1", channelIds: [2] }).href;
  assert.equal(href, "/stations?action=swap-key&stationId=up1&channelId=2");
  const { page } = await openSwapPage(t, { path: href });
  const modal = page.getByRole("dialog", { name: "换 Key", exact: true }); await modal.waitFor();
  await modal.getByText("长文本 C · 云帆", { exact: true }).waitFor();
  assert.equal(await modal.locator(".jy-swap-current").innerText(), "oai-03 · 分组 default");
  await page.getByRole("dialog", { name: /云帆的渠道/ }).waitFor();
  await page.waitForFunction(() => !location.search.includes("action=") && !location.search.includes("channelId="));
});

test("上游资源（手机 375）：渠道抽屉一个渠道一张卡片（名字和 Key 一行、绑定日期和「换 Key」「解绑」一行），两个按钮点得到、页面不横向滚动；换 Key 小窗口放得下", async (t) => {
  const { page, posts } = await openSwapPage(t, { viewport: { width: 375, height: 812 } });
  await page.locator(".jy-stations-m li", { hasText: "云帆" }).first().getByRole("button", { name: /^云帆的渠道/ }).click();
  const drawer = page.getByRole("dialog", { name: /云帆的渠道/ }); await drawer.waitFor();
  assert.equal(await drawer.locator(".jy-channels-table").count(), 0, "手机上不是表");
  await page.waitForTimeout(700);
  const cards = drawer.locator(".jy-channels-cards li"); assert.equal(await cards.count(), 2);
  await cards.first().getByText("高速 A", { exact: true }).waitFor(); await cards.first().getByText("oai-01 · 分组 default", { exact: true }).waitFor(); await cards.first().getByText("绑定日期 10月12日", { exact: true }).waitFor();
  for (const name of ["换 Key 高速 A", "解绑 高速 A"]) { const box = await drawer.getByRole("button", { name, exact: true }).boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 375 && box.height >= 32, `${name} 在屏幕里、点得到`); }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px 不横向滚动");
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/swap-drawer-375x812.png` });
  await drawer.getByRole("button", { name: "换 Key 高速 A", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "换 Key", exact: true }); await modal.waitFor();
  await pickChannelKey(modal, "oai-16 · 分组 default");
  const box = await modal.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 375 && box.y >= 0 && box.y + box.height <= 812, "小窗口放得下");
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/swap-modal-375x812.png` }); }
  await modal.getByRole("button", { name: "换 Key", exact: true }).click();
  for (let i = 0; i < 60 && !posts.length; i++) await page.waitForTimeout(100);
  assert.equal(posts[0].channelId, 1);
});

test("上游资源：抽屉里「解绑」先弹确认框，写清楚不再挂在这个上游下面，确认后发 stop", async (t) => {
  const stops = [];
  const stations = [{ id: "own", name: "我的站", type: "newapi", isOwn: true, baseUrl: "https://own.test", monitorEnabled: true },
    { id: "up1", name: "主力上游", type: "newapi", baseUrl: "https://up1.test", monitorEnabled: true, hasAccessToken: true, balance: { ok: true, remaining: 100, checkedAt: new Date().toISOString() }, prediction: { etaDays: 30, burnPerDay: 3, basis: "近 3 小时" } }];
  const channels = [{ channelId: 1, name: "高速 A", address: "up1.test", ruleId: "r1", upstreamStationId: "up1", tokenId: 9, tokenName: "oai", tokenGroup: "default", sinceDay: "2026-10-12", suggestedUpstreamId: null }];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    if (path === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (path === "/api/stations") return fulfill(route, { stations, settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, generatedAt: new Date().toISOString() });
    if (path === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {} });
    if (path === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (path === "/api/reconciliation/channels/options") return fulfill(route, { ok: true, upstreams: [{ id: "up1", name: "主力上游" }], channels });
    if (path === "/api/reconciliation/channels/stop") { stops.push(route.request().postDataJSON()); channels.length = 0; return fulfill(route, { stopped: [], optedOut: [] }); }
    throw new Error("unexpected API: " + method + " " + path);
  }, undefined, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: "2026-10-09T07:00:00.000Z" }), "/stations");
  await page.locator(".jy-stations-table tbody tr", { hasText: "主力上游" }).first().locator("td").nth(2).getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: /主力上游的渠道/ }); await drawer.waitFor();
  await drawer.getByRole("button", { name: "解绑 高速 A", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "解绑「高速 A」？", exact: true });
  await confirm.getByText("只从主力上游解绑「高速 A」。其他渠道保留原绑定，已结账单不变。", { exact: true }).waitFor();
  await confirm.getByRole("button", { name: "解绑", exact: true }).click();
  for (let i = 0; i < 60 && !stops.length; i++) await page.waitForTimeout(100);
  assert.deepEqual(stops[0], { ownStationId: "own", channelIds: [1], expectedRuleId: "r1" });
  await drawer.getByText("这个上游下还没有渠道", { exact: true }).waitFor();
});

// ---- 合并重复的上游（K1a，design/ux/k1a-merge.md 第 9 节验收清单）-------------------------------------
const MERGE_TZ = "Asia/Shanghai";
const mergeBrief = (id, name) => ({ id, name });
const mergeEstimate = () => ({ windows: [
  { days: 7, before: { cny: 3211.2 }, after: { cny: 1070.4 } }, { days: 30, before: { cny: 13982.4 }, after: { cny: 4660.8 } }] });
const mergeGroupOf = (extra = {}) => ({
  key: { provider: "newapi", baseUrl: "https://api.example.com", accountId: "1024" },
  retained: { id: "m-a", name: "主力上游", baseUrl: "https://api.example.com", createdAt: "2026-10-03T02:00:00.000Z" },
  merged: [mergeBrief("m-b", "主力上游（2）"), mergeBrief("m-c", "主力上游·备用")],
  ruleIds: [], linkCount: 0, droppedLinkCount: 0, costAliasesAfter: [], blockers: [], canMerge: true, estimate: mergeEstimate(), rateNote: null,
  versions: { "m-a": { authVersion: 1, resourceVersion: "v-a" }, "m-b": { authVersion: 2, resourceVersion: "v-b" }, "m-c": { authVersion: 1, resourceVersion: "v-c" } }, ...extra,
});
const mergeBlockedGroup = () => mergeGroupOf({
  retained: { id: "k-a", name: "拼车团队", baseUrl: "https://pool.example.net", createdAt: "2026-10-05T02:00:00.000Z" },
  merged: [mergeBrief("k-b", "拼车团队（旧）")], canMerge: false,
  blockers: [{ code: "RULE_KEY_CONFLICT", detail: "", tokenId: 5, tokenName: "oai", ruleId: "rule-oai", stationIds: ["k-a", "k-b"] }],
  estimate: { windows: [{ days: 7, before: { cny: 16.8 }, after: { cny: 8.4 } }, { days: 30, before: { cny: 72 }, after: { cny: 36 } }] },
});
const mergeCountsOf = (model) => ({ mergeable: model.groups.filter((g) => g.canMerge).length, blocked: model.groups.filter((g) => !g.canMerge).length,
  accounts: model.groups.length, upstreams: model.groups.reduce((n, g) => n + 1 + g.merged.length, 0), records: model.records.length });
// model.failMerge / failUndo：下一次 POST 回的错（一次性），{ status（默认 409）, ...body }
async function openMergePage(t, model, { viewport, path = "/stations" } = {}) {
  const calls = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url()), p = url.pathname, method = route.request().method();
    if (p === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (p === "/api/stations") return fulfill(route, { stations: [{ id: "m-a", name: "主力上游", type: "newapi", baseUrl: "https://api.example.com", monitorEnabled: true, balance: { ok: true, remaining: 12.3, checkedAt: new Date().toISOString() }, prediction: null, spark: [] }],
      settings: { refreshIntervalSec: 60, lowBalanceUsd: 5 }, tz: MERGE_TZ, generatedAt: new Date().toISOString(), merge: mergeCountsOf(model) });
    if (p === "/api/meta") return fulfill(route, { types: [{ value: "newapi", label: "New API", needs: ["accessToken", "userId"] }], rules: {}, settings: {} });
    if (p === "/api/reconciliation") return fulfill(route, { results: [], actions: [] });
    if (/^\/api\/stations\/[^/]+$/.test(p) && method === "PUT") {
      const body = route.request().postDataJSON(); calls.push({ path: p, body });
      // model.failResume：「恢复监控」时回的错（一次性），比如版本对不上的 409
      if (model.failResume) { const { status = 409, ...failure } = model.failResume; model.failResume = null; return failJSON(route, status, failure); }
      model.groups = model.groups.map((g) => ({ ...g, blockers: g.blockers.filter((b) => b.code !== "MONITOR_MISMATCH"), canMerge: g.blockers.every((b) => b.code === "MONITOR_MISMATCH") }));
      return fulfill(route, { station: { id: p.split("/").pop() } });
    }
    if (p === "/api/upstream-merges" && method === "GET") model.gets = (model.gets || 0) + 1;
    if (p === "/api/upstream-merges" && method === "GET") return fulfill(route, { groups: model.groups, records: model.records, counts: mergeCountsOf(model), tz: MERGE_TZ });
    if (p === "/api/upstream-merges" && method === "POST") {
      const body = route.request().postDataJSON(); calls.push({ path: p, body });
      if (model.failMerge) { const { status = 409, ...failure } = model.failMerge; model.failMerge = null; return failJSON(route, status, failure); }
      const group = model.groups.find((g) => g.retained.id === body.retainedId);
      model.groups = model.groups.filter((g) => g !== group);
      model.records.unshift({ mergeId: `mg_${calls.length}`, mergedAtMs: Date.parse("2026-10-25T06:30:00Z"), undoneAtMs: null, retained: { id: group.retained.id, name: group.retained.name }, merged: group.merged, undoable: true, undoBlocked: null, group });
      return fulfill(route, { mergeId: `mg_${calls.length}` });
    }
    if (p === "/api/upstream-merges/undo") {
      const body = route.request().postDataJSON(); calls.push({ path: p, body });
      if (model.failUndo) { const { status = 409, ...failure } = model.failUndo; model.failUndo = null; return failJSON(route, status, failure); }
      const record = model.records.find((r) => r.mergeId === body.mergeId); record.undoneAtMs = Date.parse("2026-10-25T07:10:00Z"); record.undoable = false; model.groups.push(record.group);
      return fulfill(route, { mergeId: body.mergeId });
    }
    throw new Error("unexpected API: " + method + " " + p);
  }, viewport, false, (route) => fulfill(route, { accounts: [], unverifiedResources: [], channels: [], actions: [], generatedAt: new Date().toISOString() }), path);
  return { page, calls };
}
const mergeDrawer = (page) => page.getByRole("dialog", { name: "合并重复的上游", exact: true });
const mergeCard = (page, name) => page.locator("section.jy-merge-card").filter({ has: page.getByRole("heading", { name: new RegExp(`^「${name}」这一组`) }) });

test("合并重复的上游：没有要合的、合并记录里也没东西时，上游列表没有提示也没有「合并记录」", async (t) => {
  const { page } = await openMergePage(t, { groups: [], records: [] });
  await page.getByRole("button", { name: "主力上游 的更多操作", exact: true }).first().waitFor();
  assert.equal(await page.getByTestId("merge-notice").count(), 0);
  assert.equal(await page.getByRole("button", { name: "更多操作", exact: true }).count(), 0);
});

test("合并重复的上游：提示写有几组，点「查看」打开抽屉；一组一张卡片，没有「全部合并」；合并先确认、确认后这一组消失、合并记录多一行", async (t) => {
  const model = { groups: [mergeGroupOf(), mergeBlockedGroup()], records: [] };
  const { page, calls } = await openMergePage(t, model);
  const notice = page.getByTestId("merge-notice");
  await notice.getByText("有 2 组上游是同一个账号，合成一个以后成本估算不再重复算", { exact: true }).waitFor();
  await notice.getByRole("button", { name: "查看", exact: true }).click();
  const drawer = mergeDrawer(page); await drawer.waitFor();
  await drawer.getByText("下面每组是同一个上游账号（类型、地址、账号 ID 都一样），被加成了几个上游。合成一个以后，成本估算不再重复算；每日利润不受影响。", { exact: true }).waitFor();
  const card = mergeCard(page, "主力上游");
  await card.getByText("3 个上游", { exact: true }).waitFor();
  await card.getByText("「主力上游（2）」「主力上游·备用」并进「主力上游」", { exact: true }).waitFor();
  await card.getByText("留下的是最早加的那个（10月3日 加的，余额历史最长）；名字以后可以在编辑上游里改。地址 api.example.com、账号 ID 1024 都一样。", { exact: true }).waitFor();
  await card.getByText("近 7 天", { exact: true }).waitFor(); await card.getByText("¥3,211.20 → ¥1,070.40", { exact: true }).waitFor();
  await card.getByText("¥13,982.40 → ¥4,660.80", { exact: true }).waitFor(); await card.getByText("这个账号加成了 3 个上游", { exact: true }).waitFor();
  assert.equal(await drawer.getByRole("button", { name: /全部合并/ }).count(), 0);
  // 合不了的那组：标「合不了」，「合并」灰着，写清是哪把 Key 在哪两个上游下，有「处理重复」
  const blocked = mergeCard(page, "拼车团队");
  await blocked.getByText("合不了", { exact: true }).waitFor();
  assert.equal(await blocked.getByRole("button", { name: "合并", exact: true }).isDisabled(), true);
  await blocked.getByText("「拼车团队」和「拼车团队（旧）」下都绑了 Key「oai」，合成一个以后这把 Key 会算两次。先在需处理里处理「这把 Key 绑了两次」那一条，再回来合。", { exact: true }).waitFor();
  await blocked.getByRole("button", { name: "处理重复", exact: true }).waitFor();
  // 合并：先确认
  await card.getByRole("button", { name: "合并", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
  await confirm.getByText("「主力上游（2）」「主力上游·备用」会并进「主力上游」：它们从上游列表里消失，不再单独读余额；登录信息、余额历史都留着。", { exact: true }).waitFor();
  await confirm.getByText("绑定改到「主力上游」上，每日利润不变。成本估算近 30 天从 ¥13,982.40 变成 ¥4,660.80，不再重复算。", { exact: true }).waitFor();
  await confirm.getByText("合错了可以在「合并记录」里退回。", { exact: true }).waitFor();
  assert.equal(calls.length, 0);
  await confirm.getByRole("button", { name: "取消", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
  assert.equal(calls.length, 0);
  await card.getByRole("button", { name: "合并", exact: true }).click(); await confirm.waitFor();
  await confirm.getByRole("button", { name: "合并", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
  assert.deepEqual(calls, [{ path: "/api/upstream-merges", body: { retainedId: "m-a", mergedIds: ["m-b", "m-c"] } }]);
  await page.getByText("已合并，上游列表少了 2 个", { exact: true }).waitFor();
  await card.waitFor({ state: "detached" });
  // 合并记录：收起区，点开一行一次
  const records = drawer.getByRole("button", { name: "合并记录（1 次）", exact: true }); await records.click();
  await drawer.getByText(formatZonedDateTime(Date.parse("2026-10-25T06:30:00Z"), MERGE_TZ), { exact: true }).waitFor();
  await drawer.getByText("「主力上游（2）」「主力上游·备用」并进「主力上游」", { exact: true }).waitFor();
  await drawer.getByRole("button", { name: "退回", exact: true }).waitFor();
});

test("合并重复的上游：碰上 409（这一组在别处变了）写「这一组已经变了，刷新后再看。」，按钮是「刷新」不是「再试一次」，点了关掉确认框、重读清单", async (t) => {
  const model = { groups: [mergeGroupOf()], records: [], failMerge: { error: "清单变了", code: "UPSTREAM_MERGE_STALE" } };
  const { page, calls } = await openMergePage(t, model);
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  await mergeCard(page, "主力上游").getByRole("button", { name: "合并", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
  await confirm.getByRole("button", { name: "合并", exact: true }).click();
  await confirm.getByText("这一组已经变了，刷新后再看。", { exact: true }).waitFor();
  assert.equal(await confirm.getByRole("button", { name: "再试一次", exact: true }).count(), 0);
  // 别处已经合过了：刷新以后这一组不在清单里
  model.groups = [];
  await confirm.getByRole("button", { name: "刷新", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
  assert.equal(calls.length, 1, "没有再发一次合并");
  await mergeDrawer(page).getByText("没有要合的上游了。", { exact: true }).waitFor();
});

test("合并重复的上游：别的没成（连不上之类）写「合并没成：原因。什么都没改。」，按钮换成「再试一次」，再点成功", async (t) => {
  const model = { groups: [mergeGroupOf()], records: [], failMerge: { status: 500, error: "boom" } };
  const { page, calls } = await openMergePage(t, model);
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  await mergeCard(page, "主力上游").getByRole("button", { name: "合并", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
  await confirm.getByRole("button", { name: "合并", exact: true }).click();
  await confirm.getByText("合并没成：操作没完成，请稍后再试。什么都没改。", { exact: true }).waitFor();
  await confirm.getByRole("button", { name: "再试一次", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
  assert.equal(calls.length, 2);
  await page.getByText("已合并，上游列表少了 2 个", { exact: true }).waitFor();
});

test("合并重复的上游：退回碰上 409 写「这次合并已经变了，刷新后再看。」[刷新]", async (t) => {
  const group = mergeGroupOf();
  const record = { mergeId: "mg_x", mergedAtMs: Date.parse("2026-10-20T01:12:00Z"), undoneAtMs: null, retained: { id: "m-a", name: "主力上游" }, merged: [mergeBrief("m-b", "主力上游（2）")], undoable: true, undoBlocked: null, group };
  const model = { groups: [], records: [record], failUndo: { error: "已经退回了", code: "UPSTREAM_MERGE_STALE" } };
  const { page } = await openMergePage(t, model);
  await page.getByRole("button", { name: "更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "合并记录", exact: true }).click();
  const drawer = mergeDrawer(page); await drawer.getByRole("button", { name: "合并记录（1 次）", exact: true }).click();
  await drawer.getByRole("button", { name: "退回", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "退回这次合并？", exact: true }); await confirm.waitFor();
  await confirm.getByRole("button", { name: "退回", exact: true }).click();
  await confirm.getByText("这次合并已经变了，刷新后再看。", { exact: true }).waitFor();
  assert.equal(await confirm.getByRole("button", { name: "再试一次", exact: true }).count(), 0);
  await confirm.getByRole("button", { name: "刷新", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
});

test("合并重复的上游：只有合不了的组时提示换一句；「处理重复」去现成的那个地方；前后的数带「≈」时照写", async (t) => {
  const blocked = mergeBlockedGroup(); blocked.estimate = { windows: [{ days: 7, approx: true, before: { cny: 3211.2 }, after: { cny: 1070.4 } }, { days: 30, approx: true, before: { cny: 13982.4 }, after: { cny: 4660.8 } }] };
  const { page } = await openMergePage(t, { groups: [blocked], records: [] });
  await page.getByTestId("merge-notice").getByText("有 1 组上游是同一个账号，现在还合不了", { exact: true }).waitFor();
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "拼车团队");
  await card.getByText("≈ ¥3,211.20 → ≈ ¥1,070.40", { exact: true }).waitFor();
  await card.getByRole("button", { name: "处理重复", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/stations" && url.searchParams.get("action") === "conflict" && url.searchParams.get("ruleId") === "rule-oai");
});

test("合并重复的上游：前后的数一样时，确认框第二句只写绑定改到哪、每日利润不变", async (t) => {
  const same = mergeGroupOf({ estimate: { windows: [{ days: 7, before: { cny: 5 }, after: { cny: 5 } }, { days: 30, before: { cny: 21.32 }, after: { cny: 21.32 } }] } });
  const { page } = await openMergePage(t, { groups: [same], records: [] });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  await mergeCard(page, "主力上游").getByRole("button", { name: "合并", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
  await confirm.getByText("绑定改到「主力上游」上，每日利润不变。", { exact: true }).waitFor();
  assert.equal(await confirm.getByText(/从 .* 变成/).count(), 0);
});

test("合并重复的上游：合并记录里「退回」先确认，退回后那一行写已退回、不再有按钮，这一组回到清单；退回不了的按钮灰着、悬停写原因", async (t) => {
  const group = mergeGroupOf();
  const record = (extra) => ({ mergeId: "mg_x", mergedAtMs: Date.parse("2026-10-20T01:12:00Z"), undoneAtMs: null, retained: { id: "m-a", name: "主力上游" }, merged: [mergeBrief("m-b", "主力上游（2）")], undoable: true, undoBlocked: null, group, ...extra });
  const model = { groups: [], records: [record(), record({ mergeId: "mg_gone", undoable: false, undoBlocked: { code: "UPSTREAM_DELETED", detail: "「主力上游（3）」已经删了，退回不了" } })] };
  const { page, calls } = await openMergePage(t, model);
  // 没有要合的组，提示不出现；合并记录入口在「⋯」里
  assert.equal(await page.getByTestId("merge-notice").count(), 0);
  await page.getByRole("button", { name: "更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "合并记录", exact: true }).click();
  const drawer = mergeDrawer(page); await drawer.getByText("没有要合的上游了。", { exact: true }).waitFor();
  await drawer.getByRole("button", { name: "合并记录（2 次）", exact: true }).click();
  const rows = drawer.locator("li.jy-merge-record");
  const gone = rows.nth(1);
  assert.equal(await gone.getByRole("button", { name: "退回", exact: true }).isDisabled(), true);
  assert.equal(await gone.getByRole("button", { name: "退回", exact: true }).getAttribute("title"), "「主力上游（3）」已经删了，退回不了");
  // 原因也写在这一行下面（悬停提示键盘、读屏、手机读不到）
  await gone.getByText("「主力上游（3）」已经删了，退回不了", { exact: true }).waitFor();
  // 桌面宽度下原因另起一行，正文不能被压扁（不换行时「并进」那段文字会是 0 宽、逐字竖排，getByText 对 0 宽节点也算可见，所以要量）
  const text = await gone.locator(".jy-merge-record__text").boundingBox();
  assert.ok(text.width > 150 && text.height < 40, `正文 ${text.width}×${text.height}`);
  const why = await gone.locator(".jy-merge-record__why").boundingBox(), when = await gone.locator(".jy-merge-record__when").boundingBox();
  assert.ok(why.y > when.y + when.height - 1, "原因在下一行");
  await rows.first().getByRole("button", { name: "退回", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "退回这次合并？", exact: true }); await confirm.waitFor();
  await confirm.getByText("「主力上游（2）」回到上游列表，接着各自读余额；成本估算又会把这个账号重复算。", { exact: true }).waitFor();
  await confirm.getByText("合并以后在「主力上游」上加的绑定和改的设置，留在「主力上游」上，不跟着走。", { exact: true }).waitFor();
  await confirm.getByRole("button", { name: "退回", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
  assert.deepEqual(calls, [{ path: "/api/upstream-merges/undo", body: { mergeId: "mg_x" } }]);
  await page.getByText("已退回", { exact: true }).first().waitFor();
  await rows.first().getByText(`已退回（${formatZonedDateTime(Date.parse("2026-10-25T07:10:00Z"), MERGE_TZ)}）`, { exact: true }).waitFor();
  assert.equal(await rows.first().getByRole("button", { name: "退回", exact: true }).count(), 0);
  await mergeCard(page, "主力上游").waitFor();
});

test("合并重复的上游：手机上抽屉从底部升起占满，按钮至少 44 高", async (t) => {
  const { page } = await openMergePage(t, { groups: [mergeGroupOf()], records: [] }, { viewport: { width: 390, height: 844 } });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const drawer = mergeDrawer(page); await drawer.waitFor();
  const box = await page.locator(".ant-drawer-content-wrapper").filter({ has: page.getByTestId("merge-drawer") }).boundingBox();
  assert.ok(box.width >= 389 && box.height >= 843, `抽屉占满：${box.width}×${box.height}`);
  assert.ok((await mergeCard(page, "主力上游").getByRole("button", { name: "合并", exact: true }).boundingBox()).height >= 44);
  assert.ok((await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).boundingBox()).height >= 44, "提示条里的「查看」");
  await mergeCard(page, "主力上游").getByRole("button", { name: "合并", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await sheet.waitFor();
  // 弹窗出现时有缩放动画，这时量到的高度不准（CI 上间歇失败过）：读样式里的最小高度，不量动画中的外框
  for (const name of ["取消", "合并"]) {
    const minHeight = await sheet.getByRole("button", { name, exact: true }).evaluate((el) => parseFloat(getComputedStyle(el).minHeight));
    assert.ok(minHeight >= 44, `确认框里的「${name}」最小高度 ${minHeight}`);
  }
});

test("合并重复的上游：另外几种合不了的一项一行，按钮放第一项的；「恢复监控」就地恢复被暂停的那个，改成一样以后「合并」能点", async (t) => {
  const blocked = mergeGroupOf({ merged: [mergeBrief("m-b", "主力上游（2）")], canMerge: false, blockers: [
    { code: "MONITOR_MISMATCH", detail: "", monitoredIds: ["m-a"], pausedIds: ["m-b"], differsIds: ["m-b"] },
    { code: "PROFIT_MISMATCH", detail: "", countedIds: ["m-a"], uncountedIds: ["m-b"], differsIds: ["m-b"] }] });
  const model = { groups: [blocked], records: [] };
  const { page, calls } = await openMergePage(t, model);
  await page.getByTestId("merge-notice").getByText("有 1 组上游是同一个账号，现在还合不了", { exact: true }).waitFor();
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "主力上游");
  await card.getByText("「主力上游」在读余额，「主力上游（2）」暂停了监控，合成一个以后不知道该不该接着读。先改成一样（都恢复监控，或者都暂停），再回来合。", { exact: true }).waitFor();
  await card.getByText("「主力上游」算进利润，「主力上游（2）」不算进利润，合成一个以后不知道该按哪个算。先在编辑上游里改成一样，再回来合。", { exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "合并", exact: true }).isDisabled(), true);
  assert.equal(await card.getByRole("button", { name: "编辑上游", exact: true }).count(), 0, "按钮只放第一项的");
  await card.getByRole("button", { name: "恢复监控", exact: true }).click();
  // 先问一句：不是点一下就改
  const resumeConfirm = page.getByRole("dialog", { name: "恢复监控「主力上游（2）」？", exact: true }); await resumeConfirm.waitFor();
  await resumeConfirm.getByText("恢复以后接着读它的余额。这一组改成一样以后就能合。", { exact: true }).waitFor();
  assert.equal(calls.length, 0);
  await resumeConfirm.getByRole("button", { name: "取消", exact: true }).click(); await resumeConfirm.waitFor({ state: "hidden" });
  assert.equal(calls.length, 0);
  await card.getByRole("button", { name: "恢复监控", exact: true }).click(); await resumeConfirm.waitFor();
  await resumeConfirm.getByRole("button", { name: "恢复监控", exact: true }).click();
  await page.getByText("已恢复监控", { exact: true }).waitFor();
  // 带着清单上看到的版本号去改
  assert.deepEqual(calls, [{ path: "/api/stations/m-b", body: { monitorEnabled: true, expectedAuthVersion: 2, expectedResourceVersion: "v-b" } }]);
  await card.getByRole("button", { name: "编辑上游", exact: true }).waitFor();
});

test("合并重复的上游：被合掉的那个记了固定成本时，按钮「编辑上游」打开它；标了转售 Key 的只写说明、没有按钮", async (t) => {
  const fixed = mergeGroupOf({ merged: [mergeBrief("m-b", "主力上游（2）")], canMerge: false, blockers: [{ code: "MERGED_HAS_FIXED_COST", detail: "", stationId: "m-b" }] });
  const { page } = await openMergePage(t, { groups: [fixed], records: [] });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "主力上游");
  await card.getByText("「主力上游（2）」记了固定成本，合掉以后这几笔就不算了。先在「主力上游」上记上同样的固定成本、再从「主力上游（2）」上删掉，再回来合。", { exact: true }).waitFor();
  await card.getByRole("button", { name: "编辑上游", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/stations" && url.searchParams.get("edit") === "m-b");
  const resold = mergeGroupOf({ merged: [mergeBrief("m-b", "主力上游（2）")], canMerge: false, blockers: [{ code: "MERGED_HAS_RESOLD_KEYS", detail: "", stationId: "m-b" }] });
  const next = await openMergePage(t, { groups: [resold], records: [] });
  await next.page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const soldCard = mergeCard(next.page, "主力上游");
  await soldCard.getByText("「主力上游（2）」上还标着转售 Key，合掉以后这些标记就不算了。先把它上面的转售标记取消，再回来合。", { exact: true }).waitFor();
  assert.equal(await soldCard.getByRole("button").count(), 1, "只有灰着的「合并」");
});

test("合并重复的上游：留下的没设汇率、被合掉的设了，合不了，写清汇率，按钮「编辑上游」打开留下的；估算写「—」", async (t) => {
  const group = mergeGroupOf({ merged: [mergeBrief("m-b", "主力上游（2）")], canMerge: false, estimate: null,
    blockers: [{ code: "RATE_UNSET_ON_RETAINED", detail: "", stationId: "m-a", mergedRates: [{ id: "m-b", rate: 7.2 }] }] });
  const { page } = await openMergePage(t, { groups: [group], records: [] });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "主力上游");
  await card.getByText("「主力上游」没设汇率，「主力上游（2）」设了（1 美元 = 7.20 元），合掉以后这个汇率就不算了。先给「主力上游」设上汇率，再回来合。", { exact: true }).waitFor();
  await card.getByText("— → —", { exact: true }).first().waitFor();
  assert.equal(await card.getByRole("button", { name: "合并", exact: true }).isDisabled(), true);
  await card.getByRole("button", { name: "编辑上游", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/stations" && url.searchParams.get("edit") === "m-a");
});

test("合并重复的上游：两边都设了汇率但不一样，不挡合并，卡片灰字和确认框里写按留下的那个算", async (t) => {
  const group = mergeGroupOf({ merged: [mergeBrief("m-b", "主力上游（2）")], rateNote: { retainedRate: 7.2, others: [{ id: "m-b", rate: 7.1 }] } });
  const { page } = await openMergePage(t, { groups: [group], records: [] });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "主力上游");
  await card.getByTestId("merge-rate-note").getByText("合并以后汇率按「主力上游」的 1 美元 = 7.20 元算（「主力上游（2）」是 7.10 元）。", { exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "合并", exact: true }).isEnabled(), true);
  await card.getByRole("button", { name: "合并", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
  await confirm.getByText("绑定改到「主力上游」上，每日利润不变。合并以后汇率按「主力上游」的 1 美元 = 7.20 元算（「主力上游（2）」是 7.10 元）。成本估算近 30 天从 ¥13,982.40 变成 ¥4,660.80，不再重复算。", { exact: true }).waitFor();
});

test("合并重复的上游：重新打开抽屉先不显示上次的卡片", async (t) => {
  const model = { groups: [mergeGroupOf()], records: [] };
  const { page } = await openMergePage(t, model);
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  await mergeCard(page, "主力上游").waitFor();
  await page.keyboard.press("Escape");
  await mergeDrawer(page).waitFor({ state: "hidden" });
  model.groups = [];
  await page.route("**/api/upstream-merges", async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.fallback(); });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  await mergeDrawer(page).waitFor();
  assert.equal(await mergeCard(page, "主力上游").count(), 0, "加载期间不显示旧卡片");
});

test("合并重复的上游：这一组没有按量算进利润的上游时，卡片不写「¥0.00 → ¥0.00」，换一句灰字；确认框只写绑定改到哪、每日利润不变", async (t) => {
  const zero = (noCounted) => ({ noCounted, windows: [{ days: 7, before: { cny: 0 }, after: { cny: 0 } }, { days: 30, before: { cny: 0 }, after: { cny: 0 } }] });
  for (const [noCounted, note] of [["fixed_cost", "这一组都按固定成本算，成本估算里没有按用量算的花费，合并前后不变。"], ["not_in_profit", "这一组都不算进利润，成本估算不算它们，合并前后不变。"]]) {
    const { page } = await openMergePage(t, { groups: [mergeGroupOf({ estimate: zero(noCounted) })], records: [] });
    await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
    const card = mergeCard(page, "主力上游");
    await card.getByText(note, { exact: true }).waitFor();
    await card.getByText("这个账号加成了 3 个上游", { exact: true }).waitFor();
    assert.equal(await card.getByText("→", { exact: false }).count(), 0, "没有前后的数");
    assert.equal(await card.getByText("近 7 天", { exact: true }).count(), 0);
    await card.getByRole("button", { name: "合并", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
    await confirm.getByText("绑定改到「主力上游」上，每日利润不变。", { exact: true }).waitFor();
    assert.equal(await confirm.getByText(/从 .* 变成/).count(), 0);
  }
});

test("合并重复的上游：留下的设了汇率、被合掉的没设（或设的不一样）：不挡合并，卡片和确认框都写合并以后按留下的那个算，没设的写「没设汇率」", async (t) => {
  const rateNote = { retainedRate: 7.2, others: [{ id: "m-b", rate: null }, { id: "m-c", rate: 7.1 }] };
  const { page } = await openMergePage(t, { groups: [mergeGroupOf({ rateNote })], records: [] });
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "主力上游");
  const sentence = "合并以后汇率按「主力上游」的 1 美元 = 7.20 元算（「主力上游（2）」没设汇率，「主力上游·备用」是 7.10 元）。";
  await card.getByTestId("merge-rate-note").getByText(sentence, { exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "合并", exact: true }).isEnabled(), true);
  await card.getByRole("button", { name: "合并", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "合并「主力上游」这一组？", exact: true }); await confirm.waitFor();
  await confirm.getByText(`绑定改到「主力上游」上，每日利润不变。${sentence}成本估算近 30 天从 ¥13,982.40 变成 ¥4,660.80，不再重复算。`, { exact: true }).waitFor();
});

test("合并重复的上游：点「取消」只关框，不重读清单；「恢复监控」碰上版本对不上写「这个上游刚被改过，刷新后再看。」，按钮是「刷新」，点了重读清单、关掉确认框", async (t) => {
  const blocked = mergeGroupOf({ merged: [mergeBrief("m-b", "主力上游（2）")], canMerge: false, blockers: [
    { code: "MONITOR_MISMATCH", detail: "", monitoredIds: ["m-a"], pausedIds: ["m-b"], differsIds: ["m-b"] }] });
  const model = { groups: [blocked], records: [], failResume: { status: 409, code: "RESOURCE_CHANGED", error: "changed" } };
  const { page, calls } = await openMergePage(t, model);
  await page.getByTestId("merge-notice").getByRole("button", { name: "查看", exact: true }).click();
  const card = mergeCard(page, "主力上游"); await card.waitFor();
  // 取消只关框
  await card.getByRole("button", { name: "恢复监控", exact: true }).click();
  const resumeConfirm = page.getByRole("dialog", { name: "恢复监控「主力上游（2）」？", exact: true }); await resumeConfirm.waitFor();
  const getsBefore = model.gets;
  await resumeConfirm.getByRole("button", { name: "取消", exact: true }).click(); await resumeConfirm.waitFor({ state: "hidden" });
  assert.equal(model.gets, getsBefore, "取消不重读清单");
  assert.equal(calls.length, 0);
  // 版本对不上
  await card.getByRole("button", { name: "恢复监控", exact: true }).click(); await resumeConfirm.waitFor();
  await resumeConfirm.getByRole("button", { name: "恢复监控", exact: true }).click();
  await resumeConfirm.getByText("这个上游刚被改过，刷新后再看。", { exact: true }).waitFor();
  assert.equal(await resumeConfirm.getByRole("button", { name: "恢复监控", exact: true }).count(), 0, "按钮换成「刷新」");
  assert.equal(calls.length, 1);
  model.groups = [];
  await resumeConfirm.getByRole("button", { name: "刷新", exact: true }).click(); await resumeConfirm.waitFor({ state: "hidden" });
  assert.equal(calls.length, 1, "刷新不再发恢复监控");
  await mergeDrawer(page).getByText("没有要合的上游了。", { exact: true }).waitFor();
});

test("这天重算的数比原来少了一半多（需处理）：点「重新读取」先弹确认框写出原来和重算的数，取消不发请求，确认才带确认读取（C3）", async (t) => {
  const shrunk = { side: "revenue", before: { revenueUsd: 45.17, costUsd: 15.12 }, after: { revenueUsd: 12.4, costUsd: 15.1 } };
  const window = { startMs: profitDayStart(PROFIT_YESTERDAY), endMs: profitDayStart(PROFIT_TODAY), timezone: PROFIT_TZ };
  const action = { id: "retry", kind: "retry_bill", label: "重新读取", accountKey: null, stationId: null, ruleId: "rule-1", ownStationId: null, channelIds: [], window, href: null };
  const attention = (id, extra = {}) => ({ code: "RESETTLE_SHRUNK", title: "这天重算的数比原来少了一半多", detail: "", action: { ...action, ruleId: id }, fromDay: PROFIT_YESTERDAY, moreCount: 0, shrunk: null, ...extra });
  const rows = [profitRow("rule-1", "Rule A", { attention: attention("rule-1", { shrunk }) }), profitRow("rule-2", "Rule B", { attention: attention("rule-2") })];
  const { page, queries } = await openDailyPage(t, { rows });
  const dialog = page.getByRole("dialog", { name: "按重算的数固定 10月8日？", exact: true });
  // 取消：不发请求
  await bangOf(rowOf(page, "Rule A"), "Rule A").click();
  await page.getByRole("button", { name: "重新读取 Rule A", exact: true }).click(); await dialog.waitFor();
  await dialog.getByText("收入：原来 $45.17，重算 $12.40", { exact: true }).waitFor();
  await dialog.getByText("上游成本：原来 $15.12，重算 $15.10", { exact: true }).waitFor();
  await dialog.getByText("会再读一次记录，按读到的数固定；原来的数不再留着。", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "取消", exact: true }).click(); await dialog.waitFor({ state: "hidden" });
  assert.equal(queries.length, 0, "取消不读取");
  // 确认：带确认读取
  await bangOf(rowOf(page, "Rule A"), "Rule A").click();
  await page.getByRole("button", { name: "重新读取 Rule A", exact: true }).click(); await dialog.waitFor();
  const read = page.waitForResponse((response) => response.url().endsWith("/api/reconciliation/query"));
  await dialog.getByRole("button", { name: "重新读取", exact: true }).click(); await read;
  assert.equal(queries.length, 1); assert.equal(queries[0].confirmShrink, true); assert.equal(queries[0].observe, true); assert.deepEqual(queries[0].confirmedAfter, { revenueUsd: 12.4, costUsd: 15.1 }, "带上框里写的重算数");
  // 别的行（没有这个问题）点「重新读取」不弹框、不带确认
  const readB = page.waitForResponse((response) => response.url().endsWith("/api/reconciliation/query")); // 点之前先等，免得响应比等待先到
  await page.keyboard.press("Escape");
  await bangOf(rowOf(page, "Rule B"), "Rule B").click();
  await page.getByRole("button", { name: "重新读取 Rule B", exact: true }).click(); await readB;
  assert.equal(queries[1].confirmShrink, undefined); assert.equal(await page.getByRole("dialog").count(), 0);
});

test("重新检查（R2）：点了才读一次自营站点的设置，读完提示结果，每日利润自己重读整页（不是打开页面就读）", async (t) => {
  const attention = { code: "OWN_CONSUME_LOG_OFF", title: reconciliationIssue("OWN_CONSUME_LOG_OFF").title, detail: "", action: workflowAction("recheck_consume_log", {}), fromDay: "2026-10-01", moreCount: 0 };
  const rows = [profitRow("rule-1", "Rule A", { cost: 1.2 }), profitRow("rule-2", "Rule B", { attention })];
  let checks = 0;
  const { page, profitReads } = await openDailyPage(t, { rows, pageOf: () => profitPage(rows, { preset: "yesterday" }),
    extraAPI(route, path) {
      if (path !== "/api/own/consume-log") throw new Error("unexpected daily fixture API: " + path);
      assert.equal(route.request().method(), "POST"); checks += 1;
      return fulfill(route, { status: { state: "on" } });
    } });
  await rowOf(page, "Rule B").waitFor();
  assert.equal(checks, 0, "打开页面不读设置");
  const before = profitReads.length;
  await bangOf(rowOf(page, "Rule B"), "Rule B").click();
  await page.getByRole("button", { name: `重新检查 Rule B`, exact: true }).click();
  await page.locator(".ant-message").getByText("已经在记收费记录了", { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector(".ant-btn-loading"));
  assert.equal(checks, 1, "只读一次");
  for (let i = 0; i < 50 && profitReads.length === before; i += 1) await page.waitForTimeout(100);
  assert.equal(profitReads.length, before + 1, "点完重读整页");
});

test("昨天里有「还在读取」的日子：5 分钟重读一次（只读 POST /profit，不带 force），读完变已固定就不再读（审核 2 #128）", async (t) => {
  let yesterdayReads = 0, skewMs = 0;
  const { page, profitReads } = await openDailyPage(t, { clock: true, pageOf: (body) => {
    if (body.preset !== "yesterday") return { ...profitPage(todayRows(), { preset: "today" }), asOf: new Date(Date.now() + skewMs).toISOString() };
    yesterdayReads += 1;
    const base = profitPage(yesterdayRows(), { preset: "yesterday" });
    return { ...base, asOf: new Date(Date.now() + skewMs).toISOString(), dayCounts: yesterdayReads === 1 ? { fixed: 0, reading: 1, today: 0 } : { fixed: 1, reading: 0, today: 0 } };
  } });
  const advance = async (ms) => { skewMs += ms; await page.clock.fastForward(ms); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  await pickPreset(page, PROFIT_COPY.presets.yesterday); await page.locator(`.jy-freshness[title="数据每 5 分钟自动刷新"]`).waitFor();
  const before = profitReads.length;
  assert.deepEqual(profitReads.at(-1), { preset: "yesterday" });
  await advance(290000); await settle(); assert.equal(profitReads.length, before, "5 分钟以前不读");
  await advance(20000); await settle(); assert.equal(profitReads.length, before + 1, "5 分钟到了重读一次");
  assert.deepEqual(profitReads.at(-1), { preset: "yesterday", refreshToday: true }, "普通重读不带 force、observe，也不重新登记历史范围");
  await page.locator(`.jy-freshness[title="当前时间范围不自动刷新，可点右侧刷新"]`).waitFor();
  await advance(600000); await settle(); assert.equal(profitReads.length, before + 1, "已固定以后不再读");
});

test("手机 320：一个渠道一张卡片，看一天时点「计算明细」整屏打开，页面不横向溢出", async (t) => {
  const { page } = await openDailyPage(t, { viewport: { width: 320, height: 800 }, pageOf: () => profitPage(yesterdayRows(), { preset: "yesterday" }) });
  assert.equal(await page.locator(".jy-profit-table").count(), 0);
  await pickPreset(page, PROFIT_COPY.presets.yesterday);
  const card = cardOf(page, "Rule A"); await card.waitFor();
  await card.locator(".jy-profit-card__head strong").click();
  const drawer = page.getByRole("dialog", { name: PROFIT_COPY.detail.title("Rule A", "10月8日"), exact: true }); await drawer.waitFor();
  assert.ok((await page.locator(".ant-drawer-content-wrapper").filter({ has: drawer }).boundingBox()).width >= 319);
  await page.keyboard.press("Escape"); await drawer.waitFor({ state: "hidden" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "320px document root overflows horizontally");
});

// ---- 自营业务用例共用的夹具（原来夹在已删用例之间）----
// 利润等式里收入那一格留空时写的字（profit-equation.tsx 的 EQ_TEXT.unsetRevenue；组件文件带 JSX，node 读不了）
const EQ_UNSET_REVENUE = "没设置";
// 收入确认不了时（用户身份或转售记录没读全），/api/own/analytics 照常返回（server/own-helpers.js 的 unconfirmedIncomeProfit）：
// 两项成本照常，收入、管理员自用、毛利、净利是 null，原因在 profit.incomeUnconfirmed；用户列表也读不到时多一个 usersUnavailable
const INCOME_UNCONFIRMED = { error: "用户「newbie」的身份没读到，收入和利润暂时算不出", errorCode: "OWN_INCOME_UNCONFIRMED" };
const USERS_UNAVAILABLE = { error: "fixture user list unavailable", errorCode: "UPSTREAM_REQUEST_FAILED" };
const PROFIT_FAILED = "利润暂时算不出"; // profit-equation.tsx 的 EQ_TEXT.profitFailed（组件文件带 JSX，node 读不了）
function unconfirmedOwnAnalytics(range = "7d", { usersUnavailable = false } = {}) {
  const endMs = Date.now(), span = range === "today" ? 3600000 : 7 * 86400000, startMs = endMs - span;
  return { range, tz: BUSINESS_TZ, startMs, endMs, prevWindow: { startMs: startMs - span, endMs: startMs, spanDays: span / 86400000 },
    station: { id: "own-1", name: "Fixture own", cnyPerUsd: 7 }, tokenScope: "billed",
    byModel: [{ model: "fixture-model", tokens: 3000, cost: 5, requests: 5 }],
    // 用户列表读不到时谁是管理员标不出，都按普通用户给
    byUser: [{ user: "customer", tokens: 1000, cost: 2, requests: 3, isAdmin: false }, { user: "root", tokens: 2000, cost: 3, requests: 2, isAdmin: !usersUnavailable }],
    prevUserAvailable: true, userBalances: usersUnavailable ? null : [{ user: "customer", balanceUsd: 4, usedUsd: 2, status: 1 }],
    flow: { byGroup: [], byChannel: [], byUserGroup: [], coveredUsd: 0, coveragePct: null, prevWindow: { startMs: startMs - span, endMs: startMs } },
    trend: [], daily: [], forecast: null, hourly: null, incomeDaily: null, incomeDailyApprox: false, generatedAt: new Date().toISOString(),
    profit: { incomeCny: null, adminUsageCny: null, resoldCny: null, grossProfitCny: null, netProfitCny: null, grossMarginPct: null, netMarginPct: null, profitCny: null, marginPct: null,
      upstreamCostCny: 3.5, fixedCostCny: 1.25, totalCostCny: 4.75, unmatched: [], complete: true, estimated: false, excludedStationIds: [], rateUnsetStations: [], warnings: [], warningCodes: [], windowDays: 7,
      // 已标记的转售 Key 照常列出、金额是 null；没读到的那把带报错
      resoldKeys: [{ username: "root", tokenName: "sale", usd: null, cny: null, error: "fixture stat unavailable", errorCode: "UPSTREAM_REQUEST_FAILED" },
        { username: "root", tokenName: "promo", usd: null, cny: null }],
      costs: [{ stationId: "up-usage", name: "Usage upstream", channels: ["Sales"], mode: "usage", usd: 0.5, cny: 3.5 },
        { stationId: "up-fixed", name: "Fixed upstream", channels: ["Sales"], mode: "fixed", note: "", active: 1, expired: 0, upcoming: 0, total: 1, cny: 1.25 }],
      incomeUnconfirmed: INCOME_UNCONFIRMED },
    ...(usersUnavailable ? { usersUnavailable: USERS_UNAVAILABLE } : {}) };
}
// 运营总览「今天收入和上游成本」用的大金额：收入 ¥12,345.67、上游成本 ¥23,456.80（5 个按用量算的上游）、5 位用户（售价 7，按 1 美元额度 = 7 元算）
function bigOwnAnalytics(range = "today") {
  const base = unconfirmedOwnAnalytics(range);
  const costs = [9000, 6000, 4000, 2456.8, 2000].map((cny, i) => ({ stationId: `up-${i}`, name: `Upstream ${i}`, channels: ["Sales"], mode: "usage", usd: cny / 7, cny }));
  const { incomeUnconfirmed, ...profit } = base.profit;
  // 其余两位（2.2 + 1.3）× 7 = ¥24.50，和前 3 名（¥42、¥35、¥21）都不一样：写成「拿第 3 名的数」查得出来
  return { ...base, byUser: [6, 5, 3, 2.2, 1.3].map((cost, i) => ({ user: `user${i}`, tokens: 1000, cost, requests: 3, isAdmin: false })),
    profit: { ...profit, incomeCny: 12345.67, upstreamCostCny: 23456.8, fixedCostCny: 1234.56, totalCostCny: 24691.36, grossProfitCny: -11111.13, netProfitCny: -12345.69, costs } };
}
// 利润等式在收入读不到时：收入写「读不到」，毛利、净利留空、下面写「读不到收入」；下方一句原因加「刷新」，原文收起。
// costs 给了就核对两项成本照常显示（成本估算页的成本来自 /api/analytics，不核对）
async function expectIncomeUnread(equation, costs = null) {
  const reason = errorText({ code: "OWN_INCOME_UNCONFIRMED" }), page = equation.page();
  const notice = equation.locator(".jy-partial-note").filter({ hasText: `${failureSentence(INCOME_UNREAD.title, reason)}${INCOME_UNREAD.costOnly}` });
  await notice.waitFor(); await notice.getByRole("button", { name: REFRESH, exact: true }).waitFor();
  assert.equal(await page.getByText(INCOME_UNCONFIRMED.error, { exact: true }).filter({ visible: true }).count(), 0);
  const term = (label) => equation.locator(".jy-eq-term:not(.is-carry)").filter({ has: page.locator(".jy-eq-label").filter({ hasText: new RegExp(`^${label}$`) }) });
  const value = async (label) => (await term(label).locator(".jy-eq-value").textContent()).trim();
  assert.equal(await value("收入"), INCOME_UNREAD.empty);
  for (const label of ["毛利", "净利"]) { assert.equal(await value(label), EMPTY); assert.equal((await term(label).locator(".jy-eq-note").textContent()).trim(), INCOME_UNREAD.profit); }
  if (costs) { assert.equal(await value("上游成本"), formatMoney(costs.upstream)); assert.equal(await value("固定成本"), formatMoney(costs.fixed)); }
  assert.doesNotMatch(await equation.innerText(), /NaN|undefined/);
  // 原文收在说明里的「查看详细原因」，点开才看得到
  await notice.getByText("查看详细原因", { exact: true }).click(); await notice.getByText(INCOME_UNCONFIRMED.error, { exact: true }).waitFor();
}
async function openUnconfirmedMyPage(t, options) {
  return openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/own/analytics") return fulfill(route, unconfirmedOwnAnalytics(url.searchParams.get("range") || "7d", options));
    // 每日收入只画收入，取自营站点接口的逐日收入：自营业务不再读慢的 /api/analytics（ui-design-spec §5.3）
    throw new Error("unexpected my fixture API: " + url.pathname);
  }, undefined, false, null, "/my");
}
// 收入确认了的近 7 天：逐日收入 7 天（最早一天 ¥1,000，往后每天多 ¥100，最后一天是今天），7 个模型（前 5 + 其他 2 个）；
// sellPrice: false 时自营站点没设置售价（收入按 1 美元额度 = 1 元估算）
function myLayoutAnalytics(range = "7d", { sellPrice = true } = {}) {
  const base = bigOwnAnalytics(range), end = shanghaiDay(Date.now());
  const incomeDaily = Array.from({ length: 7 }, (_, i) => ({ date: shiftDay(end, i - 6), incomeCny: 1000 + i * 100 }));
  const byModel = [700, 600, 500, 400, 300, 20, 10].map((cost, i) => ({ model: `model-${i}`, tokens: 1000, cost, requests: 3 }));
  // 没设置售价：服务端在 profit 里带上 sell_price_unset 那条说明（等式下面写一次）
  const unpriced = { station: { id: "own-1", name: "Fixture own" }, profit: { ...base.profit, adminUsageCny: 3, warnings: [SELL_PRICE_UNSET], warningCodes: ["sell_price_unset"] } };
  return { ...base, incomeDaily, byModel, ...(sellPrice ? {} : unpriced) };
}

// ---- 共用夹具（原来夹在已删用例之间）----
const ownSource = { stationId: "own-1", provider: "newapi", baseUrl: "https://own.example", accountId: "1", namespaceKey: createHash("sha256").update(JSON.stringify(["newapi", "https://own.example", "1"])).digest("hex") };
const UPDATE_AUTH = workflowActionMeta("update_authorization").label, USE_SAVED = "用已有上游", NEW_UPSTREAM = "新增上游", CREATE_HINT = "保存后，别的渠道也能直接用这个上游。";
// 渠道绑定的话：按钮名来自 lib/workflow-actions.js，其余在 app/components/channel-onboarding.tsx 的 COPY 表（tsx 测试里引用不到，照抄原句）
const CONNECT = workflowActionMeta("connect_channels").label, EDIT_BINDING = workflowActionMeta("edit_binding").label, TEST_READ = workflowActionMeta("verify_identity").label, REFRESH = workflowActionMeta("refresh").label, RETRY = workflowActionMeta("retry_bill").label;
const preview = { billingEffectiveFromMs: null, firstQueryableAtMs: null, scopeChanged: true };

test("占位：夹具段结束", () => {});

// ---- 用户运营页（概览、用户）：夹具用真的 buildUsersView / usersResponse 算整页，所以筛选、分页、地址栏和接口的参数是一整条链 ----
const USERS_TZ = "Asia/Shanghai", USERS_NOW = Date.parse("2026-11-02T10:30:00+08:00");
function usersFixture() {
  const grid = dayGrid(USERS_NOW, USERS_TZ);
  const N = grid.days, DAY = 86400000;
  const users = [], daily = new Map(), runways = new Map();
  // 1–60：近 30 天有消费（前 3 位是重点用户，u001 快用完；u005 是 3 天前第一次花钱的新消费用户）；61–80：35 天前停的（已流失，近 30 天没消费）；
  // 81–85：15 天前停的（已流失，近 30 天有消费）；86–120：从没花过
  for (let i = 1; i <= 120; i += 1) {
    const username = `u${String(i).padStart(3, "0")}`;
    const active = i <= 60, goneLong = i > 60 && i <= 80, goneRecent = i > 80 && i <= 85;
    const fresh = i === 5, declining = i === 6 || i === 7, comeback = i === 10;
    const series = Array.from({ length: N }, (_, d) => {
      if (fresh) return d >= N - 3 ? 12 : 0;
      if (declining) return d >= N - 18 && d <= N - 5 ? 20 : d >= N - 4 && d <= N - 2 ? 2 : 0;
      if (comeback) return d === 5 || (d >= N - 3 && d <= N - 2) ? 6 : 0;
      if (active) return (i <= 3 ? 40 : 6) + (d % 3);
      if (goneLong) return d >= N - 37 && d < N - 33 ? 5 : 0;
      if (goneRecent) return d >= N - 20 && d < N - 10 ? 5 : 0;
      return 0;
    });
    const total = series.reduce((sum, value) => sum + value, 0);
    users.push({ id: i, username, role: 1, status: 1, quotaUsd: 100 + i, usedUsd: fresh ? total : total > 0 ? total + 900 : 0, createdAtMs: USERS_NOW - 200 * DAY, group: i % 2 ? "vip" : "default" });
    daily.set(username, series);
    runways.set(i, i === 1 ? { state: "soon", level: 1, days: 0.3, burnPerDay: 120, balanceUsd: 20, big: true, dailyAvg: 41 } : { state: active ? "ok" : "none", level: 0, days: active ? 30 : null, burnPerDay: active ? 6 : null, balanceUsd: 100 + i, big: i <= 3, dailyAvg: i <= 3 ? 40 : 6 });
  }
  const view = buildUsersView({ now: USERS_NOW, tz: USERS_TZ, users, daily, recentHours: new Map(), runways, backfill: { done: true, core: true, days: 90, total: 90 }, pointsFirstMs: USERS_NOW - 5 * DAY, prepaidAgo: 9000 });
  const full = { ...view, rate: 1, ownStationId: "own-1", level1Days: 0.5 };
  Object.defineProperty(full, "daily", { value: daily, enumerable: false });
  return full;
}
// 流失页签的接口：用真的 buildChurnView / queryChurn；u009 今天明显少了，几位用户的主要模型
function churnResponseOf(full, params) {
  const sameTime = new Map([["u009", { today: 1, usual: 20, usualDay: 60 }]]);
  const models = new Map([["u006", "gpt-4o"], ["u007", "claude-sonnet"]]);
  const view = buildChurnView({ now: USERS_NOW, tz: USERS_TZ, rows: full.users, daily: full.daily, sameTime, models, ready: full.ready, backfill: full.backfill });
  const list = queryChurn(view, { only: params.get("only"), big: params.get("big") === "1", q: params.get("q"), page: params.get("page") });
  return { asOf: full.asOf, syncedMs: full.asOf, tz: full.tz, rate: 1, ownStationId: "own-1", fresh: true, backfill: full.backfill, ready: view.ready, sameUntilMs: Date.parse("2026-11-02T10:00:00+08:00"), summary: view.summary, modelsError: null, list };
}
async function openUsersPage(t, { viewport, search = "tab=users", initiallyEmpty = false, full = usersFixture() } = {}) {
  const requests = [];
  full.balanceSyncedMs = USERS_NOW;
  full.todaySyncedMs = USERS_NOW;
  full.refreshIntervalMs = 60000;
  let firstSync = initiallyEmpty;
  const balanceReads = [], syncReads = [];
  const page = await openFixturePage(t, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return fulfill(route, { username: "fixture" });
    if (url.pathname === "/api/users") {
      requests.push(url.search);
      if (route.request().method() === "POST") { firstSync = false; syncReads.push(url.search); }
      const data = firstSync ? { ...full, starting: true, syncedMs: null, users: [] }
        : initiallyEmpty ? { ...full, basicOnly: true, ready: {}, availableDays: 0 } : full;
      return fulfill(route, usersResponse(data, url.searchParams));
    }
    if (url.pathname === "/api/users/churn") { requests.push(`churn${url.search}`); return fulfill(route, churnResponseOf(full, url.searchParams)); }
    if (url.pathname === "/api/users/groups") {
      const input = Object.fromEntries(url.searchParams), window = resolveUserGroupsWindow(input, USERS_NOW, USERS_TZ);
      return fulfill(route, buildUserGroupPage({ ...window, quotaPerUnit: 500000, directory: full.users.map(row => ({ id: row.id, username: row.username, role: 1, status: 1, quotaUsd: row.balanceUsd })),
        current: full.users, ready: true, rate: full.rate, asOf: USERS_NOW, balanceAt: USERS_NOW, intervalMs: 60000,
        usage: full.users.map(row => ({ key: row.username, quotaUnits: row.today * 500000, requests: 1 })),
        flow: full.users.map(row => ({ user: row.username, group: "AWSB全模型-不带F-Coding", quotaUnits: row.today * 500000, requests: 1 })) }, input));
    }
    if (/^\/api\/users\/\d+\/balance$/.test(url.pathname)) {
      assert.equal(route.request().method(), "POST");
      balanceReads.push(url.pathname);
      if (balanceReads.length === 1) return fulfill(route, { balanceUsd: 0, readMs: USERS_NOW });
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "USER_DATA_BUSY" }) });
    }
    const detail = url.pathname.match(/^\/api\/users\/(\d+)$/);
    if (detail) {
      const row = full.users.find((item) => item.id === Number(detail[1]));
      return fulfill(route, { ...buildUserDetail({ now: USERS_NOW, tz: USERS_TZ, user: row, series: new Array(full.trend.length + 60).fill(0), hours: new Map(), points: [] }), user: row, rate: 1, ready: full.ready, backfill: full.backfill, models: { models: [], others: null, total: 0, error: null } });
    }
    throw new Error("unexpected users fixture API: " + url.pathname);
  }, viewport, USERS_NOW, null, `/users${search ? `?${search}` : ""}`);
  await page.getByRole("tab", { name: "概览" }).waitFor();
  return { page, requests, full, balanceReads, syncReads };
}
const usersGroup = (page, name) => page.getByRole("group", { name });

test("用户运营·首次只同步名单，核对单人余额显示读取时间，失败保留上次余额", async (t) => {
  const { page, balanceReads } = await openUsersPage(t, { search: "", initiallyEmpty: true, viewport: { width: 390, height: 844 } });
  await page.getByText(USERS_COPY.noData, { exact: true }).waitFor();
  await page.getByRole("button", { name: USERS_COPY.syncDirectory, exact: true }).click();
  await page.getByText(USERS_COPY.basicOnly, { exact: true }).waitFor();
  await page.getByRole("button", { name: USERS_COPY.users.rowOpen("u001"), exact: true }).click();
  const drawer = page.getByRole("dialog");
  const read = drawer.getByRole("button", { name: USERS_COPY.drawer.readBalance, exact: true });
  await read.waitFor();
  assert.deepEqual(balanceReads, [], "打开客户详情不会查即时余额");
  await read.click();
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll(".jy-users-drawer button")];
    return buttons.some((button) => button.textContent.includes("读取最新余额") && /0\.00/.test(button.closest("dl > div").textContent));
  });
  assert.match(await read.locator("xpath=../..").innerText(), /0\.00/);
  await read.click();
  await drawer.getByRole("alert").filter({ hasText: USERS_COPY.drawer.balanceFailed }).waitFor();
  await drawer.getByText(/余额读于/).waitFor();
  assert.equal(balanceReads.length, 2);
});

test("用户运营·余额自动刷新列表和已打开的详情，后续自动余额覆盖旧的手动读取", async (t) => {
  const { page, full, balanceReads } = await openUsersPage(t);
  await page.getByRole("button", { name: USERS_COPY.users.rowOpen("u001"), exact: true }).click();
  const drawer = page.getByRole("dialog");
  const read = drawer.getByRole("button", { name: USERS_COPY.drawer.readBalance, exact: true });
  await read.click();
  await page.waitForFunction(() => /0\.00/.test(document.querySelector(".jy-users-drawer-kpis > div:nth-child(3)")?.textContent || ""));
  full.users.find((row) => row.username === "u001").balanceUsd = 123.45;
  full.balanceSyncedMs += 60000;
  const refreshed = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/users");
  await page.clock.fastForward(60000);
  await refreshed;
  await drawer.getByText("¥123.45", { exact: true }).waitFor();
  assert.equal(balanceReads.length, 1, "自动刷新共用名单，每个用户不额外发余额请求");
  await page.keyboard.press("Escape");
  const row = page.locator("table.jy-data tbody tr").filter({ has: page.getByRole("button", { name: USERS_COPY.users.rowOpen("u001"), exact: true }) });
  await row.getByText("¥123.45", { exact: true }).waitFor();
});

test("用户运营·用户页签：默认近 30 天有消费、每页 50 个；范围、状态、分组、搜索、翻页都是服务端筛的，地址栏跟着变", async (t) => {
  const { page, requests } = await openUsersPage(t, { search: "tab=users" });
  const rows = () => page.locator("table.jy-data tbody tr");
  await rows().first().waitFor();
  assert.deepEqual((await page.locator("table.jy-data thead th").allInnerTexts()).map((text) => text.trim()), ["用户", "当前余额", "预计可用", "今日消费", "近 7 天消费", "近 14 天", "最近使用"], "余额和可用时间分别排序，紧邻用户");
  assert.equal(await rows().count(), 50);
  await page.getByText("共 65 个，每页 50 个", { exact: true }).waitFor();
  assert.match(await usersGroup(page, USERS_COPY.users.scopeLabel).innerText(), /近 30 天有消费\s*65[\s\S]*全部\s*120/);
  assert.match(await rows().first().innerText(), /u001[\s\S]*快用完/);
  assert.match(await rows().first().innerText(), /vip/, "名字下面一行小字写分组");
  assert.match(await page.locator("table.jy-data tfoot").innerText(), /合计（65 个用户）/);
  await page.setViewportSize({ width: 1440, height: 900 });
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/users-users-1440.png`, fullPage: false }); }
  // 翻页：第 2 页 15 个
  await page.getByRole("button", { name: USERS_COPY.users.nextPage }).click();
  await page.getByText("第 2 / 2 页").waitFor();
  assert.equal(await rows().count(), 15);
  assert.match(page.url(), /page=2/);
  assert.ok(requests.at(-1).includes("page=2"));
  // 范围：全部（回到第 1 页）
  await usersGroup(page, USERS_COPY.users.scopeLabel).getByRole("button", { name: /^全部/ }).click();
  await page.getByText("共 120 个，每页 50 个", { exact: true }).waitFor();
  assert.match(page.url(), /scope=all/);
  assert.ok(!page.url().includes("page="), "改筛选回到第 1 页");
  // 状态：已流失（范围是全部：25 个，近 30 天范围里只有 5 个）
  await usersGroup(page, USERS_COPY.users.filterLabel).getByRole("button", { name: /已流失/ }).click();
  await page.getByText("共 25 个，每页 50 个", { exact: true }).waitFor();
  assert.match(page.url(), /only=churned/);
  assert.ok(requests.at(-1).includes("only=churned") && requests.at(-1).includes("scope=all"));
  // 搜索：打字停一下才去问服务端，不写进地址栏
  const search = page.getByRole("textbox", { name: USERS_COPY.users.search });
  await search.fill("u065");
  await page.getByText("共 1 个，每页 50 个", { exact: true }).waitFor();
  assert.equal(await rows().count(), 1);
  assert.ok(requests.at(-1).includes("q=u065"));
  assert.ok(!page.url().includes("q="));
  await search.fill("");
  await page.getByText("共 25 个，每页 50 个", { exact: true }).waitFor();
  // 点表头排：用户名
  await page.getByRole("button", { name: USERS_COPY.users.cols.user, exact: true }).click();
  await page.waitForURL(/sort=user/);
  assert.match(page.url(), /dir=asc/);
  assert.match(await rows().first().innerText(), /u061/);
  // 分组：下拉里选 default，只剩 default 组的人
  await page.getByRole("combobox", { name: USERS_COPY.users.groupLabel }).click();
  await page.locator('.ant-select-item-option[title="default"]').click();
  await page.waitForURL(/group=default/);
  await page.getByText("共 12 个，每页 50 个", { exact: true }).waitFor();
  assert.ok(requests.at(-1).includes("group=default"));
  const names = await rows().locator("td:first-child button").allInnerTexts();
  assert.ok(names.length > 0 && names.every((name) => Number(name.replace("u", "")) % 2 === 0), "只剩 default 组（编号是偶数）的人");
});

test("用户运营·默认按今日消费从高到低排序，表头分别切换余额和可用时间，顶部刷新保留手动排序", async (t) => {
  const { page, full, syncReads } = await openUsersPage(t);
  full.users.find((row) => row.id === 55).balanceUsd = -1;
  full.users.find((row) => row.id === 55).days = 0.1;
  full.users.find((row) => row.id === 1).balanceUsd = 1;
  const rows = page.locator("table.jy-data tbody tr");
  await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("table.jy-data tbody tr")?.textContent.includes("u001"));
  assert.equal(syncReads.length, 1, "顶部按钮执行主动同步 POST");
  assert.match(await rows.first().innerText(), /u001/);
  const head = page.locator(".jy-users-table thead");
  assert.equal(await head.locator('th[aria-sort="descending"]').innerText(), USERS_COPY.users.cols.today);
  assert.equal(await head.locator("button .jy-icon").count(), 6, "每个可排序表头都有箭头");
  await head.getByRole("button", { name: USERS_COPY.users.currentBalance, exact: true }).click();
  await page.waitForURL(/sort=balance&dir=asc/);
  await rows.first().getByText("u055", { exact: true }).waitFor();
  await head.getByRole("button", { name: USERS_COPY.users.currentBalance, exact: true }).click();
  await page.waitForURL(/sort=balance&dir=desc/);
  await rows.first().getByText("u085", { exact: true }).waitFor();
  await head.getByRole("button", { name: USERS_COPY.users.expectedRunway, exact: true }).click();
  await page.waitForURL(/sort=days&dir=asc/);
  await rows.first().getByText("u055", { exact: true }).waitFor();
  await head.getByRole("button", { name: USERS_COPY.users.expectedRunway, exact: true }).click();
  await page.waitForURL(/sort=days&dir=desc/);
  await rows.first().getByText("u002", { exact: true }).waitFor();
  await page.getByRole("button", { name: USERS_COPY.users.cols.week, exact: true }).click();
  await page.waitForURL(/sort=week/);
  await page.getByRole("button", { name: "刷新当前页面数据", exact: true }).click();
  assert.match(page.url(), /sort=week/);
  assert.match(await rows.first().innerText(), /u001/);
  await page.getByText(/消费读于/).waitFor();
});

test("用户运营·概览：五个数、一句话里的集中度、主图切到新消费用户是柱子", async (t) => {
  const { page } = await openUsersPage(t, { search: "" });
  await page.locator(".jy-users-kpis dt").first().waitFor();
  assert.deepEqual((await page.locator(".jy-users-kpis dt").allInnerTexts()).map((text) => text.trim()), ["今天消费", "近 7 天消费", "活跃用户", "新消费用户", "预收"]);
  await page.setViewportSize({ width: 1440, height: 900 });
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/users-overview-1440.png`, fullPage: true }); }
  assert.match(await page.locator(".jy-users-sentence").innerText(), /，3 个重点用户占 \d+%/);
  assert.equal(await page.getByRole("link", { name: "3 个重点用户", exact: true }).getAttribute("href"), "/users?tab=users&big=1");
  await usersGroup(page, USERS_COPY.overview.metricLabel).getByRole("button", { name: "新消费用户" }).click();
  await page.getByText("每天的新消费用户", { exact: true }).waitFor();
  await page.locator("path.jy-chart-bar").first().waitFor();
  assert.equal(await page.locator("path.jy-chart-bar").count(), 1, "3 天前第一次花钱的 1 位：一根柱子");
  assert.match(await page.locator(".jy-users-chartnote").innerText(), /近 30 天共 1 个/);
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/users-overview-new-1440.png`, fullPage: true }); }
});

test("用户运营·手机：用户表是一人一张卡片，筛选三行、没有横向滚动；抽屉标题下面有分组、注册时间、累计消费", async (t) => {
  const { page } = await openUsersPage(t, { viewport: { width: 375, height: 812 }, search: "tab=users" });
  const cards = page.locator(".jy-users-card");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 50);
  // 手机上筛选三行：范围一整行；勾选框在左、分组下拉在右同一行；状态一整行
  const box = (locator) => locator.evaluate((node) => { const rect = node.getBoundingClientRect(); return { top: Math.round(rect.top), left: Math.round(rect.left), width: Math.round(rect.width) }; });
  const [scope, big, group, status] = [await box(usersGroup(page, USERS_COPY.users.scopeLabel)), await box(page.locator(".jy-users-bigcheck")), await box(page.locator(".jy-users-group")), await box(usersGroup(page, USERS_COPY.users.filterLabel))];
  assert.ok(scope.top < big.top && Math.abs(big.top - group.top) < 24 && big.left < group.left && Math.max(big.top, group.top) < status.top, JSON.stringify({ scope, big, group, status }));
  assert.deepEqual(await page.getByRole("tab").allInnerTexts().then((list) => list.map((text) => text.replace(/\s+/g, " ").trim())), ["概览", "用户", "渠道分组消费", "流失"], "四个页签都能点");
  assert.match(await cards.first().innerText(), /u001[\s\S]*vip · 最近使用/);
  const hierarchy = await cards.first().evaluate((card) => {
    const balance = card.querySelector(".jy-users-balance"), today = card.querySelector(".jy-users-today");
    return {
      balanceFirst: balance.getBoundingClientRect().top < today.getBoundingClientRect().top,
      balanceSize: parseFloat(getComputedStyle(balance).fontSize), todaySize: parseFloat(getComputedStyle(today).fontSize),
      primary: card.querySelector(".jy-users-card-balance").textContent,
    };
  });
  assert.ok(hierarchy.balanceFirst && hierarchy.balanceSize > hierarchy.todaySize, "余额在消费上方，字号更大");
  assert.match(hierarchy.primary, /当前余额[\s\S]*预计可用/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px 不横向滚动");
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/users-users-375.png`, fullPage: false }); }
  await page.setViewportSize({ width: 320, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "320px 分组筛选也不撑出横向滚动");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("combobox", { name: USERS_COPY.users.sortAria, exact: true }).click();
  await page.locator('.ant-select-item-option[title="余额从高到低"]').click();
  await cards.first().getByText("u085", { exact: true }).waitFor();
  await page.reload();
  await cards.first().getByText("u085", { exact: true }).waitFor();
  await page.getByRole("combobox", { name: USERS_COPY.users.sortAria, exact: true }).click();
  await page.locator('.ant-select-item-option[title="可用时间从短到长"]').click();
  await page.waitForURL(/sort=days&dir=asc/);
  await cards.first().getByText("u001", { exact: true }).waitFor();
  await cards.first().click();
  await page.getByText(USERS_COPY.drawer.created, { exact: true }).waitFor();
  assert.match(await page.locator(".jy-users-drawer-meta").innerText(), /分组\s*vip\s*注册时间[\s\S]*累计消费\s*¥/);
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/users-drawer-375.png`, fullPage: false }); }
});

test("用户运营·流失页签：四个数、按一天少花多少排的主表、状态筛选、回流、怎么判断的；筛选在服务端、地址栏跟着变", async (t) => {
  const { page, requests } = await openUsersPage(t, { search: "tab=churn" });
  await page.locator(".jy-churn-kpis dt").first().waitFor();
  assert.deepEqual((await page.locator(".jy-churn-kpis dt").allInnerTexts()).map((text) => text.trim()), ["在下滑", "本周新流失", "月留存", "回流"]);
  const kpis = (await page.locator(".jy-churn-kpis > div").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  assert.match(kpis[0], /^在下滑 2 个 一天少收 ¥/);
  assert.match(kpis[1], /^本周新流失 5 个 他们以前每月花 ¥/);
  assert.match(kpis[2], /^月留存 \d+% /);
  assert.match(kpis[3], /^回流 1 个 u010 近 7 天花了 ¥12\.00$/);
  const rows = () => page.locator("table.jy-data tbody tr");
  await rows().first().waitFor();
  assert.deepEqual((await page.locator("table.jy-data thead th").allInnerTexts()).map((text) => text.trim()), ["用户", "状态", "以前日均 → 最近日均", "一天少花多少", "最近使用", "余额", "主要用的模型"]);
  // 默认：今天明显少了（u009，损失 ¥60 × 0.95）排最前，之后是在下滑（u006、u007，一天少 ¥18），再是已流失
  assert.match(await rows().first().innerText(), /u009[\s\S]*今天明显少了[\s\S]*平时到 10:00 → 今天到 10:00/);
  const names = await rows().locator("td:first-child button").allInnerTexts();
  assert.deepEqual(names.slice(0, 3), ["u009", "u006", "u007"]);
  assert.match(await rows().nth(1).innerText(), /在下滑[\s\S]*¥20\.00 → ¥2\.00（−90\.0%）[\s\S]*之前 14 天 → 近 3 天[\s\S]*−¥18\.00 \/天[\s\S]*gpt-4o/);
  assert.match(await page.locator("table.jy-data tfoot").innerText(), /合计（\d+ 个用户）/);
  await page.setViewportSize({ width: 1440, height: 900 });
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/churn-1440.png`, fullPage: false }); }
  // 状态筛选：在下滑 2 个
  await usersGroup(page, USERS_COPY.churn.filterLabel).getByRole("button", { name: /^在下滑/ }).click();
  await page.getByText("共 2 个，每页 50 个", { exact: true }).waitFor();
  assert.match(page.url(), /only=down/);
  assert.ok(requests.at(-1).startsWith("churn") && requests.at(-1).includes("only=down"));
  // 回流：点名字开抽屉；筛选条上没有回流这一格，直到点了「N 个」的链接
  assert.equal(await usersGroup(page, USERS_COPY.churn.filterLabel).getByRole("button", { name: /^回流/ }).count(), 0);
  // 怎么判断的
  await page.getByRole("button", { name: USERS_COPY.churn.howTitle }).click();
  assert.match(await page.locator(".jy-churn-how").innerText(), /今天明显少了[\s\S]*在下滑[\s\S]*已流失[\s\S]*一个人只标一个状态/);
  await page.getByRole("button", { name: "u010", exact: true }).click();
  await page.waitForURL(/user=10/);
});

test("用户运营·流失页签·手机：一人一张卡片，损失在右上角，没有横向滚动", async (t) => {
  const { page } = await openUsersPage(t, { viewport: { width: 375, height: 812 }, search: "tab=churn" });
  const cards = page.locator(".jy-users-card");
  await cards.first().waitFor();
  assert.match(await cards.first().innerText(), /u009[\s\S]*今天明显少了[\s\S]*−¥/);
  assert.match(await cards.nth(1).innerText(), /平时|之前 14 天 → 近 3 天/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "375px 不横向滚动");
  if (process.env.UI_SHOT_DIR) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/churn-375.png`, fullPage: false }); }
});

test("采购系数不改变主站单位：摘要、行、明细都显示成本 30 和利润 70，核对区保留实扣 60", async (t) => {
  const row = { ...profitRow("rule-1", "Rule A", { income: 100, cost: 60 }), rates: { income: 1, cost: 0.5, costBasis: "usage" }, actualCostMain: 30 };
  const result = { ...profitPage([row], { fixedCostUsd: 0 }), fixedCostMain: 0,
    accountingTotals: { income: 100, actual: 30, gross: 70, fixedCost: 0, net: 70 },
    timing: { incomeThroughMs: Date.parse(PROFIT_AS_OF) - 180000, costThroughMs: Date.parse(PROFIT_AS_OF), provisional: true },
    historicalRatePreview: { entries: 1, days: [PROFIT_YESTERDAY], costBefore: 30, costAfter: 60 } };
  const { page } = await openDailyPage(t, { rows: [row], pageOf: () => result,
    detail: (route, params) => fulfill(route, profitDetail({ day: params.day, rates: { income: 1, cost: 0.5 }, income: { usd: 100, adminUsage: { usd: 0, deducted: "all" }, byChannel: [] }, actual: { usd: 60, main: 30, keyName: "Rule A" }, grossProfitUsd: 40, expected: { usd: 60, reason: null, groupName: "default", groupRatio: 1, segments: [], byModel: [], missingPriceModels: [], byChannel: [], tokens: 0 }, gap: { usd: 0, rate: 0, state: "within" } })) });
  await metricOf(page, "上游成本").getByText("$30.00", { exact: true }).waitFor();
  await metricOf(page, "毛利").getByText("$70.00", { exact: true }).waitFor();
  const table = rowOf(page, "Rule A");
  assert.match(await table.innerText(), /\$30\.00/);
  assert.match(await table.innerText(), /\$70\.00/);
  await page.locator(".jy-profit-timing").getByText("今日利润暂估", { exact: false }).waitFor();
  await page.locator(".jy-profit-notes").getByText("历史记录未改写", { exact: false }).waitFor();
  await table.click();
  const drawer = page.locator(".jy-profit-detail");
  await drawer.getByText("$30.00", { exact: true }).waitFor();
  await drawer.getByText("$70.00", { exact: true }).waitFor();
  await drawer.getByText("采购系数 0.5", { exact: false }).waitFor();
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/profit-coefficient.png` });
});

test("收入读取失败时，页顶和说明不冒充已读到现在，保留成本真实截止时间", async (t) => {
  const row = { ...profitRow("rule-1", "Rule A"), counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null };
  const result = { ...profitPage([row]), asOf: null, ownIncomeUnavailable: { code: "OWN_BILLING_UNAVAILABLE" },
    timing: { incomeThroughMs: null, costThroughMs: Date.parse(PROFIT_AS_OF), provisional: true } };
  const { page } = await openDailyPage(t, { rows: [row], pageOf: () => result });
  await page.locator(".jy-profit-caption").getByText("数据截止时间未确认", { exact: false }).waitFor();
  await page.locator(".jy-profit-timing").getByText("收入截至 未确认", { exact: false }).waitFor();
  assert.equal(await page.locator(".jy-freshness").count(), 0);
  assert.doesNotMatch(await page.locator(".jy-profit-caption").innerText(), /0:00–11:00/);
});

test("用户运营·今天开始消费的用户：近7天和今天一致，14天趋势含今天，排序合计及详情一致", async (t) => {
  const grid = dayGrid(USERS_NOW, USERS_TZ), todayStart = grid.starts.at(-1);
  const amounts = [["grace123", 2396.48], ["Lucky-gangshen", 2174.51]];
  const users = amounts.map(([username, amount], i) => ({ id: i + 1, username, role: 1, status: 1, quotaUsd: 6000, usedUsd: amount, group: "default" }));
  const daily = new Map(amounts.map(([username, amount]) => [username, [...Array(grid.days - 1).fill(0), amount]]));
  const recentHours = new Map(amounts.map(([username, amount]) => [username, new Map([[todayStart, amount]])]));
  const view = buildUsersView({ now: USERS_NOW, tz: USERS_TZ, users, daily, recentHours, runways: new Map(), backfill: { done: true, days: 90, total: 90 } });
  const full = { ...view, rate: 1, ownStationId: "own-1" };
  const { page } = await openUsersPage(t, { full });
  const rows = page.locator("table.jy-data tbody tr");
  await rows.first().getByText("grace123", { exact: true }).waitFor();
  assert.equal(await rows.count(), 2);
  for (const [name, amount] of amounts) {
    const row = rows.filter({ hasText: name });
    const formatted = `¥${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    assert.equal(await row.locator(".jy-users-week").innerText(), formatted);
    const cells = await row.locator("td").allInnerTexts();
    assert.ok(cells.includes(formatted), "今天列显示同一金额");
    const amountBottoms = await row.evaluate((element) => [".jy-users-week", ".jy-users-today", ".jy-users-balance"].map((selector) => {
      const range = document.createRange();
      range.selectNodeContents(element.querySelector(selector));
      return range.getBoundingClientRect().bottom;
    }));
    assert.ok(Math.max(...amountBottoms) - Math.min(...amountBottoms) <= 1, `同一行金额文字底部应对齐，余额保留更大字号：${amountBottoms.join(", ")}`);
    const values = full.users.find((user) => user.username === name).spark;
    assert.equal(values.at(-1), amount);
    assert.equal(values.slice(0, -1).reduce((sum, value) => sum + value, 0), 0);
  }
  await page.getByText(USERS_COPY.consumptionWindow, { exact: true }).waitFor();
  assert.match(await page.locator("table.jy-data tfoot").innerText(), /¥4,570\.99/);
  await page.getByRole("button", { name: USERS_COPY.users.cols.week, exact: true }).click();
  await page.waitForURL(/sort=week/);
  assert.match(await rows.first().innerText(), /grace123/);
  if (process.env.UI_SHOT_DIR) await page.screenshot({ path: `${process.env.UI_SHOT_DIR}/users-today-in-week.png` });
  await rows.first().click();
  await page.locator(".jy-users-drawer-kpis").getByText("¥2,396.48", { exact: true }).waitFor();
});
