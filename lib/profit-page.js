import { incomeForCurrentKey } from "./reconciliation-accounting.js";
// 每日利润页 A（设计稿 #118 §9，纯函数）：把现有的对账结果（一条绑定一行，整段的收入 / 实付 / 毛利）和账本按天的几列
// （应付成本、原因、Token；server 的 listLedgerDayFacts）拼成页面要的整页数和一行一行的表。钱都是美元原币，页面按汇率换算；
// 「—」的原因给码，页面查用语规范 §5.7 的字。不引 node: 模块。
//   - 一行 = 一个上游的一把 Key（几条绑定合用一把 Key 时合成一行、金额相加）；
//   - 收入 / 实付成本 / 毛利沿用现有结果：算进利润的行（countsInSummary）才加，需处理的行收入留在 uncountedIncomeUsd；
import { activeNowOf } from "./sale-tracker.js";
import { GAP_THRESHOLD, gapOf } from "./expected-cost-day.js";
import { countsInSummary, reconciliationDisplayStatus, reconciliationKeyName } from "./reconciliation-view.js";
import { reconciliationAccountingStart } from "./reconciliation-contract.js";
import { dayKeyInTz, dayStartInTz, shiftDayLabel, shiftedDayStartInTz } from "./business-time.js";
import { amortizeFixedCost, costInMainUnit, purchasesOf, rateSnapshotOf } from "./profit.js";
import { consumeLogOffOverlap } from "./consume-log.js";

// V1-b 上线以前固定的日子：账本里应付成本和原因都空（用语规范 §5.7「这天在开始算应付成本以前，没算」）
export const EXPECTED_COST_NOT_RECORDED = "EXPECTED_COST_NOT_RECORDED";
export const PROFIT_DAILY_MAX_DAYS = 31;
// 今天，上游成本这会儿读不到（超时、5xx、请求失败这类读取类问题）、这一行没算进合计：名字后面亮提示类感叹号（蓝色，和今天提醒换 Key 同一种），不然用户只看到「—」不知道为什么。
// 带上读失败时那份脱敏过的「查看详细原因」（状态码、接口路径、上游回的话）；没有按钮。已经是需处理、已经有别的提示的，先到先占，不叠加
export const UPSTREAM_COST_UNREAD_NOTICE = Object.freeze({ code: "UPSTREAM_COST_UNREAD_TODAY", text: "上游成本这会儿读不到", detail: "这把 Key 今天的用量上游没回过来，今天先不算进合计；读到以后会自动补上。", action: null });
const UPSTREAM_READ_HINT_CODES = new Set(["UPSTREAM_DATA_UNAVAILABLE", "WAITING_FOR_BILL", "UPSTREAM_EMPTY_WITH_SALES"]);

// 这条绑定从哪天开始算（业务日标签，没有起点是 null）：整页判断「还没开始算」和固定成本判断永远不固定的日子用同一个口径
export function ruleStartedOn(rule, tz) {
  const start = reconciliationAccountingStart(rule);
  return start == null ? null : dayKeyInTz(start, rule.timezone || tz);
}

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const sum = (values) => values.reduce((total, value) => total + value, 0);
const add = (a, b) => (a == null && b == null ? null : (a ?? 0) + (b ?? 0));
// 这条绑定算不算进利润：整段算得出，或者多天范围里底（今天的现读）需处理、但已固定的几天有数（countedDays，server 的 dailyProfitResults 给）——后者按天算进来
const countsInRange = (result) => countsInSummary(result) || Number(result?.countedDays) > 0;
// 这天算不了、在等人处理（状态表的原因码）：这一天的状态行按码写成一件需处理（标题、说明、按钮都从码来），没有就是 null
function blockedAttention(rule, day, code, { tz, now }) {
  const zone = rule.timezone || tz, startMs = dayStartInTz(day, zone), window = { startMs, endMs: shiftedDayStartInTz(startMs, 1, zone), timezone: zone, preset: "custom" };
  const item = { rule, window, requestedWindow: window, calculation: {}, downstream: {}, upstream: {}, health: { code, issues: [{ code, side: null, channelId: rule.channels?.[0]?.channelId ?? null }] } };
  const status = reconciliationDisplayStatus(item, { now, timezone: zone });
  return status.state === "action" ? { code: status.code ?? code, title: status.title ?? null, detail: status.detail ?? null, action: status.action ?? null, fromDay: day, moreCount: 0, shrunk: null } : null;
}

const BASIS_RANK = { single: 0, period: 1 };
const weakerBasis = (a, b) => (a == null ? b : b == null ? a : BASIS_RANK[b] > BASIS_RANK[a] ? b : a);
const stationToken = (rule, tokenId) => `${rule.upstreamStationId}:${tokenId}`;
// 同一天同一把 Key 在几条绑定里出现（换上游当天……）：数相加；有一项读不到就是读不到
function mergeDayKeys(entries) {
  const byToken = new Map();
  for (const entry of entries) {
    const { rule, key } = entry, ref = stationToken(rule, key.tokenId);
    const cur = byToken.get(ref) || { tokenId: key.tokenId, entries: [], costUsd: 0, rawUsd: 0, ratioWeighted: 0, ratioWeight: 0, ratio: null };
    cur.entries.push(entry);
    cur.costUsd = cur.costUsd != null && finite(key.costUsd) != null ? cur.costUsd + key.costUsd : null;
    cur.rawUsd = cur.rawUsd != null && finite(key.rawUsd) != null ? cur.rawUsd + key.rawUsd : null;
    if (finite(key.ratio) != null) { cur.ratio = key.ratio; cur.ratioWeighted += key.ratio * Math.max(finite(key.costUsd) ?? 0, 0); cur.ratioWeight += Math.max(finite(key.costUsd) ?? 0, 0); }
    byToken.set(ref, cur);
  }
  return [...byToken.values()].map((item) => ({ ...item, ratio: item.ratioWeight > 0 ? item.ratioWeighted / item.ratioWeight : item.ratio }));
}

// 每个轮换时段有一个实际 Key 和独立的渠道收费窗口，直接采用那一段的收入。
function measuredKeyIncome(entries, incomeOfRule) {
  if (!entries.length || !entries.every(({ rule }) => rule.rotationStartMs != null || rule.rotationEndMs != null)) return null;
  const amounts = new Map(), rules = new Set();
  for (const { rule, key } of entries) {
    const income = incomeOfRule(rule);
    if (rules.has(rule.id) || Number(key.tokenId) !== Number(rule.tokenId) || income == null) return null;
    rules.add(rule.id);
    const ref = stationToken(rule, key.tokenId);
    amounts.set(ref, (amounts.get(ref) ?? 0) + income);
  }
  return amounts;
}

// 一行（一个渠道）范围里用过的每把 Key：成本、倍率、原价用量、分到的收入（读的时候算）。
// keyData：{ fixed: Map("规则|日期" → [{ tokenId, costUsd, ratio, rawUsd }])（已固定的日子，账本的 Key 行）, live: Map(规则 → [...])（今天现读）,
// 这天各条绑定的数要么都已固定、要么都是今天现读的，才分收入；只有一边固定的那天不分（pendingDays +1，成本照进 costUsd，收入不进）
function rowKeysOf({ row, labels, today, covers, keyData, facts, stationOf, stickyReasonOf, incomeOfDay, incomeCnyOfDay, costRateOf, incomeRateOf, resultOfRule, liveResults }) {
  const byToken = new Map();
  const currentRule = row.rules.find((rule) => rule.archivedAtMs == null) ?? null;
  const nameOf = (rule, tokenId) => Number(rule.tokenId) === Number(tokenId) ? rule.tokenName : null;
  for (const day of labels) {
    if (day > today || (day < today && stickyReasonOf(day))) continue;
    const due = row.rules.filter((rule) => covers(rule, day));
    if (!due.length) continue;
    const entries = []; let complete = true;
    for (const rule of due) {
      let list = null;
      const fact = facts.get(rule.id)?.get(day);
      const source = (liveResults ?? resultOfRule).get(rule.id);
      const fixed = day < today || !!(source?.settledAt && fact);
      if (fixed) {
        if (!fact) { complete = false; continue; }
        list = keyData.fixed?.get(`${rule.id}|${day}`) ?? null;
        if (!list) {
          // 已验证的核算依据明确记录当前 Key，旧账没有 Key 子行时直接使用这把。
          list = [{ tokenId: rule.tokenId, costUsd: fact.costBasis === "fixed" ? 0 : finite(fact.costUsd), ratio: null, rawUsd: null }];
        }
      } else {
        list = keyData.live?.get(rule.id) ?? null;
        if (!list) { complete = false; continue; }
      }
      const basis = fixed ? fact?.costBasis : source?.rates?.costBasis;
      for (const key of list) entries.push({ rule, key: basis === "fixed" ? { ...key, costUsd: 0 } : key });
    }
    const income = complete && entries.length ? incomeOfDay(day) : null;
    const incomeCny = income != null ? incomeCnyOfDay(day) : null;
    const ensure = (tokenId, rule) => {
      const ref = stationToken(rule, tokenId);
      const agg = byToken.get(ref) || { tokenId, rule, days: new Set(), firstDay: day, lastDay: day, cost: 0, costMain: 0, costCny: 0, incomeCny: 0, costSplit: 0, raw: 0, income: 0, hasIncome: false, basis: null,
        ratioWeighted: 0, ratioWeight: 0, lastRatio: null, pendingDays: 0 };
      if (day < agg.firstDay) agg.firstDay = day;
      if (day > agg.lastDay) { agg.lastDay = day; agg.rule = rule; }
      byToken.set(ref, agg);
      return agg;
    };
    if (income == null) {
      // 这天渠道行没算进去（这几条绑定没都固定、或今天没读到）：这天整个不进 Key 行，成本和收入都不加，各把 Key 的 pendingDays 加 1，
      // 这样各把 Key 的成本加起来一直等于渠道成本（和渠道行的「渠道 × 天」挡一致）。整行都没算进来的不列 Key
      if (!row.counted) continue;
      const pending = new Set(due.map((rule) => ensure(rule.tokenId, rule)));
      for (const { rule, key } of entries) pending.add(ensure(key.tokenId, rule));
      for (const agg of pending) agg.pendingDays += 1;
      continue;
    }
    const dayKeys = mergeDayKeys(entries);
    const split = incomeForCurrentKey(dayKeys);
    const ruleIncome = (rule) => day < today ? finite(facts.get(rule.id)?.get(day)?.revenueUsd) : incomeOf((liveResults ?? resultOfRule).get(rule.id));
    const measured = dayKeys.length > 1 ? measuredKeyIncome(entries, ruleIncome) : null;
    for (const item of dayKeys) {
      const agg = ensure(item.tokenId, item.entries[0].rule);
      agg.days.add(day);
      agg.cost = agg.cost != null && item.costUsd != null ? agg.cost + item.costUsd : null;
      for (const { rule, key } of item.entries) {
        const rate = costRateOf(rule, day), usd = finite(key.costUsd);
        const cny = usd == null ? null : usd === 0 ? 0 : rate > 0 ? usd * rate : null;
        const main = costInMainUnit(usd, rate, incomeRateOf(rule, day));
        agg.costMain = agg.costMain != null && main != null ? agg.costMain + main : null;
        agg.costCny = agg.costCny != null && cny != null ? agg.costCny + cny : null;
      }
      agg.raw = agg.raw != null && item.rawUsd != null ? agg.raw + item.rawUsd : null;
      if (item.ratio != null) { agg.lastRatio = item.ratio; agg.ratioWeighted += item.ratio * Math.max(item.costUsd ?? 0, 0); agg.ratioWeight += Math.max(item.costUsd ?? 0, 0); }
      const basis = measured ? "period" : split.basis;
      if (basis === "pending") { agg.pendingDays += 1; continue; }
      const share = split.shares.get(item.tokenId) ?? 0;
      agg.income += measured ? measured.get(stationToken(item.entries[0].rule, item.tokenId)) : income * share;
      const cny = measured ? sum(item.entries.map(({ rule }) => ruleIncome(rule) * incomeRateOf(rule, day))) : incomeCny == null ? null : incomeCny * share;
      agg.incomeCny = agg.incomeCny != null && cny != null ? agg.incomeCny + cny : null;
      agg.hasIncome = true;
      agg.basis = weakerBasis(agg.basis, basis);
      agg.costSplit = agg.costSplit != null && item.costUsd != null ? agg.costSplit + item.costUsd : null;
    }
  }
  return [...byToken.values()].map((agg) => {
    const station = stationOf(agg.rule.upstreamStationId), provider = agg.rule.provider ?? station?.type ?? null;
    const grossProfitUsd = agg.hasIncome && agg.costSplit != null ? agg.income - agg.costSplit : null;
    const primary = currentRule ?? row.rules[0];
    const primaryKey = primary && stationToken(primary, primary.tokenId) === stationToken(agg.rule, agg.tokenId);
    return { tokenId: agg.tokenId, name: nameOf(agg.rule, agg.tokenId) ?? `#${agg.tokenId}`,
      upstream: { stationId: agg.rule.upstreamStationId, name: station?.name ?? null, provider: /^sub2api/.test(provider || "") ? "sub2api" : provider === "newapi" ? "newapi" : null },
      // active：在绑的渠道现在用的那把；unbound：已解绑的渠道最后用的那把（页面不标标签）；swapped：已换掉的
      state: primaryKey ? (row.bound ? "active" : "unbound") : "swapped", firstDay: agg.firstDay, lastDay: agg.lastDay, days: agg.days.size,
      ratio: agg.ratioWeight > 0 ? agg.ratioWeighted / agg.ratioWeight : agg.lastRatio, ratioKind: /^sub2api/.test(provider || "") ? "actual_over_standard" : "group",
      costUsd: agg.cost, costMain: agg.costMain, costCny: agg.costCny, incomeCny: agg.hasIncome ? agg.incomeCny : null, rawUsd: agg.raw, incomeUsd: agg.hasIncome ? agg.income : null, incomeBasis: agg.hasIncome ? agg.basis : null,
      grossProfitUsd, grossMarginRate: grossProfitUsd != null && agg.income > 0 ? grossProfitUsd / agg.income : null, pendingDays: agg.pendingDays };
  }).sort((a, b) => (a.state === "active" ? 0 : 1) - (b.state === "active" ? 0 : 1) || (b.lastDay > a.lastDay ? 1 : b.lastDay < a.lastDay ? -1 : 0) || a.tokenId - b.tokenId);
}

// 一行一天的计算明细（§9.3）：pieces 是这一行各条绑定这天的 { rule, result（账本里的或现算的）, expected（账本 detail.expected）, entry（账本行，没固定是 null） }
// 每把 Key 这一天的数（keys、split）也在这里拼：pieces 里每块可以带 keys（这条绑定这天每把 Key 的 { tokenId, costUsd, ratio, rawUsd }，已固定的取账本、今天取现读，没有是 null）
// 收入只属于当前单 Key；数据未齐时保持未知，不猜测分摊。
export function buildProfitDetail(pieces = [], { day, threshold = GAP_THRESHOLD, stationOf = () => null } = {}) {
  const results = pieces.map((piece) => piece.result).filter(Boolean);
  const revenues = pieces.map((piece) => finite(piece.result?.downstream?.amountUsd));
  const incomeUsd = revenues.length && revenues.every((value) => value != null) ? sum(revenues) : null;
  const adminAmounts = results.map((result) => finite(result.downstream?.adminUsageAmountUsd));
  // 扣没扣管理员自用：照 R1 账本每一行（adminUsageDays；R1 以前固定的账那一行没有这个数 = 没扣）
  const adminDays = results.reduce((acc, result) => {
    const days = result.downstream?.adminUsageDays ?? (result.downstream?.adminUsageQuotaUnits !== undefined ? { deducted: 1, undeducted: 0 } : { deducted: 0, undeducted: 1 });
    return { deducted: acc.deducted + (days.deducted ?? 0), undeducted: acc.undeducted + (days.undeducted ?? 0) };
  }, { deducted: 0, undeducted: 0 });
  const deducted = adminDays.deducted > 0 && adminDays.undeducted === 0 ? "all" : adminDays.deducted === 0 ? "none" : "some";
  const expectedPieces = pieces.map((piece) => piece.expected).filter(Boolean);
  const settled = pieces.some((piece) => piece.entry);
  const complete = pieces.length > 0 && expectedPieces.length === pieces.length && expectedPieces.every((item) => item.usd != null);
  const expectedUsd = complete ? sum(expectedPieces.map((item) => item.usd)) : null;
  const reason = expectedPieces.find((item) => item.reason)?.reason ?? (settled && !complete ? EXPECTED_COST_NOT_RECORDED : null);
  const byModel = new Map();
  for (const item of expectedPieces) for (const row of item.byModel || []) {
    const key = `${row.model}\u0000${row.upstreamModel || ""}`;
    const acc = byModel.get(key) || { ...row, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0, beforeRatioUsd: 0 };
    for (const field of ["requests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "usd"]) acc[field] += Number(row[field]) || 0;
    let baseUsd = finite(row.beforeRatioUsd);
    // 旧日账只保存了第一个倍率段的模型原价。能用当日明细还原才显示。
    if (item.modelBaseCostVersion !== 2 && item.segments?.length > 1) {
      const segments = item.segments;
      if (row.quotaType === 1 && finite(row.perCallUsd) != null) baseUsd = row.perCallUsd * row.requests;
      else if (segments.every((segment) => segment.ratio > 0 && finite(segment.usd) != null) && item.byModel.length === 1)
        baseUsd = sum(segments.map((segment) => segment.usd / segment.ratio));
      else if (segments[0].ratio > 0 && segments.every((segment) => segment.ratio === segments[0].ratio) && finite(row.usd) != null)
        baseUsd = row.usd / segments[0].ratio;
      else baseUsd = null;
    }
    acc.beforeRatioUsd = acc.beforeRatioUsd != null && baseUsd != null ? acc.beforeRatioUsd + baseUsd : null;
    byModel.set(key, acc);
  }
  const missing = new Map();
  for (const item of expectedPieces) for (const row of item.missingPriceModels || []) {
    const key = `${row.model}\u0000${row.upstreamModel || ""}`;
    const acc = missing.get(key) || { ...row, requests: 0, inputTokens: 0, outputTokens: 0 };
    for (const field of ["requests", "inputTokens", "outputTokens"]) acc[field] += Number(row[field]) || 0;
    missing.set(key, acc);
  }
  const first = results[0];
  // 人民币：这天每一块（每条绑定）按它这天的汇率换——已固定的取账本记的（结账那天那个上游的汇率），今天取现在的；没有汇率的块这天不给人民币数（页面退回按这一行现在的汇率）
  const rateOf = (piece, side) => {
    const value = piece.entry ? finite(side === "income" ? piece.entry.revenueRate : piece.entry.costRate) : finite(piece.result?.rates?.[side]?.cnyPerUsd);
    return value ?? 1;
  };
  const byChannel = pieces.flatMap(piece => (piece.result?.downstream?.channels || []).map(channel => {
    const usd = finite(channel.knownAmountUsd ?? channel.amountUsd);
    return { channelId: channel.channelId, usd, cny: usd == null ? null : usd * rateOf(piece, "income") };
  }));
  // 这天没有钱的块（这一行里这天不在算的绑定）不参与：汇率只看真有金额的那几块
  const hasMoney = (piece, side) => !!piece.result && (side === "income" ? finite(piece.result.downstream?.amountUsd) : (piece.costBasis ?? piece.result.rates?.costBasis) === "fixed" ? 0 : actualCostOf(piece.result)) > 0;
  const common = (side) => { const rates = pieces.filter((piece) => hasMoney(piece, side)).map((piece) => rateOf(piece, side)); return rates.length && rates.every((rate) => rate != null && rate === rates[0]) ? rates[0] : null; };
  const cnyOfPieces = (usdOf, side) => {
    let total = 0;
    for (const piece of pieces) {
      const usd = piece.result ? usdOf(piece.result, piece) : null, rate = rateOf(piece, side);
      if (usd == null) return null;
      if (usd === 0) continue;
      if (rate == null) return null;
      total += usd * rate;
    }
    return pieces.length ? total : null;
  };
  // 实付和行上一个口径：固定成本的上游记 0（actualCostOf 同一条规则）
  // 这一天没算出来的（换 Key 冲突期、还在读取、需处理……：没有利润）：实付、毛利写「—」加原因，不把没读到的成本当 0（审核 #133 第 4 轮 M4）
  const unavailable = results.find((result) => result.calculation?.profitUsd == null || (result.rates?.costBasis !== "fixed" && result.rates?.cost?.source === "pending"))
    ?? (pieces.length && (incomeUsd == null || results.length !== pieces.length) ? { health: { code: "WAITING_FOR_BILL" } } : null);
  // 固定成本的上游（账本行记着 costBasis，现读的结果带 rates）：上游成本按 0，不报差额（和行上一样）
  const fixedCost = pieces.some((piece) => (piece.costBasis ?? piece.result?.rates?.costBasis) === "fixed");
  const fixedPiece = (piece) => (piece.costBasis ?? piece.result?.rates?.costBasis) === "fixed";
  const actualAmounts = pieces.map((piece) => fixedPiece(piece) ? 0 : piece.result ? actualCostOf(piece.result) : null);
  const actualUsd = results.length && !unavailable && actualAmounts.every((value) => value != null) ? sum(actualAmounts) : null;
  const incomeCny = incomeUsd != null ? cnyOfPieces((result) => finite(result.downstream?.amountUsd), "income") : null;
  const actualCny = actualUsd != null ? cnyOfPieces((result, piece) => (fixedPiece(piece) ? 0 : actualCostOf(result)), "cost") : null;
  const actualMain = actualUsd == null ? null : sum(pieces.map((piece) => fixedPiece(piece) ? 0 : costInMainUnit(actualCostOf(piece.result), rateOf(piece, "cost"), rateOf(piece, "income"))));
  const adminCny = cnyOfPieces(result => finite(result.downstream?.adminUsageAmountUsd) ?? 0, "income");
  const expectedCny = complete ? cnyOfPieces((_, piece) => piece.expected.usd, "cost") : null;
  const gap = fixedCost ? null : gapOf(actualUsd, expectedUsd, threshold);
  if (gap && expectedCny != null && actualCny != null) gap.cny = actualCny - expectedCny;
  const purchases = pieces.flatMap(({ rule, result, entry }) => {
    const quote = entry ? result?.accounting?.purchase : result?.rates?.costBasis === "fixed" ? null : result?.purchase;
    return quote ? [{ ...quote, name: stationOf(rule.upstreamStationId)?.name, debited: result.upstream?.amountUsd ?? null }] : [];
  });
  return { day, settled, ...(purchases.length ? { purchases } : {}), rates: { income: common("income"), cost: common("cost") },
    income: { usd: incomeUsd, cny: incomeCny, adminUsage: { cny: adminCny, usd: adminAmounts.every((amount) => amount == null) ? null : sum(adminAmounts.map((amount) => amount ?? 0)), deducted }, byChannel },
    expected: { usd: expectedUsd, cny: expectedCny, reason, keyChange: expectedPieces.find((item) => item.keyChange)?.keyChange ?? null, groupName: first?.upstream?.group ?? null, groupRatio: finite(first?.upstream?.ratio),
      segments: pieces.flatMap((piece) => (piece.expected?.segments || []).map((segment) => ({ ...segment, ruleId: piece.rule?.id ?? null }))),
      byModel: [...byModel.values()].sort((a, b) => b.usd - a.usd), missingPriceModels: [...missing.values()].sort((a, b) => b.requests - a.requests),
      byChannel: pieces.flatMap(piece => (piece.expected?.byChannel ?? []).map(item => ({
        ...item, cny: item.usd == null ? null : item.usd * rateOf(piece, "cost"),
      }))), tokens: expectedPieces.some((item) => item.tokens != null) ? sum(expectedPieces.map((item) => item.tokens ?? 0)) : null },
    actual: { usd: actualUsd, cny: actualCny, main: actualMain, keyName: pieces[0]?.rule?.tokenName ?? null },
    // 这天没算出来的原因（displayStatus 的码、标题、说明）；算出来的是 null
    unavailable: unavailable ? { code: unavailable.displayStatus?.code ?? unavailable.health?.code ?? null, title: unavailable.displayStatus?.title ?? null, detail: unavailable.displayStatus?.detail ?? null } : null,
    gap, grossProfitUsd: incomeUsd != null && actualUsd != null ? incomeUsd - actualUsd : null,
    // 固定这天时自营站点的设置一直读不到（R2）：计算明细在「固定于」下面写一句，这天算了应付成本时再接半句
    settingUnreadable: pieces.some((piece) => piece.result?.consumeLogSetting || piece.entry?.detail?.settlement?.consumeLogSetting),
    fixedAt: pieces.map((piece) => piece.entry?.settledAt).filter(Boolean).sort().at(-1) ?? null,
    revisions: settled ? Math.max(...pieces.map((piece) => Number(piece.entry?.revision) || 0)) : null,
    ...detailKeysOf(pieces, { incomeUsd, incomeCny, stationOf, rateOf, incomeRate: common("income") }) };
}

function detailKeysOf(pieces, { incomeUsd, incomeCny, stationOf, rateOf, incomeRate }) {
  const entries = [];
  const allFixed = pieces.length > 0 && pieces.every((piece) => piece.entry), allLive = pieces.length > 0 && pieces.every((piece) => !piece.entry);
  const complete = (allFixed || allLive) && pieces.every((piece) => piece.result && Array.isArray(piece.keys)
    && (piece.entry || countsInSummary(piece.result)));
  for (const piece of pieces) if (Array.isArray(piece.keys)) for (const key of piece.keys) entries.push({ rule: piece.rule, key: (piece.costBasis ?? piece.result?.rates?.costBasis) === "fixed" ? { ...key, costUsd: 0 } : key });
  const merged = mergeDayKeys(entries);
  const split = complete && incomeUsd != null && merged.length ? incomeForCurrentKey(merged) : { basis: "pending", shares: new Map() };
  const measured = complete && incomeUsd != null && merged.length > 1
    ? measuredKeyIncome(entries, (rule) => finite(pieces.find((piece) => piece.rule === rule)?.result?.downstream?.amountUsd)) : null;
  const basis = measured ? "period" : split.basis;
  const stationIds = [...new Set(pieces.map((piece) => piece.rule?.upstreamStationId).filter(Boolean))];
  const keys = merged.map((item) => {
    const rule = item.entries[0].rule, station = stationOf(rule.upstreamStationId), provider = rule.provider ?? station?.type ?? null;
    const name = item.entries.find(({ rule }) => Number(rule.tokenId) === item.tokenId && rule.tokenName)?.rule.tokenName ?? `#${item.tokenId}`;
    const share = split.basis === "pending" ? null : split.shares.get(item.tokenId) ?? 0;
    const income = measured ? measured.get(stationToken(rule, item.tokenId)) : share == null ? null : incomeUsd * share;
    let costMain = 0, costCny = 0, rawCny = 0;
    let keyIncomeCny = measured ? 0 : share == null || incomeCny == null ? null : incomeCny * share;
    for (const { rule, key } of item.entries) {
      const piece = pieces.find(piece => piece.rule === rule);
      const buy = rateOf(piece, "cost"), sell = rateOf(piece, "income");
      if (measured) keyIncomeCny += piece.result.downstream.amountUsd * sell;
      if (key.costUsd == null) costMain = costCny = null;
      else if (costMain != null) {
        costMain += costInMainUnit(key.costUsd, buy, sell);
        costCny += key.costUsd * buy;
      }
      rawCny = key.rawUsd == null || rawCny == null ? null : rawCny + key.rawUsd * buy;
    }
    return { tokenId: item.tokenId, name, upstream: { stationId: rule.upstreamStationId, name: station?.name ?? null, provider: /^sub2api/.test(provider || "") ? "sub2api" : provider === "newapi" ? "newapi" : null },
      ratio: item.ratio, ratioKind: /^sub2api/.test(provider || "") ? "actual_over_standard" : "group", costUsd: item.costUsd, costMain, costCny, rawCny, incomeCny: keyIncomeCny, rawUsd: item.rawUsd,
      costRate: rateOf(pieces.find((piece) => piece.rule === rule) ?? pieces[0], "cost"), incomeRate,
      incomeUsd: income, incomeBasis: income == null ? null : basis, grossProfitUsd: income != null && item.costUsd != null ? income - item.costUsd : null,
      grossMarginRate: income != null && item.costUsd != null && income > 0 ? (income - item.costUsd) / income : null };
  }).sort((a, b) => (a.tokenId === Number(pieces[0]?.rule?.tokenId) ? 0 : 1) - (b.tokenId === Number(pieces[0]?.rule?.tokenId) ? 0 : 1) || a.tokenId - b.tokenId);
  const ratios = keys.map((key) => key.ratio).filter((ratio) => ratio != null).map((ratio) => Math.round(ratio * 1e6));
  return { keys, split: { basis, shares: basis === "pending" ? [] : keys.map((key) => ({ tokenId: key.tokenId, ...(measured ? { stationId: key.upstream.stationId } : {}), percent: Math.round((measured ? incomeUsd > 0 ? key.incomeUsd / incomeUsd : 0 : split.shares.get(key.tokenId) ?? 0) * 10000) / 100 })) },
    swappedUpstream: stationIds.length > 1, keyChangeRatioDiffers: keys.length > 1 && new Set(ratios).size > 1 };
}

// 范围里的日子（标签）：从起点到终点（不含）或今天为止，按业务时区；一天都没有时空
export function dayLabelsOf(window, tz, now) {
  const labels = [];
  const first = dayKeyInTz(window.startMs, tz), last = dayKeyInTz(Math.min(window.endMs - 1, now), tz);
  for (let label = first; label <= last; label = shiftDayLabel(label, 1)) labels.push(label);
  return labels;
}

// 实付成本那一侧：和 summarizeReconciliationWindowGroups 同一个取法（算进来的金额 countedAmountUsd，固定成本的上游记 0）
function actualCostOf(result) {
  if (!result.rangeAggregated && result.rates?.costBasis === "fixed") return 0;
  const upstream = result.upstream || {};
  return finite(Object.hasOwn(upstream, "countedAmountUsd") ? upstream.countedAmountUsd : upstream.knownAmountUsd ?? upstream.amountUsd);
}
const incomeOf = (result) => finite(result?.downstream?.knownAmountUsd ?? result?.downstream?.amountUsd);

/**
 * results：queryRules 给的 results（已 enrich：rates、displayStatus、settledAt）；dayFacts：listLedgerDayFacts 的行；
 * window：{ preset, startMs, endMs, timezone }；stationOf(id) → 站点
 */
export function buildProfitPage({ results = [], dayFacts = [], window, now = Date.now(), tz = window?.timezone, stationOf = () => null,
  threshold = GAP_THRESHOLD, stickyDays = new Map(), keyData = null, lastSaleOf = null, liveResults = null, excludedDays: excludedByRule = new Map(),
  // heldDays：重结待确认的日期仍保留已保存金额；partialDays：范围头尾不完整的自然日。
  // partialDays：ruleId → Set(day)，范围从一天中间开始或结束的半天：合计不算，这里小格、Key 行、整页按天也都不算这天（同一个口径）
  heldDays = new Map(), partialDays = new Map(), countedDaysByRule } = {}) {
  const today = dayKeyInTz(now, tz);
  const labels = dayLabelsOf(window, tz, now);
  // 看一天（含看今天）
  const singleDay = labels.length === 1;
  const resultOfRule = new Map(results.map((item) => [item.rule.id, item]));
  const readsDay = (result, day, full) => {
    const zone = result.rule.timezone || tz;
    const { startMs, endMs } = result.requestedWindow ?? result.window;
    const start = dayStartInTz(day, zone), end = shiftedDayStartInTz(start, 1, zone);
    return full ? startMs === start && endMs === end : startMs >= start && endMs <= end && endMs > startMs;
  };
  const facts = new Map(); // ruleId → Map(day → fact)
  for (const fact of dayFacts) {
    const result = resultOfRule.get(fact.ruleId);
    if (!result || finite(fact.revenueUsd) == null || (fact.costBasis !== "fixed" && finite(fact.costUsd) == null)) continue;
    // 单日窗口的账必须对应所选日期。另一时区查询到别的一天时，不能拿同名日期的其他账补上。
    if (singleDay && !liveResults && (fact.billDate !== labels[0] || !readsDay(result, fact.billDate, true))) continue;
    if (!facts.has(fact.ruleId)) facts.set(fact.ruleId, new Map());
    facts.get(fact.ruleId).set(fact.billDate, fact);
  }
  const keyName = (rule) => reconciliationKeyName(rule, results.map((item) => item.rule));

  // 行：按渠道合并（用户 10-30 定）：一个渠道一行，这个渠道在范围里挂过的绑定（在绑的、已解绑的）都在这一行里；
  // 在绑的排前面，行上的上游和 Key 取它（都已解绑取最后解绑的那条）
  const rowsByKey = new Map();
  const archivedDay = (rule) => rule.rotationEndMs != null ? dayKeyInTz(rule.rotationEndMs - 1, rule.timezone || tz) : rule.archivedAtMs == null ? null : dayKeyInTz(rule.archivedAtMs, rule.timezone || tz);
  const primaryFirst = (a, b) => (a.rule.archivedAtMs == null ? 0 : 1) - (b.rule.archivedAtMs == null ? 0 : 1) || Number(b.rule.archivedAtMs ?? 0) - Number(a.rule.archivedAtMs ?? 0);
  // 这条绑定这天算不算数：从开始算那天到解绑那天（解绑那天整天算）
  const covers = (rule, day) => { const from = ruleStartedOn(rule, tz), to = archivedDay(rule); return (from == null || from <= day) && (to == null || day <= to) && !partialDays.get(rule.id)?.has(day) && !excludedByRule.get(rule.id)?.has(day); };
  for (const result of [...results].sort(primaryFirst)) {
    const rule = result.rule, channelIds = (rule.channels || []).map((channel) => Number(channel.channelId)).sort((a, b) => a - b);
    const rowKey = channelIds.length ? `ch:${rule.ownStationId}:${channelIds.join(",")}` : `${rule.upstreamStationId}:${rule.tokenId}`;
    const upstream = stationOf(rule.upstreamStationId);
    const row = rowsByKey.get(rowKey) || { rowKey, ruleIds: [], channels: [], upstream: { stationId: rule.upstreamStationId, name: upstream?.name ?? null, provider: rule.provider ?? upstream?.type ?? null },
      key: { name: keyName(rule), groupName: result.upstream?.group ?? rule.fixedGroup ?? null, groupRatio: finite(result.upstream?.ratio), upstreamKeyUrl: null },
      // 页面按汇率换算用：收入按自营站点的汇率、成本按这个上游的汇率（现有结果的 rates，已固定的日子是账本记的那份）；没设置是 null
      rates: { income: finite(result.rates?.income?.cnyPerUsd), cost: finite(result.rates?.cost?.cnyPerUsd), costBasis: result.rates?.costBasis ?? null },
      startedOn: null, startedAt: null, bound: false, unboundOn: null, rules: [], reading: false, uncountedIncomeUsd: null, attention: null, notice: null, timezone: rule.timezone, perDay: new Map() };
    row.ruleIds.push(rule.id);
    row.rules.push(rule);
    if (result.todayReading || (labels.includes(today) && result.health?.code === "WAITING_FOR_BILL")) row.reading = true;
    for (const channel of rule.channels || []) if (!row.channels.some((item) => item.channelId === channel.channelId)) row.channels.push({ channelId: channel.channelId, name: channel.name ?? null });
    const start = reconciliationAccountingStart(rule);
    if (start != null) {
      const startedOn = dayKeyInTz(start, rule.timezone || tz);
      if (row.startedOn == null || startedOn < row.startedOn) { row.startedOn = startedOn; row.startedAt = startedOn === today ? start : null; }
    }
    if (!countsInRange(result) && (!singleDay || readsDay(result, labels[0], false))) {
      row.uncountedIncomeUsd = add(row.uncountedIncomeUsd, incomeOf(result));
    }
    const status = result.displayStatus;
    // shrunk：这天重算的数比原来少了一半多、没换掉，「重新读取」要先弹确认框（C3，lib/reconciliation-view.js 的 resettleShrunkConfirm）；
    // 只有 RESETTLE_SHRUNK 才有，透传给页面，不在这里拼框的内容（页面按 action.window 取这天）
    if (status?.state === "action" && !row.attention) row.attention = { ...(status.diagnostic ? { diagnostic: status.diagnostic } : {}), code: status.code ?? status.action?.code ?? null, title: status.title ?? null, detail: status.detail ?? null, action: status.action ?? null, fromDay: null, moreCount: status.moreCount ?? 0, shrunk: status.shrunk ?? null };
    // 提示类的「感叹号」（只有今天提醒换 Key 一种，CHANNEL_KEY_IDLE_TODAY）：这一行照读到的数算、进合计，不是需处理；页面在渠道名后面亮感叹号、点开写 text 和 detail、按钮是 action
    const notice = (status?.hints || []).find((hint) => hint.code === "CHANNEL_KEY_IDLE_TODAY");
    if (notice && !row.notice) row.notice = { code: notice.code, text: notice.text, detail: notice.note ?? null, action: notice.action ?? null };
    // 今天的上游成本读不到：范围里有今天、这条绑定今天的数没算进来（底的结果不算进汇总）、读取类的提示就在状态里——亮「上游成本这会儿读不到」
    if (!row.notice && !row.attention && rule.archivedAtMs == null && labels.includes(today) && !countsInSummary(result) && !result.todayReading && status?.state !== "action") {
      const unread = (status?.hints || []).find((hint) => UPSTREAM_READ_HINT_CODES.has(hint.code));
      if (unread) row.notice = { ...UPSTREAM_COST_UNREAD_NOTICE, ...(unread.diagnostic ? { diagnostic: unread.diagnostic } : {}) };
    }
    // 这条绑定每天的账本列（同一把 Key 几条绑定：同一天相加）
    for (const [day, fact] of facts.get(rule.id) || []) {
      if (!covers(rule, day)) continue;
      const slot = row.perDay.get(day) || { settled: true, actualCostUsd: null, rules: 0, revenueUsd: null, costUsd: null };
      slot.rules += 1;
      // 固定成本的上游：实付按 0（固定成本另扣），和行上同一个口径；账本里的 cost_usd 是用量，不能当成本
      slot.actualCostUsd = add(slot.actualCostUsd, fact.costBasis === "fixed" ? 0 : finite(fact.costUsd));
      // 这天的收入和上游成本（账本里的数，每天一行的毛利、柱状图用）；固定成本的上游成本记 0，和行上同一个口径
      slot.revenueUsd = add(slot.revenueUsd, finite(fact.revenueUsd));
      slot.costUsd = add(slot.costUsd, fact.costBasis === "fixed" ? 0 : finite(fact.costUsd));
      slot.costMain = add(slot.costMain, fact.costBasis === "fixed" ? 0 : costInMainUnit(finite(fact.costUsd), fact.costRate, fact.revenueRate));
      // 人民币：每天按那天这个上游结账时记下的汇率换（账本记着；没记的按这一行现在的汇率），换过上游的，换之前的日子按旧上游的汇率；任一边没有汇率这天不给人民币数
      const rateIn = finite(fact.revenueRate) ?? 1, rateCost = finite(fact.costRate) ?? 1;
      const usdIn = finite(fact.revenueUsd) ?? 0, usdCost = fact.costBasis === "fixed" ? 0 : finite(fact.costUsd) ?? 0;
      if (rateIn > 0 && (rateCost > 0 || usdCost === 0)) { slot.revenueCny = (slot.revenueCny ?? 0) + usdIn * rateIn; slot.costCny = (slot.costCny ?? 0) + usdCost * (rateCost > 0 ? rateCost : 0); } else slot.cnyOff = true;
      row.perDay.set(day, slot);
    }
    rowsByKey.set(rowKey, row);
  }

  // 每条绑定这天的成本汇率（人民币换算用）：已固定的天取账本记的，没有取这条绑定现在的；固定成本的上游成本是 0，汇率随便
  const costRateOf = (rule, day) => {
    const result = resultOfRule.get(rule.id);
    return day < today ? finite(facts.get(rule.id)?.get(day)?.costRate) ?? 1 : finite(result?.rates?.cost?.cnyPerUsd) ?? 1;
  };
  const incomeRateOf = (rule, day) => day < today ? finite(facts.get(rule.id)?.get(day)?.revenueRate) ?? 1 : finite(resultOfRule.get(rule.id)?.rates?.income?.cnyPerUsd) ?? 1;
  // 整页按天：一天已固定 = 过去的日子、每条算进来的绑定都有账本行；今天 = 今天；其余还在读取
  // （那天还没开始算的绑定不要求有账本行）
  const allRules = results.map((item) => item.rule);
  // stickyDays：ruleId → Map(day → 原因码)，永远不固定的日子（换 Key 冲突期、自营站点没记收费记录那段）：不当成「还在读取」，也不拦住整页到不了「全固定」
  const isSticky = (id, day) => stickyDays.get(id)?.has(day) ?? false;
  const dayState = (day) => {
    if (day === today) return "today";
    if (day > today) return "future";
    // 这天有几条绑定在算（开始算以前、解绑以后、两次绑定中间没绑着的天，一条都没有：不算还在读取，也不让页面因此每 10 秒再要一次）；
    // 都在算的绑定（不只是算进来的）这天都有账才算已固定，有一条没固定（读不到、还在等账单）这天就不写已固定
    const cover = allRules.filter((rule) => covers(rule, day));
    if (!cover.length) return "none";
    // 需处理的绑定、这天又没有账：行上有自己的标记，不拦住这天的「已固定」；没固定又没有标记的（读不到、还在等账单）才拦
    const needsAction = (rule) => results.find((item) => item.rule.id === rule.id)?.displayStatus?.state === "action";
    const due = cover.filter((rule) => !isSticky(rule.id, day) && !(needsAction(rule) && !facts.get(rule.id)?.has(day)));
    if (!due.length) return cover.some((rule) => isSticky(rule.id, day)) ? "excluded" : "reading";
    return due.every((rule) => facts.get(rule.id)?.has(day)) ? "fixed" : "reading";
  };
  const dayCounts = { fixed: 0, reading: 0, today: 0 };
  for (const day of labels) { const state = dayState(day); if (state in dayCounts) dayCounts[state] += 1; }
  const excludedCount = labels.filter((day) => dayState(day) === "excluded").length;
  if (excludedCount) dayCounts.excluded = excludedCount;

  // 每天的实付成本合计（成本估算「每天的上游成本」用，只加算进利润的行）：已固定的日子取账本里那天的数，
  // 今天用实际读取的金额；各绑定按各自的汇率折算（没设按 1:1）
  const dailyIncome = new Map(labels.map((day) => [day, { day, incomeCny: 0 }]));
  const knownDays = new Set(), pendingDays = new Set();
  const dailyCost = new Map(labels.map((day) => [day, { day, actualCostUsd: 0, actualCostCny: 0, actualCostMain: 0 }]));
  // cny：已固定的天用那天按结账时记的汇率换好的数（slot.costCny，换上游前的日子是旧上游的）；没有（没记汇率）和今天按这一行现在的汇率折
  const addDaily = (day, usd, rate, cny = null) => { const slot = dailyCost.get(day); if (!slot || !usd) return; slot.actualCostUsd += usd; slot.actualCostCny += cny != null ? cny : rate > 0 ? usd * rate : usd; };

  // 每行的差额（只算已固定的日子）、每天小格
  const rows = [...rowsByKey.values()].map((row) => {
    // 已解绑的绑定解绑那天以后不再算；这天这一行有几条绑定在算（少一条没固定就算还在读取）
    row.bound = row.rules.some((rule) => rule.archivedAtMs == null);
    row.unboundOn = row.bound ? null : row.rules.map(archivedDay).sort().at(-1) ?? null;
    const dueCount = (day) => row.rules.filter((rule) => covers(rule, day)).length;
    // 这一行有一条绑定这天永远不固定：这天不进这一行的合计、差额，小格单独标（原因从状态行来）
    const stickyReasonOf = (day) => { for (const id of row.ruleIds) { const code = stickyDays.get(id)?.get(day); if (code) return code; } return null; };
    const rowDays = labels.filter((day) => (row.startedOn == null || day >= row.startedOn) && (row.unboundOn == null || day <= row.unboundOn) && dueCount(day) > 0 && !stickyReasonOf(day));
    // 这一行合用一把 Key 的几条绑定里，这天是不是每条都有账本行（少一条就算还在读取，不能只看「有没有任何一条」审核 #126 M1）
    const complete = (day) => { const slot = row.perDay.get(day); return !!slot && slot.rules === dueCount(day); };
    // 每一天的小格（多天柱状图用）：范围里每一天，最多 31 天，取最后的
    const dailyDays = labels.slice(-PROFIT_DAILY_MAX_DAYS);
    // 当天的数只用当天的读取结果。历史按绑定、按业务日先折算，再汇总。
    const liveDue = labels.includes(today) ? row.rules.filter((rule) => covers(rule, today)) : [];
    const live = liveDue.map((rule) => liveResults ? liveResults.get(rule.id) : singleDay ? resultOfRule.get(rule.id) : null);
    row.todayCounted = live.length > 0 && live.every((item) => item && (item.rates?.costBasis === "fixed" || item.rates?.cost?.source !== "pending") && countsInSummary(item)
      && incomeOf(item) != null && actualCostOf(item) != null && readsDay(item, today, false));
    const liveSum = (valueOf) => row.todayCounted ? sum(live.map(valueOf)) : null;
    const todayIncome = liveSum(incomeOf);
    const todayCost = liveSum(actualCostOf);
    const todayIncomeCny = liveSum((item) => incomeOf(item) * (item.rates?.income?.cnyPerUsd ?? 1));
    const todayCostCny = liveSum((item) => actualCostOf(item) * (item.rates?.cost?.cnyPerUsd ?? 1));
    const liveCostMain = liveSum((item) => costInMainUnit(actualCostOf(item), item.rates?.cost?.cnyPerUsd, item.rates?.income?.cnyPerUsd));
    const fixedLabels = rowDays.filter((day) => day < today && complete(day));
    if (singleDay && !fixedLabels.length && !row.todayCounted && labels[0] < today && !row.attention && rowDays.length) {
      row.reading = true;
    }
    row.counted = fixedLabels.length > 0 || row.todayCounted;
    row.incomeUsd = row.counted ? sum(fixedLabels.map((day) => row.perDay.get(day).revenueUsd)) + (todayIncome ?? 0) : null;
    row.actualCostUsd = row.counted ? sum(fixedLabels.map((day) => row.perDay.get(day).costUsd)) + (todayCost ?? 0) : null;
    row.grossProfitUsd = row.counted ? row.incomeUsd - row.actualCostUsd : null;
    if (countedDaysByRule) for (const rule of row.rules) {
      countedDaysByRule.set(rule.id, new Set([
        ...fixedLabels.filter((day) => covers(rule, day)),
        ...(row.todayCounted && covers(rule, today) ? [today] : []),
      ]));
    }
    if (row.counted) {
      for (const day of fixedLabels) {
        const slot = row.perDay.get(day);
        addDaily(day, slot.costUsd, null, slot.costCny);
      }
      addDaily(today, todayCost, null, todayCostCny);
    }
    const daily = dailyDays.map((day) => {
      const fixed = complete(day), slot = fixed ? row.perDay.get(day) : null;
      const sticky = day < today ? stickyReasonOf(day) : null;
      // 今天：底（今天的现读）需处理时今天不算进来，这格写需处理（不是实时），没有数
      const todayBlocked = day === today && row.attention && !row.todayCounted;
      const state = (row.startedOn != null && day < row.startedOn) || (row.unboundOn != null && day > row.unboundOn) || dueCount(day) === 0 ? "notStarted" : todayBlocked ? "attention" : day === today ? "today" : day > today ? "future" : sticky ? "attention" : fixed ? "fixed" : row.attention ? "attention" : "reading";
      // 这天的收入、上游成本、毛利（美元原币，页面按汇率换算）：已固定的取账本，今天取上面算的，其余没有
      const incomeUsd = state === "fixed" ? slot?.revenueUsd ?? null : state === "today" ? todayIncome : null;
      const actualCostUsd = state === "fixed" ? slot?.costUsd ?? null : state === "today" ? todayCost : null;
      const grossUsd = incomeUsd != null && actualCostUsd != null ? incomeUsd - actualCostUsd : null;
      const incomeCny = state === "fixed" ? (slot && !slot.cnyOff ? slot.revenueCny ?? null : null) : state === "today" ? todayIncomeCny : null;
      const actualCostCny = state === "fixed" ? (slot && !slot.cnyOff ? slot.costCny ?? null : null) : state === "today" ? todayCostCny : null;
      const actualCostMain = state === "fixed" ? slot?.costMain ?? null : state === "today" ? liveCostMain : null;
      return { day, state, ...(sticky && { reason: sticky }), incomeUsd, actualCostUsd, grossUsd, incomeCny, actualCostCny, actualCostMain };
    });
    // 这一行范围合计的人民币数 = 范围里每天的人民币数相加（已固定的天用那天记的汇率，今天用现在的）；和美元合计对不上、或任一天没有汇率就不给，页面退回按这一行现在的汇率换
    const cnyOf = (usdTotal, usdField, cnyField) => {
      if (!row.counted || usdTotal == null) return null;
      let usd = 0, cny = 0;
      for (const day of labels) {
        const fixed = day < today && complete(day) && !stickyReasonOf(day), slot = fixed ? row.perDay.get(day) : null;
        if (fixed) { if (!slot || slot.cnyOff || slot[cnyField] == null) return null; usd += slot[usdField] ?? 0; cny += slot[cnyField]; }
        else if (day === today && row.todayCounted) { const t = usdField === "revenueUsd" ? [todayIncome, todayIncomeCny] : [todayCost, todayCostCny]; if (t[0] == null || t[1] == null) return null; usd += t[0]; cny += t[1]; }
      }
      return Math.abs(usd - usdTotal) <= 1e-6 * Math.max(1, Math.abs(usdTotal)) ? cny : null;
    };
    const incomeCnyTotal = cnyOf(row.incomeUsd, "revenueUsd", "revenueCny"), actualCostCnyTotal = cnyOf(row.actualCostUsd, "costUsd", "costCny");
    // 没算进来的天数：整行不算时是这一行开始算以后的全部日子；算进来的行里是被挡掉的天（需处理、永远不固定）
    const blockedDays = labels.filter((day) => (row.startedOn == null || day >= row.startedOn) && (row.unboundOn == null || day <= row.unboundOn) && stickyReasonOf(day) && day < today);
    const todayExcluded = row.counted && labels.includes(today) && row.attention && !row.todayCounted && (row.startedOn == null || today >= row.startedOn); // 算进来的行里今天需处理：今天这一天也没算进来
    const excludedDays = row.counted ? blockedDays.length + (todayExcluded ? 1 : 0) : rowDays.length;
    // 底没有需处理、只是中间某天被挡：行上补一件需处理（感叹号），内容按被挡那天的原因码来
    if (!row.attention && blockedDays.length) {
      const day = blockedDays[0], ruleId = row.ruleIds.find((id) => stickyDays.get(id)?.get(day)), result = results.find((item) => item.rule.id === ruleId);
      const attention = result ? blockedAttention(result.rule, day, stickyDays.get(ruleId).get(day), { tz, now }) : null;
      if (attention) row.attention = attention;
    }
    // 重算后少了一半多 / 太早没自动重算的天：账本里有这天的数，已经算进来了，行上仍亮需处理（确认以后再换）
    if (!row.attention) {
      const heldDay = labels.find((day) => row.ruleIds.some((id) => heldDays.get(id)?.has(day)));
      const heldId = heldDay && row.ruleIds.find((id) => heldDays.get(id)?.has(heldDay));
      const heldResult = heldId ? results.find((item) => item.rule.id === heldId) : null;
      const attention = heldResult ? blockedAttention(heldResult.rule, heldDay, heldDays.get(heldId).get(heldDay), { tz, now }) : null;
      if (attention) row.attention = attention;
    }
    // 已解绑的行：没有需处理和提示（数照读）
    if (!row.bound) { row.attention = null; row.notice = null; }
    const grossMarginRate = row.counted && row.incomeUsd > 0 && row.grossProfitUsd != null ? row.grossProfitUsd / row.incomeUsd : null;
    // 每把 Key 的数（keyData 由 server 给；没给就是空）。这天的渠道收入：已固定的取这天各条绑定的账本，今天取上面算的 todayIncome
    const keys = keyData ? rowKeysOf({ row, labels, today, covers, keyData, facts, stationOf, stickyReasonOf,
      incomeOfDay: (day) => (day === today ? todayIncome : complete(day) ? row.perDay.get(day)?.revenueUsd ?? null : null),
      incomeCnyOfDay: (day) => (day === today ? todayIncomeCny : complete(day) ? (row.perDay.get(day)?.cnyOff ? null : row.perDay.get(day)?.revenueCny ?? null) : null),
      costRateOf, incomeRateOf, resultOfRule, liveResults }) : [];
    // 看今天时给「最近 1 小时有收入」（server 记的、不另读站点）；别的范围 null
    const lastSaleAt = lastSaleOf ? lastSaleOf(row.ruleIds) : null;
    const { perDay, todayCounted, timezone, rules, ...plain } = row;
    for (const day of labels) {
      if (dueCount(day) === 0) continue;
      const known = row.counted && (day === today ? row.todayCounted : complete(day) && !stickyReasonOf(day));
      if (known) {
        knownDays.add(day);
        dailyIncome.get(day).incomeCny += day === today ? todayIncomeCny : row.perDay.get(day).revenueCny;
      } else pendingDays.add(day);
    }
    const actualCostMain = row.counted ? sum(fixedLabels.map((day) => row.perDay.get(day).costMain)) + (liveCostMain ?? 0) : null;
    if (row.counted) {
      for (const day of fixedLabels) dailyCost.get(day).actualCostMain += row.perDay.get(day).costMain;
      if (row.todayCounted) dailyCost.get(today).actualCostMain += liveCostMain;
    }
    const billingComplete = labels.every((day) => dueCount(day) === 0 || day > today
      || (day === today ? row.todayCounted : complete(day) && !stickyReasonOf(day)));
    return { ...plain, actualCostMain, incomeCny: incomeCnyTotal != null && actualCostCnyTotal != null ? incomeCnyTotal : null, actualCostCny: incomeCnyTotal != null && actualCostCnyTotal != null ? actualCostCnyTotal : null, grossMarginRate, keys, lastSaleAt, activeNow: lastSaleOf ? activeNowOf(lastSaleAt, now) : null, daily, excludedDays, billingComplete };
  });

  for (const day of pendingDays) if (!knownDays.has(day)) {
    dailyIncome.get(day).incomeCny = null;
    dailyCost.set(day, { day, actualCostUsd: null, actualCostCny: null, actualCostMain: null });
  }
  // 整页
  const counted = rows.filter((row) => row.counted);
  const pageTotals = { incomeUsd: counted.length ? sum(counted.map((row) => row.incomeUsd ?? 0)) : null, actualCostUsd: counted.length ? sum(counted.map((row) => row.actualCostUsd ?? 0)) : null,
    grossProfitUsd: counted.length ? sum(counted.map((row) => row.grossProfitUsd ?? 0)) : null, grossMarginRate: null };
  pageTotals.grossMarginRate = pageTotals.incomeUsd > 0 && pageTotals.grossProfitUsd != null ? pageTotals.grossProfitUsd / pageTotals.incomeUsd : null;
  const channelCount = (list) => sum(list.map((row) => row.channels.length));
  const counts = { channels: channelCount(rows), countedChannels: channelCount(counted), attentionChannels: channelCount(rows.filter((row) => row.attention)) };
  // 行的顺序：毛利从大到小（页面自己还会按默认排法再排一次）
  rows.sort((a, b) => (b.grossProfitUsd ?? -Infinity) - (a.grossProfitUsd ?? -Infinity));
  return { range: { preset: window.preset ?? null, startMs: window.startMs, endMs: window.endMs, timezone: tz }, today, dayCounts, pageTotals, dailyIncome: [...dailyIncome.values()], dailyCost: [...dailyCost.values()], counts, gapThreshold: { ...threshold }, rows };
}

/**
 * 范围里的固定成本和没设汇率的固定上游——读固定成本的地方只有这一个函数（每日利润页；运营总览、自营业务以后也用它）。
 * 固定成本按天平摊；未配置采购系数按 1，main 按主站当天保存的系数换算。
 *   - 已固定的日子（整天，表里有这一行）：只认 fixedDays（reconciliation_fixed_cost_days）里的行，不看上游现在是什么计法、归档没有、算不算进利润，
 *     也不看账本、不回退到现在的购买记录：basis 是 fixed 的记那天的人民币金额和汇率，usage / excluded 记 0（不另扣）；
 *   - 今天和表里没有这一行的日子（还没固定）：固定成本的上游（stations）按现在的购买记录和汇率摊，今天只摊到现在；
 *     账本里那天是按用量算的（任一条绑定的成本计法不是 fixed）不摊，一个上游一天只记一次（审核 #126 M3）；
 *   - 自营站点碰到过关着收费记录的那一段的日子（R2）：这天的收入不算进毛利，固定成本也不扣，不然净利会偏低（决定记录 58）；用这个上游的绑定判断。
 * 返回 usd（各天按各自记下的汇率折）和 cny（各天人民币原值直接相加，显示人民币时用它，不再来回折）。
 * stations：现在固定成本的上游；results：这一页每条绑定的结果（rule 里有 id、upstreamStationId、ownStationId）；
 * stickyDays：永远不固定的日子（毛利里去掉了的）；dayFacts：listLedgerDayFacts；fixedDays：listFixedCostDays（所有上游）；offPeriodsOf(ownStationId)：自营站点关着收费记录的时间段。
 * incomeRateOfDay(day)：主站额度用当日售价系数折算，和采购侧用于折算 usd 的系数分别提供。
 */
export function fixedCostOfRange({ stations = [], nameOf = () => null, results = [], labels = [], window, now, tz, dayFacts = [], fixedDays = [], includedOn = () => null, offPeriodsOf = () => [], stickyDays = new Map(), incomeRateOfDay = () => 1,
  purchaseSourceOf = (fact) => fact.purchaseStationId ?? fact.billedStationId }) {
  let usd = 0, cnyTotal = 0, main = 0;
  const items = new Map();
  const factOf = new Map(dayFacts.map((item) => [`${item.ruleId}:${item.billDate}`, item]));
  const recorded = new Map(fixedDays.map((item) => [`${item.stationId}:${item.billDate}`, item]));
  const boundOf = (stationId) => results.filter((row) => String(row.rule.upstreamStationId) === String(stationId));
  const add = (stationId, cny, rate, day) => {
    if (!cny) return;
    items.set(stationId, (items.get(stationId) || 0) + cny);
    cnyTotal += cny;
    main += cny / incomeRateOfDay(day);
    usd += cny / (rate ?? 1);
  };
  const offDay = (stationId, startMs, endMs) => boundOf(stationId).some(({ rule }) => {
    const start = Math.max(startMs, rule.rotationStartMs ?? startMs), end = Math.min(endMs, rule.rotationEndMs ?? endMs);
    if (start >= end) return false;
    const overlap = consumeLogOffOverlap(offPeriodsOf(rule.ownStationId), { startMs: start, endMs: end });
    return overlap.open || overlap.closed;
  });
  const stickyDay = (stationId, day) => {
    const started = boundOf(stationId).filter(({ rule }) => {
      const on = ruleStartedOn(rule, tz);
      return (on == null || on <= day) && (rule.rotationEndMs == null || day <= dayKeyInTz(rule.rotationEndMs - 1, rule.timezone || tz));
    });
    return started.length > 0 && started.every((row) => stickyDays.get(row.rule.id)?.has(day));
  };
  const stationIds = new Set(fixedDays.map((item) => String(item.stationId)));
  for (const day of labels) {
    const fullStartMs = dayStartInTz(day, tz), fullEndMs = shiftedDayStartInTz(fullStartMs, 1, tz);
    const dayStartMs = Math.max(fullStartMs, window.startMs);
    const dayEndMs = Math.min(fullEndMs, window.endMs, now);
    if (dayEndMs <= dayStartMs) continue;
    const full = dayStartMs === fullStartMs && dayEndMs === fullEndMs;
    // 表里已经固定的行：所有上游
    for (const id of stationIds) {
      const row = full ? recorded.get(`${id}:${day}`) : null;
      if (!row || row.basis !== "fixed" || includedOn(id, day) === false || offDay(id, dayStartMs, dayEndMs) || stickyDay(id, day)) continue;
      add(id, row.costCny, row.costRate, day);
    }
    // 还没固定的日子：现在固定成本的上游按现在的设置算
    for (const station of stations) {
      if (full && recorded.has(`${station.id}:${day}`)) continue;
      if (!(includedOn(station.id, day) ?? (station.includeInProfit !== false))) continue;
      if (offDay(station.id, dayStartMs, dayEndMs) || stickyDay(station.id, day)) continue;
      if (boundOf(station.id).some((row) => {
        const fact = factOf.get(`${row.rule.id}:${day}`);
        return fact && (purchaseSourceOf(fact) ?? station.id) === station.id && fact.costBasis !== "fixed";
      })) continue;
      const rate = rateSnapshotOf(station);
      add(station.id, amortizeFixedCost(purchasesOf(station), { startMs: dayStartMs, endMs: dayEndMs, tz }).exact, rate.cnyPerUsd, day);
    }
  }
  return { usd, cny: cnyTotal, main, rateUnset: [], items: [...items].map(([stationId, cny]) => ({ stationId, name: nameOf(stationId), mode: "fixed", cny })) };
}
