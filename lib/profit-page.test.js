import test from "node:test";
import assert from "node:assert/strict";
import { PROFIT_DAILY_MAX_DAYS, buildProfitDetail, buildProfitPage, dayLabelsOf, fixedCostOfRange } from "./profit-page.js";

const TZ = "Asia/Shanghai";
const D = (label) => Date.parse(`${label}T16:00:00Z`) - 86400000 + 86400000; // 上海这天 0 点 = 前一天 16:00Z
const dayStart = (label) => { const [y, m, d] = label.split("-").map(Number); return Date.UTC(y, m - 1, d) - 8 * 3600000; };
const NOW = dayStart("2026-10-26") + 14.5 * 3600000; // 10-26 14:30 上海
const win = (from, to, preset) => ({ preset, startMs: dayStart(from), endMs: dayStart(to), timezone: TZ });
const todayWindow = { preset: "today", startMs: dayStart("2026-10-26"), endMs: NOW, timezone: TZ };

function resultOf({ id, upstreamStationId = "up", tokenId = 7, tokenName = "k", channels = [1], window, income = 10, cost = 6, profit = 4, group = "vip", ratio = 0.8,
  attention = false, settledAt = null, effectiveFrom = null, costBasis = "usage", shrunk = null, archivedAtMs = null }) {
  const rule = { id, upstreamStationId, ownStationId: "own", tokenId, tokenName, fixedGroup: group, timezone: TZ, billingPolicy: "next-complete-day", costCoverage: "complete",
    billingEffectiveFrom: effectiveFrom, ...(archivedAtMs == null ? {} : { archivedAt: new Date(archivedAtMs).toISOString(), archivedAtMs }), channels: channels.map((channelId) => ({ channelId, name: `渠道 ${channelId}` })) };
  return { rule, window, requestedWindow: window, calculationVersion: 3, settledAt,
    downstream: { state: "complete", amountUsd: income, knownAmountUsd: income, window, channels: channels.map((channelId) => ({ channelId, amountUsd: income / channels.length })) },
    upstream: { state: "complete", amountUsd: cost, knownAmountUsd: cost, countedAmountUsd: costBasis === "fixed" ? 0 : cost, window, group, ratio, ownershipState: "unique" },
    calculation: { profitUsd: profit }, rates: { costBasis }, health: { code: "READY", issues: [] }, billingTimezone: { state: "verified" },
    displayStatus: shrunk ? { state: "action", title: "这天重算的数比原来少了一半多", detail: "系统没有自动换掉", action: { id: "a", kind: "retry_bill", code: "RESETTLE_SHRUNK" }, moreCount: 0, code: "RESETTLE_SHRUNK", shrunk }
      : attention ? { state: "action", title: "自营站点这天的收费记录读不到", detail: "系统会再读", action: { id: "a", kind: "retry_bill" }, moreCount: 1, code: "OWN_BILLING_UNAVAILABLE" }
      : { state: settledAt ? "settled" : "live" } };
}
const fact = (ruleId, billDate, { revenue = 10, cost = 6, expected = 5, reason = null, tokens = 1000, settledAt = "2026-10-26T00:20:00.000Z" } = {}) =>
  ({ ruleId, billDate, revision: 1, settledAt, revenueUsd: revenue, costUsd: cost, costBasis: "usage", expectedCostUsd: expected, gapReason: reason, tokens });
const stationOf = (id) => ({ up: { id: "up", name: "拼车团队", type: "newapi" }, up2: { id: "up2", name: "备用", type: "newapi" } })[id] || null;

test("范围里的日子：按业务时区从起点数到终点或今天", () => {
  assert.deepEqual(dayLabelsOf(win("2026-10-20", "2026-10-27", "7d"), TZ, NOW), ["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26"]);
  assert.deepEqual(dayLabelsOf(win("2026-10-25", "2026-10-26", "yesterday"), TZ, NOW), ["2026-10-25"]);
});

test("看昨天（全固定）：一个渠道一行（用户 10-30 定）；一天只有一格；整页数按渠道数", () => {
  const window = win("2026-10-25", "2026-10-26", "yesterday"), settledAt = "2026-10-26T00:20:00.000Z";
  const results = [
    resultOf({ id: "a", channels: [1], window, income: 10, cost: 6, profit: 4, settledAt }),
    resultOf({ id: "b", channels: [2], window, income: 5, cost: 3.2, profit: 1.8, settledAt }),
    resultOf({ id: "c", upstreamStationId: "up2", tokenId: 9, tokenName: "k2", channels: [3], window, income: 20, cost: 8, profit: 12, settledAt }),
    resultOf({ id: "d", upstreamStationId: "up2", tokenId: 10, tokenName: "k3", channels: [4, 5], window, income: 7, cost: 1, profit: 6, settledAt, attention: true }),
  ];
  // a 多扣 1（应付 5 实付 6，20%）；b 门槛以内；c 读不到价目表；d 需处理（账本里也没它这天的行）
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [fact("a", "2026-10-25", { cost: 6, expected: 5, tokens: 1000 }), fact("b", "2026-10-25", { revenue: 5, cost: 3.2, expected: 3.19, tokens: 500 }),
    fact("c", "2026-10-25", { revenue: 20, cost: 8, expected: null, reason: "MODEL_PRICE_UNREADABLE", tokens: null })] });
  assert.deepEqual(page.dayCounts, { fixed: 1, reading: 0, today: 0 });
  assert.deepEqual(page.rows.map((row) => row.rowKey), ["ch:own:3", "ch:own:1", "ch:own:2", "ch:own:4,5"], "按毛利从大到小，没算进来的在最后；一个渠道一行，同一把 Key 的渠道不再合成一行");
  const first = page.rows.find((row) => row.rowKey === "ch:own:1"), attention = page.rows.find((row) => row.rowKey === "ch:own:4,5");
  assert.deepEqual(first.channels.map((channel) => channel.channelId), [1]);
  assert.deepEqual([first.key.name, first.key.groupName, first.key.groupRatio, first.key.upstreamKeyUrl, first.upstream.name], ["k", "vip", 0.8, null, "拼车团队"]);
  assert.deepEqual([first.bound, first.unboundOn, first.grossMarginRate, first.ruleIds], [true, null, 0.4, ["a"]]);
  assert.deepEqual(first.rates, { income: null, cost: null, costBasis: "usage" }, "换算用的汇率（夹具没设）");
  assert.deepEqual([first.incomeUsd, first.actualCostUsd, first.grossProfitUsd], [10, 6, 4]);
  assert.deepEqual(first.daily.map((day) => day.day), ["2026-10-25"], "看一天：只有这一天一格");
  assert.deepEqual(first.daily.at(-1), { day: "2026-10-25", state: "fixed", incomeUsd: 10, actualCostUsd: 6, grossUsd: 4, incomeCny: 10, actualCostCny: 6, actualCostMain: 6 });
  assert.deepEqual([attention.attention.code, attention.attention.moreCount, attention.counted, attention.incomeUsd, attention.uncountedIncomeUsd, attention.excludedDays], ["OWN_BILLING_UNAVAILABLE", 1, false, null, 7, 1], "需处理只在 attention 字段");
  assert.deepEqual(page.pageTotals, { incomeUsd: 35, actualCostUsd: 17.2, grossProfitUsd: 17.8, grossMarginRate: 17.8 / 35 }, "只加算进来的三行");
  assert.deepEqual(page.counts, { channels: 5, countedChannels: 3, attentionChannels: 2 });
});

test("看今天：每天的小格只有今天一格，收入、上游成本取这一行整段的数", () => {
  const window = { preset: "today", startMs: dayStart("2026-10-26"), endMs: NOW, timezone: TZ };
  const results = [resultOf({ id: "a", window })];
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [fact("a", "2026-10-25", { cost: 7, expected: 5 }), fact("a", "2026-10-24", { cost: 5, expected: 5 })] });
  assert.deepEqual(page.dayCounts, { fixed: 0, reading: 0, today: 1 });
  const a = page.rows.find((row) => row.rowKey === "ch:own:1");
  assert.deepEqual(a.daily.map((day) => [day.day, day.state, day.incomeUsd, day.actualCostUsd, day.grossUsd]), [["2026-10-26", "today", 10, 6, 4]]);
});

test("看昨天：同一行有一条绑定缺账或缺成本时整行待核算，其他行照常汇总", () => {
  const day = "2026-10-25", window = win(day, "2026-10-26", "yesterday"), settledAt = "2026-10-26T00:20:00Z";
  const results = [resultOf({ id: "a", window, settledAt }), resultOf({ id: "b", window }), resultOf({ id: "c", channels: [2], window, settledAt })];
  for (const missing of [[], [fact("b", day, { cost: null })]]) {
    const page = buildProfitPage({ results, window, now: NOW, dayFacts: [fact("a", day), fact("c", day), ...missing],
      keyData: { fixed: new Map(), live: new Map() } });
    const a = page.rows.find((row) => row.ruleIds.includes("a"));
    assert.deepEqual([a.counted, a.billingComplete, a.reading, a.incomeUsd, a.actualCostUsd, a.actualCostMain, a.grossProfitUsd, a.grossMarginRate],
      [false, false, true, null, null, null, null, null]);
    assert.deepEqual([a.daily[0].state, a.daily[0].actualCostMain, a.keys.length], ["reading", null, 0]);
    assert.deepEqual(page.pageTotals, { incomeUsd: 10, actualCostUsd: 6, grossProfitUsd: 4, grossMarginRate: 0.4 });
    assert.equal(page.dailyCost[0].actualCostMain, 6);
  }
});

test("上海凌晨看昨天：UTC 规则读到前一天的账，不能与展示日期的账混算", () => {
  const day = "2026-10-25", window = win(day, "2026-10-26", "yesterday"), now = window.endMs + 3600000;
  const settledAt = new Date(now).toISOString();
  const utcWindow = { ...window, timezone: "UTC", startMs: Date.parse("2026-10-24T00:00:00Z"), endMs: Date.parse("2026-10-25T00:00:00Z") };
  const utc = resultOf({ id: "utc", channels: [2], window: utcWindow, settledAt });
  utc.rule.timezone = "UTC";
  const results = [resultOf({ id: "local", window, settledAt }), utc];
  const page = buildProfitPage({ results, window, now, dayFacts: [fact("local", day), fact("utc", "2026-10-24"), fact("utc", day)] });
  const row = page.rows.find((item) => item.ruleIds.includes("utc"));
  assert.deepEqual([row.counted, row.billingComplete, row.actualCostMain, row.daily[0].state], [false, false, null, "reading"]);
  assert.deepEqual(page.pageTotals, { incomeUsd: 10, actualCostUsd: 6, grossProfitUsd: 4, grossMarginRate: 0.4 });
});

test("近 7 天含今天：已固定 / 今天各几天；范围中间开始算的行写 startedOn、小格 notStarted；多天小格最多 31 个", () => {
  const window = { preset: "7d", startMs: dayStart("2026-10-20"), endMs: NOW, timezone: TZ };
  const started = dayStart("2026-10-24");
  const results = [resultOf({ id: "a", window, income: 70, cost: 42, profit: 28 }), resultOf({ id: "e", upstreamStationId: "up2", tokenId: 11, channels: [6], window, effectiveFrom: started, income: 9, cost: 6, profit: 3 })];
  const facts = ["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"].map((day) => fact("a", day, { cost: day === "2026-10-22" ? 4 : 6, expected: 5 }));
  facts.push(fact("e", "2026-10-24", { revenue: 3, cost: 2 }), fact("e", "2026-10-25", { revenue: 3, cost: 2 }));
  const liveResults = new Map([["a", resultOf({ id: "a", window: todayWindow })], ["e", resultOf({ id: "e", window: todayWindow, income: 3, cost: 2, profit: 1 })]]);
  const page = buildProfitPage({ results, liveResults, window, now: NOW, stationOf, dayFacts: facts });
  assert.deepEqual(page.dayCounts, { fixed: 6, reading: 0, today: 1 });
  const a = page.rows.find((row) => row.rowKey === "ch:own:1"), e = page.rows.find((row) => row.rowKey === "ch:own:6");
  assert.deepEqual([e.startedOn, e.startedAt], ["2026-10-24", null]);
  assert.deepEqual(e.daily.map((day) => day.state), ["notStarted", "notStarted", "notStarted", "notStarted", "fixed", "fixed", "today"]);
  assert.equal(page.pageTotals.incomeUsd, 79, "收入是整段（含今天）");
  // 自定义 40 天：小格只给最后 31 天
  const long = { preset: "custom", startMs: dayStart("2026-09-17"), endMs: NOW, timezone: TZ };
  const longPage = buildProfitPage({ results: [resultOf({ id: "a", window: long })], window: long, now: NOW, stationOf, dayFacts: [] });
  assert.equal(longPage.rows[0].daily.length, PROFIT_DAILY_MAX_DAYS);
  assert.equal(longPage.rows[0].daily.at(-1).day, "2026-10-26");
  assert.deepEqual(longPage.dayCounts, { fixed: 0, reading: 39, today: 1 }, "没有账本行的过去日子都算还在读取");
});

test("同一个渠道挂过两条绑定（旧的昨天解绑），一天只有一条写了账本：这天不算已固定（按渠道合成一行）", () => {
  const window = win("2026-10-20", "2026-10-26", "7d");
  const unboundAt = dayStart("2026-10-25") + 10 * 3600000; // 10-25 上午解绑，那天整天算
  const results = [resultOf({ id: "a", channels: [1], window, income: 10, cost: 6, profit: 4, effectiveFrom: dayStart("2026-10-25") }),
    resultOf({ id: "b", upstreamStationId: "up2", tokenId: 9, channels: [1], window, income: 5, cost: 3, profit: 2, effectiveFrom: dayStart("2026-10-24"), archivedAtMs: unboundAt })];
  // 2026-10-25 两条都写了账本；2026-10-24 只有旧的 b 在算、也写了；a 那天还没开始，不要求账本
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [fact("b", "2026-10-24", { cost: 6, expected: 5 }), fact("a", "2026-10-25", { cost: 6, expected: 6 }), fact("b", "2026-10-25", { cost: 3, expected: 3 })] });
  assert.equal(page.rows.length, 1, "一个渠道一行");
  const row = page.rows[0];
  assert.deepEqual([row.rowKey, row.ruleIds.sort(), row.bound, row.unboundOn, row.upstream.stationId], ["ch:own:1", ["a", "b"], true, null, "up"], "在绑的排前：行上的上游取 a");
  assert.deepEqual(row.daily.slice(-2).map((day) => day.state), ["fixed", "fixed"], "10-24 只有 b 在算（a 还没开始）算已固定，10-25 两条都齐也算");
  const missing = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [fact("a", "2026-10-25", { cost: 6, expected: 6 })] }).rows[0];
  assert.deepEqual(missing.daily.slice(-2).map((day) => day.state), ["reading", "reading"], "10-25 少了 b 的账本行：还在读取，不算已固定；10-24 b 也没有");
});

test("已解绑的行：bound = false、unboundOn 是解绑那天，解绑那天以后的天不算；notice 没有；数照读、毛利率 = 毛利 ÷ 收入", () => {
  const window = win("2026-10-20", "2026-10-26", "7d");
  const unboundAt = dayStart("2026-10-23") + 15 * 3600000;
  const results = [{ ...resultOf({ id: "x", channels: [7], window, income: 30, cost: 12, profit: 18, effectiveFrom: dayStart("2026-10-20"), archivedAtMs: unboundAt }), displayStatus: { state: "live", hints: [{ code: "CHANNEL_KEY_IDLE_TODAY", text: "x", note: "n", action: null }] } }];
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: ["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"].map((day) => fact("x", day, { revenue: 7.5, cost: 3 })) });
  const [row] = page.rows;
  assert.deepEqual([row.bound, row.unboundOn, row.attention, row.notice, row.counted, row.incomeUsd, row.grossProfitUsd, row.grossMarginRate], [false, "2026-10-23", null, null, true, 30, 18, 0.6]);
  assert.deepEqual(row.daily.map((day) => day.state), ["fixed", "fixed", "fixed", "fixed", "notStarted", "notStarted"], "解绑那天整天算，以后的天不算");
  assert.equal(page.dayCounts.fixed, 4, "解绑那天（含）以前的天各有账本行：已固定；以后的天这条不要求账本行");
});

test("固定成本的上游：实付记 0", () => {
  const window = win("2026-10-25", "2026-10-26", "yesterday"), settledAt = "2026-10-26T00:20:00.000Z";
  const results = [resultOf({ id: "f", upstreamStationId: "up2", tokenId: 20, channels: [9], window, income: 10, cost: 0, profit: 10, settledAt, costBasis: "fixed" })];
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [fact("f", "2026-10-25", { cost: 0, expected: 5, tokens: 100 })] });
  const row = page.rows.find((item) => item.rowKey === "ch:own:9");
  assert.equal(row.actualCostUsd, 0);
  assert.equal(row.daily.at(-1).actualCostUsd, 0, "小格里实付也是 0");
});

test("这天重算的数比原来少了一半多（RESETTLE_SHRUNK）：shrunk 透传给 attention，页面拿它弹确认框（C3，审核 #126/#128 盘点）", () => {
  const window = win("2026-10-25", "2026-10-26", "yesterday"), settledAt = "2026-10-26T00:20:00.000Z";
  const shrunk = { side: "revenue", before: { revenueUsd: 10, costUsd: 6 }, after: { revenueUsd: 4, costUsd: 6 } };
  const results = [resultOf({ id: "s", upstreamStationId: "up2", tokenId: 30, channels: [11], window, settledAt, shrunk })];
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [fact("s", "2026-10-25")] });
  const row = page.rows.find((item) => item.rowKey === "ch:own:11");
  assert.deepEqual(row.attention.code, "RESETTLE_SHRUNK");
  assert.deepEqual(row.attention.shrunk, shrunk);
  assert.equal(row.counted, true, "照算进汇总，只多一句提示（审核 C3 中-2）");
});

// ---- 固定成本跟着每天一起固定（G）----
// 固定成本的上游：每笔 300 元 30 天 = 每天 10 元；汇率 1 美元 = 5 元（每天 $2）
const fixedStation = (extra = {}) => ({ id: "fx", name: "包月上游", type: "fixed", cnyPerUsd: 5, fixedPurchases: [{ amount: 300, days: 30, startDate: "2026-10-01" }], ...extra });
const fixedRule = (id, ownStationId = "own") => ({ rule: { id, upstreamStationId: "fx", ownStationId } });
const range = (from, to) => ({ window: { startMs: dayStart(from), endMs: dayStart(to), timezone: TZ }, labels: dayLabelsOf({ startMs: dayStart(from), endMs: dayStart(to) }, TZ, NOW) });
// 账本那天的成本计法（决定那天按固定还是按用量）；固定成本那天的金额和汇率在 reconciliation_fixed_cost_days（fixedDay）
const fixedFact = (day, extra = {}) => ({ ruleId: "r1", billDate: day, costBasis: "fixed", costRate: 5, ...extra });
const fixedDay = (day, costCny, costRate = 5, stationId = "fx", basis = "fixed") => ({ stationId, billDate: day, basis, costCny, costRate, note: null });

test("固定成本：已固定的日子读表里那天记下的金额和汇率，以后改了购买记录、汇率，已固定的日子不变", () => {
  const { window, labels } = range("2026-10-20", "2026-10-22");
  const args = { results: [fixedRule("r1")], labels, window, now: NOW, tz: TZ, dayFacts: [fixedFact("2026-10-20"), fixedFact("2026-10-21")], fixedDays: [fixedDay("2026-10-20", 12, 6), fixedDay("2026-10-21", 0)] };
  // 购买记录后来改成每天 100 元、汇率改成 1 美元 = 2 元：表里记着的那两天不受影响
  const changed = fixedStation({ cnyPerUsd: 2, fixedPurchases: [{ amount: 3000, days: 30, startDate: "2026-10-01" }] });
  const out = fixedCostOfRange({ ...args, stations: [changed] });
  assert.equal(out.usd, 12 / 6, "10-20 记了 12 元、汇率 6 = $2；10-21 记了 0（那天没有固定成本，补记购买记录也不改）");
  assert.equal(out.cny, 12, "人民币原值直接相加，不经汇率");
  assert.equal(fixedCostOfRange({ ...args, stations: [fixedStation()] }).usd, 12 / 6);
});

test("固定成本：没有绑定的固定上游也读表；表里没有的日子（上线前还没补的、还没固定的）按现在的购买记录摊，今天只摊到现在；按用量的那天不摊", () => {
  const { window, labels } = range("2026-10-23", "2026-10-27");
  // 10-23 表里有；10-24 表里没有（按现在的摊）；10-25 账本是按用量：不摊；10-26 是今天：到 14:30 摊 10 × 14.5/24 元
  const withUsage = fixedCostOfRange({ stations: [fixedStation()], results: [fixedRule("r1")], labels, window, now: NOW, tz: TZ, dayFacts: [fixedFact("2026-10-25", { costBasis: "usage" })], fixedDays: [fixedDay("2026-10-23", 20, 4)] });
  // 10-23：20/4 = 5；10-24：10/5 = 2；10-25 不摊；10-26（今天）：10×14.5/24/5
  assert.ok(Math.abs(withUsage.usd - (5 + 2 + (10 * 14.5 / 24) / 5)) < 1e-9, String(withUsage.usd));
});

test("固定成本：未固化日期忽略更正前其他上游的按量账本", () => {
  const { window, labels } = range("2026-10-23", "2026-10-26");
  const out = fixedCostOfRange({ stations: [fixedStation()], results: [fixedRule("r1")], labels, window, now: NOW, tz: TZ,
    dayFacts: [fixedFact("2026-10-23", { costBasis: "usage", purchaseStationId: "old" }),
      fixedFact("2026-10-24", { costBasis: "usage", billedStationId: "fx" }),
      fixedFact("2026-10-25", { costBasis: "usage" })], fixedDays: [] });
  assert.deepEqual([out.cny, out.usd], [10, 2]);
});

test("固定成本：自营站点关着收费记录碰到的日子不扣（关着的、已经开回来的都算），不碰到的照扣", () => {
  const { window, labels } = range("2026-10-23", "2026-10-26");
  const common = { stations: [fixedStation()], results: [fixedRule("r1")], labels, window, now: NOW, tz: TZ,
    dayFacts: ["2026-10-23", "2026-10-24", "2026-10-25"].map((day) => fixedFact(day)), fixedDays: ["2026-10-23", "2026-10-24", "2026-10-25"].map((day) => fixedDay(day, 10)) };
  assert.equal(fixedCostOfRange({ ...common, offPeriodsOf: () => [] }).usd, 6, "三天各 $2");
  // 10-24 中午关、10-24 夜里开回来（已开回来的段）：10-24 不扣，另两天照扣
  const closed = [{ fromMs: dayStart("2026-10-24") + 12 * 3600000, toMs: dayStart("2026-10-24") + 22 * 3600000 }];
  assert.equal(fixedCostOfRange({ ...common, offPeriodsOf: () => closed }).usd, 4);
  // 10-25 起一直关着（还关着的段）：10-25 以后都不扣，10-23、10-24 照扣
  const open = [{ fromMs: dayStart("2026-10-25") + 3600000, toMs: null }];
  assert.equal(fixedCostOfRange({ ...common, offPeriodsOf: () => open }).usd, 4);
  // 只看这个上游绑定的自营站点：别的自营站点关着不管
  assert.equal(fixedCostOfRange({ ...common, offPeriodsOf: (own) => (own === "other-own" ? open : []) }).usd, 6);
});

test("固定成本：历史未配置系数按 1，已有快照不随当前设置改变", () => {
  const { window, labels } = range("2026-10-20", "2026-10-21");
  const results = [fixedRule("r1"), { rule: { id: "r2", upstreamStationId: "fx2", ownStationId: "own" } }];
  const out = fixedCostOfRange({ stations: [fixedStation(), fixedStation({ id: "fx2", name: "没设汇率", cnyPerUsd: null })], results, labels, window, now: NOW, tz: TZ, dayFacts: [fixedFact("2026-10-20")],
    fixedDays: [fixedDay("2026-10-20", 10), fixedDay("2026-10-20", 10, null, "fx2")] });
  assert.deepEqual([out.usd, out.rateUnset], [12, []]);
  // 表里那天记了汇率：以后把汇率删了，也还能折
  const kept = fixedCostOfRange({ stations: [fixedStation({ id: "fx2", name: "删了汇率", cnyPerUsd: null })], results: [], labels, window, now: NOW, tz: TZ, dayFacts: [], fixedDays: [fixedDay("2026-10-20", 10, 5, "fx2")] });
  assert.deepEqual([kept.usd, kept.rateUnset], [2, []]);
});

test("计算明细：固定这天时设置一直读不到的，带 settingUnreadable；没有的是 false", () => {
  const piece = (consumeLogSetting) => ({ rule: { id: "r1" }, result: { downstream: { amountUsd: 1 }, ...(consumeLogSetting ? { consumeLogSetting } : {}) }, expected: null, entry: { settledAt: "2026-10-09T00:05:00Z", revision: 1 } });
  assert.equal(buildProfitDetail([piece({ state: "unreadable", reason: "too_long" })], { day: "2026-10-08" }).settingUnreadable, true);
  assert.equal(buildProfitDetail([piece(null)], { day: "2026-10-08" }).settingUnreadable, false);
});

test("固定成本：已固定的日子只认表——上游现在改成按用量、归档、不算进利润（不在 stations 里）也照样算；表里标按用量的那天记 0，绑定停了也不回退到现在的购买记录", () => {
  const { window, labels } = range("2026-10-20", "2026-10-23");
  const fixedDays = [fixedDay("2026-10-20", 10), fixedDay("2026-10-21", 0, null, "fx", "usage"), fixedDay("2026-10-22", 10)];
  // 上游现在不是固定成本了（stations 里没有它），也没有绑定：以前固定下来的 10-20、10-22 仍各 $2，10-21 是 0
  const gone = fixedCostOfRange({ stations: [], nameOf: () => "老上游", results: [], labels, window, now: NOW, tz: TZ, dayFacts: [], fixedDays });
  assert.deepEqual([gone.usd, gone.cny, gone.rateUnset], [4, 20, []]);
  // 它又是固定成本的上游、购买记录改成每天 100 元：10-21 表里标按用量，不回退到现在的购买记录；表里没有的 10-23 以后才按现在的算（范围到 10-23 之前）
  const changed = fixedStation({ fixedPurchases: [{ amount: 3000, days: 30, startDate: "2026-10-01" }] });
  assert.equal(fixedCostOfRange({ stations: [changed], results: [], labels, window, now: NOW, tz: TZ, dayFacts: [], fixedDays }).usd, 4);
  // 表里标 excluded 的日子也是 0
  assert.equal(fixedCostOfRange({ stations: [], results: [], labels, window, now: NOW, tz: TZ, dayFacts: [], fixedDays: [fixedDay("2026-10-20", 0, null, "fx", "excluded")] }).usd, 0);
});

test("固定成本：毛利里去掉的「永远不固定的日子」固定成本也不扣——这个上游所有绑定那天都是才不扣，只有一条是不去掉", () => {
  const { window, labels } = range("2026-10-23", "2026-10-26");
  const fixedDays = ["2026-10-23", "2026-10-24", "2026-10-25"].map((day) => fixedDay(day, 10));
  const results = [fixedRule("r1"), fixedRule("r2")];
  const base = { stations: [fixedStation()], results, labels, window, now: NOW, tz: TZ, dayFacts: [], fixedDays };
  const sticky = (rule, day) => new Map([[rule, new Map([[day, "RESETTLE_SHRUNK"]])]]);
  assert.equal(fixedCostOfRange({ ...base, stickyDays: sticky("r1", "2026-10-24") }).usd, 6, "只有一条绑定在冲突期：照扣");
  const both = new Map([["r1", new Map([["2026-10-24", "RESETTLE_SHRUNK"]])], ["r2", new Map([["2026-10-24", "OWN_CONSUME_LOG_GAP"]])]]);
  assert.equal(fixedCostOfRange({ ...base, stickyDays: both }).usd, 4, "所有绑定那天都是：不扣");
});

test("固定成本：永远不固定的日子只看那天已经开始算的绑定——B 到 10-25 才开始算，10-24 只有 A 在算且是冲突期，固定成本不扣", () => {
  const { window, labels } = range("2026-10-23", "2026-10-26");
  const fixedDays = ["2026-10-23", "2026-10-24", "2026-10-25"].map((day) => fixedDay(day, 10));
  const started = (id, day) => ({ rule: { id, upstreamStationId: "fx", ownStationId: "own", timezone: TZ, billingPolicy: "immediate", billingEffectiveFrom: dayStart(day), createdAt: new Date(dayStart(day)).toISOString() } });
  const results = [started("r1", "2026-10-01"), started("r2", "2026-10-25")];
  const stickyDays = new Map([["r1", new Map([["2026-10-24", "RESETTLE_SHRUNK"]])]]);
  assert.equal(fixedCostOfRange({ stations: [fixedStation()], results, labels, window, now: NOW, tz: TZ, dayFacts: [], fixedDays, stickyDays }).usd, 4, "10-24 只有 A 在算：不扣，另两天 $2 + $2");
});

test("每天的上游成本 dailyCost：已固定的日子取账本里那天的数，今天取当天现读；只加算进利润的行", () => {
  const window = win("2026-10-24", "2026-10-27", "custom"), settledAt = "2026-10-26T00:20:00.000Z";
  // 三天里 10-24、10-25 已固定（各 4、6），今天 10-26 还没固定；整段实付 14 = 4 + 6 + 今天 4
  const results = [resultOf({ id: "a", window, income: 30, cost: 14, profit: 16, settledAt })];
  const liveResults = new Map([["a", resultOf({ id: "a", window: todayWindow, income: 10, cost: 4, profit: 6 })]]);
  const page = buildProfitPage({ results, liveResults, window, now: NOW, stationOf, dayFacts: [fact("a", "2026-10-24", { cost: 4 }), fact("a", "2026-10-25", { cost: 6 })] });
  assert.deepEqual(page.dailyCost.map((d) => [d.day, d.actualCostUsd, d.actualCostCny]), [["2026-10-24", 4, 4], ["2026-10-25", 6, 6], ["2026-10-26", 4, 4]]);
});

// ---- 多天范围按天算：底（今天的现读）需处理、或中间某天被挡时，这一行不整行丢掉 ----
const weekWindow = () => win("2026-10-20", "2026-10-27", "7d");
const sumOf = (list) => list.reduce((total, value) => total + value, 0);

test("多天：一行每天的收入、成本、毛利加起来等于这一行（已固定的天取账本，今天取当天现读）；各行加起来等于整页四个数", () => {
  const window = weekWindow();
  const results = [resultOf({ id: "a", window, income: 30, cost: 18, profit: 12 }), resultOf({ id: "c", upstreamStationId: "up2", tokenId: 9, tokenName: "k2", channels: [3], window, income: 12, cost: 6, profit: 6 })];
  const facts = [fact("a", "2026-10-24", { cost: 6 }), fact("a", "2026-10-25", { cost: 6 }), fact("c", "2026-10-25", { cost: 3 })]; // 账本每天收入 10
  const liveResults = new Map([["a", resultOf({ id: "a", window: todayWindow, income: 10, cost: 6, profit: 4 })], ["c", resultOf({ id: "c", window: todayWindow, income: 2, cost: 3, profit: -1 })]]);
  const page = buildProfitPage({ results, liveResults, window, now: NOW, stationOf, dayFacts: facts });
  const a = page.rows.find((row) => row.rowKey === "ch:own:1"), c = page.rows.find((row) => row.rowKey === "ch:own:3");
  const counted = (row, field) => sumOf(row.daily.filter((day) => day[field] != null).map((day) => day[field]));
  assert.deepEqual([counted(a, "incomeUsd"), counted(a, "actualCostUsd"), counted(a, "grossUsd")], [a.incomeUsd, a.actualCostUsd, a.grossProfitUsd], "一行：每天加起来 = 这一行的合计");
  assert.deepEqual([a.incomeUsd, a.actualCostUsd, a.grossProfitUsd], [30, 18, 12]);
  assert.deepEqual([a.daily.at(-1).state, a.daily.at(-1).incomeUsd, a.daily.at(-1).actualCostUsd, a.daily.at(-1).grossUsd], ["today", 10, 6, 4], "今天取现读收入 10");
  assert.deepEqual([page.pageTotals.incomeUsd, page.pageTotals.actualCostUsd, page.pageTotals.grossProfitUsd], [sumOf(page.rows.map((row) => row.incomeUsd)), sumOf(page.rows.map((row) => row.actualCostUsd)), sumOf(page.rows.map((row) => row.grossProfitUsd))], "各行加起来 = 整页的数");
  // 柱状图每天 = 那天算进来的各行之和
  const dayGross = (day) => sumOf(page.rows.map((row) => row.daily.find((cell) => cell.day === day)?.grossUsd ?? 0));
  assert.deepEqual([dayGross("2026-10-24"), dayGross("2026-10-25")], [4, 11], "10-24 只有 a（10−6）；10-25 a 是 4、c 是 10−3");
  assert.equal(c.daily.find((cell) => cell.day === "2026-10-25").grossUsd, 7);
});

test("多天：底（今天）需处理时，这一行不整行丢掉——已固定几天的和照算进来、今天写需处理、感叹号（attention）留着；各天和合计对得上", () => {
  const window = weekWindow();
  // server 的 dailyProfitResults 给的：底需处理（displayStatus 是需处理），但账本两天的和（收入 20、成本 12）和 countedDays 照给
  const blocked = { ...resultOf({ id: "a", window, income: 20, cost: 12, profit: 8, attention: true }), countedDays: 2 };
  const ok = resultOf({ id: "c", upstreamStationId: "up2", tokenId: 9, tokenName: "k2", channels: [3], window, income: 12, cost: 6, profit: 6 });
  const liveResults = new Map([["c", resultOf({ id: "c", window: todayWindow, income: 12, cost: 6, profit: 6 })]]);
  const page = buildProfitPage({ results: [blocked, ok], liveResults, window, now: NOW, stationOf, dayFacts: [fact("a", "2026-10-24", { cost: 6 }), fact("a", "2026-10-25", { cost: 6 })] });
  const a = page.rows.find((row) => row.rowKey === "ch:own:1");
  assert.deepEqual([a.counted, a.incomeUsd, a.actualCostUsd, a.grossProfitUsd], [true, 20, 12, 8], "算进来的天（账本两天）照算");
  assert.equal(a.attention.code, "OWN_BILLING_UNAVAILABLE", "需处理留着：名字后面亮感叹号");
  const today = a.daily.at(-1);
  assert.deepEqual([today.state, today.incomeUsd, today.actualCostUsd, today.grossUsd], ["attention", null, null, null], "今天需处理：写「—」，不当 0、不算进今天");
  assert.deepEqual(a.daily.filter((cell) => cell.state === "fixed").map((cell) => cell.grossUsd), [4, 4]);
  assert.equal(page.pageTotals.incomeUsd, 32, "整页 = a 的 20 + c 的 12");
  assert.deepEqual([page.counts.countedChannels, page.counts.attentionChannels], [2, 1]);
  assert.equal(a.excludedDays, 1, "没算进来的是今天这一天（过去的天都算进来了）");
});

test("多天：中间某天被挡（状态表里要人处理的码）：这天不进合计、这天小格写需处理，行上补一件需处理（标题和按钮从码来），其余天照算", () => {
  const window = weekWindow();
  const results = [resultOf({ id: "a", window, income: 20, cost: 12, profit: 8 })];
  const stickyDays = new Map([["a", new Map([["2026-10-23", "CHANNEL_KEY_NO_USAGE"]])]]);
  const page = buildProfitPage({ results, window, now: NOW, stationOf, stickyDays, dayFacts: [fact("a", "2026-10-24", { cost: 6 }), fact("a", "2026-10-25", { cost: 6 })] });
  const a = page.rows[0];
  const blockedCell = a.daily.find((cell) => cell.day === "2026-10-23");
  assert.deepEqual([blockedCell.state, blockedCell.incomeUsd, blockedCell.actualCostUsd, blockedCell.grossUsd], ["attention", null, null, null]);
  assert.deepEqual([a.counted, a.incomeUsd, a.excludedDays], [true, 20, 1]);
  assert.equal(a.attention.code, "CHANNEL_KEY_NO_USAGE");
  assert.equal(a.attention.action.kind, "go_swap_key");
  assert.equal(a.attention.fromDay, "2026-10-23");
  assert.match(a.attention.title, /渠道 1.*2026|10月23日|没用量/);
  assert.deepEqual(a.daily.filter((cell) => cell.state === "fixed").map((cell) => cell.day), ["2026-10-24", "2026-10-25"]);
  assert.deepEqual([page.dayCounts.excluded, page.dayCounts.reading], [1, 3], "被挡的天不当成「还在读取」（那三天夹具里没账本才是读取中）");
});

test("只有今天、今天又需处理（没有已固定的天可算）：这一行不算进来，收入不进合计，成本、毛利写「—」", () => {
  const window = win("2026-10-26", "2026-10-27", "today");
  const page = buildProfitPage({ results: [resultOf({ id: "a", window, income: 7, cost: 0, profit: 0, attention: true })], window, now: NOW, stationOf, dayFacts: [] });
  const a = page.rows[0];
  assert.deepEqual([a.counted, a.incomeUsd, a.actualCostUsd, a.grossProfitUsd, a.uncountedIncomeUsd], [false, null, null, null, 7]);
  assert.deepEqual([page.pageTotals.incomeUsd, page.counts.countedChannels], [null, 0]);
  assert.equal(a.daily.at(-1).grossUsd, null);
});

// ---- 每把 Key 分开算（用户 10-30 定）----

test("换上游当天按每段的历史采购价和售价折算 Key 明细，合计与日账一致", () => {
  const day = "2026-10-25", window = win(day, "2026-10-26", "yesterday");
  const parts = [
    ["up", 1, 1, 2, 7, 3],
    ["up2", 2, 3, 1, 0.8, 4],
  ].map(([id, tokenId, cost, income, costRate, revenueRate]) => {
    const result = resultOf({ id, upstreamStationId: id, tokenId, cost, income, window });
    result.rule.rotationStartMs = window.startMs + (tokenId - 1) * 43200000;
    result.downstream.adminUsageAmountUsd = 1;
    return { rule: result.rule, result, entry: { costRate, revenueRate }, expected: { usd: 1, byChannel: [{ channelId: 1, usd: 1 }] },
      keys: [{ tokenId, costUsd: cost, rawUsd: cost * 2 }] };
  });
  for (const pieces of [parts, [...parts].reverse()]) {
    const detail = buildProfitDetail(pieces, { day, stationOf });
    const total = field => detail.keys.reduce((n, key) => n + key[field], 0);
    assert.equal(total("incomeCny"), detail.income.cny);
    assert.equal(total("costCny"), detail.actual.cny);
    assert.equal(total("rawCny"), 18.8);
    assert.equal(detail.income.cny, 10);
    assert.equal(detail.actual.cny, 9.4);
    assert.equal(detail.income.adminUsage.cny, 7);
    assert.equal(detail.expected.cny, 7.8);
    assert.equal(detail.expected.byChannel.reduce((n, item) => n + item.cny, 0), 7.8);
    assert.equal(Number(detail.gap.cny.toFixed(2)), 1.6);
    assert.equal(detail.income.byChannel.reduce((n, item) => n + item.cny, 0), 10);
  }
});

test("两家上游的同号 Key 分别列成本，不会把全部收入归给第一家", () => {
  const day = "2026-10-26", window = { preset: "today", startMs: dayStart(day), endMs: NOW, timezone: TZ };
  const first = resultOf({ id: "a", window, tokenName: "甲", cost: 6 });
  const second = resultOf({ id: "b", window, tokenName: "乙", upstreamStationId: "up2", cost: 3, archivedAtMs: NOW });
  const pieces = [first, second].map((result) => ({ rule: result.rule, result,
    keys: [{ tokenId: 7, costUsd: result.upstream.amountUsd, rawUsd: result.upstream.amountUsd, ratio: 1 }] }));
  const page = buildProfitPage({ results: [first, second], window, now: NOW, stationOf,
    keyData: { fixed: new Map(), live: new Map(pieces.map(({ rule, keys }) => [rule.id, keys])) } });
  const detail = buildProfitDetail(pieces, { day, stationOf });
  for (const keys of [page.rows[0].keys, detail.keys]) {
    assert.deepEqual(keys.map((key) => [key.upstream.stationId, key.name, key.costUsd, key.costMain, key.incomeUsd]),
      [["up", "甲", 6, 6, null], ["up2", "乙", 3, 3, null]]);
  }
  assert.deepEqual(page.rows[0].keys.map((key) => key.state), ["active", "swapped"]);
  assert.deepEqual(detail.split, { basis: "pending", shares: [] });
});

test("行上的「最近 1 小时有收入」：server 给了记录才有，按绑定合并取最近；没给（看别的范围）是 null", () => {
  const window = win("2026-10-27", "2026-10-28", "today");
  const results = [resultOf({ id: "a", window }), resultOf({ id: "b", tokenId: 8, channels: [2], window })];
  const recent = { a: NOW - 10 * 60000, b: NOW - 2 * 3600000 };
  const page = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [], lastSaleOf: (ids) => ids.map((id) => recent[id]).sort().at(-1) ?? null });
  const byId = Object.fromEntries(page.rows.map((row) => [row.ruleIds[0], row]));
  assert.deepEqual([byId.a.activeNow, byId.a.lastSaleAt, byId.b.activeNow], [true, recent.a, false]);
  const none = buildProfitPage({ results, window, now: NOW, stationOf, dayFacts: [] });
  assert.deepEqual(none.rows.map((row) => [row.activeNow, row.lastSaleAt]), [[null, null], [null, null]]);
});


test("每日利润 keys：这个功能以前固定的日子（没有 Key 行）里固定成本的上游，Key 行的成本也记 0，和渠道行同一个口径", () => {
  const window = win("2026-10-25", "2026-10-26", "yesterday");
  const result = resultOf({ id: "f", upstreamStationId: "up2", tokenId: 20, channels: [9], window, income: 10, cost: 0, profit: 10, settledAt: "2026-10-26T00:20:00.000Z", costBasis: "fixed" });
  const dayFacts = [{ ...fact("f", "2026-10-25", { cost: 14 }), costBasis: "fixed", revenueUsd: 10 }];
  const [row] = buildProfitPage({ results: [result], window, now: NOW, stationOf, dayFacts, keyData: { fixed: new Map(), live: new Map(), dayKeys: {} } }).rows;
  assert.deepEqual([row.actualCostUsd, row.keys.map((key) => [key.tokenId, key.costUsd, key.incomeUsd])], [0, [[20, 0, 10]]]);
});


test("今天上游成本读不到的提示：只在范围里有今天、这一行今天没算进来、状态里有读取类提示时才有；已经是需处理的、已经有别的提示的先到先占；过去的天没有", () => {
  const today = { preset: "today", startMs: dayStart("2026-10-26"), endMs: NOW, timezone: TZ };
  const mk = (displayStatus, window = today) => ({ ...resultOf({ id: "a", channels: [1], window, income: 10, cost: 0, profit: 0 }), calculation: { profitUsd: null }, displayStatus });
  const reading = { state: "live", hints: [{ code: "UPSTREAM_DATA_UNAVAILABLE", text: "上游暂时读不到，系统会自动再读", diagnostic: "/api/log/self/stat · 错误：timeout", action: null }] };
  const run = (result, window = today) => buildProfitPage({ results: [result], window, now: NOW, stationOf, dayFacts: [] }).rows[0];
  const row = run(mk(reading));
  assert.deepEqual([row.counted, row.notice.code, row.notice.text, row.notice.diagnostic, row.attention], [false, "UPSTREAM_COST_UNREAD_TODAY", "上游成本这会儿读不到", "/api/log/self/stat · 错误：timeout", null]);
  // 需处理优先：不叠加
  const action = run(mk({ state: "action", title: "t", detail: "d", action: null, code: "KEY_INVALID_OR_DENIED", moreCount: 0, hints: reading.hints }));
  assert.deepEqual([action.attention.code, action.notice], ["KEY_INVALID_OR_DENIED", null]);
  // 今天提醒换 Key 先到先占
  const idle = run(mk({ state: "live", hints: [{ code: "CHANNEL_KEY_IDLE_TODAY", text: "x", note: "n", action: null }, ...reading.hints] }));
  assert.equal(idle.notice.code, "CHANNEL_KEY_IDLE_TODAY");
  // 别的读取类（自营站点收入读不到）不算
  assert.equal(run(mk({ state: "live", hints: [{ code: "OWN_BILLING_UNAVAILABLE", text: "x" }] })).notice, null);
  // 过去的天没有
  const past = win("2026-10-25", "2026-10-26", "yesterday");
  assert.equal(run(mk(reading, past), past).notice, null);
});

test("还在读取：只读缓存路径标了 todayReading 的结果 → 这一行 reading，没算进来、没有「读不到」提示、也不是需处理（即使状态里有读取类提示）；没标的不受影响", () => {
  const today = { preset: "today", startMs: dayStart("2026-10-26"), endMs: NOW, timezone: TZ };
  const mk = (extra = {}) => ({ ...resultOf({ id: "a", channels: [1], window: today, income: 10, cost: 0, profit: 0 }), calculation: { profitUsd: null }, ...extra,
    displayStatus: { state: "live", hints: [{ code: "UPSTREAM_DATA_UNAVAILABLE", text: "x", diagnostic: "d", action: null }] } });
  const run = (result) => buildProfitPage({ results: [result], window: today, now: NOW, stationOf, dayFacts: [] }).rows[0];
  const reading = run(mk({ todayReading: true }));
  assert.deepEqual([reading.reading, reading.counted, reading.notice, reading.attention], [true, false, null, null]);
  const failed = run(mk());
  assert.deepEqual([failed.reading, failed.counted, failed.notice.code], [false, false, "UPSTREAM_COST_UNREAD_TODAY"], "真读过、读失败：是读不到，不是还在读取");
});

test("主站额度不变：默认系数 1 和采购系数 0.5 各自只换算一次，渠道、每天、Key、明细一致", () => {
  const window = { preset: "today", startMs: dayStart("2026-10-26"), endMs: NOW, timezone: TZ };
  for (const coefficient of [null, 0.5, 2.6]) {
    const result = resultOf({ id: "a", window, income: 100, cost: 60, profit: 40, ratio: 0.8 });
    result.rates = { income: { cnyPerUsd: 1 }, cost: { cnyPerUsd: coefficient ?? 1 }, costBasis: "usage" };
    const keys = [{ tokenId: 7, costUsd: 60, ratio: 0.8, rawUsd: 75 }];
    const page = buildProfitPage({ results: [result], window, now: NOW, stationOf, keyData: { live: new Map([["a", keys]]), fixed: new Map(), dayKeys: {} } });
    const row = page.rows[0], expected = 60 * (coefficient ?? 1);
    assert.equal(row.incomeUsd, 100);
    assert.equal(row.actualCostUsd, 60, "上游实扣凭据保持原值");
    assert.equal(row.actualCostMain, expected);
    assert.equal(row.daily[0].actualCostMain, expected);
    assert.equal(page.dailyCost[0].actualCostMain, expected);
    assert.equal(row.keys[0].costMain, expected);
    const detail = buildProfitDetail([{ rule: result.rule, result, keys }], { day: "2026-10-26", stationOf });
    assert.equal(detail.actual.main, expected);
    assert.equal(detail.keys[0].costMain, expected);
  }
});

test("历史与今天混合：逐天使用历史系数和当前系数，同一 Key 合并后不套用最后一天系数", () => {
  const window = { preset: "7d", startMs: dayStart("2026-10-25"), endMs: NOW, timezone: TZ };
  const result = resultOf({ id: "a", window, income: 200, cost: 120, profit: 80 });
  result.rates = { income: { cnyPerUsd: 1 }, cost: { cnyPerUsd: 2 }, costBasis: "usage" };
  const keys = [{ tokenId: 7, costUsd: 60, ratio: 1, rawUsd: 60 }];
  for (const pastRate of [0.5, null]) {
    const dayFacts = [{ ...fact("a", "2026-10-25", { cost: 60 }), revenueUsd: 100, revenueRate: 1, costRate: pastRate }];
    const live = { ...resultOf({ id: "a", window: todayWindow, income: 100, cost: 60, profit: 40 }), rates: result.rates };
    const page = buildProfitPage({ results: [result], liveResults: new Map([["a", live]]), window, now: NOW, stationOf, dayFacts,
      keyData: { fixed: new Map([["a|2026-10-25", keys]]), live: new Map([["a", keys]]), dayKeys: {} } });
    const row = page.rows[0], expected = 60 * (pastRate ?? 1) + 120;
    assert.equal(row.actualCostMain, expected);
    assert.equal(row.keys[0].costMain, expected);
    assert.equal(page.dailyCost.reduce((total, day) => total + day.actualCostMain, 0), expected);
    assert.deepEqual(row.daily.map((day) => day.actualCostMain), [60 * (pastRate ?? 1), 120]);
  }
});

test("换上游后历史一天没读齐：未计入的历史成本不能从今天再减一次", () => {
  const start = dayStart("2026-10-25"), window = { preset: "7d", startMs: start, endMs: NOW, timezone: TZ };
  const current = resultOf({ id: "new", window, income: 100, cost: 5, profit: 95, effectiveFrom: start });
  const old = resultOf({ id: "old", upstreamStationId: "up2", tokenId: 9, window, income: 0, cost: 0, profit: null, effectiveFrom: start, archivedAtMs: start + 3600000 });
  old.displayStatus = { state: "reading" };
  const liveKeys = [{ tokenId: 7, costUsd: 5, rawUsd: 5, ratio: 1 }];
  const live = resultOf({ id: "new", window: todayWindow, income: 100, cost: 5, profit: 95, effectiveFrom: start });
  const page = buildProfitPage({ results: [current, old], liveResults: new Map([["new", live]]), window, now: NOW, stationOf,
    dayFacts: [fact("new", "2026-10-25", { cost: 10 })],
    keyData: { fixed: new Map(), live: new Map([["new", liveKeys]]), dayKeys: {} } });
  const row = page.rows[0];
  assert.equal(row.daily[0].state, "reading");
  assert.equal(row.actualCostMain, 5);
  assert.equal(row.incomeUsd - row.actualCostMain, 95);
  assert.equal(row.daily[1].actualCostMain, 5);
  assert.equal(row.keys.reduce((total, key) => total + key.costMain, 0), 5);
  assert.equal(page.dailyCost.at(-1).actualCostMain, 5);
});

test("统一收入日序列保留完整范围，不受页面只画 31 个小格影响", () => {
  const window = win("2026-09-01", "2026-10-26", "custom"), labels = dayLabelsOf(window, TZ, NOW);
  const results = [resultOf({ id: "a", window, income: labels.length, cost: 0, profit: labels.length, settledAt: "2026-10-26T00:20:00.000Z" })];
  const facts = labels.map((day) => ({ ...fact("a", day, { cost: 0 }), revenueUsd: 1, revenueRate: 1, costRate: 1 }));
  const page = buildProfitPage({ results, dayFacts: facts, window, now: NOW, tz: TZ, stationOf });
  assert.equal(page.rows[0].daily.length, 31);
  assert.equal(page.dailyIncome.length, labels.length);
  assert.equal(page.dailyIncome.reduce((sum, day) => sum + day.incomeCny, 0), page.rows[0].incomeCny);
});

test("账单完整性按所选范围全部日期判定，忽略尚未开始的行，不把需处理的缺账当完整", () => {
  const window = win("2026-10-25", "2026-10-26", "yesterday");
  const page = buildProfitPage({ window, now: NOW, stationOf,
    results: [resultOf({ id: "ok", channels: [1], window }),
      resultOf({ id: "blocked", channels: [2], tokenId: 8, window, attention: true }),
      resultOf({ id: "new", channels: [3], tokenId: 9, window, effectiveFrom: dayStart("2026-10-26") })],
    dayFacts: [fact("ok", "2026-10-25")], stickyDays: new Map([["blocked", new Map([["2026-10-25", "KEY_INVALID_OR_DENIED"]])]]) });
  assert.deepEqual(Object.fromEntries(page.rows.map((row) => [row.ruleIds[0], row.billingComplete])), { ok: true, blocked: false, new: true });
  assert.equal(page.dayCounts.reading, 0, "日期汇总没有读取中，也可能仍有需处理的缺账");

  const long = win("2026-09-17", "2026-10-26", "custom");
  const days = dayLabelsOf(long, TZ, NOW);
  const longPage = buildProfitPage({ window: long, now: NOW, stationOf,
    results: [resultOf({ id: "a", window: long })], dayFacts: days.slice(1).map((day) => fact("a", day)) });
  assert.ok(longPage.rows[0].daily.every((day) => day.state === "fixed"), "最后 31 格都已固定");
  assert.equal(longPage.rows[0].billingComplete, false, "范围最早一天缺账仍不完整");
});

test("17 · 未知收入保持未知，缺一份结果时不能把已知收入当整行；确认的零保留", () => {
  const result = resultOf({ id: "a", window: win("2026-10-25", "2026-10-26"), income: 0, cost: 0, profit: 0 });
  const known = { rule: result.rule, result };
  assert.deepEqual([buildProfitDetail([known]).income.usd, buildProfitDetail([known]).income.cny], [0, 0]);
  for (const pieces of [[{ ...known, result: { ...result, downstream: { amountUsd: null } } }], [known, { rule: result.rule, result: null }]]) {
    const detail = buildProfitDetail(pieces);
    assert.deepEqual([detail.income.usd, detail.income.cny, detail.grossProfitUsd], [null, null, null]);
  }
});

test("18 · 老日账的跨段模型原价只从已保存明细还原，证据不足时留空", () => {
  const result = resultOf({ id: "a", window: win("2026-10-25", "2026-10-26") });
  const segments = [{ ratio: 1, usd: 3 }, { ratio: 2, usd: 4 }];
  const byModel = [{ model: "m", quotaType: 0, usd: 7, beforeRatioUsd: 3 }];
  const read = (models, version) => buildProfitDetail([{ rule: result.rule, result, entry: {}, expected: {
    usd: 7, segments, byModel: models, modelBaseCostVersion: version,
  } }]).expected.byModel;
  assert.equal(read(byModel)[0].beforeRatioUsd, 5);
  assert.deepEqual(read([...byModel, { ...byModel[0], model: "n" }]).map((row) => row.beforeRatioUsd), [null, null]);
  assert.equal(read([{ ...byModel[0], beforeRatioUsd: 5 }], 2)[0].beforeRatioUsd, 5);
});
