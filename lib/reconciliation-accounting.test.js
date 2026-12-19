import test from "node:test";
import assert from "node:assert/strict";
import { accountingBasis, calculationFromAmounts, currentAccountingRules, matchesAccountingBasis, relatedAccountingRules } from "./reconciliation-accounting.js";

const rule = (id, channels, key, { archived = false, namespace = "own-account" } = {}) => ({ id, ownStationId: "own", canonicalKey: key,
  ownSource: { namespaceKey: namespace }, channels: channels.map((channelId) => ({ channelId })), enabled: !archived, archivedAt: archived ? "2026-11-30" : null });

test("旧版停算后未确认的换 Key 只作历史提示，当前绑定仍可确认换 Key", () => {
  const keyIssue = { code: "KEY_ROTATION_TIME_REQUIRED", sinceMs: 1200, lastConfirmedAtMs: 1000 };
  const old = { ...rule("old", [59, 90], "vt", { archived: true }), keyIssue };
  const live = { ...rule("live", [60], "as"), keyIssue };
  const [history, current] = currentAccountingRules([old, live]);
  assert.deepEqual(history.keyIssue, { ...keyIssue, code: "KEY_ROTATION_UNRESOLVED", sinceMs: 1000 });
  assert.equal(current.keyIssue.code, "KEY_ROTATION_TIME_REQUIRED");
  assert.equal(old.keyIssue.code, "KEY_ROTATION_TIME_REQUIRED");
});

test("当前关系只替代重复的渠道，未被替代的历史渠道保留，Key 成本只计一次", () => {
  const old = rule("old", [1, 22, 57], "key-335", { archived: true });
  const live = rule("live", [1, 22], "key-335");
  const unrelated = rule("unrelated", [42], "key-334", { archived: true });
  const selected = currentAccountingRules([old, unrelated, live]);
  assert.deepEqual(selected.map((item) => item.id), ["old", "unrelated", "live"]);
  assert.deepEqual(selected.find((item) => item.id === "old").accountingScope.channels.map((item) => item.channelId), [57]);
  assert.equal(selected.find((item) => item.id === "old").accountingScope.costRuleId, "live");
  assert.equal(selected.find((item) => item.id === "live").accountingScope.costRuleId, "live");
  assert.deepEqual(live.channels.map((item) => item.channelId), [1, 22]);
});

test("A→B→A 只采用当前关系，操作顺序和绑定编号不改变结果", () => {
  const a = rule("a", [1], "key-a"), b = rule("b", [1], "key-b", { archived: true });
  assert.deepEqual(currentAccountingRules([b, a]), [a]);
  assert.deepEqual(currentAccountingRules([a, b]), [a]);
  assert.deepEqual(calculationFromAmounts(10, 30), { differenceUsd: 20, profitUsd: 20, riskDifferenceUsd: null, marginRate: 2 / 3 });
});

test("自营站点换账号后，相同渠道编号不会抹掉原账号的账单", () => {
  const old = rule("old", [1], "key-a", { archived: true, namespace: "old-account" });
  const live = rule("live", [1], "key-b", { namespace: "new-account" });
  assert.deepEqual(currentAccountingRules([old, live]), [old, live]);
});

test("更正范围包括修改前后的关联组，不波及无关上游", () => {
  const before = rule("edited", [1, 2], "key-a");
  const after = rule("edited", [2], "key-a"), moved = rule("moved", [1], "key-b"), other = rule("other", [42], "key-c");
  assert.deepEqual(relatedAccountingRules([after, moved, other], [after, before]).map((item) => item.id).sort(), ["edited", "moved"]);
});

test("读取失败保留未知金额，不能用零成本制造毛利", () => {
  assert.deepEqual(calculationFromAmounts(null, 100), { differenceUsd: null, profitUsd: null, riskDifferenceUsd: null, marginRate: null });
  assert.equal(calculationFromAmounts(10, 100, [{ code: "OWN_BILLING_UNAVAILABLE" }]).profitUsd, null);
  assert.equal(calculationFromAmounts(0, 100, [{ code: "UPSTREAM_DATA_UNAVAILABLE", reference: true }]).profitUsd, 100);
});

test("来源身份独立于渠道顺序和读取时间，换 Key 或渠道集合必须变化", () => {
  const a = rule("a", [1, 22], "key-a"), b = rule("a", [22, 1], "key-a");
  assert.equal(accountingBasis(a), accountingBasis(b));
  assert.notEqual(accountingBasis(a), accountingBasis(rule("a", [1, 22], "key-b")));
  assert.notEqual(accountingBasis(a), accountingBasis(rule("a", [22], "key-a")));
});

test("最后使用的关系停止后，被替代的旧关系不能重新进入汇总", () => {
  const old = rule("old", [1, 22, 57], "key-a", { archived: true });
  const last = { ...rule("last", [1, 22], "key-b", { archived: true }), archivedAt: "2026-12-01" };
  const other = rule("other", [42], "key-c", { archived: true });
  const selected = currentAccountingRules([old, last, other]);
  assert.deepEqual(selected.map((item) => [item.id, item.accountingScope.channels.map((channel) => channel.channelId)]), [["old", [57]], ["last", [1, 22]], ["other", [42]]]);
});

test("真实轮换保留旧时段；只有换 Key 当天的完整旧日账需要重新核对", () => {
  const cut = Date.parse("2026-11-30T14:00:00Z");
  const old = { ...rule("a", [1], "K1", { archived: true }), rotationEndMs: cut, archivedAtMs: cut, timezone: "UTC" };
  const current = { ...rule("b", [1], "K2"), rotationStartMs: cut, timezone: "UTC" };
  const [first, next] = currentAccountingRules([old, current]);
  const oldBasis = accountingBasis(old);
  assert.ok(matchesAccountingBasis(first, oldBasis, "2026-11-29"));
  assert.equal(matchesAccountingBasis(first, oldBasis, "2026-11-30"), false);
  assert.equal(matchesAccountingBasis(first, oldBasis, "2026-12-01"), false);
  assert.ok(matchesAccountingBasis(next, accountingBasis(next), "2026-12-01"));
  assert.equal(accountingBasis(next, "2026-11-29"), null);
  assert.deepEqual([first.accountingScope.costRuleId, next.accountingScope.costRuleId], ["a", "b"]);
  const middle = { ...current, archivedAtMs: cut + 86400000, archivedAt: "2026-12-01", enabled: false, rotationEndMs: cut + 86400000 };
  const restored = { ...rule("c", [1], "K1"), rotationStartMs: cut + 86400000 };
  assert.deepEqual(currentAccountingRules([old, middle, restored]).map((item) => item.accountingScope.costRuleId), ["a", "b", "c"]);
});

test("后来复用的 Key 不继承已停算历史，也不能成为旧账的成本归属", () => {
  const first = Date.parse("2026-09-01T00:00:00Z"), stop = Date.parse("2026-09-02T15:00:00Z");
  const reusedAt = Date.parse("2026-11-30T10:00:00Z");
  const stopped = { ...rule("old", [1], "K", { archived: true }), archivedAt: new Date(stop).toISOString(),
    archivedAtMs: stop, boundAtMs: first, billingEffectiveFrom: first, billingPolicy: "immediate", timezone: "UTC" };
  const reused = { ...rule("new", [2], "K"), boundAtMs: reusedAt, billingEffectiveFrom: reusedAt, billingPolicy: "immediate", timezone: "UTC" };
  for (const old of [stopped, { ...stopped, rotationEndMs: stop }]) {
    const [before, next] = currentAccountingRules([old, old.rotationEndMs == null ? { ...reused, rotationStartMs: reusedAt } : reused]);
    assert.deepEqual([before.accountingScope.costRuleId, next.accountingScope.costRuleId], ["old", "new"]);
    assert.equal(matchesAccountingBasis(before, accountingBasis(old), "2026-09-01"), true);
    assert.equal(next.accountingScope.historyFromMs, reusedAt);
    assert.deepEqual(relatedAccountingRules([before, next], [next]).map((item) => item.id), ["new"]);
  }
});

test("同 Key 的两条停算绑定按较早停算时刻断开，关联与遍历方向无关", () => {
  const a = { ...rule("a", [1], "K", { archived: true }), boundAtMs: Date.parse("2026-11-29") };
  const b = { ...rule("b", [2], "K", { archived: true }), archivedAtMs: Date.parse("2026-12-02"), boundAtMs: Date.parse("2026-12-01") };
  assert.deepEqual(relatedAccountingRules([a, b], [a]), [a]);
  assert.deepEqual(relatedAccountingRules([a, b], [b]), [b]);
});

test("补录的后继起点早于停算也不能接管旧规则此前的成本", () => {
  const stop = Date.parse("2026-11-30T14:00:00Z");
  const old = { ...rule("old", [1], "K", { archived: true }), archivedAtMs: stop };
  const next = { ...rule("next", [2], "K"), rotationStartMs: stop - 2 * 3600000 };
  assert.deepEqual(currentAccountingRules([old, next]).map((item) => item.accountingScope.costRuleId), ["old", "next"]);
});
