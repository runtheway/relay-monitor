// 财务审计中的跨日、共享 Key、范围、缺数及倍率回归。
import assert from "node:assert/strict";
import test from "node:test";

import { buildProfitDetail, buildProfitPage, dayLabelsOf } from "../lib/profit-page.js";
import { assertChannelKeyScope } from "../lib/channel-key-binding.js";
import { expectedCostForDay } from "../lib/expected-cost-day.js";
import { pricingTableOf } from "../lib/expected-cost.js";
import { RECONCILIATION_CALCULATION_VERSION } from "../lib/reconciliation-contract.js";
import { stitchChannelRevenue } from "../lib/reconciliation-stitch.js";
import { calculationFromAmounts } from "../lib/reconciliation-accounting.js";
import { readProcurement, purchaseQuote } from "../lib/procurement.js";
import { nextRateCheck, readBinancePrice, readExchangeTable, readSpotRate } from "../server/exchange-rates.js";
import { computeProfit } from "../server/own-helpers.js";
import { financialSummaryFixture } from "../server/test-support/financial-summary-fixture.js";

const day = "2026-11-28";
const startMs = Date.parse(day + "T00:00:00Z");
const hourMs = 3600000;
const dayMs = 24 * hourMs;
const window = { preset: "custom", startMs, endMs: startMs + 2 * dayMs, timezone: "UTC" };
const now = window.endMs + dayMs;
const rule = {
  id: "rule-1", ownStationId: "own", upstreamStationId: "up", tokenId: 7, channels: [{ channelId: 1 }],
  timezone: "UTC", billingPolicy: "immediate", costCoverage: "complete", billingEffectiveFrom: startMs,
};

test("混合额度口径直接合计美元，交换片段顺序不影响收入和利润", () => {
  const dayOf = (quotaPerUnit, quotaUnits) => ({ quotaPerUnit, channels: [{
    channelId: 1, billingState: "complete", amountUsd: quotaUnits / quotaPerUnit, quotaUnits,
  }] });
  for (let i = 0; i < 200; i++) {
    const first = dayOf(500000 + i, 1000000);
    const second = dayOf(1000000 + i, 1000000);
    for (const pieces of [[first, second], [second, first]]) {
      const bill = stitchChannelRevenue(pieces, [1]);
      assert.equal(bill.amountUsd, 1000000 / (500000 + i) + 1000000 / (1000000 + i));
      assert.equal(calculationFromAmounts(3.5, bill.amountUsd).profitUsd, i === 0 ? -0.5 : bill.amountUsd - 3.5);
    }
  }
});

test("美元站与人民币站统一按实扣算成本，缺少当天以前的汇率时等待", () => {
  const rates = [{ day: "2026-11-30", rate: 7.1 }, { day: "2026-11-27", rate: 7.2 }];
  const quote = (input, date = day) => purchaseQuote(readProcurement(input, date), date, rates);
  const usd = { currency: "USD", mode: "daily", ratio: 1 };
  assert.equal(quote(usd).rateDay, "2026-11-27");
  assert.equal(Number((quote(usd).cnyPerUnit * 0.33).toFixed(3)), 2.376);
  assert.equal(quote(usd, "2026-11-26").cnyPerUnit, null);
  assert.equal(quote({ ...usd, ratio: 0.8 }, "2026-11-30").cnyPerUnit, 5.68);
  assert.equal(quote({ ...usd, currency: "CNY", ratio: 0.8 }).cnyPerUnit, 0.8);
  assert.equal(quote({ ...usd, mode: "fixed", fixedRate: 7 }).cnyPerUnit, 7);
  assert.throws(() => quote({ ...usd, ratio: null }), { code: "INVALID_PROCUREMENT" });
  for (const ratio of [1e-9, 200000]) {
    assert.throws(() => readProcurement({ ...usd, ratio }, day, rates), { code: "INVALID_PROCUREMENT" });
    assert.equal(purchaseQuote({ ...usd, ratio }, day, rates).cnyPerUnit, null);
  }
  const purchases = readProcurement({ ...usd, mode: "weighted", recharges: [
    { day: "2026-11-27", currency: "CNY", paid: 888, credited: 888 },
    { day: "2026-11-27", credited: 100, paid: 100, actualCny: 690, feeCny: 10 },
    { day: "2026-11-28", credited: 200, paid: 185, actualCny: 1280, feeCny: 0 },
  ] }, day);
  assert.equal(purchaseQuote(purchases, "2026-11-26", rates).cnyPerUnit, null);
  assert.equal(purchaseQuote(purchases, "2026-11-27", rates).cnyPerUnit, 7);
  assert.equal(purchaseQuote(purchases, day, rates).cnyPerUnit, 6.6);
});

test("币安每枚 USDT 的人民币报价直接按元读取，拒绝币种不符、空报价和失败响应", () => {
  const data = { asset: "USDT", assetScale: 2, fiat: "CNY", fiatSymbol: "￥", fiatScale: 2, price: 6.65, priceScale: 2 };
  assert.equal(readBinancePrice({ success: true, data }), 6.65);
  assert.throws(() => readBinancePrice({ success: false, data }));
  for (const patch of [{ asset: "USD" }, { fiat: "USD" }, { price: 0 }, { price: null }])
    assert.throws(() => readBinancePrice({ success: true, data: { ...data, ...patch } }));
});

test("中行挂牌价取每百美元的现汇卖出价并保留公布时间", () => {
  const table = `<table id="priceTable">
    <tr><th>货币名称</th><th>现汇买入价</th><th>现钞买入价</th><th>现汇卖出价</th><th>现钞卖出价</th><th>中行折算价</th><th>发布日期</th><th>发布时间</th></tr>
    <tr><td>美元</td><td>668.07</td><td>668.07</td><td>670.88</td><td>670.88</td><td>670.66</td><td class="pjrq">2026/12/15 09:50:01</td><td>09:50:01</td></tr>
  </table>`;
  assert.deepEqual(readSpotRate(table), { rate: 6.7088, publishedAt: "2026/12/15 09:50:01" });
  assert.throws(() => readSpotRate(table.replace("现汇卖出价", "其他报价")));
  assert.throws(() => readSpotRate(table.replace("670.88", "")));
});

test("按表头读取外汇局百美元报价，更新使用北京时间，失败后 15 分钟重试", () => {
  const table = '<table class="list"><tr><th>日期</th><th>欧元</th><th>美元</th></tr><tr><td>2026-12-14</td><td>793.42</td><td>670.57</td></tr></table>';
  assert.deepEqual(readExchangeTable(table, "2026-12-14"), [["2026-12-14", 6.7057]]);
  assert.throws(() => readExchangeTable(table.replace("美元", "英镑"), day));
  const release = Date.parse("2026-12-14T01:20:00Z");
  assert.equal(nextRateCheck(release - 1000, "2026-12-11", false), release);
  assert.equal(nextRateCheck(release, "2026-12-14", false), release + dayMs);
  assert.equal(nextRateCheck(release, "2026-12-11", false), release + 900000);
  assert.equal(nextRateCheck(release, "2026-12-14", true), release + 900000);
});

test("01 正对照 · 经营统计原样采用利润页的人民币汇总", async () => {
  const summary = financialSummaryFixture({ incomeCny: 40, upstreamCostCny: 14, fixedCostCny: 2 });
  const rt = { reconciliation: { profitPage: async () => ({ financialSummary: summary }) } };
  assert.deepEqual(await computeProfit(rt, { id: "own" }, { startMs, now }), summary);
});

test("01 回归 · 从包月改为按量后，跨两日汇总仅计第二天的变动成本", () => {
  // 服务端多日结果已合并收入、实扣，rates 沿用最后一个已结账日的配置。
  // 包月日的 12 是上游真实用量，仅用于留证；采购摊销在净利项另扣。
  const result = {
    rule, window, requestedWindow: window, settledAt: new Date(now).toISOString(),
    calculationVersion: RECONCILIATION_CALCULATION_VERSION,
    rates: { income: { cnyPerUsd: 1 }, cost: { cnyPerUsd: 2 }, costBasis: "usage" },
    billingTimezone: { state: "verified" }, health: { code: "READY", issues: [] },
    displayStatus: { state: "settled" }, calculation: { profitUsd: 33 },
    downstream: { state: "complete", amountUsd: 40, knownAmountUsd: 40, window },
    upstream: { state: "complete", amountUsd: 7, countedAmountUsd: 7, ownershipState: "unique", window },
  };
  const fact = { ruleId: rule.id, revenueUsd: 20, revenueRate: 1, costRate: 2 };
  const page = buildProfitPage({ results: [result], window, now, dayFacts: [
    { ...fact, billDate: day, costBasis: "fixed", costUsd: 12 },
    { ...fact, billDate: "2026-11-29", costBasis: "usage", costUsd: 7 },
  ] });
  const [row] = page.rows;
  assert.equal(row.counted, true);
  assert.deepEqual({ daily: row.daily.map((entry) => entry.actualCostCny), total: row.actualCostCny },
    { daily: [0, 14], total: 14 });
});

const key = { stationId: "up", tokenId: 7 };
const channel = (channelId, refs) => ({ channelId, slots: refs.map((ref, index) =>
  ({ index, state: "identified", matches: [ref] })) });
const single = channel(1, [key]);

test("03 正对照 · 两个单 Key 渠道均被纳入同一组", () => {
  const identified = { ok: true, stale: false, channels: [single, channel(2, [key])] };
  assert.doesNotThrow(() => assertChannelKeyScope(identified, key, [1, 2]));
});

test("03 回归 · 多 Key 渠道共用同一把 Key 时不得单独确认单 Key 渠道", () => {
  const identified = { ok: true, stale: false, channels: [single, channel(2, [key, { stationId: "up", tokenId: 8 }])] };
  assert.throws(() => assertChannelKeyScope(identified, key, [1]),
    (err) => ["COST_COVERAGE_UNKNOWN", "KEY_SHARED_WITH_MULTI_KEY"].includes(err?.code));
});

test("16 回归 · 跨 401 个业务日时保留范围的最后一天", () => {
  const endMs = startMs + 401 * dayMs;
  const dates = dayLabelsOf({ startMs, endMs }, "UTC", endMs);
  assert.deepEqual([dates.length, dates[0], dates.at(-1)], [401, day, new Date(endMs - 1).toISOString().slice(0, 10)]);
});

for (const [label, amount] of [["正对照 · 已确认收入为零", 0], ["回归 · 未读到的收入保留未知", null]]) {
  test("17 " + label, () => {
    const downstream = { state: amount === null ? "unavailable" : "complete", amountUsd: amount, window };
    const result = { downstream, upstream: { state: "complete", amountUsd: 0 }, calculation: { profitUsd: amount } };
    const detail = buildProfitDetail([{ rule, result }], { day });
    assert.deepEqual({ usd: detail.income.usd, cny: detail.income.cny }, { usd: amount, cny: amount });
  });
}

test("18 回归 · 同一模型跨两个倍率段，原价与应付各自正确", () => {
  const pricing = pricingTableOf({ data: [{ model_name: "per-call", quota_type: 1, model_price: 1 }] });
  const dayWindow = { ...window, endMs: startMs + dayMs };
  const buckets = [startMs, startMs + hourMs].map((slotMs) =>
    ({ slotMs, channelId: 1, semantic: "openai", model: "per-call", requests: 1 }));
  const result = expectedCostForDay({ window: dayWindow, channelIds: [1], pricing, buckets, segments: [
    { startMs, endMs: startMs + hourMs, group: "normal", ratio: 1 },
    { startMs: startMs + hourMs, endMs: dayWindow.endMs, group: "premium", ratio: 2 },
  ], flags: { platform: "newapi", coveredFromMs: startMs, coveredToMs: dayWindow.endMs } });
  assert.deepEqual({ expected: result.usd, beforeRatio: result.byModel[0].beforeRatioUsd }, { expected: 3, beforeRatio: 2 });
});
