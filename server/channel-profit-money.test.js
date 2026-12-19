// 按渠道开始 / 停止算利润的钱（K2c-1）：真接入向导 + 真对账模块（内存仓库）+ 假上游，走 channel-profit 的 start / stop，逐天核——
// 每天所有行（含已归档的）的成本之和 = 各 Key 当天（按下限和整天规则该算的那部分）用量之和。
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../db/store.js";
import { createReconciliationModule, startReconciliationPolling } from "./reconciliation.js";
import { createChannelOnboardingModule } from "./channel-onboarding.js";
import { MemoryReconciliationRepository } from "./test-support/reconciliation-memory-repository.js";
import { MemoryOwnLogStore } from "./test-support/own-log-memory-store.js";
import { createUpstreamKeyLogReader } from "./upstream-key-log.js";
import { createFakeSub2Api } from "./test-support/fake-sub2api.js";
import { createChannelProfitModule } from "./channel-profit.js";
import { verifyChannelKeyScope } from "./key-binding.js";
import { canonicalBillingKey } from "../lib/reconciliation-scope-policy.js";
import { reconciliationAccountingStart, reconciliationIssue } from "../lib/reconciliation-contract.js";

const SH = (iso) => Date.parse(`${iso}+08:00`);
const KEY_AGENT_SECRET = "K7m2-xP9q" + "R4t".repeat(10);
const DAY = 86400;

async function setup(t, { upstreamType, keys = [9, 10, 11, 12], channelKey = { 1: 9, 2: 9, 3: 9, 4: 10, 5: 11, 6: 12 }, windows = {}, elsewhere = {}, rates = {}, noAgent = false, standardRatio = null, tokenGroups = {}, groupRatios = { g1: 1 }, secondKeys = null, channelCount = 7, upstreamLogs = null }) {
  const state = { now: SH("2026-10-10T09:00:00"), keyStatuses: {}, hiddenKeys: new Set(), deniedKeyBills: new Set() };
  t.mock.method(Date, "now", () => state.now);
  // windows[keyId] = [fromMs, toMs)：这把 Key 有用量的时段（每秒 1 美元）；没给就是一直在用
  const used = (keyId, fromMs, toMs) => { const [a, b] = windows[keyId] || [-Infinity, Infinity]; return Math.max(0, Math.min(toMs, b, state.now) - Math.max(fromMs, a)) / 1000 * (rates[keyId] ?? 1); };
  const fake = upstreamType === "sub2api" ? createFakeSub2Api({ keys: keys.map((id) => ({ id, name: `Key ${id}` })),
    dayUsageUsd: (id, day) => { const start = SH(`${day}T00:00:00`); return used(Number(id), start, start + DAY * 1000); }, now: () => state.now,
    // standardRatio：标准计费（total_cost）= 实际扣除 × 这个数（倍率 = 实际 ÷ 标准）；不给就和实际扣除一样
    standardUsd: standardRatio ? (id, day) => { const start = SH(`${day}T00:00:00`); return used(Number(id), start, start + DAY * 1000) * standardRatio; } : undefined }) : null;
  const reply = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push(`${url.host}${url.pathname}`);
    if (url.host === "up.test" || (secondKeys && url.host === "up2.test")) {
      const ids = url.host === "up.test" ? keys : secondKeys;
      if (fake) {
        if (url.pathname === "/api/v1/usage/stats" && state.deniedKeyBills.has(Number(url.searchParams.get("api_key_id")))) return reply({ code: 404 }, 404);
        const hit = fake.handle(url);
        if (url.pathname === "/api/v1/keys" && hit) {
          const body = JSON.parse(await hit.text());
          body.data.items = body.data.items.filter((key) => !state.hiddenKeys.has(key.id)).map((key) => ({ ...key, status: state.keyStatuses[key.id] ?? key.status }));
          body.data.total = body.data.items.length;
          return reply(body);
        }
        return hit ?? reply({ code: 404 }, 404);
      }
      if (url.pathname === "/api/user/self") return reply({ success: true, data: { id: 42, quota: 100, used_quota: 1 } });
      if (url.pathname === "/api/status") return reply({ success: true, data: { quota_per_unit: 100 } });
      if (url.pathname === "/api/user/self/groups") return reply({ success: true, data: Object.fromEntries(Object.entries(groupRatios).map(([group, ratio]) => [group, { ratio }])) });
      if (url.pathname === "/api/token/") return reply({ success: true, data: { total: ids.filter((id) => !state.hiddenKeys.has(id)).length, items: ids.filter((id) => !state.hiddenKeys.has(id)).map((id) => ({ id, user_id: 42, name: `Key ${id}`, status: state.keyStatuses[id] ?? 1, group: tokenGroups[id] ?? "g1", cross_group_retry: false })) } });
      if (upstreamLogs && ["/api/log/self", "/api/log/self/stat"].includes(url.pathname) && !url.searchParams.get("token_name")) {
        const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp"));
        const items = upstreamLogs.filter((row) => row.created_at >= start && row.created_at <= end);
        return reply({ success: true, data: url.pathname === "/api/log/self" ? { total: items.length, items } : { quota: items.reduce((sum, row) => sum + row.quota, 0) } });
      }
      if (url.pathname === "/api/log/self/stat") {
        // 每把 Key 每秒 1 美元（quota_per_unit 100），一直在用；未来的秒不算
        const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp"));
        const id = Number(String(url.searchParams.get("token_name")).replace("Key ", ""));
        return reply({ success: true, data: { quota: 100 * used(id, start * 1000, (end + 1) * 1000) } });
      }
      return reply({ success: true, data: { quota: 0 } });
    }
    if (url.host === "own.test") {
      if (url.pathname === "/api/user/self") return reply({ success: true, data: { id: 1, quota: 100, used_quota: 1 } });
      if (url.pathname === "/api/status") return reply({ success: true, data: { quota_per_unit: 100 } });
      if (url.pathname === "/api/channel/") return reply({ success: true, data: { total: channelCount, items: Array.from({ length: channelCount }, (_, index) => index + 1).map((id) => ({ id, name: `Channel ${id}`, type: 1, status: 1, base_url: "https://up.test", group: "g1" })) } });
      if (url.pathname === "/api/log/stat" && url.searchParams.get("channel") && !url.searchParams.get("username") && !url.searchParams.get("token_name")) {
        // 收入：每个渠道每秒 2 美元（quota_per_unit 100），一直有；未来的秒不算
        const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp"));
        return reply({ success: true, data: { quota: 200 * Math.max(0, Math.min((end + 1) * 1000, state.now) - start * 1000) / 1000 } });
      }
      if (url.pathname === "/api/option/") return reply({ success: true, data: [{ key: "LogConsumeEnabled", value: "true" }] });
      if (url.pathname === "/api/log/") return reply({ success: true, data: { items: [], total: 0 } });
      if (url.pathname === "/api/user/") { const page = Math.max(1, Number(url.searchParams.get("p") || 1)); const users = [{ id: 1, username: "root", display_name: "Root", role: 100, status: 1 }, { id: 2, username: "alice", display_name: "", role: 1, status: 1 }]; return reply({ success: true, data: { total: users.length, items: page === 1 ? users : [] } }); }
      return reply({ success: true, data: { quota: 0 } });
    }
    return reply({ success: false }, 404);
  });
  const storePool = { query: async () => [[]], getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]], commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(storePool);
  store._metaSecrets.billing_identity_key = "channel-profit-billing-key";
  const own = await store.add({ type: "newapi", baseUrl: "https://own.test", accessToken: "admin", isOwn: true, ...(noAgent ? {} : { keyAgentUrl: "https://own.test/key-agent", keyAgentSecret: KEY_AGENT_SECRET }) });
  const supplier = await store.add(upstreamType === "sub2api" ? { name: "Up", type: "sub2api", baseUrl: "https://up.test", accessToken: "jwt", accountUse: "only_mine" }
    : { name: "Up", type: "newapi", baseUrl: "https://up.test", accessToken: "pat", accountUse: "only_mine" });
  const supplier2 = secondKeys ? await store.add({ name: "Up2", type: "newapi", baseUrl: "https://up2.test", accessToken: "pat2", accountUse: "only_mine" }) : null;
  const persisted = { catalogue: null, links: [] };
  const linkRepo = { getCatalogue: async () => persisted.catalogue, listLinks: async () => structuredClone(persisted.links),
    saveCatalogue: async (value) => { persisted.catalogue = structuredClone(value); },
    saveLinks: async (values) => { persisted.links.push(...structuredClone(values)); return structuredClone(values); } };
  const repository = new MemoryReconciliationRepository({ now: () => state.now });
  const rt = { store, pool: storePool };
  const ownLogStore = new MemoryOwnLogStore();
  const upstreamKeyLog = upstreamLogs ? createUpstreamKeyLogReader({ store: { get: async () => null, put: async () => true } }) : null;
  rt.reconciliation = createReconciliationModule(rt, { repository, ownLogStore, ownLogIngest: false, upstreamKeyLog, identifyKeyBindings: async () => identified(), verifyKeyScope: async (rt, own, ref, ids) => { await verifyChannelKeyScope(rt, own, ref, ids, { identified: identified() }); return null; } });
  rt.channelOnboarding = rt.onboardingSource = await createChannelOnboardingModule(rt, { repository: linkRepo, now: () => state.now, refresh: async () => {} }).load();
  await rt.channelOnboarding.sync();
  const identified = () => ({ ok: true, status: 200, stale: false, fetchedAtMs: state.now, revealIssues: [],
    channels: Object.entries(channelKey).filter(([, tokenId]) => tokenId != null).map(([id, tokenId]) => ({ channelId: Number(id), keyless: false,
      slots: [].concat(tokenId).map((key, index) => ({ index, state: "identified", matches: [{ stationId: elsewhere[key] ?? supplier.id, tokenId: key, tokenName: `Key ${key}`, via: "fingerprint" }] })) })) });
  const inject = () => { const result = identified(); rt._keyAgentIdentifyCache = new Map([[own.id, { at: state.now, result, lastGood: { etag: null, result, snapshotChannels: null, comparedAt: state.now } }]]); };
  const profit = createChannelProfitModule(rt, { identify: async () => identified() });
  // 财务用例先在主站更改真实配置，再通过公开入口绑定；错选不保存由 key-binding.test.js 单独覆盖。
  const setSourceAndSelect = async (input) => { channelKey[input.channelId] = Number(input.tokenId); if (input.upstreamStationId) elsewhere[input.tokenId] = input.upstreamStationId; inject(); return profit.selectKey(input); };
  const correctSourceAndSelect = async (input) => {
    const current = (await rt.reconciliation.listRules()).find((rule) => rule.channels.some((channel) => channel.channelId === input.channelId));
    return setSourceAndSelect(current ? { ...input, changeMode: "correct", expectedRuleId: current.id } : input);
  };
  const at = async (iso) => { state.now = SH(iso); inject(); await rt.channelOnboarding.sync(); };
  const round = async (iso) => { await at(iso); await rt.reconciliation.refreshDue(state.now); };
  const costOn = (day) => repository.tables.ledger.filter((row) => row.bill_date === day);
  return { state, rt, store, own, supplier, supplier2, repository, profit, at, round, costOn, requests, channelKey, used, elsewhere, ownLogStore, setSourceAndSelect, correctSourceAndSelect };
}

test("channel-profit.start 建出的绑定和接入向导直接建的逐项相同（同一输入）", async (t) => {
  const pick = (rule) => ({ tokenId: rule.tokenId, upstream: rule.upstreamStationId, channels: rule.channels.map((c) => c.channelId).sort(), policy: rule.billingPolicy, tz: rule.timezone,
    coverage: rule.coverageDeclaration, costCoverage: rule.costCoverage, from: rule.billingEffectiveFrom, provider: rule.provider, canonical: rule.canonicalKey, floor: rule.accountingFloorMs, enabled: rule.enabled });
  const a = await setup(t, { upstreamType: "newapi" });
  await a.at("2026-10-10T10:00:00");
  await a.profit.start({ ownStationId: a.own.id, channelIds: [1] });
  const viaProfit = (await a.rt.reconciliation.listRules()).map(pick);
  const b = await setup(t, { upstreamType: "newapi" });
  await b.at("2026-10-10T10:00:00");
  const catalogue = b.rt.channelOnboarding.getSourceCatalogue();
  const input = { requestId: "11111111-1111-4111-8111-111111111111", ownStationId: b.own.id, selections: [{ selectionId: "s", stationId: b.supplier.id, monitor: true }],
    groups: [{ groupId: "g", selectionId: "s", channels: [1, 2, 3].map((channelId) => ({ channelId, channelRevision: catalogue.channels.find((c) => c.id === channelId).revision })),
      reconciliation: { tokenId: 9, coverageDeclaration: { answer: "none" } } }] };
  const probe = await b.rt.channelOnboarding.probeBatch(input);
  await b.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  const viaWizard = (await b.rt.reconciliation.listRules()).map(pick);
  assert.deepEqual(viaProfit.map((r) => ({ ...r, upstream: null, canonical: !!r.canonical })), viaWizard.map((r) => ({ ...r, upstream: null, canonical: !!r.canonical })));
});

test("同时点两次开始只建一条绑定；同时停止不报错、每个渠道只记一次不要算", async (t) => {
  const f = await setup(t, { upstreamType: "newapi" });
  await f.at("2026-10-10T10:00:00");
  const both = await Promise.allSettled([f.profit.start({ ownStationId: f.own.id, channelIds: [1] }), f.profit.start({ ownStationId: f.own.id, channelIds: [2] })]);
  assert.ok(both.every((item) => item.status === "fulfilled"));
  assert.equal((await f.rt.reconciliation.listRules()).length, 1, "同一把 Key 的渠道同一组，只建 1 条");
  const stops = await Promise.allSettled([f.profit.stop({ ownStationId: f.own.id, channelIds: [1] }), f.profit.stop({ ownStationId: f.own.id, channelIds: [3] })]);
  assert.ok(stops.every((item) => item.status === "fulfilled"), JSON.stringify(stops.map((item) => item.reason?.code)));
  const optouts = (await f.rt.reconciliation.listChannelOptouts(f.own.id)).map((row) => row.channelId);
  assert.deepEqual([...optouts].sort(), [1, 3]);
  const [remaining] = await f.rt.reconciliation.listRules();
  assert.deepEqual(remaining.channels.map((channel) => channel.channelId), [2]);
  assert.equal(remaining.tokenId, 9);
  await f.round("2026-10-10T10:10:00");
  const refreshed = await f.repository.getRule(remaining.id);
  assert.deepEqual(refreshed.channels.map((channel) => channel.channelId), [2]);
  assert.equal(refreshed.keyIssue.code, "COST_COVERAGE_UNKNOWN");
});

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`A 在算、当天 9 点换 Key，旧 Key 挪给新渠道 B，手动开始 B——一把 Key 一天只算在一个渠道上：换 Key 那天 Key 9 先在 A、后在 B，按当前关系算在 B 上，每天各 Key 的用量只算一次（${upstreamType}）`, async (t) => {
    const SWITCH = SH("2026-10-11T09:00:00");
    const f = await setup(t, { upstreamType, keys: [9, 20, 13], channelKey: { 1: 9, 7: 13 }, windows: { 9: [-Infinity, Infinity], 20: [SWITCH, Infinity], 13: [Infinity, Infinity] } });
    await f.at("2026-10-10T10:00:00");
    const s1 = await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    assert.equal(s1.started.length, 1, JSON.stringify(s1));
    for (const iso of ["2026-10-10T12:00:00", "2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T08:00:00"]) await f.round(iso);
    f.channelKey[1] = 20; f.channelKey[7] = 9; // 9 点：渠道 1 换成 Key 20，Key 9 挪给渠道 7
    await f.round("2026-10-11T09:00:00");
    const ruleA = (await f.rt.reconciliation.listRules())[0];
    assert.equal(ruleA.keyIssue?.code, "KEY_ROTATION_TIME_REQUIRED");
    await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 20 });
    await f.at("2026-10-11T10:00:00");
    const s2 = await f.profit.start({ ownStationId: f.own.id, channelIds: [7] });
    for (const iso of ["2026-10-11T12:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T09:00:00", "2026-10-13T01:00:00", "2026-10-13T09:00:00", "2026-10-14T09:00:00"]) await f.round(iso);
    const rules = await f.rt.reconciliation.listRules({ includeArchived: true });
    const report = [];
    for (const day of ["2026-10-10", "2026-10-11", "2026-10-12"]) {
      const start = SH(`${day}T00:00:00`), end = start + DAY * 1000;
      // Key 9 当前绑定 B：按当前关系算在 B 上，每把 Key 的用量一天只算一次
      const truth = [9, 20, 13].reduce((sum, id) => sum + f.used(id, start, end), 0);
      const rows = f.costOn(day);
      report.push({ day, truth, got: rows.reduce((sum, row) => sum + Number(row.cost_usd || 0), 0), rows: rows.map((row) => `${rules.find((r) => r.id === row.rule_id)?.channels.map((c) => c.channelId)}:${row.cost_usd}`) });
    }
    assert.deepEqual(report.filter((r) => Math.abs(r.got - r.truth) > 1e-6), []);
  });
}

const settle = async (f, list) => { for (const iso of list) await f.round(iso); };
const LATER = ["2026-10-11T12:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T09:00:00", "2026-10-13T01:00:00", "2026-10-13T09:00:00", "2026-10-14T09:00:00"];

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`当天停止后追加到另一把正在用的 Key：立即开始，整天按当前渠道组重算，旧绑定不重复计入（${upstreamType}）`, async (t) => {
    const f = await setup(t, { upstreamType, keys: [9, 30], channelKey: { 1: 9, 6: 30 } });
    await f.at("2026-10-10T10:00:00");
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 6] });
    await settle(f, ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T09:00:00"]);
    await f.at("2026-10-11T10:00:00");
    await f.profit.stop({ ownStationId: f.own.id, channelIds: [6] });
    f.channelKey[6] = 9;
    await f.at("2026-10-11T11:00:00");
    // 追加不再按旧绑定的停止日期判定能不能开始，也不依赖那条历史查询。
    t.mock.method(f.rt.reconciliation, "listRecentlyArchivedRules", async () => { throw new Error("不该查询停止时刻"); });
    assert.equal((await f.profit.status(f.own.id)).channels.find((channel) => channel.channelId === 6).state, "startable");
    const result = await f.profit.start({ ownStationId: f.own.id, channelIds: [6] });
    assert.equal(result.started.length, 1, JSON.stringify(result));
    const rules = await f.rt.reconciliation.listRules();
    assert.equal(rules.length, 1);
    assert.deepEqual(rules[0].channels.map((c) => c.channelId).sort(), [1, 6]);
    await settle(f, ["2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T09:00:00"]);
    const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
    assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual, page.accountingTotals.gross],
      [4 * DAY, DAY, 3 * DAY], "两个渠道的全天收入、当前 Key 的全天成本各算一次");
    assert.equal(page.rows.length, 1, "旧 Key 30 的历史版本不再混入当前合计");
    assert.equal(page.financialSummary.incomeCny, 4 * DAY);
  });
}

// 开始算以来：已固定的日子取账本，只有没固定的日子才向上游现读（审核 2 性能项）
for (const upstreamType of ["newapi", "sub2api"]) {
  test(`开始算以来：数和整段现读一样，但已固定的日子不再向上游读，只读没固定的那几天（${upstreamType}）`, async (t) => {
    const f = await setup(t, { upstreamType, keys: [9], channelKey: { 1: 9 } });
    await f.at("2026-10-10T10:00:00");
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T23:00:00", "2026-10-13T01:00:00", "2026-10-13T09:00:00"]) await f.round(iso);
    const dayStart = (day) => SH(`${day}T00:00:00`);
    const full = await f.rt.reconciliation.queryRules({ preset: "custom", startMs: dayStart("2026-10-10"), endMs: SH("2026-10-13T09:00:00"), noCap: true }, { mode: "evaluate", force: true, origin: "manual" });
    const expected = Number(full.results[0].upstream.amountUsd), expectedIncome = Number(full.results[0].downstream.amountUsd);
    const before = globalThis.fetch.mock.calls.length;
    const page = await f.rt.reconciliation.profitPage({ preset: "since" });
    assert.deepEqual([page.pageTotals.actualCostUsd, page.pageTotals.incomeUsd], [expected, expectedIncome], "收入、上游成本和整段现读一样");
    assert.equal(page.range.preset, "since");
    if (upstreamType === "newapi") {
      const starts = globalThis.fetch.mock.calls.slice(before).map((call) => new URL(String(call.arguments[0]))).filter((url) => url.host === "up.test" && url.pathname === "/api/log/self/stat")
        .map((url) => Number(url.searchParams.get("start_timestamp")) * 1000);
      assert.ok(starts.length > 0 && starts.every((start) => start >= dayStart("2026-10-13")), `只读 10-13（今天）这没固定的一天，读了：${starts.map((start) => new Date(start).toISOString())}`);
    }
  });
}

test("渠道的 Key 换到了另一个已经加了的上游里：从那一刻起这个渠道不算（已经算出来的日子留着），只提示、不进需处理；每日利润表下面写「它的 Key 也在上游「乙」里」", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T08:00:00"]) await f.round(iso);
  const booked = f.costOn("2026-10-10").length;
  assert.equal(booked, 1, "10-10 已经固定");
  const other = await f.store.add({ name: "乙", type: "fixed" });
  f.elsewhere[77] = other.id; f.channelKey[1] = 77; // 9 点：渠道 1 的 Key 换成了乙上游里的 Key 77
  await f.round("2026-10-11T09:00:00");
  const rule = (await f.rt.reconciliation.listRules())[0];
  assert.deepEqual([rule.keyIssue?.code, rule.tokenId], ["SOURCE_BINDING_UNCONFIRMED", 9], "新上游没有可验证的 Key 账单身份，保持未确认而不继续算旧 Key");
  for (const iso of ["2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T09:00:00"]) await f.round(iso);
  assert.equal(f.costOn("2026-10-10").length, 1, "已经算出来的日子留着");
  assert.equal(f.costOn("2026-10-11").length, 0, "从换的那一刻起这个渠道不算，那天不固定");
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-12T09:00:00") });
  assert.deepEqual(page.unsupportedChannels.map((item) => [item.channelId, item.reason, item.upstreamNames]), [[1, "KEY_IN_OTHER_UPSTREAM", ["乙"]]]);
  assert.equal(page.rows[0].attention?.code, "SOURCE_BINDING_UNCONFIRMED", "无法核实新上游时明确保持未确认，不沿用旧 Key");
  // Key 回到原来的上游：下一轮自己解开
  f.channelKey[1] = 9; delete f.elsewhere[77];
  await f.round("2026-10-12T10:00:00");
  assert.equal((await f.rt.reconciliation.listRules())[0].keyIssue ?? null, null);
});

// 多天页面仅汇总与当前关系一致的固定结果；未重算的旧依据不混入。
for (const upstreamType of ["newapi", "sub2api"]) {
  test(`多天范围：换 Key 后只汇总当前依据的固定金额，旧依据等待重算且保留原版（${upstreamType}）`, async (t) => {
    const SWITCH = SH("2026-10-11T09:00:00");
    const f = await setup(t, { upstreamType, keys: [9, 20], channelKey: { 1: 9 }, windows: { 9: [-Infinity, SWITCH], 20: [SWITCH, Infinity] } });
    await f.at("2026-10-10T10:00:00");
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T08:00:00"]) await f.round(iso);
    f.channelKey[1] = 20;
    await f.at("2026-10-11T09:00:00");
    await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 20 });
    for (const iso of ["2026-10-11T09:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T23:00:00", "2026-10-13T01:00:00", "2026-10-13T09:00:00"]) await f.round(iso);
    const days = ["2026-10-10", "2026-10-11", "2026-10-12"];
    const facts = await f.rt.reconciliation.financialFacts({ ownStationId: f.own.id, startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-13T00:00:00"), tz: "Asia/Shanghai" });
    const ledgerCost = facts.reduce((sum, fact) => sum + fact.costUsd, 0);
    const ledgerIncome = facts.reduce((sum, fact) => sum + fact.revenueUsd, 0);
    assert.ok(days.every((day) => f.costOn(day).length === 1), "更正前的原始版本仍然保留");
    assert.equal(facts.length, 2, "新 Key 在最早那天没有用量，不能借旧 Key 的账单算作当前结果");
    const before = globalThis.fetch.mock.calls.length;
    const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-13T00:00:00") });
    assert.deepEqual([page.pageTotals.actualCostUsd, page.pageTotals.incomeUsd], [ledgerCost, ledgerIncome], "整页的数 = 每天账本之和");
    if (upstreamType === "newapi") {
      const starts = globalThis.fetch.mock.calls.slice(before).map((call) => new URL(String(call.arguments[0]))).filter((url) => url.host === "up.test" && url.pathname === "/api/log/self/stat")
        .map((url) => Number(url.searchParams.get("start_timestamp")) * 1000);
      assert.ok(starts.every((start) => start >= SH("2026-10-12T00:00:00")), `只读最后一天，读了：${starts.map((start) => new Date(start).toISOString())}`);
    }
  });
}

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`多天范围：头几天没固定（还没结账的整天）：都不现读，是「—」不进合计（${upstreamType}）`, async (t) => {
    const f = await setup(t, { upstreamType, keys: [9], channelKey: { 1: 9 } });
    await f.at("2026-10-10T10:00:00");
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    await f.at("2026-10-13T09:00:00");
    const D = 24 * 3600;
    const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-13T00:00:00") });
    // 只有今天是实时的：10-10、10-11、10-12（昨天）都没固定，一律不现读，是「—」、不进合计，页面写「有 3 天还没固定，没算进来」
    assert.deepEqual([page.pageTotals.actualCostUsd, page.pageTotals.incomeUsd], [null, null]);
    assert.deepEqual(page.notCountedDays, { count: 3 });
    const statCalls = globalThis.fetch.mock.calls.map((call) => new URL(String(call.arguments[0]))).filter((url) => url.pathname === "/api/log/self/stat" || url.pathname === "/api/log/stat");
    assert.equal(statCalls.length, 0, "一个读上游、读自营站点的请求都没有");
  });
}

test("多天范围：昨天还没固定，不现读，是「—」、不进合计、页面写一句；已固定的日子取账本，今天现读", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T09:00:00"]) await f.round(iso);
  await f.at("2026-10-13T09:00:00");
  const D = 24 * 3600, yesterdayStart = SH("2026-10-12T00:00:00") / 1000;
  const before = globalThis.fetch.mock.calls.length;
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-13T09:00:00") });
  assert.equal(page.notCountedDays.count, 1, "昨天没固定，写「有 1 天还没固定，没算进来」");
  // 10-10、10-11 取账本，10-13 现读 9 小时；昨天 10-12 不进合计
  assert.equal(page.pageTotals.actualCostUsd, 2 * D + 9 * 3600);
  assert.equal(page.pageTotals.incomeUsd, 2 * (2 * D + 9 * 3600));
  const starts = globalThis.fetch.mock.calls.slice(before).map((call) => new URL(String(call.arguments[0]))).filter((url) => url.pathname === "/api/log/self/stat").map((url) => Number(url.searchParams.get("start_timestamp")));
  assert.ok(!starts.includes(yesterdayStart), "昨天一个请求都没发");
});

test("多天范围：有账本行、只是重算要人处理（RESETTLE_SHRUNK）的天照取账本，不丢；单天加起来等于多天合计", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T23:00:00", "2026-10-13T01:00:00", "2026-10-13T09:00:00"]) await f.round(iso);
  const rule = (await f.rt.reconciliation.listRules())[0], now = SH("2026-10-13T09:00:00");
  await f.repository.recordSettlementState(rule.id, "2026-10-11", { op: "manual", reason: "RESETTLE_SHRUNK", sourceVersion: null, attempts: 0, manualSince: now, firstFailedAt: now, lastAttemptAt: now, nextAttemptAt: null, detail: { code: "RESETTLE_SHRUNK" } }, now);
  const range = (a, b) => f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH(`${a}T00:00:00`), endMs: SH(`${b}T00:00:00`) });
  const whole = await range("2026-10-10", "2026-10-13");
  const singles = [await range("2026-10-10", "2026-10-11"), await range("2026-10-11", "2026-10-12"), await range("2026-10-12", "2026-10-13")];
  assert.equal(whole.pageTotals.actualCostUsd, singles.reduce((sum, page) => sum + (page.pageTotals.actualCostUsd ?? 0), 0));
  assert.equal(whole.pageTotals.actualCostUsd, 3 * 24 * 3600, "10-11 也在合计里");
});

test("单看昨天或以前的一天：没固定就显示它的状态和原因，不去现读上游和自营站点；固定了读账本", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T09:00:00"]) await f.round(iso);
  await f.at("2026-10-13T09:00:00"); // 10-12 还没结账
  const range = (a, b) => f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH(`${a}T00:00:00`), endMs: SH(`${b}T00:00:00`) });
  const before = globalThis.fetch.mock.calls.length;
  const fixed = await range("2026-10-11", "2026-10-12");
  assert.equal(fixed.pageTotals.actualCostUsd, 24 * 3600, "10-11 已固定：读账本");
  const unfixed = await range("2026-10-12", "2026-10-13");
  assert.equal(unfixed.pageTotals.actualCostUsd, null, "10-12 没固定：不进合计");
  assert.equal(unfixed.rows[0].daily.find((day) => day.day === "2026-10-12").state, "reading", "显示还在读取");
  const reads = globalThis.fetch.mock.calls.slice(before).map((call) => new URL(String(call.arguments[0]))).filter((url) => url.pathname === "/api/log/self/stat" || url.pathname === "/api/log/stat");
  assert.equal(reads.length, 0, "过去的一天不读上游也不读自营站点");
});

test("上海凌晨看昨天：UTC 规则的另一日账单既不计入财务汇总，也不当成所选日明细", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], channelKey: { 1: 9, 2: 10 } });
  await f.at("2026-10-10T10:00:00");
  const start = await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  assert.equal(start.started.length, 2);
  // 模拟已有的 UTC 绑定，两条规则分别按自己的时区结账。
  const utc = f.repository.tables.rules.find((rule) => Number(rule.token_id) === 10);
  utc.timezone = "UTC";
  await settle(f, ["2026-10-10T23:00:00", "2026-10-11T09:00:00", "2026-10-12T01:00:00"]);
  assert.ok(f.costOn("2026-10-10").some((row) => row.rule_id === utc.id));
  const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
  const utcRow = page.rows.find((row) => row.ruleIds.includes(utc.id));
  assert.deepEqual([utcRow.counted, utcRow.actualCostMain, utcRow.daily[0].state], [false, null, "reading"]);
  assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual, page.accountingTotals.gross, page.financialSummary.complete],
    [2 * DAY, DAY, DAY, false]);
  const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [utc.id], day: "2026-10-11" });
  assert.deepEqual([detail.income.usd, detail.actual.main, detail.grossProfitUsd, detail.unavailable.code], [null, null, null, "WAITING_FOR_BILL"]);

  const { computeProfit } = await import("./own-helpers.js");
  const { overviewPage } = await import("./overview-page.js");
  const { buildReport } = await import("./report.js");
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(String(input));
    if (url.host === "own.test" && ["/api/data/", "/api/data/users"].includes(url.pathname)) return Response.json({ success: true, data: [] });
    return originalFetch(input, init);
  });
  f.rt.history = { usedSince: () => null, predict: () => null, dailySpendView: () => ({ state: "none", days: [] }), sparkline: () => [] };
  const before = await computeProfit(f.rt, f.own, { preset: "yesterday", now: f.state.now });
  assert.deepEqual(before, page.financialSummary);
  assert.equal((await buildReport(f.rt)).degraded, true);
  for (const preset of ["7d", "30d"]) {
    const rolled = await f.rt.reconciliation.profitPage({ preset }, { cacheOnly: true });
    const utcDays = rolled.rows.find((row) => row.ruleIds.includes(utc.id)).daily;
    assert.equal(utcDays.find((day) => day.day === "2026-10-10").state, "fixed");
    assert.equal(utcDays.find((day) => day.day === "2026-10-11").state, "reading");
    assert.deepEqual(await computeProfit(f.rt, f.own, { preset, now: f.state.now }), rolled.financialSummary);
  }

  await f.round("2026-10-12T09:00:00");
  assert.ok(f.costOn("2026-10-11").some((row) => row.rule_id === utc.id));
  const fixed = (await f.rt.reconciliation.profitPage({ preset: "yesterday" }, { cacheOnly: true })).financialSummary;
  assert.equal(fixed.complete, true);
  assert.deepEqual([fixed.incomeCny, fixed.upstreamCostCny, fixed.grossProfitCny], [4 * DAY, 2 * DAY, 2 * DAY]);
  assert.deepEqual(await computeProfit(f.rt, f.own, { preset: "yesterday", now: f.state.now }), fixed);
  assert.deepEqual((await overviewPage(f.rt, { preset: "yesterday" })).profit.financialSummary, fixed);
  const report = await buildReport(f.rt, { nowMs: f.state.now });
  assert.equal(report.degraded, false);
  assert.match(report.text, /按各自账单时区的同一日期核算/);
});

test("规则时区先过午夜时，滚动范围保留仍属主站今天的同名固定账", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [rule] = f.repository.tables.rules;
  rule.timezone = "Asia/Tokyo";
  await settle(f, ["2026-10-10T23:30:00", "2026-10-11T23:30:00"]);
  assert.equal(f.costOn("2026-10-11").length, 1);
  for (const preset of ["today", "7d", "30d", "month", "since"]) {
    const page = await f.rt.reconciliation.profitPage({ preset }, { cacheOnly: true });
    const [row] = page.rows, today = row.daily.find((day) => day.day === "2026-10-11");
    assert.deepEqual([today.incomeUsd, today.actualCostMain, today.grossUsd], [2 * DAY, DAY, DAY]);
    assert.ok(row.keys.length);
    assert.equal(row.keys[0].costMain, row.actualCostMain);
    assert.ok(page.financialSummary.warningCodes.includes("billing_timezones"));
  }
});

test("上海月初看本月和开始算以来，UTC 尚未结束的账单不变成零成本", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], channelKey: { 1: 9, 2: 10 } });
  await f.at("2026-05-01T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  const utc = f.repository.tables.rules.find((rule) => Number(rule.token_id) === 9);
  utc.timezone = "UTC";
  await f.round("2026-05-02T01:00:00");
  for (const preset of ["month", "since"]) {
    const page = await f.rt.reconciliation.profitPage({ preset }, { cacheOnly: true });
    const row = page.rows.find((item) => item.ruleIds.includes(utc.id));
    assert.equal(page.range.startMs, SH("2026-05-01T00:00:00"));
    assert.deepEqual([row.counted, row.incomeUsd, row.actualCostMain], [false, null, null]);
    assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual], [2 * (DAY + 3600), DAY + 3600]);
    assert.equal(page.financialSummary.complete, false);
  }
});

test("本月第一天不累计仍在上月的 UTC 规则的管理员自用", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], channelKey: { 1: 9, 2: 10 } });
  await f.at("2026-04-30T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  f.repository.tables.rules.find((rule) => Number(rule.token_id) === 9).timezone = "UTC";
  const api = f.rt.reconciliation, query = api.queryRules.bind(api);
  t.mock.method(api, "queryRules", async (...args) => {
    const answer = await query(...args);
    for (const row of answer.results) {
      if (row.downstream) row.downstream.adminUsageAmountUsd = row.rule.timezone === "UTC" ? 500 : 25;
    }
    return answer;
  });
  await f.at("2026-05-01T02:00:00");
  const page = await api.profitPage({ preset: "month" });
  assert.equal(page.financialSummary.adminUsageCny, 25);
  assert.deepEqual(page.rows.map((row) => row.counted).sort(), [false, true]);
});

test("上海凌晨保留尚未开始的 UTC 轮换规则，返回待核算而非已完整", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], channelKey: { 1: 9, 2: 10 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  const utc = f.repository.tables.rules.find((rule) => Number(rule.token_id) === 9);
  utc.timezone = "UTC";
  utc.rotation_start_ms = SH("2026-10-10T10:00:00");
  await f.round("2026-10-11T01:00:00");
  const api = f.rt.reconciliation;
  const page = await api.profitPage({ preset: "today" }, { cacheOnly: true });
  const row = page.rows.find((item) => item.ruleIds.includes(utc.id));
  assert.deepEqual([row.counted, row.actualCostMain, row.billingComplete, row.reading], [false, null, false, true]);
  assert.equal(page.financialSummary.complete, false);
  const tz = "Asia/Shanghai", now = f.state.now;
  const { results } = await api.queryRules({ preset: "today" }, { cacheOnly: true, mode: "evaluate", nowMs: now,
    profitWindow: { preset: "today", timezone: tz, startMs: SH("2026-10-11T00:00:00"), endMs: now } });
  assert.equal(results.find((item) => item.rule.id === utc.id).health.code, "WAITING_FOR_BILL");
});

test("同一个请求跨零点仍可读取锁定日的轮询缓存", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-10T23:59:58");
  const nowMs = f.state.now;
  f.state.now += 3000;
  const page = await f.rt.reconciliation.profitPage({ preset: "today" }, { cacheOnly: true, nowMs });
  assert.equal(page.today, "2026-10-10");
  assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual], [2 * (DAY - 2), DAY - 2]);
});

test("长于两分钟且跨零点的今日刷新使用请求时点，读回的结果仍计入", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-10T23:59:58");
  const nowMs = f.state.now, fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).pathname === "/api/log/self/stat") f.state.now = nowMs + 180000;
    return fetch(input, init);
  });
  const page = await f.rt.reconciliation.profitPage({ preset: "today" }, { cacheOnly: true, refreshToday: true, nowMs });
  assert.ok(f.state.now - nowMs > 120000);
  assert.equal(page.today, "2026-10-10");
  assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual], [2 * (DAY - 2), DAY - 2]);
});

test("跨夏令时变化的滚动范围，在首日偏移相同的情况下仍提示账单时区不同", async (t) => {
  const previous = process.env.BUSINESS_TIME_ZONE;
  process.env.BUSINESS_TIME_ZONE = "Europe/London";
  t.after(() => {
    if (previous == null) delete process.env.BUSINESS_TIME_ZONE;
    else process.env.BUSINESS_TIME_ZONE = previous;
  });
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-03-25T18:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  f.repository.tables.rules[0].timezone = "UTC";
  await f.round("2026-03-31T18:00:00");
  const page = await f.rt.reconciliation.profitPage({ preset: "7d" }, { cacheOnly: true });
  assert.equal(page.range.startMs, Date.parse("2026-03-25T00:00:00Z"), "起始日伦敦和 UTC 同时开始");
  assert.ok(page.counts.countedChannels > 0);
  assert.ok(page.financialSummary.warningCodes.includes("billing_timezones"));
});

test("手动选 Key 兜底只在没配读取服务时判：配了读取服务的站点不判「Key 没有用量」", async (t) => {
  const SWITCH = SH("2026-10-11T09:00:00");
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 }, windows: { 9: [-Infinity, SWITCH], 20: [SWITCH, Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T23:00:00", "2026-10-13T01:00:00"]) await f.round(iso);
  const states = await f.repository.listSettlementStates([(await f.rt.reconciliation.listRules())[0].id]);
  assert.ok(states.every((state) => state.manualReason !== "CHANNEL_KEY_NO_USAGE"), "配了读取服务的站点不判「Key 没有用量」");
});

// ===== 今天就提醒换 Key（CHANNEL_KEY_IDLE_TODAY）=====
// Key 9 到 12:00 才有用量（之前一点都没有），渠道每秒 2 美元收入；没装读取服务、手动选的 Key
async function idleFixture(t, extra = {}) {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [SH("2026-10-10T12:00:00"), Infinity] }, ...extra });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  const today = (iso) => f.at(iso).then(() => f.rt.reconciliation.profitPage({ preset: "today" }));
  return { f, today };
}

test("今天照读到的数算：有收入、Key 零用量，不到 1 小时照算进今天的合计、不加提醒；满 1 小时亮感叹号（提示，不是需处理），仍照算、进合计", async (t) => {
  const { f, today } = await idleFixture(t);
  await f.round("2026-10-10T10:30:00"); // 第一次看到这个情况
  const early = await today("2026-10-10T11:20:00");
  const row = early.rows[0];
  assert.deepEqual([row.attention, row.notice, row.counted], [null, null, true], "不到 1 小时：照算，没有提醒");
  assert.ok(row.incomeUsd > 0 && row.actualCostUsd === 0 && row.grossProfitUsd === row.incomeUsd, "收入照写、成本是读到的 0、毛利 = 收入");
  assert.deepEqual([early.pageTotals.incomeUsd, early.pageTotals.actualCostUsd, early.pageTotals.grossProfitUsd], [row.incomeUsd, 0, row.incomeUsd], "进今天的合计");
  const lit = await today("2026-10-10T11:31:00");
  const litRow = lit.rows[0];
  assert.equal(litRow.attention, null, "不是需处理");
  assert.equal(litRow.notice.code, "CHANNEL_KEY_IDLE_TODAY");
  assert.equal(litRow.notice.text, "今天有收入，但绑的 Key 一直没用量，可能换了 Key");
  assert.equal(litRow.notice.detail, "今天这个渠道的成本可能少算了。");
  assert.equal(litRow.notice.action.kind, "go_swap_key");
  assert.equal(litRow.notice.action.label, "去换 Key");
  assert.equal(litRow.notice.action.href, `/stations?action=swap-key&stationId=${f.supplier.id}&channelId=1`);
  assert.deepEqual([litRow.counted, litRow.actualCostUsd, lit.pageTotals.actualCostUsd, lit.pageTotals.grossProfitUsd], [true, 0, 0, litRow.incomeUsd], "仍照读到的数算、进合计，今天合计和这一行对得上");
  assert.equal(lit.counts.attentionChannels, 0, "不算进需处理的渠道数");
  const status = lit.rows.length && (await f.rt.reconciliation.queryRules({ preset: "today" }, { mode: "evaluate", force: true, origin: "manual" })).results[0].displayStatus;
  assert.equal(status.state, "live", "状态还是实时，不进需处理清单");
  assert.deepEqual(status.actions, []);
});

test("今天提醒换 Key：Key 有了用量，下一次实时读自己消失；解绑再绑同一把 Key 是撤销解绑，计时接着走", async (t) => {
  const { f, today } = await idleFixture(t);
  await f.round("2026-10-10T10:30:00");
  assert.equal((await today("2026-10-10T11:31:00")).rows[0].notice.code, "CHANNEL_KEY_IDLE_TODAY");
  const back = await today("2026-10-10T12:30:00"); // 12:00 起 Key 有用量了
  assert.equal(back.rows[0].notice, null);
  assert.ok(back.rows[0].counted && back.pageTotals.actualCostUsd > 0);
  // 解绑再绑同一把 Key（撤销解绑）：还是原来那条绑定，计时接着走
  const { f: g, today: todayG } = await idleFixture(t);
  await g.round("2026-10-10T10:30:00");
  assert.equal((await todayG("2026-10-10T11:31:00")).rows[0].notice.code, "CHANNEL_KEY_IDLE_TODAY");
  await g.profit.stop({ ownStationId: g.own.id, channelIds: [1] });
  await g.at("2026-10-10T11:40:00");
  await g.setSourceAndSelect({ ownStationId: g.own.id, channelId: 1, upstreamStationId: g.supplier.id, tokenId: 9 });
  assert.equal((await todayG("2026-10-10T11:50:00")).rows[0]?.notice?.code, undefined, "重新绑定的提示计时不继承旧绑定");
});

// ===== 「今天提醒换 Key」的 1 小时计时存库（重启不清零；跨天、换 Key 重新计时；只在开始和清除时写库）=====
const spyIdle = (f) => {
  const writes = [], real = f.repository.markKeyIdle.bind(f.repository);
  f.repository.markKeyIdle = async (ruleId, idle) => { writes.push(idle ? { ...idle } : null); return real(ruleId, idle); };
  return writes;
};
const restart = (f) => { f.rt._keyIdleSince = undefined; }; // 重启：内存里的计时没了，只剩库里的

test("计时存库：第一次看到这个情况以后进程重启，计时接着算——重启后满 1 小时就亮，不用重新等 1 小时", async (t) => {
  const { f, today } = await idleFixture(t);
  const writes = spyIdle(f);
  await f.round("2026-10-10T10:30:00"); // 第一次看到
  assert.deepEqual(writes.map((w) => [w.day, w.tokenId, w.sinceMs === SH("2026-10-10T10:30:00")]), [["2026-10-10", 9, true]], "开始计时写了一次库");
  restart(f);
  assert.equal((await today("2026-10-10T11:20:00")).rows[0].notice, null, "不到 1 小时还不亮");
  restart(f);
  const lit = await today("2026-10-10T11:31:00");
  assert.equal(lit.rows[0].notice?.code, "CHANNEL_KEY_IDLE_TODAY", "重启过：计时从库里接着算，从 10:30 数起满 1 小时，亮");
  assert.equal(writes.length, 1, "重启后接着用库里的计时：不再写库");
});

test("计时跟着天走：跨天重新计时（第二天从零点以后第一次看到起算），不继承前一天的", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [SH("2026-10-12T12:00:00"), Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  const today = (iso) => f.at(iso).then(() => f.rt.reconciliation.profitPage({ preset: "today" }));
  const writes = spyIdle(f);
  await f.round("2026-10-10T10:30:00");
  assert.equal((await today("2026-10-10T23:30:00")).rows[0].notice?.code, "CHANNEL_KEY_IDLE_TODAY", "第一天满 1 小时亮");
  restart(f);
  await f.round("2026-10-11T00:30:00"); // 第二天第一次看到（Key 还是没用量）
  assert.equal((await today("2026-10-11T01:00:00")).rows[0].notice, null, "跨天重新计时：才 30 分钟，不亮（不继承前一天的）");
  assert.equal((await today("2026-10-11T01:40:00")).rows[0].notice?.code, "CHANNEL_KEY_IDLE_TODAY", "第二天满 1 小时又亮");
  assert.deepEqual(writes.map((w) => w.day), ["2026-10-10", "2026-10-11"], "每天开始计时写一次");
});

test("计时跟着 Key 走：换成另一把还没用量的 Key，旧计时不留，重新计时（不会立刻亮）", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], channelKey: {}, noAgent: true, windows: { 9: [SH("2026-10-10T20:00:00"), Infinity], 10: [SH("2026-10-10T20:00:00"), Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  const today = (iso) => f.at(iso).then(() => f.rt.reconciliation.profitPage({ preset: "today" }));
  const writes = spyIdle(f);
  await f.round("2026-10-10T10:30:00");
  assert.equal((await today("2026-10-10T11:31:00")).rows[0].notice?.code, "CHANNEL_KEY_IDLE_TODAY", "Key 9 满 1 小时亮");
  await f.at("2026-10-10T11:35:00");
  assert.equal((await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 10 })).changed, true, "换成 Key 10（也还没用量）");
  restart(f);
  await f.round("2026-10-10T11:40:00");
  assert.equal((await today("2026-10-10T11:50:00")).rows[0].notice, null, "换了 Key：旧计时不留，不会立刻亮");
  assert.equal((await today("2026-10-10T12:45:00")).rows[0].notice?.code, "CHANNEL_KEY_IDLE_TODAY", "新 Key 满 1 小时才亮");
  assert.deepEqual(writes.map((w) => w.tokenId), [9, 10], "换 Key 重新开始计时写一次");
});

test("计时只在开始和清除时写库：idle 期间每轮都不写；Key 有了用量清一次；之后每轮不写", async (t) => {
  const { f, today } = await idleFixture(t);
  const writes = spyIdle(f);
  for (const iso of ["2026-10-10T10:30:00", "2026-10-10T10:40:00", "2026-10-10T10:50:00", "2026-10-10T11:00:00", "2026-10-10T11:30:00"]) await f.round(iso);
  assert.equal(writes.length, 1, "idle 五轮：只在开始时写了一次");
  await today("2026-10-10T11:40:00");
  assert.equal(writes.length, 1, "页面读也不写");
  for (const iso of ["2026-10-10T12:30:00", "2026-10-10T12:40:00", "2026-10-10T13:00:00"]) await f.round(iso); // 12:00 起 Key 有用量了
  assert.deepEqual(writes, [writes[0], null], "Key 有了用量：清一次（null），之后每轮不再写");
  assert.equal((await f.repository.listRules())[0].keyIdle, null, "库里清掉了");
});

// ===== 绑定、换 Key 时当场核用量（checkKeyUsage）：渠道最近 24 小时有收入、这把 Key 最近 24 小时没用量 → idle: true =====
// 收入读已经存着的小时桶（不读用户站）；有收入才问上游，一个 stat；查不到不报错也不提醒
async function usageCheckFixture(t, { revenue = true, covered = true, expectedCost = true, upstreamType = "newapi" } = {}) {
  // Key 9 一直有用量，Key 10 从来没有
  const f = await setup(t, { upstreamType, keys: [9, 10], channelKey: {}, noAgent: true, windows: { 10: [Infinity, Infinity] } });
  await f.at("2026-10-10T12:00:00");
  Object.assign(f.store.settings, { expectedCost });
  const from = SH("2026-10-09T00:00:00"), to = SH("2026-10-10T11:50:00");
  await f.ownLogStore.startCursor(f.own.id, covered ? from : SH("2026-10-10T06:00:00"), to);
  await f.ownLogStore.applyWindow(f.own.id, { fromMs: covered ? from : SH("2026-10-10T06:00:00"), toMs: to, buckets: revenue ? [
    { slotMs: SH("2026-10-10T08:00:00"), channelId: 1, model: "m", upstreamModel: "", group: "g", semantic: "openai", requests: 5, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, quota: 1000, adminQuota: 0, testQuota: 0 },
  ] : [] });
  await f.rt.reconciliation.getUpstreamKeys(f.supplier.id, { force: true }); // 小窗口先读 Key 目录（强制），之后的核用量复用这份
  const statCalls = () => f.requests.filter((request) => request === "up.test/api/log/self/stat").length;
  const upCalls = () => f.requests.filter((request) => request.startsWith("up.test") || request.startsWith("up2.test")).length;
  const check = (tokenId, channelId = 1) => f.rt.reconciliation.checkKeyUsage({ ownStationId: f.own.id, channelId, upstreamStationId: f.supplier.id, tokenId });
  return { f, check, statCalls, upCalls };
}

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`绑定、换 Key 当场核用量（${upstreamType}）：渠道有收入、Key 没用量 → idle；Key 有用量 → 不 idle；每次最多 1 个上游请求、只读上游；同一把 Key 1 分钟内不重读`, async (t) => {
    const { f, check, upCalls } = await usageCheckFixture(t, { upstreamType });
    const before = upCalls();
    // New API 一个 stat；Sub2API 的读法本身要核两次账号身份再读统计（和结账读同一段代码），共 3 个，都是读上游
    const perCheck = upstreamType === "newapi" ? 1 : 3;
    assert.deepEqual(await check(10), { checked: true, idle: true }, "渠道最近有收入，Key 10 一点用量没有");
    assert.equal(upCalls() - before, perCheck, "只读上游、不重读 Key 目录（小窗口刚读过的，复用）");
    assert.equal(f.requests.filter((request) => request.startsWith("own.test/api/log/stat")).length, 0, "不读用户站");
    assert.deepEqual(await check(10), { checked: true, idle: true });
    assert.equal(upCalls() - before, perCheck, "同一把 Key 1 分钟内不重复读");
    assert.deepEqual(await check(9), { checked: true, idle: false }, "Key 9 有用量：不提醒");
    assert.equal(upCalls() - before, 2 * perCheck);
    await f.at("2026-10-10T12:02:00");
    assert.deepEqual(await check(10), { checked: true, idle: true });
    assert.equal(upCalls() - before, 3 * perCheck, "过了 1 分钟再读");
  });
}

test("核用量：没有收入不问上游（idle false、checked true）；没有桶的几种情况（算应付成本关着、桶没覆盖到这段窗口）不判、不问上游；Key 不在目录、上游读失败：不判、不报错", async (t) => {
  const none = await usageCheckFixture(t, { revenue: false });
  const before = none.upCalls();
  assert.deepEqual(await none.check(10), { checked: true, idle: false });
  assert.equal(none.upCalls(), before, "这个渠道最近没有收入：不用问上游");
  const off = await usageCheckFixture(t, { expectedCost: false });
  const offBefore = off.upCalls();
  assert.deepEqual(await off.check(10), { checked: false, idle: false }, "「算应付成本」关着没有桶：不判");
  assert.equal(off.upCalls(), offBefore);
  const gap = await usageCheckFixture(t, { covered: false });
  assert.deepEqual(await gap.check(10), { checked: false, idle: false }, "桶没覆盖到最近 24 小时：不判");
  const ok = await usageCheckFixture(t);
  assert.deepEqual(await ok.check(999), { checked: false, idle: false }, "Key 不在目录里：不判");
  // 上游读失败：不判、不抛
  const fail = await usageCheckFixture(t);
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => (String(input).includes("/api/log/self/stat") ? { status: 500, text: async () => "{}" } : real(input, init)));
  assert.deepEqual(await fail.check(10), { checked: false, idle: false }, "上游读失败：不提醒，也不报错");
  // 读失败的不缓存：恢复以后下一次就能判
  globalThis.fetch.mock.restore();
  assert.deepEqual(await fail.check(10), { checked: true, idle: true });
  // 管理员自用、渠道测试的额度不算收入
  const adminOnly = await usageCheckFixture(t, { revenue: false });
  await adminOnly.f.ownLogStore.applyWindow(adminOnly.f.own.id, { fromMs: SH("2026-10-10T11:50:00"), toMs: SH("2026-10-10T11:55:00"), buckets: [{ slotMs: SH("2026-10-10T11:00:00"), channelId: 1, model: "m", upstreamModel: "", group: "g", semantic: "openai", requests: 3, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, quota: 900, adminQuota: 600, testQuota: 300 }] });
  assert.deepEqual(await adminOnly.check(10), { checked: true, idle: false }, "只有管理员自用和渠道测试：不算有收入");
});

test("今天提醒换 Key：装了读取服务的站点不判；固定成本的上游不判", async (t) => {
  const withAgent = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 }, windows: { 9: [SH("2026-10-10T12:00:00"), Infinity] } });
  await withAgent.at("2026-10-10T10:00:00");
  await withAgent.profit.start({ ownStationId: withAgent.own.id, channelIds: [1] });
  await withAgent.round("2026-10-10T10:30:00");
  await withAgent.at("2026-10-10T11:31:00");
  const page = await withAgent.rt.reconciliation.profitPage({ preset: "today" });
  assert.equal(page.rows[0].notice, null);
  const { f, today } = await idleFixture(t);
  f.store.get(f.supplier.id).fixedPurchases = [{ amount: 100, days: 30, startDate: null }];
  await f.round("2026-10-10T10:30:00");
  assert.equal((await today("2026-10-10T11:31:00")).rows[0].notice, null);
});

test("CHANNEL_KEY_NO_USAGE：标题写是哪天、说明去掉旧说法，按钮「去上游资源」跳这个上游的渠道抽屉（lib 里同一条路由）", async () => {
  const issue = reconciliationIssue("CHANNEL_KEY_NO_USAGE");
  assert.equal(issue.title, "「{channel}」{day}有收入，但绑的 Key 这天一点用量都没有");
  assert.equal(issue.detail, "可能渠道换了 Key，这天先不固定。");
  assert.equal(issue.action, "go_swap_key");
  assert.doesNotMatch(JSON.stringify(issue), /选的 Key|选 Key/);
});

// ===== 多天范围按天算：中间一天被挡，不整行丢掉 =====
test("多天范围：中间一天 Key 没用量被挡（CHANNEL_KEY_NO_USAGE，状态表里要人处理）——这天不进合计、这天小格写需处理、行上亮需处理，其余已固定的天和今天照算", async (t) => {
  // Key 9 从 10-11 0 点才有用量：10-10 整天一点用量都没有，收入照有，结账时被挡
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [SH("2026-10-11T00:00:00"), Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-11T01:00:00", "2026-10-12T01:00:00"]) await f.round(iso);
  assert.equal(f.costOn("2026-10-10").length, 0, "10-10 没结成（被挡）");
  assert.equal(f.costOn("2026-10-11").length, 1, "10-11 照常固定");
  await f.at("2026-10-12T09:00:00");
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-12T09:00:00") });
  const row = page.rows[0];
  assert.deepEqual(row.daily.map((cell) => [cell.day, cell.state]), [["2026-10-10", "attention"], ["2026-10-11", "fixed"], ["2026-10-12", "today"]]);
  assert.deepEqual([row.daily[0].incomeUsd, row.daily[0].actualCostUsd, row.daily[0].grossUsd], [null, null, null], "被挡的天写「—」，不当 0");
  const booked = f.costOn("2026-10-11")[0];
  assert.equal(row.daily[1].incomeUsd, Number(booked.revenue_usd)); assert.equal(row.daily[1].actualCostUsd, Number(booked.cost_usd));
  assert.equal(row.counted, true, "有算进来的天，这一行就算进来");
  assert.equal(row.excludedDays, 1);
  assert.equal(row.attention.code, "CHANNEL_KEY_NO_USAGE");
  assert.equal(row.attention.action.kind, "go_swap_key");
  assert.equal(row.attention.action.href, `/stations?action=swap-key&stationId=${row.upstream.stationId}&channelId=${row.channels[0].channelId}`);
  const sum = (field) => row.daily.reduce((total, cell) => total + (cell[field] ?? 0), 0);
  assert.ok(Math.abs(sum("incomeUsd") - row.incomeUsd) < 1e-6 && Math.abs(sum("actualCostUsd") - row.actualCostUsd) < 1e-6, "每天加起来 = 这一行；被挡的 10-10 不在里面");
  assert.deepEqual([page.pageTotals.incomeUsd, page.pageTotals.actualCostUsd], [row.incomeUsd, row.actualCostUsd], "整页的数 = 这一行");
  assert.deepEqual([page.counts.countedChannels, page.counts.attentionChannels], [1, 1]);
});

const swapStatCalls = (token) => globalThis.fetch.mock.calls.map((call) => new URL(String(call.arguments[0])))
  .filter((url) => url.host === "up.test" && url.pathname === "/api/log/self/stat" && url.searchParams.get("token_name") === token);

// ===== 渠道按 Key 算利润：解绑再绑 / 解绑留在每日利润页 =====
test("选 Key：跨日停算后重新绑定，保留旧账并从新绑定时刻开始", async (t) => {
 const f=await setup(t,{upstreamType:"newapi",keys:[9,20],channelKey:{},noAgent:true});
 await f.at("2026-10-10T10:00:00");
 const first=await f.setSourceAndSelect({ownStationId:f.own.id,channelId:1,upstreamStationId:f.supplier.id,tokenId:9});
 await f.profit.stop({ownStationId:f.own.id,channelIds:[1]});
 await f.at("2026-10-13T10:00:00");
 const next=await f.setSourceAndSelect({ownStationId:f.own.id,channelId:1,upstreamStationId:f.supplier.id,tokenId:20});
 const rules=await f.rt.reconciliation.listRules();assert.equal(rules.length,1);assert.equal(rules[0].tokenId,20);
 assert.notEqual(next.ruleId,first.ruleId);assert.equal(rules[0].rotationStartMs,SH("2026-10-13T10:00:00"));
 const old = await f.repository.getRule(first.ruleId, { includeArchived: true });
 assert.equal(old.rotationEndMs, SH("2026-10-11T00:00:00"));
 assert.deepEqual(await f.rt.reconciliation.listChannelOptouts(f.own.id),[]);
});

test("每日利润页带上已解绑的绑定：解绑那天整天算、数留在页面里算进合计、行标已解绑；解绑得比范围起点早的不带", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T12:00:00");
  await f.at("2026-10-10T15:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  const D = 24 * 3600;
  // 解绑当天：今天照样现读（读到现在）
  const today = await f.rt.reconciliation.profitPage({ preset: "today" });
  assert.deepEqual([today.rows.length, today.rows[0].bound, today.rows[0].unboundOn, today.rows[0].counted], [1, false, "2026-10-10", true]);
  assert.equal(today.rows[0].incomeUsd, 2 * 15 * 3600, "今天 0 点到现在的收入照读");
  assert.equal(today.pageTotals.grossProfitUsd, today.rows[0].grossProfitUsd);
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T09:00:00"]) await f.round(iso);
  const fact = f.costOn("2026-10-10")[0];
  assert.equal(Number(fact.cost_usd), D, "解绑那天成本整天（15 点解绑，也算到 24 点）");
  assert.equal(Number(fact.revenue_usd), 2 * D, "收入也整天");
  assert.equal(f.costOn("2026-10-11").length, 0, "解绑以后的日子不结");
  // 近 7 天：带上；只看今天（10-11）：解绑在昨天，不带
  const week = await f.rt.reconciliation.profitPage({ preset: "7d" });
  assert.deepEqual([week.rows.length, week.rows[0].bound, week.rows[0].unboundOn, week.rows[0].incomeUsd, week.rows[0].actualCostUsd, week.pageTotals.incomeUsd], [1, false, "2026-10-10", 2 * D, D, 2 * D]);
  assert.equal(week.rows[0].grossMarginRate, 0.5);
  assert.equal(week.notCountedDays.count, 0, "解绑以后的日子不算「还没固定」");
  assert.equal(week.counts.channels, 1);
  const todayAfter = await f.rt.reconciliation.profitPage({ preset: "today" });
  assert.equal(todayAfter.rows.length, 0, "只看今天：昨天解绑的不带");
});


test("轮询观察到变化只记待确认区间，确认后按实际时间换绑，重试不再新增绑定", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
  await f.at("2026-10-10T11:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T13:58:00");
  await f.at("2026-10-11T13:59:00");
  f.rt._keyAgentIdentifyCache.get(f.own.id).result.confirmedAtMs = null; // 已收到响应，但代理钟差超限，不能证明这一刻还是旧 Key。
  await f.rt.reconciliation.refreshDue(f.state.now);
  f.channelKey[1] = 20;
  await f.round("2026-10-11T14:03:00");
  const [old] = await f.rt.reconciliation.listRules();
  assert.equal(old.tokenId, 9);
  assert.deepEqual([old.keyIssue.code, old.keyIssue.lastConfirmedAtMs, old.keyIssue.observedByMs, old.keyIssue.tokenId],
    ["KEY_ROTATION_TIME_REQUIRED", SH("2026-10-11T13:58:00"), SH("2026-10-11T14:03:00"), 20]);
  await f.round("2026-10-11T14:06:00");
  const current = () => f.rt.reconciliation.listRules({ includeArchived: true });
  const select = (effectiveAtMs) => f.profit.selectKey({ ownStationId: f.own.id, channelId: 1,
    upstreamStationId: f.supplier.id, tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs });
  const cut = SH("2026-10-11T14:00:00");
  for (const value of [undefined, cut - 3 * 60000, cut + 4 * 60000]) {
    await assert.rejects(select(value), { code: "KEY_ROTATION_TIME_INVALID" });
  }
  assert.equal((await current()).length, 1);
  const changed = await select(cut);
  assert.equal(changed.changed, true);
  assert.deepEqual(await select(cut), { changed: false, ruleId: changed.ruleId, queuedDays: 0 });
  assert.equal((await current()).find((rule) => rule.id === old.id).rotationEndMs, cut);
  assert.equal((await current()).find((rule) => rule.id === changed.ruleId).rotationStartMs, cut);
  assert.equal((await current()).length, 2);
});

for (const joins of [false, true]) test(`待确认时又换回旧 Key${joins ? "、另一渠道同时加入同组" : ""}，保留中间时段待确认`, async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T08:00:00");
  f.channelKey[1] = 20;
  await f.round("2026-10-11T09:00:00");
  f.channelKey[1] = 9;
  if (joins) f.channelKey[6] = 9;
  await f.round("2026-10-11T10:00:00");
  const [rule] = await f.rt.reconciliation.listRules();
  assert.deepEqual([rule.tokenId, rule.channels.map((channel) => channel.channelId), rule.keyIssue?.tokenId, rule.keyIssue?.multipleChanges,
    rule.keyIssue?.sinceMs, rule.keyIssue?.observedByMs], [9, [1], 9, true, SH("2026-10-11T08:00:00"), SH("2026-10-11T10:00:00")]);
  const confirm = { ownStationId: f.own.id, channelId: 1, tokenId: 9, expectedRuleId: rule.id };
  await assert.rejects(f.profit.selectKey({ ...confirm, changeMode: "rotate", effectiveAtMs: SH("2026-10-11T09:00:00") }), { code: "KEY_ROTATION_TIME_INVALID" });
  assert.equal((await f.rt.reconciliation.profitPage({ preset: "today" }, { refreshToday: true })).accountingTotals.gross, null);
});

test("轮换待确认后当前配置无法识别或移除读取服务，保留原观察区间，受影响日期继续暂停结账", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T08:00:00");
  const [original] = await f.rt.reconciliation.listRules();
  const proof = await verifyChannelKeyScope(f.rt, f.own, { stationId: f.supplier.id, tokenId: 9 }, [1], { identified: f.rt._keyAgentIdentifyCache.get(f.own.id).result });
  await f.repository.recordKeyVerification(original, proof);
  f.channelKey[1] = 20;
  await f.round("2026-10-11T09:00:00");
  const issue = (await f.repository.getRule(original.id)).keyIssue;
  assert.equal(issue?.code, "KEY_ROTATION_TIME_REQUIRED");
  f.channelKey[1] = [9, 20];
  await f.round("2026-10-11T10:00:00");
  assert.deepEqual((await f.repository.getRule(original.id)).keyIssue, issue);
  await f.store.update(f.own.id, { keyAgentUrl: "" });
  await f.round("2026-10-12T01:00:00");
  assert.deepEqual((await f.repository.getRule(original.id)).keyIssue, issue);
  assert.equal(f.costOn("2026-10-11").length, 0);
  assert.equal((await f.rt.reconciliation.profitPage({ preset: "yesterday" })).accountingTotals.gross, null);
});

test("两条渠道先后换 Key，第一条结果相同也会阻止只用一个截点", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20, 21], channelKey: { 1: 9, 2: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  await f.round("2026-10-11T08:00:00");
  f.channelKey[1] = 20;
  await f.round("2026-10-11T09:00:00");
  const [first] = await f.rt.reconciliation.listRules();
  assert.deepEqual(first.keyIssue.moves, [[1, f.supplier.id, 20]]);
  f.channelKey[2] = 21;
  await f.round("2026-10-11T10:00:00");
  const [second] = await f.rt.reconciliation.listRules();
  assert.deepEqual(second.keyIssue.moves, [[1, f.supplier.id, 20], [2, f.supplier.id, 21]]);
  assert.equal(second.keyIssue.multipleChanges, true);
  await assert.rejects(f.profit.selectKey({ ownStationId: f.own.id, channelId: 1, tokenId: 20,
    expectedRuleId: first.id, changeMode: "rotate", effectiveAtMs: SH("2026-10-11T08:30:00") }), { code: "KEY_ROTATION_TIME_INVALID" });
});

test("轮换拆组时，只在同一已核验 Key 的后继规则继承改名历史", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9, 2: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  const [old] = await f.rt.reconciliation.listRules();
  const history = { [old.canonicalKey]: { names: ["Old 9", "Key 9"], currentName: "Key 9", observedAt: f.state.now } };
  await f.repository.observeKeyName(old.id, { canonicalKey: old.canonicalKey, tokenId: 9, previousName: "Key 9", tokenName: "Key 9", keyNameHistory: history });
  await f.at("2026-10-11T09:00:00");
  f.channelKey[1] = 20;
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 20, expectedRuleId: old.id,
    changeMode: "rotate", effectiveAtMs: f.state.now });
  const rules = await f.rt.reconciliation.listRules();
  assert.deepEqual(rules.find((rule) => rule.tokenId === 9).keyNameHistory, history);
  assert.equal(rules.find((rule) => rule.tokenId === 20).keyNameHistory, undefined);
});

test("停算后仍能确认未决的历史交接，确认前不结错账，确认后不重新启用渠道", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T08:00:00");
  f.channelKey[1] = 20;
  await f.round("2026-10-11T09:00:00");
  const [rule] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T10:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-12T09:00:00");
  assert.equal(f.costOn("2026-10-11").length, 0);
  const options = await f.profit.options(f.own.id);
  const stopped = options.channels.find((item) => item.channelId === 1);
  assert.deepEqual([stopped.ruleId, stopped.upstreamStationId, stopped.rotation], [null, null, undefined]);
  const cut = SH("2026-10-11T08:30:00");
  const result = await f.profit.selectKey({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 20,
    expectedRuleId: rule.id, changeMode: "rotate", effectiveAtMs: cut });
  assert.equal((await f.repository.getRule(rule.id, { includeArchived: true })).rotationEndMs, cut);
  const next = await f.repository.getRule(result.ruleId, { includeArchived: true });
  assert.equal(next.rotationStartMs, cut);
  assert.equal(next.archivedAtMs, SH("2026-10-11T10:00:00"));
  assert.equal(next.enabled, false);
  await f.round("2026-10-12T09:01:00");
  assert.equal(f.costOn("2026-10-11").length, 2);
});

test("更正绑定与补账任务同事务，浏览历史保留现有任务的退避状态", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T09:00:00");
  const [rule] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-13T10:00:00");
  f.channelKey[1] = 20;
  f.repository.hooks.beforeCommit = ({ name }) => {
    if (name === "bindingTransaction") throw new Error("提交故障");
  };
  const select = () => f.profit.selectKey({ ownStationId: f.own.id, channelId: 1, tokenId: 20, changeMode: "correct", expectedRuleId: rule.id });
  await assert.rejects(select(), /提交故障/);
  assert.equal((await f.repository.getRule(rule.id)).tokenId, 9);
  assert.deepEqual(await f.repository.listSettlementStates([rule.id], { billDates: ["2026-10-10"] }), []);
  delete f.repository.hooks.beforeCommit;
  await select();
  const day = "2026-10-10", state = async () => (await f.repository.listSettlementStates([rule.id], { billDates: [day] }))[0];
  const queued = await state();
  assert.equal(queued.resettleReason, "current_binding");
  await f.repository.recordSettlementState(rule.id, day, { op: "retry", reason: "UPSTREAM_DATA_UNAVAILABLE", attempts: 2,
    nextAttemptAt: f.state.now + 60000, requestedAt: queued.resettleRequestedAt }, f.state.now);
  const retry = await state();
  const startMs = SH("2026-10-10T00:00:00"), endMs = SH("2026-10-11T00:00:00");
  assert.deepEqual(await f.rt.reconciliation.requestHistory({ preset: "custom", startMs, endMs }), { queued: 0, pending: 1 });
  await f.repository.requestResettle(rule.id, [day], { reason: "selected_history", now: f.state.now + 1 });
  assert.deepEqual(await state(), retry);
  for (const minute of [2, 3, 4]) await f.round(`2026-10-13T10:0${minute}:00`);
  assert.equal(f.costOn(day).filter((row) => row.rule_id === rule.id).length, 2, "前天以前的登记任务也会完成");
});

test("手选 Key 与向导使用相同分组条件，换到自动分组失败时保留原绑定", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: {}, tokenGroups: { 20: "auto" } });
  const select = (tokenId) => f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId });
  const current = await select(9);
  await assert.rejects(select(20), { code: "KEY_GROUP_UNSUPPORTED" });
  assert.deepEqual((await f.rt.reconciliation.listRules()).map(({ id, tokenId }) => [id, tokenId]), [[current.ruleId, 9]]);
});

test("更正绑定进入写入锁时若站点或规则已变，拒绝写入和登记重算", async (t) => {
  for (const change of ["station", "rule"]) await t.test(change, async (t) => {
    const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    const [rule] = await f.rt.reconciliation.listRules();
    await f.at("2026-10-12T10:00:00");
    f.channelKey[1] = 20;
    const locked = f.store.withStationLocks.bind(f.store);
    t.mock.method(f.store, "withStationLocks", (ids, write) => locked(ids, () => {
      assert.deepEqual(new Set(ids), new Set([f.own.id, f.supplier.id]));
      if (change === "station") f.store.get(f.supplier.id).authVersion += 1;
      else f.repository.tables.rules.find((item) => item.id === rule.id).scope_version += 1;
      return write();
    }));
    const identified = { ok: true, stale: false, channels: [{ channelId: 1,
      slots: [{ state: "identified", matches: [{ stationId: f.supplier.id, tokenId: 20 }] }] }] };
    await assert.rejects(f.rt.reconciliation.rebindCurrentKey({ ownStationId: f.own.id,
      channelId: 1, tokenId: 20, changeMode: "correct", expectedRuleId: rule.id }, { identified }), { code: "STALE_SCOPE" });
    assert.equal((await f.repository.getRule(rule.id)).tokenId, 9);
    assert.equal((await f.repository.listSettlementStates([rule.id])).some((state) => state.resettleReason === "current_binding" && state.billDate === "2026-10-11"), false);
  });
});

test("选 Key：重绑已在使用的 Key 合入整组，换 Key 只移动实际改动的渠道", async(t)=>{
 const f=await setup(t,{upstreamType:"newapi",keys:[9,20,30],channelKey:{},noAgent:true});
 const pick=(channelId,tokenId)=>f.setSourceAndSelect({ownStationId:f.own.id,channelId,upstreamStationId:f.supplier.id,tokenId});
 await pick(1,9);await f.profit.stop({ownStationId:f.own.id,channelIds:[1]});await pick(7,9);
 await pick(1,30);
 let rules=await f.rt.reconciliation.listRules();assert.deepEqual(rules.map(r=>[r.tokenId,r.channels.map(c=>c.channelId)]).sort((a,b)=>a[0]-b[0]),[[9,[7]],[30,[1]]]);
 await f.profit.stop({ownStationId:f.own.id,channelIds:[1]});await pick(7,20);await pick(1,20);
 rules=await f.rt.reconciliation.listRules();assert.equal(rules.length,1);assert.equal(rules[0].tokenId,20);
 assert.deepEqual(rules[0].channels.map(c=>c.channelId).sort((a,b)=>a-b),[1,7]);
});


// ===== 换 Key 往前找起点：不能查进别的渠道用这把 Key 的日子 =====
const latestCost = (f, ruleId, day) => Number(f.costOn(day).filter((row) => row.rule_id === ruleId).sort((x, y) => y.revision - x.revision)[0]?.cost_usd ?? NaN);
const dayTotalCost = (f, rules, day) => rules.reduce((sum, rule) => sum + (latestCost(f, rule.id, day) || 0), 0);

test("计算明细：这个功能以前固定的日子（没有 Key 行）、固定成本的上游——Key 的成本记 0（和渠道行同一个口径），收入全归这把 Key（single）", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  f.store.get(f.supplier.id).fixedPurchases = [{ amount: 100, days: 30, startDate: null }];
  await f.at("2026-10-10T10:00:00");
  const bound = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T09:00:00"]) await f.round(iso);
  const fact = f.costOn("2026-10-10").find((row) => row.rule_id === bound.ruleId);
  assert.equal(fact.cost_basis, "fixed", "固定成本的上游");
  assert.ok(Number(fact.cost_usd) > 0, "账本里记着读到的用量");
  f.repository.tables.ledgerKeys.splice(0, f.repository.tables.ledgerKeys.length); // 模拟这个功能以前固定的日子：没有 Key 行
  const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [bound.ruleId], day: "2026-10-10" });
  assert.deepEqual([detail.keys.length, detail.keys[0].tokenId, detail.keys[0].costUsd, detail.split.basis], [1, 9, 0, "single"]);
  assert.equal(detail.keys[0].incomeUsd, detail.income.usd);
});

// 让出去的 Key 不算「在用」：渠道 1 那几天算的 Key 9，被后绑的渠道 2 让出之后再重结，不会被渠道 2 让出的记录抢走
test("对方让出去的 Key 不算它在用：渠道 2（后绑）让出的那几天，渠道 1 重结还是按 Key 9 算，不被抢走", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [7, 9], channelKey: {}, noAgent: true, windows: { 7: [-Infinity, SH("2026-10-21T00:00:00")], 9: [-Infinity, Infinity] }, rates: { 7: 3, 9: 1 } });
  await f.at("2026-10-18T10:00:00");
  const one = await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.at("2026-10-18T10:01:00");
  const two = await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 2, upstreamStationId: f.supplier.id, tokenId: 7 });
  for (const day of ["18", "19", "20", "21", "22", "23"]) { await f.round(`2026-10-${day}T23:00:00`); await f.round(`2026-10-${String(Number(day) + 1)}T01:00:00`); }
  await f.at("2026-10-24T10:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-24T10:30:00");
  const rebound = await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 2, tokenId: 9 });
  assert.equal((await f.repository.getRule(one.ruleId, { includeArchived: true })).rotationEndMs, SH("2026-10-24T10:30:00"));
  assert.equal((await f.repository.getRule(rebound.ruleId)).rotationStartMs, SH("2026-10-24T10:30:00"));
  for (const iso of ["2026-10-24T11:00:00", "2026-10-25T01:00:00"]) await f.round(iso);
  await f.repository.requestResettle(one.ruleId, ["2026-10-22"], { now: f.state.now });
  for (const iso of ["2026-10-25T02:00:00", "2026-10-25T03:00:00"]) await f.round(iso);
  const latest = f.costOn("2026-10-22").filter((item) => item.rule_id === one.ruleId).sort((x, y) => y.revision - x.revision)[0];
  assert.equal(Number(latest.cost_usd), DAY, "停算旧规则仍承担复用之前的成本");
  await f.rt.reconciliation.queryRules({ preset: "custom", startMs: SH("2026-10-22T00:00:00"), endMs: SH("2026-10-23T00:00:00") }, { mode: "observe", force: true });
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-22T00:00:00"), endMs: SH("2026-10-23T00:00:00") });
  assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual], [2 * DAY, DAY], "后绑渠道不把已让出的历史拉进新 Key");
  assert.equal((await f.repository.listSettlementStates([one.ruleId])).filter((state) => state.manualReason).length, 0, "没有被「少一半以上」挡住");
});

// 往前找新 Key 第一次有用量的那天：别的绑定让出去的 Key 不算它在用（直接写让出的记录来验证这一条判断）


// ===== 今天：换下来的那条绑定今天没读成，不拖垮整行 =====
// 渠道 1 先在上游 1 用 Key 9（10-29 起），10-30 上午解绑，11 点绑到上游 2 的 Key 50（后绑，收入记在它上面）
async function swappedUpstreamToday(t, { unreadOld }) {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity], 50: [-Infinity, Infinity] }, rates: { 9: 1, 50: 2 } });
  await f.at("2026-10-29T10:00:00");
  const oldRule = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-29T23:00:00");
  await f.at("2026-10-30T09:00:00");
  await f.round("2026-10-30T09:05:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-30T11:00:00");
  const newRule = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 50 });
  let unread = false;
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (unread && url.host === "up.test" && url.pathname === "/api/log/self/stat") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    return inner(input, init);
  });
  await f.at("2026-10-30T15:00:00");
  unread = unreadOld;
  return { f, oldRule, newRule };
}


test("今天：后绑的那条（收入记在它上面）没读成，照旧整行不算、成本「—」；多天范围里今天那一格同样放宽", async (t) => {
  const { f } = await swappedUpstreamToday(t, { unreadOld: false });
  // 后绑那条在上游 2：让上游 2 读超时
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => { const url = new URL(String(input)); if (url.host === "up2.test" && url.pathname === "/api/log/self/stat") throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); return inner(input, init); });
  const row = (await f.rt.reconciliation.profitPage({ preset: "today" })).rows[0];
  assert.deepEqual([row.counted, row.actualCostUsd, row.grossProfitUsd], [false, null, null]);
});


// 放宽生效时 Key 行也要对：各把 Key 的成本之和 = 渠道成本，读成的 Key 行有它真实的成本（不能显示 $0）
const keyCostSum = (row) => row.keys.reduce((total, key) => total + (key.costUsd ?? 0), 0);


test("今天：没读成的那条还在绑着（只是收入记在更晚绑的、已解绑的那条上）——不放宽，整行不算（单看今天、多天范围都是）", async (t) => {
  // 渠道 1：A（上游 1，Key 9，10:00 绑、10:30 解绑），B（上游 2，Key 50，11:00 绑、12:00 解绑，后绑），然后 A 重新打开（绑定时刻不变）：A 在绑、B 已解绑且更晚绑
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity], 50: [-Infinity, Infinity] }, rates: { 9: 1, 50: 2 } });
  await f.at("2026-10-30T10:00:00"); const a = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.at("2026-10-30T10:30:00"); await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-30T11:00:00"); await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 50 });
  await f.at("2026-10-30T12:00:00"); await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-30T12:30:00"); f.channelKey[1]=9; await f.rt.reconciliation.reopenRule(a.ruleId);
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => { const url = new URL(String(input)); if (url.host === "up.test" && url.pathname === "/api/log/self/stat") throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); return inner(input, init); });
  await f.at("2026-10-30T15:00:00");
  const row = (await f.rt.reconciliation.profitPage({ preset: "today" })).rows[0];
  assert.deepEqual([row.bound, row.counted, row.notice?.code], [true, false, "UPSTREAM_COST_UNREAD_TODAY"]);
  const multi = (await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-29T00:00:00"), endMs: SH("2026-10-30T15:00:00") })).rows[0];
  assert.deepEqual([multi.counted, multi.notice?.code], [false, "UPSTREAM_COST_UNREAD_TODAY"]);
});

// ===== 读上游失败：把上游回的原话（脱敏）带到需处理的「查看详细原因」里；找不到 Key 和被拒分开写 =====
const SECRET_TOKEN = "pat-Secret-Token-ABCDEF123456";
async function failingUpstreamFixture(t, reply) {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  f.store.get(f.supplier.id).accessToken = SECRET_TOKEN;
  await f.at("2026-10-30T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-30T10:05:00");
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (reply && url.host === "up.test" && url.pathname === "/api/log/self/stat") return reply(url, init);
    return inner(input, init);
  });
  await f.at("2026-10-30T15:00:00");
  return f;
}
const todayRow = async (f) => (await f.rt.reconciliation.profitPage({ preset: "today" })).rows[0];

test("读账单被上游拒绝（403 / 权限字样）：标题照旧、说明改成「上游不让查这把 Key 的用量……」、按钮「更新登录信息」，详细原因里有状态码、接口路径和上游回的原话", async (t) => {
  const f = await failingUpstreamFixture(t, () => ({ status: 403, text: async () => JSON.stringify({ success: false, message: "无权进行此操作，权限不足 (日志查询已关闭)" }) }));
  const row = await todayRow(f);
  assert.deepEqual([row.counted, row.attention.code, row.attention.title, row.attention.detail, row.attention.action.kind],
    [false, "KEY_INVALID_OR_DENIED", "上游拒绝读取这把 Key", "上游不让查这把 Key 的用量：可能是登录过期，也可能是这个上游关了日志查询", "update_authorization"]);
  assert.equal(row.attention.diagnostic, "HTTP 403 · /api/log/self/stat · 上游回：无权进行此操作，权限不足 (日志查询已关闭)");
});

test("详细原因里不出现 Key、令牌、密码、邮箱：上游回话里回显了这些也要打码；只留接口路径，不带查询参数", async (t) => {
  const f = await failingUpstreamFixture(t, () => ({ status: 403, text: async () => JSON.stringify({ success: false,
    message: `forbidden: Authorization: Bearer ${SECRET_TOKEN} ; api_key=sk-LiveKey1234567890abcdef ; password=hunter2hunter2 ; email=ops@example.com ; token ${SECRET_TOKEN} ; sk-AnotherKey1234567890abcdef` }) }));
  const row = await todayRow(f);
  const text = row.attention.diagnostic;
  assert.match(text, /^HTTP 403 · \/api\/log\/self\/stat · 上游回：/);
  for (const secret of [SECRET_TOKEN, "LiveKey1234567890abcdef", "hunter2hunter2", "ops@example.com", "AnotherKey1234567890abcdef", "token_name", "start_timestamp"]) assert.ok(!text.includes(secret), `不该出现：${secret}`);
  assert.ok(text.length <= 500);
  assert.ok(!JSON.stringify(await f.rt.reconciliation.profitPage({ preset: "today" })).includes(SECRET_TOKEN), "整页响应里也没有令牌");
});

test("上游目录里找不到绑定的 Key：标题「上游里找不到这把 Key」、说明「可能在上游删了或重建了，换成渠道现在用的那把」、按钮「去换 Key」", async (t) => {
  const keys = [9];
  const f = await setup(t, { upstreamType: "newapi", keys, channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-30T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-30T10:05:00");
  keys.splice(0, 1);
  await f.at("2026-10-30T15:00:00");
  const row = await todayRow(f);
  assert.deepEqual([row.attention.code, row.attention.title, row.attention.detail, row.attention.action.kind, row.attention.action.label],
    ["KEY_INVALID_OR_DENIED", "上游里找不到这把 Key", "可能在上游删了或重建了，换成渠道现在用的那把", "go_swap_key", "去换 Key"]);
  assert.ok(row.attention.action.href.startsWith("/stations?action=swap-key"));
});

test("超时是读取类（还在读取，不是需处理）：问题上带着超时的详细原因，过了 7 天升成需处理时气泡里能看到", async (t) => {
  const f = await failingUpstreamFixture(t, () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); });
  const row = await todayRow(f);
  assert.deepEqual([row.counted, row.attention], [false, null], "今天：读取类，不是需处理");
  const result = (await f.rt.reconciliation.queryRules({ ruleIds: [(await f.rt.reconciliation.listRules())[0].id], preset: "today" }, { mode: "evaluate", force: true, origin: "manual" })).results[0];
  const issue = result.health.issues.find((item) => item.code === "UPSTREAM_DATA_UNAVAILABLE");
  assert.match(issue.diagnostic, /^\/api\/log\/self\/stat · 错误：.*timeout/);
});

test("上游回话不是字符串（数组）、秘密正好压在截断边界：先脱敏再截断，详细原因里连秘密的前几个字都没有（令牌、站点密码、邮箱、sk- 开头的 Key）", async (t) => {
  const pad = "x".repeat(290);
  for (const secret of [SECRET_TOKEN, "StationPassw0rdXYZ", "station-ops@example.com", "sk-" + "A".repeat(40)]) {
    const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
    const station = f.store.get(f.supplier.id);
    Object.assign(station, { accessToken: SECRET_TOKEN, password: "StationPassw0rdXYZ", email: "station-ops@example.com" });
    await f.at("2026-10-30T10:00:00");
    await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
    const inner = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "up.test" && url.pathname === "/api/log/self/stat") return { status: 403, text: async () => JSON.stringify({ success: false, message: [pad + "  " + secret] }) };
      return inner(input, init);
    });
    await f.at("2026-10-30T15:00:00");
    const text = (await todayRow(f)).attention?.diagnostic || "";
    assert.match(text, /^HTTP 403 · \/api\/log\/self\/stat · 上游回：/, secret);
    for (const size of [6, 8]) assert.ok(!text.includes(secret.slice(0, size)), `${secret} 的前 ${size} 个字不该出现`);
  }
});

test("Sub2API：读账单被拒、上游回话里回显了登录令牌（JWT）——详细原因里没有它，路径是 /api/v1/usage/stats", async (t) => {
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.Zx9Q-abcDEF_1234567890qwerty";
  const f = await setup(t, { upstreamType: "sub2api", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  f.store.get(f.supplier.id).accessToken = JWT;
  await f.at("2026-10-30T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-30T10:05:00");
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "up.test" && url.pathname === "/api/v1/usage/stats") return { status: 403, text: async () => JSON.stringify({ code: 403, message: ["forbidden", `token ${JWT}`, `Authorization: Bearer ${JWT}`] }) };
    return inner(input, init);
  });
  await f.at("2026-10-30T15:00:00");
  const row = await todayRow(f);
  assert.equal(row.attention?.code, "KEY_INVALID_OR_DENIED");
  assert.match(row.attention.diagnostic, /^HTTP 403 · \/api\/v1\/usage\/stats · 上游回：/);
  assert.ok(!row.attention.diagnostic.includes(JWT.slice(0, 12)) && !JSON.stringify(row).includes(JWT.slice(0, 12)));
});

test("详细原因不进数据库快照：读上游失败后轮询写了今天的快照，快照、账本里都没有上游回的原话和接口路径；上游每轮措辞不一样也不影响「没变就跳过」", async (t) => {
  let n = 0;
  const f = await failingUpstreamFixture(t, () => ({ status: 403, text: async () => JSON.stringify({ success: false, message: `forbidden request-id=${++n} at ${n}` }) }));
  assert.match((await todayRow(f)).attention.diagnostic, /上游回：forbidden request-id=\d+/);
  await f.round("2026-10-30T15:01:00");
  const writes = f.repository.log.snapshotWrites.length;
  await f.round("2026-10-30T15:03:00");
  await f.round("2026-10-30T15:05:00");
  const dump = JSON.stringify(f.repository.tables, (key, value) => (value instanceof Map ? [...value] : value));
  assert.ok(!dump.includes("上游回") && !dump.includes("request-id") && !dump.includes("/api/log/self/stat"), "数据库里没有详细原因");
  assert.equal(f.repository.log.snapshotWrites.length, writes, "措辞每轮不一样，今天的快照也没再写");
});

// ===== 今天上游成本读不到：亮提示，不让用户只看到「—」=====
for (const [label, reply, expectDiag] of [
  ["超时", () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }, /^\/api\/log\/self\/stat · 错误：.*timeout/],
  ["5xx", () => ({ status: 503, text: async () => JSON.stringify({ success: false, message: "service unavailable" }) }), /^HTTP 503 · \/api\/log\/self\/stat · 上游回：service unavailable/],
  ["HTML 524", () => ({ status: 524, text: async () => "<html><body><h1>524 A timeout occurred</h1></body></html>" }), /^HTTP 524 · \/api\/log\/self\/stat · 上游回：<html>.*524 A timeout occurred/],
]) {
  test(`今天上游成本读不到（${label}）：这一行没算进来、名字后面亮蓝色提示「上游成本这会儿读不到」、带脱敏的详细原因，不是需处理；读成了就没有这个提示`, async (t) => {
    const f = await failingUpstreamFixture(t, reply);
    const row = await todayRow(f);
    assert.deepEqual([row.counted, row.incomeUsd, row.actualCostUsd, row.attention], [false, null, null, null], "收入落进没算进来的，成本「—」");
    assert.deepEqual([row.notice.code, row.notice.text, row.notice.detail, row.notice.action], ["UPSTREAM_COST_UNREAD_TODAY", "上游成本这会儿读不到", "这把 Key 今天的用量上游没回过来，今天先不算进合计；读到以后会自动补上。", null]);
    assert.match(row.notice.diagnostic, expectDiag);
    assert.ok(!row.notice.diagnostic.includes(SECRET_TOKEN));
    // 多天范围里今天那一格：同样亮
    const multi = (await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-29T00:00:00"), endMs: SH("2026-10-30T15:00:00") })).rows[0];
    assert.equal(multi.notice?.code, "UPSTREAM_COST_UNREAD_TODAY");
    // 读成了：没有这个提示
    const ok = await failingUpstreamFixture(t, null);
    assert.equal((await todayRow(ok)).notice, null);
  });
}

// ===== 每日利润页「先出页面」：页面只读缓存，读取只在后台轮询那一路 =====
async function twoUpstreams(t) {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity], 50: [-Infinity, Infinity] }, rates: { 9: 1, 50: 2 } });
  await f.at("2026-10-30T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 2, upstreamStationId: f.supplier2.id, tokenId: 50 });
  await f.round("2026-10-30T10:05:00");
  return f;
}
const cachedPage = (f, input = { preset: "today" }) => f.rt.reconciliation.profitPage(input, { cacheOnly: true });
// 收入这一项不比：后台轮询在自营站点没有新消费时沿用上一轮的渠道收入（P1a），和页面以前每次现读不总是同一刻
const moneyOf = (page) => page.rows.map((row) => [row.counted, row.actualCostUsd]);

test("页面只读缓存：轮询刚读过时数和现读一样；一个外面的请求都不发", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  const before = f.requests.length;
  const cached = await cachedPage(f);
  assert.equal(f.requests.length, before, "页面只读缓存：没有任何外面的请求（含自营站点）");
  assert.equal(f.rt._reconciliationLastTodayViewAt.at, f.state.now - 10 * 60000 + 90000, "页面来看今天，算「有人在看」，只维持 90 秒（不是 10 分钟）：页面只开一会儿就关，轮询不会因此多快速读");
  assert.deepEqual(cached.rows.map((row) => row.reading), [false, false]);
  const live = await f.rt.reconciliation.profitPage({ preset: "today" });
  assert.deepEqual(moneyOf(cached), moneyOf(live), "全部正常：数和以前现读的一样");
  assert.ok(cached.rows.every((row) => row.counted && row.notice == null && row.attention == null));
});

test("页面只读缓存：轮询的结果太旧或还没读过，这一行是「还在读取」（不是读不到、没有提示、没有需处理），页面照样出来；零请求", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:30:00"); // 距离上一轮 20 分钟，超过两个轮询间隔 + 2 分钟
  const before = f.requests.length;
  const page = await cachedPage(f);
  assert.equal(f.requests.length, before);
  assert.equal(page.rows.length, 2);
  for (const row of page.rows) {
    assert.deepEqual([row.reading, row.counted, row.notice, row.attention, row.incomeUsd, row.actualCostUsd], [true, false, null, null, null, null]);
  }
  assert.equal(page.pageTotals.grossProfitUsd, null);
});

test("一个上游的统计接口一直不回：页面马上返回；它那一行「还在读取」，别的行有数；读失败后下一次是「读不到」（有提示），不再是「还在读取」", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:30:00");
  const inner = globalThis.fetch;
  const hung = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "up2.test" && url.pathname === "/api/log/self/stat") { f.requests.push("hung"); return new Promise((resolve) => hung.push(() => resolve({ status: 503, text: async () => "upstream busy" }))); }
    return inner(input, init);
  });
  const poll = f.rt.reconciliation.refreshDue(f.state.now); // 后台轮询：Up2 的统计挂着
  for (let i = 0; i < 40 && !hung.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(hung.length, 1, "后台轮询在读 Up2");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const before = f.requests.length;
  const started = performance.now();
  const page = await cachedPage(f);
  assert.ok(performance.now() - started < 1000, "页面不等挂着的上游");
  assert.equal(f.requests.length, before, "页面没有发请求");
  const byChannel = (name) => page.rows.find((row) => row.channels.some((channel) => channel.channelId === name));
  assert.deepEqual([byChannel(1).reading, byChannel(1).counted], [false, true], "Up 的轮询读完了：有数");
  assert.deepEqual([byChannel(2).reading, byChannel(2).counted, byChannel(2).notice, byChannel(2).attention], [true, false, null, null], "Up2 还在读");
  for (const release of hung) release();
  await poll;
  const after = await cachedPage(f);
  const up2 = after.rows.find((row) => row.channels.some((channel) => channel.channelId === 2));
  assert.deepEqual([up2.reading, up2.counted, up2.notice?.code, up2.attention], [false, false, "UPSTREAM_COST_UNREAD_TODAY", null], "真读过、读失败：是「上游成本这会儿读不到」，不是还在读取");
});

test("页面只读缓存发现有没读到的行：踢一下后台轮询；都读到了不踢", async (t) => {
  const f = await twoUpstreams(t);
  let kicks = 0;
  f.rt._reconciliationPollKick = () => { kicks += 1; };
  await f.round("2026-10-30T10:10:00");
  await cachedPage(f);
  assert.equal(kicks, 0);
  await f.at("2026-10-30T10:30:00");
  await cachedPage(f);
  assert.equal(kicks, 1);
});

test("多天范围的页面只读缓存：今天那一格还在读取时，已固定的日子照样有数、不算「没读成」，行标还在读取；读到以后和现读一样", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-10T12:00:00", "2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T09:00:00"]) await f.round(iso);
  await f.at("2026-10-11T15:00:00");
  const reading = await cachedPage(f, { preset: "7d" });
  assert.deepEqual([reading.rows[0].reading, reading.rows[0].incomeUsd, reading.notCountedDays.count], [true, 2 * 86400, 0]);
  await f.round("2026-10-11T15:00:00");
  const done = await cachedPage(f, { preset: "7d" });
  const live = await f.rt.reconciliation.profitPage({ preset: "7d" });
  assert.equal(done.rows[0].reading, false);
  assert.deepEqual(moneyOf(done), moneyOf(live));
});

test("目录读失败的上游：后台轮询按退避重读（不是每轮都读），读成功就恢复", async (t) => {
  const f = await twoUpstreams(t);
  const inner = globalThis.fetch;
  let down = true;
  let reads = 0;
  const up2Reads = () => reads;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "up2.test") reads += 1;
    if (down && url.host === "up2.test") return { status: 500, text: async () => "{}" };
    return inner(input, init);
  });
  f.rt.reconciliation.invalidateSources(); // 目录缓存清掉，下一轮要真读
  await f.round("2026-10-30T10:06:00");
  const first = up2Reads();
  assert.ok(first > 0, "第一次读了、失败");
  await f.round("2026-10-30T10:06:30");
  assert.equal(up2Reads(), first, "半分钟后：退避期里，不再读 Up2 的目录和身份");
  await f.round("2026-10-30T10:07:30");
  assert.ok(up2Reads() > first, "退避过了：再读一次");
  const second = up2Reads();
  await f.round("2026-10-30T10:08:30");
  assert.equal(up2Reads(), second, "第二次失败后退避加倍：一分钟后还在退避");
  down = false;
  await f.round("2026-10-30T10:10:00");
  assert.ok(up2Reads() > second, "退避过了、上游好了：读成功");
  await f.round("2026-10-30T10:11:00");
  const page = await cachedPage(f);
  assert.ok(page.rows.every((row) => row.counted && !row.reading), "恢复以后两行都有数");
});

test("踢后台轮询：没在跑、离上一轮开始已满一个轮询间隔才踢；在跑、刚跑过都不踢（页面再怎么催，两轮的间隔也不会比刷新间隔短）", async (t) => {
  const f = await twoUpstreams(t);
  let calls = 0, release = () => {};
  t.mock.method(f.rt.reconciliation, "refreshDue", async () => { calls += 1; await new Promise((resolve) => { release = resolve; }); });
  f.rt.autoVerify = { verifyDue: async () => {} };
  const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
  startReconciliationPolling(f.rt);
  await settle();
  assert.equal(calls, 1);
  assert.equal(f.rt._reconciliationPollKick(), false, "正在跑");
  release();
  await settle();
  assert.equal(f.rt._reconciliationPollKick(), false, "离上一轮开始不满一个轮询间隔（60 秒）");
  f.state.now += 30000;
  assert.equal(f.rt._reconciliationPollKick(), false, "半个间隔也不踢");
  f.state.now += 31000;
  assert.equal(f.rt._reconciliationPollKick(), true);
  await settle();
  assert.equal(calls, 2, "踢了就马上跑一轮");
  assert.equal(f.rt._reconciliationPollKick(), false, "又在跑");
  release();
  await settle();
  clearTimeout(f.rt._reconciliationPollTimer);
});

test("今天解绑的绑定：页面只读缓存先给「还在读取」；后台轮询顺带读它今天一次以后，和现读一样、数留在页面里", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T12:00:00");
  await f.at("2026-10-10T15:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  const before = await cachedPage(f);
  assert.deepEqual([before.rows.length, before.rows[0].reading, before.rows[0].counted], [1, true, false]);
  await f.round("2026-10-10T15:00:00");
  const done = await cachedPage(f);
  const live = await f.rt.reconciliation.profitPage({ preset: "today" });
  assert.deepEqual([done.rows[0].reading, done.rows[0].counted, done.rows[0].bound, done.rows[0].unboundOn, done.rows[0].actualCostUsd],
    [false, true, false, "2026-10-10", live.rows[0].actualCostUsd]);
  assert.equal(done.rows[0].actualCostUsd, 15 * 3600);
});

test("页面只读缓存：「数据截至」写那份数真实的时刻（轮询读它的那一刻），不是现在；现读的页面写现在", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:12:00");
  const cached = await cachedPage(f);
  assert.equal(Date.parse(cached.asOf), SH("2026-10-30T10:10:00"));
  assert.equal(Date.parse((await f.rt.reconciliation.profitPage({ preset: "today" })).asOf), SH("2026-10-30T10:12:00"));
  await f.at("2026-10-30T10:30:00"); // 太旧、都在读取：没有真实时刻，不写查询时间
  assert.equal((await cachedPage(f)).asOf, null);
});

test("只含今天的范围（自选今天、开始算以来都在今天、每月 1 号的本月）：和今天一样取轮询的结果，有数、不是「—」；结果太旧时「还在读取」", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  const todayStart = SH("2026-10-30T00:00:00");
  const ranges = [{ preset: "custom", startMs: todayStart, endMs: f.state.now }, { preset: "since" }];
  for (const input of ranges) {
    const cached = await cachedPage(f, input);
    assert.deepEqual(cached.rows.map((row) => [row.counted, row.reading]), [[true, false], [true, false]], input.preset);
    assert.deepEqual(moneyOf(cached), moneyOf(await f.rt.reconciliation.profitPage(input)), `${input.preset}：数和现读一样`);
  }
  await f.at("2026-10-30T10:30:00");
  assert.deepEqual((await cachedPage(f, { preset: "custom", startMs: todayStart, endMs: f.state.now })).rows.map((row) => [row.counted, row.reading]), [[false, true], [false, true]], "太旧：还在读取，不是「—」");
  // 每月 1 号的「本月」只含今天
  const g = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await g.at("2026-11-01T10:00:00");
  await g.setSourceAndSelect({ ownStationId: g.own.id, channelId: 1, upstreamStationId: g.supplier.id, tokenId: 9 });
  await g.round("2026-11-01T10:05:00");
  const month = await cachedPage(g, { preset: "month" });
  assert.deepEqual([month.rows[0].counted, month.rows[0].reading], [true, false]);
});

test("多天范围的「数据截至」：只取这一行今天那块实际用的结果；前一天停掉的绑定留着的旧结果不会把整页的时间拖回昨天", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T12:00:00");
  await f.at("2026-10-10T15:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-10T16:00:00"); // 轮询顺带读了这条今天停掉的绑定，留下一份今天的结果
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T09:00:00"]) await f.round(iso);
  await f.at("2026-10-11T10:00:30");
  for (const preset of ["7d", "month"]) {
    const page = await cachedPage(f, { preset });
    assert.equal(Date.parse(page.asOf), f.state.now, `${preset}：不是昨天 16:00`);
  }
});


// ===== 换上游那天，先绑那条一直读不到：读到的先算（规格第九节第二条）=====
async function swapUpstreamFixture(t, { failOld = true, rates = null } = {}) {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, SH("2026-10-11T10:00:00")], 50: [SH("2026-10-11T11:00:00"), Infinity] }, rates: { 9: 1, 50: 2 } });
  if (rates) { f.store.get(f.own.id).cnyPerUsd = rates.own; f.store.get(f.supplier.id).cnyPerUsd = rates.up; f.store.get(f.supplier2.id).cnyPerUsd = rates.up2; }
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T23:00:00"); await f.round("2026-10-11T01:00:00");
  await f.at("2026-10-11T10:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-11T11:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 50 });
  const ctl = { down: failOld };
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (ctl.down && url.host === "up.test" && url.pathname === "/api/log/self/stat") return { status: 503, text: async () => "busy" };
    return inner(input, init);
  });
  for (const iso of ["2026-10-11T23:00:00", "2026-10-12T00:30:00", "2026-10-12T01:00:00", "2026-10-12T09:00:00"]) await f.round(iso);
  return { f, ctl };
}


test("换上游那天先绑那条还没试过结账（刚过零点）：不当成读不到，这天还在读取，不进合计", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, SH("2026-10-11T10:00:00")], 50: [SH("2026-10-11T11:00:00"), Infinity] }, rates: { 9: 1, 50: 2 } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T23:00:00"); await f.round("2026-10-11T01:00:00");
  await f.at("2026-10-11T10:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-11T11:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 50 });
  await f.round("2026-10-11T23:00:00");
  await f.at("2026-10-12T00:05:00"); // 还没到结账的时候，没有任何状态行
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-11T00:00:00"), endMs: SH("2026-10-12T00:00:00") });
  assert.deepEqual([page.rows[0].counted, page.rows[0].reading, page.rows[0].notice?.code ?? null, page.dayCounts.reading], [false, true, null, 1]);
});

// ===== 「还在读取」「已固定」要标对（规格第九节第三条）=====
test("开始算以前的日子不算还在读取：本月只从开始算那天起数；不让页面因此每 10 秒再要一次", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-20T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-20T23:00:00", "2026-10-21T01:00:00", "2026-10-21T23:00:00", "2026-10-22T01:00:00", "2026-10-22T23:00:00", "2026-10-23T01:00:00"]) await f.round(iso);
  await f.at("2026-10-23T10:00:00");
  const page = await f.rt.reconciliation.profitPage({ preset: "month" });
  assert.deepEqual([page.dayCounts.fixed, page.dayCounts.reading, page.dayCounts.today], [3, 0, 1], "10-01 到 10-19 是开始算以前：不是还在读取");
  assert.equal(page.rows[0].reading, false);
});


test("看昨天：有渠道这天没固定，页头不写已固定（还在读取），那一行写「还在读取」；固定了的渠道照常", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity], 50: [-Infinity, Infinity] }, rates: { 9: 1, 50: 2 } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 2, upstreamStationId: f.supplier2.id, tokenId: 50 });
  await f.round("2026-10-10T23:00:00");
  const inner = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "up2.test" && url.pathname === "/api/log/self/stat") return { status: 503, text: async () => "busy" };
    return inner(input, init);
  });
  await f.round("2026-10-11T01:00:00");
  await f.at("2026-10-11T09:00:00");
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-11T00:00:00") });
  assert.ok(f.costOn("2026-10-10").length === 1, "只有 Up 那条固定了");
  const byChannel = (id) => page.rows.find((row) => row.channels.some((channel) => channel.channelId === id));
  assert.deepEqual([byChannel(1).counted, byChannel(1).reading], [true, false]);
  assert.deepEqual([byChannel(2).counted, byChannel(2).reading], [false, true], "没固定的那行标出来");
  assert.deepEqual([page.dayCounts.fixed, page.dayCounts.reading], [0, 1], "页头不写已固定");
});

// ===== 重算后少了一半多（RESETTLE_SHRUNK）的天（规格第九节第四条）：真让状态行写出来 =====
async function shrunkFixture(t) {
  const windows = { 9: [-Infinity, Infinity], 20: [SH("2026-10-12T22:00:00"), Infinity] };
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: {}, noAgent: true, windows, rates: { 9: 1, 20: 3 } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T23:00:00", "2026-10-13T01:00:00"]) await f.round(iso);
  await f.at("2026-10-13T09:00:00");
  const swapped = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 20 });
  assert.equal(swapped.fromDay, "2026-10-12");
  windows[9] = [-Infinity, SH("2026-10-12T01:00:00")]; // 上游的旧日志清掉了：重算出来的比原来少一大截
  for (const iso of ["2026-10-13T09:30:00", "2026-10-13T10:00:00", "2026-10-13T11:00:00"]) await f.round(iso);
  const rule = (await f.rt.reconciliation.listRules())[0];
  const state = (await f.repository.listSettlementStates([rule.id])).find((item) => item.billDate === "2026-10-12");
  assert.equal(state?.manualReason, "RESETTLE_SHRUNK", "状态行真的写出来了（以前的用例没写进去，是空转的）");
  await f.at("2026-10-13T12:00:00");
  return f;
}


// 页顶那句「需处理，没算进来」数的渠道数：需处理且（整行没算进来、或有天被挡掉）的行（和 profit-format.ts 的 attentionSuffix 同一个判断）
const attentionSuffixOf = (page) => page.rows.filter((row) => row.attention && (!row.counted || row.excludedDays > 0)).length;

// ===== 自选范围带时间（半天）、成本估算页「到现在」（规格第九节第五条）=====
async function halfDayFixture(t) {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T23:00:00", "2026-10-12T01:00:00", "2026-10-12T23:00:00", "2026-10-13T01:00:00", "2026-10-13T23:00:00", "2026-10-14T01:00:00", "2026-10-14T09:00:00"]) await f.round(iso);
  return f;
}

test("自选范围从一天中间开始 / 在一天中间结束：那半天合计不算，小格、Key 行、柱状图也都不算，同一个口径", async (t) => {
  const f = await halfDayFixture(t);
  const H = 3600, D = 24 * H;
  for (const [a, b, days] of [["2026-10-11T12:00:00", "2026-10-14T00:00:00", 2], ["2026-10-10T00:00:00", "2026-10-13T12:00:00", 3]]) {
    const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH(a), endMs: SH(b) });
    const [row] = page.rows;
    const cellCost = row.daily.reduce((sum, cell) => sum + (cell.actualCostUsd ?? 0), 0), cellIncome = row.daily.reduce((sum, cell) => sum + (cell.incomeUsd ?? 0), 0);
    assert.equal(row.actualCostUsd, days * D, `${a}：合计 = ${days} 个整天，半天不算`);
    assert.equal(cellCost, row.actualCostUsd, "小格之和 = 合计");
    assert.equal(cellIncome, row.incomeUsd);
    assert.equal(row.keys.reduce((sum, key) => sum + (key.costUsd ?? 0), 0), row.actualCostUsd, "Key 行之和 = 合计");
    assert.equal(page.dailyCost.reduce((sum, day) => sum + day.actualCostUsd, 0), row.actualCostUsd, "柱状图之和 = 合计");
    assert.equal(page.dayCounts.reading, 0, "半天不是还在读取");
    assert.equal(page.notCountedDays.count, 1, "页脚照旧提醒有一天没算进来");
  }
});

test("范围「到现在」：终点比服务器的现在早一点也含今天；浏览器的钟快几分钟以内不报错、当成到现在；快得多才报「不能选以后的时间」", async (t) => {
  const f = await halfDayFixture(t);
  const H = 3600;
  const now = f.state.now;
  const week = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-12T00:00:00"), endMs: now - 300 });
  const live = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-12T00:00:00"), endMs: now });
  assert.equal(week.dayCounts.today, 1, "今天在里面，不被当成半天");
  assert.deepEqual([week.rows[0].actualCostUsd, week.notCountedDays.count], [live.rows[0].actualCostUsd, 0]);
  const skewed = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-12T00:00:00"), endMs: now + 2 * 60000 });
  assert.equal(skewed.dayCounts.today, 1);
  assert.equal(skewed.rows[0].actualCostUsd, live.rows[0].actualCostUsd);
  await assert.rejects(f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-12T00:00:00"), endMs: now + 10 * 60000 }), (error) => error.code === "TIME_RANGE_FUTURE");
  assert.ok(H > 0);
});

// ===== 包月（固定成本）上游（规格第九节第六条）：计算明细、成本估算的每日上游成本，上游成本按 0，不报差额 =====
test("固定成本的上游：计算明细的实付按 0、不报差额，成本估算的每日上游成本按 0（账本里 cost_usd 是用量，不是成本）；和行上一个口径", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  f.store.get(f.supplier.id).fixedPurchases = [{ amount: 100, days: 30, startDate: null }];
  await f.at("2026-10-10T10:00:00");
  const bound = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  for (const iso of ["2026-10-10T23:00:00", "2026-10-11T01:00:00", "2026-10-11T09:00:00"]) await f.round(iso);
  const fact = f.costOn("2026-10-10").find((row) => row.rule_id === bound.ruleId);
  assert.ok(Number(fact.cost_usd) > 0, "账本里记着读到的用量");
  // 账本里这天带一份应付成本（用量折出来的），不扣固定成本的上游拿它比实付就会报假差额
  fact.expected_cost_usd = Number(fact.cost_usd) * 2;
  const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [bound.ruleId], day: "2026-10-10" });
  assert.deepEqual([detail.actual.usd, detail.gap, detail.grossProfitUsd], [0, null, detail.income.usd], "实付 0、不报差额、毛利 = 收入");
  const page = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-11T00:00:00") });
  assert.equal(page.rows[0].actualCostUsd, 0);
  assert.equal(page.dailyCost.reduce((sum, day) => sum + day.actualCostUsd, 0), 0, "每日上游成本按 0");
});

// ===== 按人民币显示（规格第九节第六条）：每天按那天那个上游结账时记下的汇率换算 =====


// ===== 「刷新」（/query observe）：一次刷新只读一次自营站点的渠道列表，各绑定共用（规格第九节第七条）=====
for (const count of [15, 20]) {
  test(`刷新：${count} 条绑定点一次「刷新」，自营站点的渠道列表只读 1 次（不是每条绑定各读一次）；整页的数不变`, async (t) => {
    const ids = Array.from({ length: count }, (_, index) => 50 + index);
    const windows = Object.fromEntries(ids.map((id) => [id, [-Infinity, Infinity]]));
    const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: ids, channelKey: {}, noAgent: true, windows, channelCount: 25 });
    await f.at("2026-10-30T10:00:00");
    for (let index = 0; index < count; index += 1) await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: index + 1, upstreamStationId: f.supplier2.id, tokenId: ids[index] });
    await f.round("2026-10-30T10:05:00");
    await f.at("2026-10-30T10:10:00");
    const channelReads = () => f.requests.filter((item) => item === "own.test/api/channel/").length;
    const before = channelReads(), fromIndex = f.requests.length;
    const refreshed = await f.rt.reconciliation.queryRules({ preset: "today" }, { mode: "observe", force: true, origin: "manual" });
    const reads = channelReads() - before;
    if (process.env.SHOW_COUNTS) console.log(`REFRESH-CHANNEL-READS ${count} ${reads} 自营站点共 ${f.requests.slice(fromIndex).filter((item) => item.startsWith("own.test")).length} 个 ${JSON.stringify(f.requests.slice(fromIndex).filter((item) => item.startsWith("own.test")).reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {}))}`);
    assert.equal(reads, 1, "渠道列表一次刷新只读 1 次");
    assert.equal(refreshed.results.length, count);
    assert.ok(refreshed.results.every((row) => row.health.code === "READY"), "数照常算出来");
  });
}

test("渠道列表同一时间在读的合并成一次：几个调用同时来，只读 1 次", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: {}, noAgent: true, windows: { 9: [-Infinity, Infinity] } });
  await f.at("2026-10-30T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-30T10:05:00");
  const channelReads = () => f.requests.filter((item) => item === "own.test/api/channel/").length;
  const before = channelReads();
  await Promise.all([1, 2, 3].map(() => f.rt.reconciliation.queryRules({ preset: "today" }, { mode: "observe", force: true, origin: "manual" })));
  assert.equal(channelReads() - before, 1, "三个同时的刷新：渠道列表只读 1 次");
});


test("看一天（今天）：小格只有今天一格；整页的数只含今天（0 点到 9 点）", async (t) => {
  const f = await halfDayFixture(t);
  const H = 3600;
  const page = await f.rt.reconciliation.profitPage({ preset: "today" });
  assert.deepEqual(page.rows[0].daily.map((cell) => [cell.day, cell.state]), [["2026-10-14", "today"]]);
  assert.equal(page.rows[0].actualCostUsd, 9 * H, "整页的数只含今天（0 点到 9 点）");
});

// ===== 后台读上游用量统计等 120 秒，页面前等着的读取仍 25 秒（假的慢上游：统计接口 60 秒才回）=====
// 用测试自带的假定时器：统计接口的「慢」和 request() 的超时都是 setTimeout，推进假时钟就等于过了那么久
const yieldTurns = async (n = 30) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
function slowUpstream(t, f, { host = "up2.test", delayMs = 60000, when = () => true } = {}) {
  const inner = globalThis.fetch;
  const state = { slow: true, delayMs, pending: [], aborted: [], active: 0, maxActive: 0 };
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(String(input));
    if (!state.slow || url.host !== host || url.pathname !== "/api/log/self/stat" || !when(url)) return inner(input, init);
    const entry = { signal: init.signal, abortedAt: null, url };
    state.pending.push(entry);
    state.active += 1; state.maxActive = Math.max(state.maxActive, state.active);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { state.active -= 1; resolve(inner(input, init)); }, state.delayMs);
      init.signal?.addEventListener("abort", () => { clearTimeout(timer); state.active -= 1; entry.abortedAt = Date.now(); reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })); });
    });
  });
  return state;
}
const advance = async (t, ms) => { t.mock.timers.tick(ms); await yieldTurns(); };
// 一路推进假时钟直到这个 Promise 完成（读用量统计可能一条接一条地读，每条各等一轮）；最多推进 maxMs
async function runUntil(t, promise, maxMs = 600000) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let spent = 0; !done && spent <= maxMs; spent += 5000) { await yieldTurns(20); if (done) break; t.mock.timers.tick(5000); }
  await yieldTurns(20);
  assert.ok(done, "跑完了");
  return promise;
}

test("后台轮询读今天：上游统计 60 秒才回也读成（等到 120 秒），行上不写「上游成本这会儿读不到」；读不成（150 秒）才是读不到", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:30:00");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = slowUpstream(t, f, { delayMs: 60000 });
  const poll = f.rt.reconciliation.refreshDue(f.state.now);
  await yieldTurns(100);
  assert.equal(slow.pending.length, 1, "后台在读 Up2 的统计");
  await advance(t, 30000); // 过了页面前的 25 秒：后台这条还没被掐
  assert.equal(slow.pending[0].abortedAt, null, "30 秒时没被掐");
  await advance(t, 31000);
  await poll;
  const page = await cachedPage(f);
  assert.deepEqual(page.rows.map((row) => [row.counted, row.reading, row.notice]), [[true, false, null], [true, false, null]], "两行都读成了，没有「读不到」");
  // 对照：慢到 150 秒，到 120 秒被掐，才是读不到
  const g = await twoUpstreams(t);
  await g.round("2026-10-30T10:10:00");
  await g.at("2026-10-30T10:30:00");
  const slow2 = slowUpstream(t, g, { delayMs: 150000 });
  const poll2 = g.rt.reconciliation.refreshDue(g.state.now);
  await yieldTurns(100);
  await advance(t, 119000);
  assert.equal(slow2.pending.at(-1).abortedAt, null, "119 秒还在等");
  await advance(t, 2000);
  await poll2;
  assert.notEqual(slow2.pending.at(-1).abortedAt, null, "120 秒到了被掐");
  const failed = await cachedPage(g);
  assert.deepEqual([failed.rows[1].counted, failed.rows[1].notice?.code], [false, "UPSTREAM_COST_UNREAD_TODAY"]);
});

test("用户在页面前等着的读取仍是 25 秒：计算明细看今天现读", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:30:00");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = slowUpstream(t, f, { delayMs: 60000 });
  const rule = (await f.rt.reconciliation.listRules()).find((item) => item.upstreamStationId === f.supplier2.id);
  const detail = f.rt.reconciliation.profitDetail({ ruleIds: [rule.id], day: "2026-10-30" });
  await yieldTurns(100);
  assert.ok(slow.pending.length >= 1);
  await advance(t, 24000);
  assert.ok(slow.pending.every((entry) => entry.abortedAt == null), "24 秒还在等");
  await advance(t, 2000);
  assert.ok(slow.pending.every((entry) => entry.abortedAt != null), "25 秒到了就掐，不等 120 秒");
  await detail.catch(() => null);
});


test("一个慢上游只占轮询的一条道：其余绑定照常刷新；页面接口不等它，慢的那行用上一轮的数（不超过两个轮询间隔 + 2 分钟），不变成「还在读取」", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:11:00");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = slowUpstream(t, f, { delayMs: 60000 });
  const before = f.requests.length;
  const poll = f.rt.reconciliation.refreshDue(f.state.now);
  await yieldTurns(100);
  assert.equal(slow.pending.length, 1);
  const stored = f.rt._reconciliationLatestToday;
  const up = (await f.rt.reconciliation.listRules()).find((item) => item.upstreamStationId === f.supplier.id);
  assert.ok(Date.parse(stored.get(up.id).value.generatedAt) >= f.state.now - 1000 || stored.get(up.id).at >= f.state.now - 1000, "Up 这一轮已经刷新了，没等慢的那条");
  const mid = f.requests.length;
  const page = await cachedPage(f);
  assert.equal(f.requests.length, mid, "页面接口不等外面、不发请求");
  assert.deepEqual(page.rows.map((row) => [row.counted, row.reading]), [[true, false], [true, false]], "慢的那行用上一轮的数，不写还在读取");
  await advance(t, 61000);
  await poll;
  assert.ok(f.requests.length > before);
});

test("以前因为超时没固定的天（31 天以内）：之后上游回得了，后台自动补固定；慢到 60 秒也能固定", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T23:00:00");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 10-30 过完以后第一次结账：上游一直不回（150 秒，被掐）
  const stuck = slowUpstream(t, f, { delayMs: 150000 });
  await f.at("2026-10-31T00:30:00");
  const first = f.rt.reconciliation.refreshDue(f.state.now);
  await yieldTurns(100);
  await runUntil(t, first);
  const up2 = (await f.rt.reconciliation.listRules()).find((item) => item.upstreamStationId === f.supplier2.id);
  assert.ok(!f.costOn("2026-10-30").some((row) => row.rule_id === up2.id), "超时没固定");
  const state = (await f.repository.listSettlementStates([up2.id])).find((item) => item.billDate === "2026-10-30");
  assert.ok(state?.retryReason, "状态行记着重试，不是需处理");
  // 后来上游变成 60 秒回：到点自动补固定（不用人点）
  stuck.delayMs = 60000;
  await f.at("2026-10-31T03:00:00");
  const second = f.rt.reconciliation.refreshDue(f.state.now);
  await yieldTurns(100);
  await runUntil(t, second);
  assert.ok(f.costOn("2026-10-30").some((row) => row.rule_id === up2.id), "自动补固定了");
});

// ===== 轮询不等最慢的那条：每条绑定各读各的，同时在读的不超过 6 条，同一条不重复读，结账慢不挡今天的刷新 =====
const pollRound = async (f, deltaMs = 60000) => { f.state.now += deltaMs; await f.rt.reconciliation.refreshDue(f.state.now, { background: true }); await yieldTurns(60); };

test("轮询不等最慢的那条：一个上游读 100 秒，别的绑定每一轮都刷新、从来不变成「还在读取」；慢的那条不重复读，读完自己出数", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T10:10:00");
  await f.at("2026-10-30T10:30:00"); // 距离上一次读到已经超过「两个轮询间隔 + 2 分钟」：Up2 的缓存已经不能用
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = slowUpstream(t, f, { delayMs: 100000 });
  const rules = await f.rt.reconciliation.listRules();
  const upRule = rules.find((item) => item.upstreamStationId === f.supplier.id);
  const stored = () => f.rt._reconciliationLatestToday.get(upRule.id)?.value.generatedAt;
  await f.rt.reconciliation.refreshDue(f.state.now, { background: true });
  await yieldTurns(60);
  assert.equal(slow.pending.length, 1, "Up2 在读");
  const seenAt = [stored()];
  for (let round = 1; round <= 5; round += 1) {
    t.mock.timers.tick(15000); // 假时钟走一点，慢的那条还没到 100 秒
    await pollRound(f);
    seenAt.push(stored());
    assert.equal(slow.pending.length, 1, `第 ${round} 轮：慢的那条还在读，不再起第二份`);
    const page = await cachedPage(f);
    const byUpstream = (id) => page.rows.find((row) => row.upstream.stationId === id);
    assert.deepEqual([byUpstream(f.supplier.id).counted, byUpstream(f.supplier.id).reading], [true, false], `第 ${round} 轮：Up 照常有数`);
    assert.deepEqual([byUpstream(f.supplier2.id).counted, byUpstream(f.supplier2.id).reading], [false, true], "Up2 读完之前写「还在读取」");
  }
  assert.equal(new Set(seenAt).size, seenAt.length, "Up 每一轮都刷新了");
  t.mock.timers.tick(30000); await yieldTurns(80); // 慢的那条读完（累计 105 秒）
  await yieldTurns(80);
  const done = await cachedPage(f);
  assert.deepEqual(done.rows.map((row) => [row.counted, row.reading]), [[true, false], [true, false]], "读完以后自己出数");
});

test("后台同时在读的不超过 6 条（跨轮也算），同一条绑定不重复读", async (t) => {
  const ids = Array.from({ length: 9 }, (_, index) => 50 + index);
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: ids, channelKey: {}, noAgent: true, channelCount: 12, windows: Object.fromEntries([9, ...ids].map((id) => [id, [-Infinity, Infinity]])) });
  await f.at("2026-10-30T10:00:00");
  for (let index = 0; index < ids.length; index += 1) await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: index + 1, upstreamStationId: f.supplier2.id, tokenId: ids[index] });
  await f.round("2026-10-30T10:05:00");
  await f.at("2026-10-30T10:30:00");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = slowUpstream(t, f, { delayMs: 100000 });
  await f.rt.reconciliation.refreshDue(f.state.now, { background: true });
  await yieldTurns(60);
  assert.equal(slow.active, 6, "一开始 6 条在读，其余排队");
  await pollRound(f); await pollRound(f); // 又来两轮：不会多起，也不会重复读
  assert.equal(slow.active, 6);
  assert.equal(slow.pending.length, 6);
  t.mock.timers.tick(100000); await yieldTurns(120); // 前 6 条读完，排着的 3 条上场
  assert.ok(slow.pending.length >= 9, "排着的上场了");
  t.mock.timers.tick(100000); await yieldTurns(120);
  assert.ok(slow.maxActive <= 6, `同时在读最多 ${slow.maxActive} 条`);
  const readsOf = (tokenName) => slow.pending.filter((entry) => entry.url.searchParams.get("token_name") === tokenName).length;
  for (const id of ids) assert.equal(readsOf(`Key ${id}`), 1, `Key ${id} 只读了一次`);
});

test("结账慢不挡今天的刷新：昨天的账在后台慢慢读，今天的每一轮照常刷新；上一次结账没做完就不再起第二份，读完自己固定", async (t) => {
  const f = await twoUpstreams(t);
  await f.round("2026-10-30T23:00:00");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dayEnd = SH("2026-10-31T00:00:00") / 1000;
  const slow = slowUpstream(t, f, { delayMs: 100000, when: (url) => Number(url.searchParams.get("start_timestamp")) < dayEnd }); // 只有结 10-30 那天的整天读得慢
  await f.at("2026-10-31T00:30:00");
  const rules = await f.rt.reconciliation.listRules();
  const upRule = rules.find((item) => item.upstreamStationId === f.supplier.id), up2Rule = rules.find((item) => item.upstreamStationId === f.supplier2.id);
  await f.rt.reconciliation.refreshDue(f.state.now, { background: true });
  await yieldTurns(80);
  assert.equal(slow.pending.length, 1, "Up2 结 10-30 在后台读");
  const stamp = () => f.rt._reconciliationLatestToday.get(upRule.id)?.value.generatedAt;
  const first = stamp();
  await pollRound(f);
  assert.notEqual(stamp(), first, "结账还没读完，Up 今天的刷新照常");
  assert.equal(slow.pending.length, 1, "上一次结账没做完：不再起第二份");
  assert.ok(!f.costOn("2026-10-30").some((row) => row.rule_id === up2Rule.id));
  t.mock.timers.tick(100000); await yieldTurns(120);
  assert.ok(f.costOn("2026-10-30").some((row) => row.rule_id === up2Rule.id), "读完自己固定了");
});

test("历史渠道已解绑但金额计入：渠道数量与期间合计一致", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], noAgent: true, channelKey: {} });
  await f.at("2026-10-10T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T20:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-11T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 2, upstreamStationId: f.supplier.id, tokenId: 10 });
  await f.round("2026-10-12T10:00:00");
  f.rt._reconciliationResultCache.clear();
  const page = await cachedPage(f, { preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-12T00:00:00") });
  assert.equal(page.counts.countedChannels, 2);
  assert.equal(page.coverage.accountedChannelCount, 2);
  assert.equal(page.coverage.channels.find((channel) => channel.channelId === 1).status, "accounted");
  assert.equal(page.unlinkedChannelCount, 5);
});

test("主站收入读不到：保留成本真实时间，收入及整页截止时间不冒充现在", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], noAgent: true, channelKey: {} });
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  await f.round("2026-10-10T10:00:00");
  const before = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    return url.host === "own.test" && url.pathname === "/api/log/stat"
      ? { status: 500, text: async () => JSON.stringify({ success: false }) } : before(input, init);
  });
  await f.at("2026-10-10T11:00:00");
  await f.rt.reconciliation.queryRules({ preset: "today" }, { mode: "observe", origin: "manual", force: true });
  const page = await cachedPage(f);
  assert.equal(page.ownIncomeUnavailable.code, "OWN_BILLING_UNAVAILABLE");
  assert.equal(page.timing.incomeThroughMs, null);
  assert.equal(page.timing.costThroughMs, f.state.now);
  assert.equal(page.asOf, null);
});

test("对账今日现读绕过落后明细，多个页面一分钟内共用结果，手动刷新立即重读", async (t) => {
  const { f } = await usageCheckFixture(t);
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
  f.rt.reconciliation = createReconciliationModule(f.rt, { repository: f.repository, ownLogStore: f.ownLogStore });
  await f.at("2026-10-10T12:01:00");
  let channelReads = 0;
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(String(input));
    if (url.host === "own.test" && url.pathname === "/api/log/stat" && url.searchParams.has("channel") && !url.searchParams.has("username") && !url.searchParams.has("token_name")) channelReads += 1;
    return fetch(input, init);
  });
  const stats = () => channelReads;
  const before = stats();
  const [a, b] = await Promise.all([0, 1].map(() => f.rt.reconciliation.profitPage({ preset: "today" }, { cacheOnly: true, refreshToday: true })));
  assert.equal(stats() - before, 1, "同时打开两个页面只查询一次渠道汇总");
  assert.equal(a.rows[0].incomeUsd, 2 * (12 * 3600 + 60), "用最新汇总，不拿十分钟前的桶金额当今天收入");
  assert.deepEqual(a.accountingTotals, b.accountingTotals);
  assert.equal(a.timing.incomeThroughMs, f.state.now);
  const after = stats();
  f.state.now += 30000;
  await f.rt.reconciliation.profitPage({ preset: "7d" }, { cacheOnly: true, refreshToday: true });
  assert.equal(stats(), after, "换时间范围仍共用同一份今天");
  await f.rt.reconciliation.profitPage({ preset: "month" }, { cacheOnly: true, refreshToday: true, forceToday: true });
  assert.equal(stats(), after + 1, "手动刷新不等一分钟缓存过期");
  const ledger = structuredClone(f.repository.tables.ledger);
  const readAt = stats();
  await f.rt.reconciliation.profitPage({ preset: "yesterday" }, { cacheOnly: true, refreshToday: true, forceToday: true });
  assert.equal(stats(), readAt, "看昨天不查询今天，也不重读历史");
  assert.deepEqual(f.repository.tables.ledger, ledger, "页面刷新不重写历史金额");
  f.state.now += 61000;
  await f.rt.reconciliation.profitPage({ preset: "today" }, { cacheOnly: true, refreshToday: true });
  assert.equal(stats(), readAt + 1, "过一分钟自动取得新数据");
});

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`当前统一核算（${upstreamType}）：公共选 Key 入口 A→B→A，最终只算当前 Key 的全天扣费`, async (t) => {
    const f = await setup(t, { upstreamType, keys: [9, 10], noAgent: true, channelKey: {},
      windows: { 9: [-Infinity, Infinity], 10: [-Infinity, Infinity] }, rates: { 9: 1, 10: 3 } });
    await f.at("2026-10-10T10:00:00");
    const created = await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
    const view = async () => (await f.rt.reconciliation.queryRules({ preset: "today", ruleIds: [created.ruleId] }, { mode: "observe", force: true })).results[0];
    const first = await view();
    await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 10 });
    const changed = await view();
    assert.equal(changed.upstream.amountUsd, first.upstream.amountUsd * 3);
    assert.equal(changed.downstream.amountUsd, first.downstream.amountUsd);
    await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 9 });
    const restored = await view();
    assert.deepEqual([restored.upstream.amountUsd, restored.downstream.amountUsd, restored.calculation.profitUsd],
      [first.upstream.amountUsd, first.downstream.amountUsd, first.calculation.profitUsd]);
    assert.equal((await f.repository.listSegments(created.ruleId)).length, 1);
    assert.equal(f.repository.tables.dayKeys.length, 0);
  });

  test(`当前统一核算（${upstreamType}）：重绑后的页面、明细、经营汇总只计当前关系，内部来源随账保存`, async (t) => {
    const f = await setup(t, { upstreamType, keys: [9, 10], noAgent: true, channelKey: {},
      windows: { 9: [-Infinity, Infinity], 10: [-Infinity, Infinity] }, rates: { 9: 1, 10: 3 } });
    await f.at("2026-10-10T10:00:00");
    const old = await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
    await f.round("2026-10-11T08:00:00");
    await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
    const current = await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 10 });
    await f.round("2026-10-11T09:00:00");
    const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
    const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [current.ruleId], day: "2026-10-10" });
    const latest = f.costOn("2026-10-10").filter((row) => row.rule_id === current.ruleId).at(-1);
    assert.ok(latest);
    assert.equal(page.rows.length, 1);
    assert.deepEqual(page.rows[0].ruleIds, [current.ruleId]);
    assert.equal(page.rows[0].actualCostUsd, Number(latest.cost_usd));
    assert.equal(detail.actual.usd, Number(latest.cost_usd));
    const facts = await f.rt.reconciliation.financialFacts({ ownStationId: f.own.id, startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-11T00:00:00"), tz: "Asia/Shanghai" });
    assert.deepEqual(facts.map((item) => item.ruleId), [current.ruleId]);
    assert.equal(latest.detail && JSON.parse(latest.detail).result.accounting.cost.tokenId, 10);
    assert.ok(f.costOn("2026-10-10").some((row) => row.rule_id === old.ruleId), "原始账单保留追溯，但不与重算结果相加");
    assert.equal("sources" in detail, false);
  });
}

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`唯一核算跨入口：${upstreamType} 的利润页、自营业务、日报在重绑前后使用同一金额`, async (t) => {
    const { computeProfit } = await import("./own-helpers.js");
    const { buildReport } = await import("./report.js");
    const { overviewPage } = await import("./overview-page.js");
    const { formatMoney } = await import("../lib/format.js");
    const f = await setup(t, { upstreamType, keys: [9, 20], channelKey: {}, noAgent: true, rates: { 9: 1, 20: 0.2 } });
    f.store.get(f.own.id).cnyPerUsd = 2; f.store.get(f.supplier.id).cnyPerUsd = 0.5;
    f.rt.history = { usedSince: () => null, predict: () => null, dailySpendView: () => ({ state: "none", days: [] }), sparkline: () => [] };
    const bound = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
    await f.at("2026-10-11T10:00:00");
    await f.rt.reconciliation.queryRules({ preset: "yesterday", ruleIds: [bound.ruleId] }, { mode: "observe", force: true });
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "own.test" && ["/api/data/", "/api/data/users"].includes(url.pathname)) {
        // 客户分析故意返回与绑定账单完全不同的消费，不能进入财务金额。
        return new Response(JSON.stringify({ success: true, data: [{ username: "alice", model_name: "m", created_at: SH("2026-10-10T12:00:00") / 1000, quota: 999 * 500000, token_used: 10, count: 1 }] }));
      }
      return realFetch(input, init);
    });
    const verify = async () => {
      const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
      const summary = await computeProfit(f.rt, f.own, { startMs: SH("2026-10-10T00:00:00"), now: SH("2026-10-11T00:00:00") });
      assert.deepEqual(summary, page.financialSummary);
      const home = await overviewPage(f.rt, { preset: "yesterday" });
      assert.deepEqual(home.profit.financialSummary, summary);
      assert.equal(summary.complete, true, "还没开始的渠道不算账单缺口");
      assert.equal(summary.incomeCny, Math.round(page.pageTotals.incomeUsd * 2 * 100) / 100);
      assert.equal(summary.upstreamCostCny, Math.round(page.pageTotals.actualCostUsd * 0.5 * 100) / 100);
      const report = await buildReport(f.rt);
      assert.ok(report.text.includes(`收入：${formatMoney(summary.incomeCny)}`));
      assert.ok(report.text.includes(`净利：${formatMoney(summary.netProfitCny)}`));
      assert.doesNotMatch(report.text, /按余额变化估算|成本可能少算了/);
      return summary;
    };
    const before = await verify();
    f.rt._ownCache = new Map([["old", { stale: true }]]);
    f.channelKey[1] = 20;
    await f.rt.reconciliation.changeRuleKeyManual(bound.ruleId, 20, { changeMode: "correct" });
    assert.equal(f.rt._ownCache.size, 0);
    await f.round("2026-10-11T10:01:00");
    assert.deepEqual(await f.repository.listSettlementStates([bound.ruleId], { billDates: ["2026-10-10"] }), []);
    assert.equal(f.costOn("2026-10-10").filter((row) => row.rule_id === bound.ruleId).length, 2);
    const after = await verify();
    assert.equal(after.incomeCny, before.incomeCny);
    assert.ok(after.upstreamCostCny < before.upstreamCostCny);
    assert.ok(after.netProfitCny > before.netProfitCny);
  });
}

for (const upstreamType of ["newapi", "sub2api"]) {
  test(`实际漏收形态回归：旧 Key 的部分渠道重绑、另一渠道停止，同 Key 的当前绑定不能抹掉停止渠道的历史收入（${upstreamType}）`, async (t) => {
    const f = await setup(t, { upstreamType, noAgent: true, channelKey: {}, keys: [9, 10], rates: { 9: 1, 10: 3 }, channelCount: 42 });
    await f.at("2026-10-10T10:00:00");
    const original = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 });
    await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 22, upstreamStationId: f.supplier.id, tokenId: 9 });
    await f.round("2026-10-11T09:00:00");
    await f.profit.stop({ ownStationId: f.own.id, channelIds: [1, 22] });
    const stopped = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 10 });
    await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 22, upstreamStationId: f.supplier.id, tokenId: 9 });
    await f.round("2026-10-12T09:00:00");
    await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
    let current = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 42, upstreamStationId: f.supplier.id, tokenId: 10 });
    await f.round("2026-10-12T10:00:00");
    const verify = async () => {
      const archivedRuleIds = (await f.rt.reconciliation.listRules({ includeArchived: true })).filter((rule) => rule.archivedAt).map((rule) => rule.id);
      const observed = await f.rt.reconciliation.queryRules({ preset: "yesterday" }, { mode: "observe", force: true, archivedRuleIds });
      assert.deepEqual([...new Set(observed.results.flatMap((result) => result.rule.channels.map((channel) => channel.channelId)))].sort((a, b) => a - b), [1, 22]);
      const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
      assert.deepEqual([...new Set(page.rows.flatMap((row) => row.channels.map((channel) => channel.channelId)))].sort((a, b) => a - b), [1, 22]);
      assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual, page.accountingTotals.gross], [4 * DAY, 4 * DAY, 0],
        JSON.stringify(observed.results.map((item) => [item.rule.id, item.rule.tokenId, item.rule.channels.map((c) => c.channelId), item.rule.rotationStartMs, item.rule.rotationEndMs, item.rule.archivedAtMs, item.downstream?.amountUsd, item.upstream?.countedAmountUsd]), null, 2));
      assert.equal(page.rows.some((row) => row.ruleIds.includes(original.ruleId)), false);
      assert.ok(!f.costOn("2026-10-11").some((row) => row.rule_id === current.ruleId), "后来绑定的渠道不参与之前的费用");
      const latest = f.costOn("2026-10-11").filter((row) => row.rule_id === stopped.ruleId).at(-1);
      assert.deepEqual([Number(latest.revenue_usd), Number(latest.cost_usd)], [2 * DAY, 3 * DAY]);
      assert.equal(JSON.parse(latest.detail).result.accounting.cost.costRuleId, stopped.ruleId);
      const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [stopped.ruleId], day: "2026-10-11" });
      assert.deepEqual([detail.income.usd, detail.actual.usd], [2 * DAY, 3 * DAY]);
      const { computeProfit } = await import("./own-helpers.js");
      const own = await computeProfit(f.rt, f.own, { startMs: SH("2026-10-11T00:00:00"), now: SH("2026-10-12T00:00:00") });
      assert.deepEqual(own, page.financialSummary);
      assert.equal(own.complete, true);
      return own;
    };
    const before = await verify();
    await f.profit.stop({ ownStationId: f.own.id, channelIds: [42] });
    current = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 42, upstreamStationId: f.supplier.id, tokenId: 10 });
    await f.round("2026-10-12T10:01:00");
    assert.deepEqual(await verify(), before, "反复重绑既不丢收入，也不叠加 Key 成本");
  });
}

test("没有渠道账本的固定采购日，按自营售价系数折算主站额度", async (t) => {
  const f = await setup(t, { upstreamType: "newapi" });
  f.store.get(f.supplier.id).createdAt = new Date(SH("2026-10-10T00:00:00")).toISOString();
  await f.store.update(f.own.id, { cnyPerUsd: 7.2 });
  await f.store.update(f.supplier.id, { fixedPurchases: [{ amount: 72, days: 1, startDate: "2026-10-10" }], cnyPerUsd: 2 });
  await f.round("2026-10-11T09:00:00");
  assert.deepEqual(f.costOn("2026-10-10"), []);
  const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" }, { cacheOnly: true });
  assert.equal(page.financialSummary.fixedCostCny, 72);
  assert.equal(page.accountingTotals.fixedCost, 10);
  await f.store.update(f.own.id, { cnyPerUsd: null });
  assert.equal((await f.rt.reconciliation.profitPage({ preset: "yesterday" })).accountingTotals.fixedCost, 72);
});

test("01 · 按量与固定双向切换，人民币范围金额等于两次单日查询，今天直接取当天用量", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.own.id, { cnyPerUsd: 1 });
  await f.store.update(f.supplier.id, { cnyPerUsd: 2 });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-10T23:00:00");
  await f.round("2026-10-11T01:00:00");
  await f.store.update(f.own.id, { cnyPerUsd: 3 });
  await f.store.update(f.supplier.id, { fixedPurchases: [{ amount: 300, days: 10 }], cnyPerUsd: 4 });
  await f.round("2026-10-11T23:00:00");
  await f.round("2026-10-12T01:00:00");
  await f.store.update(f.supplier.id, { fixedPurchases: [], cnyPerUsd: 5 });
  await f.round("2026-10-12T09:00:00");
  const read = async (from, to) => (await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH(from), endMs: SH(to) }, { cacheOnly: true })).financialSummary;
  const a = await read("2026-10-10T00:00:00", "2026-10-11T00:00:00");
  const b = await read("2026-10-11T00:00:00", "2026-10-12T00:00:00");
  const today = await read("2026-10-12T00:00:00", "2026-10-12T09:00:00");
  assert.deepEqual([a.upstreamCostCny, b.upstreamCostCny, b.fixedCostCny, today.upstreamCostCny], [DAY * 2, 0, 30, 9 * 3600 * 5]);
  for (const [from, to, parts] of [["2026-10-10T00:00:00", "2026-10-12T00:00:00", [a, b]], ["2026-10-11T00:00:00", "2026-10-12T09:00:00", [b, today]]]) {
    const range = await read(from, to);
    for (const field of ["incomeCny", "upstreamCostCny", "fixedCostCny", "grossProfitCny", "netProfitCny"]) {
      assert.equal(range[field], parts[0][field] + parts[1][field], field);
    }
  }
});

test("02 · 账号排除日的收支都退出利润，关前和重开后的账、原始单日凭据继续可查", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-10T23:00:00");
  await f.round("2026-10-11T01:00:00");
  await f.store.update(f.supplier.id, { includeInProfit: false });
  await f.round("2026-10-11T23:00:00");
  const excluded = await f.rt.reconciliation.profitPage({ preset: "today" }, { cacheOnly: true });
  assert.deepEqual(excluded.financialSummary.excludedStationIds, [f.supplier.id]);
  assert.equal(excluded.rows.length, 0);
  assert.equal(excluded.financialSummary.incomeCny, null);
  assert.equal(excluded.financialSummary.incomeUnconfirmed.errorCode, "NO_INCLUDED_GROUPS");
  await f.round("2026-10-12T01:00:00");
  await f.store.update(f.supplier.id, { includeInProfit: true });
  await f.round("2026-10-12T09:00:00");
  const range = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH("2026-10-10T00:00:00"), endMs: f.state.now }, { cacheOnly: true });
  const today = (await f.rt.reconciliation.profitPage({ preset: "today" }, { cacheOnly: true })).financialSummary;
  assert.ok(today.incomeCny > 0);
  assert.deepEqual([range.financialSummary.incomeCny, range.financialSummary.upstreamCostCny], [DAY * 2 + today.incomeCny, DAY + today.upstreamCostCny]);
  const facts = await f.repository.listLedgerDayFacts(range.rows[0].ruleIds, "2026-10-10", "2026-10-11");
  assert.deepEqual(facts.map((row) => [row.includedInProfit, row.revenueUsd, row.costUsd]), [[true, DAY * 2, DAY], [false, DAY * 2, DAY]]);
});

test("03/04 · 多 Key 共用在列表、手动和后台都挂起；停算成员仅在明确开启完整组后恢复", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], channelKey: { 1: 9, 2: 10 } });
  const input = { ownStationId: f.own.id };
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ...input, channelIds: [1, 2] });
  await f.profit.stop({ ...input, channelIds: [2] });
  f.channelKey[2] = [9, 10];
  await f.round("2026-10-10T12:00:00");
  assert.equal((await f.profit.status(f.own.id)).channels.find((c) => c.channelId === 1).reason, "KEY_SHARED_WITH_MULTI_KEY");
  await assert.rejects(f.profit.selectKey({ ...input, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 9 }), { code: "KEY_SHARED_WITH_MULTI_KEY" });
  const active = () => f.rt.reconciliation.listRules().then((rows) => rows.filter((rule) => rule.enabled && !rule.archivedAt));
  assert.equal((await active())[0].keyIssue.code, "SOURCE_BINDING_UNCONFIRMED");
  f.channelKey[2] = 9;
  await f.round("2026-10-10T14:00:00");
  assert.deepEqual((await active()).map((rule) => rule.channels.map((c) => c.channelId)), [[1]]);
  assert.deepEqual((await f.rt.reconciliation.listChannelOptouts(f.own.id)).map((c) => c.channelId), [2]);
  assert.equal((await f.profit.status(f.own.id)).channels.find((c) => c.channelId === 1).reason, "COST_COVERAGE_UNKNOWN");
  const resumed = await f.profit.start({ ...input, channelIds: [2] });
  assert.deepEqual(resumed.failed, []);
  assert.deepEqual((await active()).map((rule) => rule.channels.map((c) => c.channelId)), [[1, 2]]);
  assert.deepEqual(await f.rt.reconciliation.listChannelOptouts(f.own.id), []);
});

test("20 · 解绑次日不计待办，常规回看期外的解绑前有效请求可结账，重复申请不重复入队", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-11T10:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-12-01T13:00:00");
  const request = (start, end) => f.rt.reconciliation.requestHistory({ preset: "custom", startMs: SH(start + "T00:00:00"), endMs: SH(end + "T00:00:00") });
  assert.deepEqual(await request("2026-10-12", "2026-10-13"), { queued: 0, pending: 0 });
  assert.deepEqual(await request("2026-10-10", "2026-10-11"), { queued: 1, pending: 1 });
  assert.deepEqual(await request("2026-10-10", "2026-10-11"), { queued: 0, pending: 1 });
  const [archived] = await f.repository.listRules({ includeArchived: true });
  await f.repository.requestResettle(archived.id, ["2026-10-12"], { reason: "selected_history", now: f.state.now });
  await f.round("2026-12-01T13:01:00");
  assert.deepEqual(await f.repository.listSettlementStates([archived.id], { billDates: ["2026-10-12"] }), [], "旧版误登记的解绑后日子被清除");
  assert.equal(f.costOn("2026-10-10").length, 1);
  assert.deepEqual(await request("2026-10-10", "2026-10-11"), { queued: 0, pending: 0 });
});

test("16 · 开始算以来保留四百天前已解绑的日账，日序列一直到最近业务日", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T09:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2027-12-01T09:00:00");
  const page = await f.rt.reconciliation.profitPage({ preset: "since" }, { cacheOnly: true });
  assert.equal(page.dailyIncome[0].day, "2026-10-10");
  assert.equal(page.dailyIncome.at(-1).day, "2027-12-01");
  assert.ok(page.dailyIncome.length > 400);
  assert.equal(page.dailyIncome[0].incomeCny, DAY * 2);
  assert.equal(page.rows[0].daily.length, 31);
});

test("02 · 固定采购关闭当天停止摊销，重开当天恢复；日记录缺席也按各日参与设置摊一次", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.supplier.id, { fixedPurchases: [{ amount: 300, days: 10 }] });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-10T23:00:00");
  await f.round("2026-10-11T01:00:00");
  await f.store.update(f.supplier.id, { includeInProfit: false });
  await f.round("2026-10-11T09:00:00");
  const read = async (from, to) => (await f.rt.reconciliation.profitPage({ preset: "custom", startMs: SH(from), endMs: SH(to) }, { cacheOnly: true })).financialSummary;
  assert.equal((await read("2026-10-10T00:00:00", "2026-10-11T09:00:00")).fixedCostCny, 30);
  const recorded = f.repository.listFixedCostDays.bind(f.repository);
  const noDailyRows = t.mock.method(f.repository, "listFixedCostDays", async () => []);
  assert.equal((await read("2026-10-10T00:00:00", "2026-10-11T09:00:00")).fixedCostCny, 30, "关闭后的查询仍保留以前参与的固定采购日");
  noDailyRows.mock.restore();
  await f.round("2026-10-12T01:00:00");
  await f.store.update(f.supplier.id, { includeInProfit: true });
  await f.round("2026-10-12T09:00:00");
  const entries = await recorded([f.supplier.id], "2026-10-10", "2026-10-11");
  assert.deepEqual(entries.map((row) => [row.billDate, row.basis, row.costCny]), [["2026-10-10", "fixed", 30], ["2026-10-11", "excluded", 0]]);
  assert.equal((await read("2026-10-10T00:00:00", "2026-10-12T09:00:00")).fixedCostCny, 41.25);
  t.mock.method(f.repository, "listFixedCostDays", async () => []);
  const total = await read("2026-10-10T00:00:00", "2026-10-12T09:00:00");
  assert.equal(total.fixedCostCny, 41.25, "没有固定采购日记录时也保持已纳入日 30 元，加重开当天 9 小时 11.25 元");
  assert.equal(total.upstreamCostCny, 0);
});

test("跨上游重结用目标上游当日采购快照，保留自营汇率；已错用旧采购价的历史可复核更正", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50, 51], channelKey: {}, noAgent: true });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.own.id, { cnyPerUsd: 2 });
  await f.store.update(f.supplier.id, { cnyPerUsd: 3 });
  await f.store.update(f.supplier2.id, { cnyPerUsd: 5 });
  const bind = (channelId, upstreamStationId, tokenId) => f.correctSourceAndSelect({ ownStationId: f.own.id, channelId, upstreamStationId, tokenId });
  const first = await bind(1, f.supplier.id, 9);
  await bind(2, f.supplier2.id, 51);
  await f.round("2026-10-10T23:00:00");
  await f.round("2026-10-11T09:00:00");
  await f.store.update(f.own.id, { cnyPerUsd: 8 });
  await f.store.update(f.supplier2.id, { cnyPerUsd: 9, fixedPurchases: [{ amount: 300, days: 10 }] });
  assert.equal((await bind(1, f.supplier2.id, 50)).ruleId, first.ruleId);
  await f.round("2026-10-11T10:00:00");
  const versions = () => f.costOn("2026-10-10").filter((r) => r.rule_id === first.ruleId);
  let latest = versions().at(-1);
  assert.deepEqual([Number(latest.revision), Number(latest.revenue_rate), latest.cost_basis, Number(latest.cost_rate), Number(latest.cost_usd)], [2, 2, "usage", 5, DAY]);
  const [channel] = (await f.rt.reconciliation.profitPage({ preset: "yesterday" })).rows.filter((row) => row.ruleIds.includes(first.ruleId));
  assert.equal(channel.actualCostCny, DAY * 5);
  // 复原旧程序出过的两份真实形状：第二版的扣费已是新上游，但当时仍承袭首版采购价。
  for (const row of f.costOn("2026-10-10")) {
    const detail = JSON.parse(row.detail);
    delete detail.result.accounting.purchaseStationId;
    row.detail = JSON.stringify(detail);
  }
  latest.cost_rate = "3.000000";
  await f.repository.requestResettle(first.ruleId, ["2026-10-10"], { reason: "current_binding", now: f.state.now });
  await f.round("2026-10-11T10:02:00");
  latest = versions().at(-1);
  assert.deepEqual([Number(latest.revision), Number(latest.cost_rate), JSON.parse(latest.detail).result.accounting.purchaseStationId], [3, 5, f.supplier2.id]);
  await f.repository.requestResettle(first.ruleId, ["2026-10-10"], { reason: "current_binding", now: f.state.now });
  await f.round("2026-10-11T10:04:00");
  assert.equal(versions().length, 3);
});

test("跨上游重结没有目标日采购价时用目标自身设置，参与开关仍按目标当天", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.supplier.id, { cnyPerUsd: 2, fixedPurchases: [{ amount: 300, days: 10 }] });
  await f.store.update(f.supplier2.id, { cnyPerUsd: 5, includeInProfit: false });
  const bind = (upstreamStationId, tokenId) => f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId, tokenId });
  const first = await bind(f.supplier.id, 9);
  await f.round("2026-10-10T23:00:00");
  await f.round("2026-10-11T09:00:00");
  await f.store.update(f.supplier2.id, { includeInProfit: true });
  await bind(f.supplier2.id, 50);
  await f.round("2026-10-11T10:00:00");
  const rows = f.costOn("2026-10-10").filter((r) => r.rule_id === first.ruleId);
  assert.deepEqual(rows.map((r) => [r.cost_basis, Number(r.cost_rate), JSON.parse(r.detail).result.accounting.includedInProfit]), [["fixed", 2, true], ["usage", 5, false]]);
  assert.equal(Number(rows[1].cost_usd), DAY);
  const summary = (await f.rt.reconciliation.profitPage({ preset: "yesterday" })).financialSummary;
  assert.equal(summary.incomeUnconfirmed.errorCode, "NO_INCLUDED_GROUPS");
});

test("跨上游更正后，后台固定采购日结等待新版渠道账", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9 }, keys: [9], secondKeys: [20] });
  const ownStationId = f.own.id, day = "2026-10-10";
  await f.store.update(f.supplier2.id, { fixedPurchases: [{ amount: 240, days: 10, startDate: day }] });
  await f.profit.start({ ownStationId, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T00:30:00");
  await f.rt.reconciliation.queryRules({ preset: "yesterday" }, { mode: "observe", force: true });
  assert.deepEqual(f.costOn(day).map((row) => row.cost_basis), ["usage"]);
  await f.setSourceAndSelect({ ownStationId, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 20, changeMode: "correct", expectedRuleId: old.id });
  const save = f.repository.saveSnapshotsForScope.bind(f.repository);
  const gate = Promise.withResolvers();
  t.mock.method(f.repository, "saveSnapshotsForScope", async (...args) => {
    if (args[3]?.ledger?.entry?.billDate === day) await gate.promise;
    return save(...args);
  });
  const fixedDays = () => f.repository.listFixedCostDays([f.supplier2.id], day, day);
  await f.at("2026-10-11T00:40:00");
  try {
    await f.rt.reconciliation.refreshDue(f.state.now, { background: true });
    assert.deepEqual(await fixedDays(), [], "旧上游的 usage 行不能固定新上游的采购费");
  } finally {
    gate.resolve();
    await Promise.all([...f.rt._reconciliationBgInflight.values()]);
  }
  assert.deepEqual(f.costOn(day).map((row) => row.cost_basis), ["usage", "fixed"]);
  await f.round("2026-10-11T00:41:00");
  assert.deepEqual((await fixedDays()).map(({ basis, costCny }) => [basis, costCny]), [["fixed", 24]]);
  const { financialSummary } = await f.rt.reconciliation.profitPage({ preset: "yesterday" }, { cacheOnly: true });
  assert.deepEqual([financialSummary.upstreamCostCny, financialSummary.fixedCostCny], [0, 24]);
});

test("跨上游更正后，超过 31 天不再重结的旧上游账本不会永久卡住新上游的固定采购日结", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9 }, keys: [9], secondKeys: [20] });
  const ownStationId = f.own.id, oldDay = "2026-10-10";
  f.supplier2.createdAt = "2026-10-10T01:00:00.000Z";
  await f.store.update(f.supplier2.id, { fixedPurchases: [{ amount: 240, days: 10, startDate: oldDay }] });
  await f.profit.start({ ownStationId, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T00:30:00");
  await f.rt.reconciliation.queryRules({ preset: "yesterday" }, { mode: "observe", force: true });
  assert.deepEqual(f.costOn(oldDay).map((row) => row.cost_basis), ["usage"]);
  await f.at("2026-11-16T00:30:00");
  await f.setSourceAndSelect({ ownStationId, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 20, changeMode: "correct", expectedRuleId: old.id });
  await f.round("2026-11-16T00:40:00");
  const rows = await f.repository.listFixedCostDays([f.supplier2.id], oldDay, oldDay);
  assert.deepEqual(rows.map(({ basis, costCny }) => [basis, costCny]), [["fixed", 24]]);
});

test("同账号合并保留旧账，已按量记账的日子不重复扣固定采购", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9 }, keys: [9], secondKeys: [9] });
  const day = "2026-10-10";
  await f.store.update(f.supplier2.id, { fixedPurchases: [{ amount: 240, days: 10, startDate: day }] });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-11T00:30:00");
  await f.rt.reconciliation.queryRules({ preset: "yesterday" }, { mode: "observe", force: true });
  assert.deepEqual(f.costOn(day).map((row) => row.cost_basis), ["usage"]);
  await f.store.mergeUpstreams({
    retainedId: f.supplier2.id, mergedIds: [f.supplier.id],
    patchesFor: () => ({ retained: {}, merged: { [f.supplier.id]: { mergedInto: f.supplier2.id } } }),
    within: async () => { f.repository.tables.rules[0].upstream_station_id = f.supplier2.id; },
  });
  await f.round("2026-10-11T00:40:00");
  assert.deepEqual(f.costOn(day).map((row) => row.cost_basis), ["usage"], "合并保留历史渠道账");
  const [fixed] = await f.repository.listFixedCostDays([f.supplier2.id], day, day);
  assert.deepEqual([fixed.basis, fixed.costCny], ["usage", 0]);
});

for (const fixedRate of [5, null]) test(`跨到包月上游使用目标日固定模式及系数 ${fixedRate ?? "未配置"}；同站换 Key 保持旧账`, async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10], secondKeys: [50], channelKey: {}, noAgent: true });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.supplier.id, { cnyPerUsd: 2 });
  await f.store.update(f.supplier2.id, { cnyPerUsd: fixedRate, fixedPurchases: [{ amount: 300, days: 10 }] });
  const bind = (upstreamStationId, tokenId) => f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId, tokenId });
  const first = await bind(f.supplier.id, 9);
  await f.round("2026-10-10T23:00:00");
  await f.round("2026-10-11T09:00:00");
  const [old] = f.costOn("2026-10-10").filter((r) => r.rule_id === first.ruleId);
  const oldDetail = JSON.parse(old.detail);
  delete oldDetail.result.accounting.includedInProfit;
  delete oldDetail.result.accounting.purchaseStationId;
  old.detail = JSON.stringify(oldDetail);
  const [targetDay] = await f.repository.listFixedCostDays([f.supplier2.id], "2026-10-10", "2026-10-10");
  assert.deepEqual([targetDay.basis, targetDay.costRate], ["fixed", fixedRate]);
  await f.store.update(f.supplier.id, { cnyPerUsd: 7 });
  await f.store.update(f.supplier2.id, { fixedPurchases: [], cnyPerUsd: 11 });
  await bind(f.supplier.id, 10);
  const versions = () => f.costOn("2026-10-10").filter((r) => r.rule_id === first.ruleId);
  await f.round("2026-10-11T10:00:00");
  assert.equal(Number(versions().at(-1).cost_rate), 2);
  assert.equal(JSON.parse(versions().at(-1).detail).result.accounting.includedInProfit, null, "旧日账没有同站参与依据时保留待核");
  await bind(f.supplier2.id, 50);
  await f.round("2026-10-11T10:05:00");
  const [held] = await f.repository.listSettlementStates([first.ruleId], { billDates: ["2026-10-10"] });
  if (held?.manualReason === "RESETTLE_SHRUNK") {
    await f.rt.reconciliation.queryRules({ preset: "yesterday", ruleIds: [first.ruleId] },
      { mode: "observe", origin: "manual", force: true, confirmShrink: true, confirmedAfter: held.detail.shrunk.after });
  }
  const final = versions().at(-1);
  assert.deepEqual([final.cost_basis, Number(final.cost_rate), JSON.parse(final.detail).result.accounting.cost.stationId], ["fixed", fixedRate ?? 1, f.supplier2.id]);
  const summary = (await f.rt.reconciliation.profitPage({ preset: "yesterday" })).financialSummary;
  assert.deepEqual([summary.upstreamCostCny, summary.fixedCostCny], [0, 30]);
});

test("旧跨上游版本金额恰好相同也要固定修复后的采购出处，随后调价、重结不改历史", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [50], channelKey: {}, noAgent: true });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.supplier.id, { cnyPerUsd: 2 });
  await f.store.update(f.supplier2.id, { cnyPerUsd: 2 });
  const bind = (upstreamStationId, tokenId) => f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId, tokenId });
  const first = await bind(f.supplier.id, 9);
  await f.round("2026-10-11T09:00:00");
  await bind(f.supplier2.id, 50);
  await f.round("2026-10-11T10:00:00");
  const versions = () => f.costOn("2026-10-10").filter((r) => r.rule_id === first.ruleId);
  for (const row of versions()) {
    const detail = JSON.parse(row.detail);
    delete detail.result.accounting.purchaseStationId;
    row.detail = JSON.stringify(detail);
  }
  const explicit = async (at) => {
    await f.repository.requestResettle(first.ruleId, ["2026-10-10"], { reason: "current_binding", now: f.state.now });
    await f.round(at);
  };
  await explicit("2026-10-11T10:02:00");
  assert.equal(versions().length, 3, "原价相同，仍需留下经复核的目标采购来源");
  assert.equal(JSON.parse(versions().at(-1).detail).result.accounting.purchaseStationId, f.supplier2.id);
  await f.store.update(f.supplier2.id, { cnyPerUsd: 6 });
  await explicit("2026-10-11T10:04:00");
  assert.deepEqual(versions().map((row) => Number(row.cost_rate)), [2, 2, 2]);
});

for (const platform of ["newapi", "sub2api"]) {
  test(`正常轮换按实际生效段结账，昨日、今天、跨日合计和每把 Key 的明细一致（${platform}）`, async (t) => {
    const midnight = SH("2026-10-11T00:00:00"), cut = midnight + 9 * 3600000 + (platform === "newapi" ? 250 : 0);
    const firstSeconds = Math.ceil((cut - midnight) / 1000), afterSeconds = DAY - firstSeconds;
    const f = await setup(t, { upstreamType: platform, keys: [9, 20], channelKey: { 1: 9 },
      windows: platform === "sub2api" ? { 9: [-Infinity, cut], 20: [cut, Infinity] } : {}, rates: { 20: 2 } });
    await f.at("2026-10-10T10:00:00");
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    await f.round("2026-10-11T01:00:00");
    const [old] = await f.rt.reconciliation.listRules();
    await f.at("2026-10-11T10:00:00");
    const changed = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id,
      tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: cut });
    const service = f.rt.reconciliation;
    const today = await service.profitPage({ preset: "today" }, { refreshToday: true });
    assert.deepEqual([today.accountingTotals.income, today.accountingTotals.actual], [72000, firstSeconds + (36000 - firstSeconds) * 2]);
    const observed = await service.queryRules({ preset: "today" }, { mode: "observe", force: true });
    assert.deepEqual([observed.windowGroups[0].totals.knownIncomeUsd, observed.windowGroups[0].totals.knownCostUsd], [72000, firstSeconds + (36000 - firstSeconds) * 2]);
    await f.round("2026-10-12T01:00:00");
    await f.round("2026-10-12T09:00:00");
    const prior = await service.profitPage({ preset: "custom", startMs: midnight - DAY * 1000, endMs: midnight });
    assert.deepEqual([prior.rows[0].ruleIds, prior.accountingTotals.income, prior.accountingTotals.actual], [[old.id], 2 * DAY, DAY]);
    const page = await service.profitPage({ preset: "yesterday" });
    const cost = firstSeconds + afterSeconds * 2;
    assert.deepEqual([page.accountingTotals.income, page.accountingTotals.actual, page.accountingTotals.gross], [2 * DAY, cost, 2 * DAY - cost]);
    assert.deepEqual(page.rows[0].keys.map((key) => [key.tokenId, key.incomeUsd, key.costUsd]).sort((a, b) => a[0] - b[0]),
      [[9, firstSeconds * 2, firstSeconds], [20, afterSeconds * 2, afterSeconds * 2]]);
    const detail = await service.profitDetail({ day: "2026-10-11", ruleIds: [old.id, changed.ruleId] });
    assert.deepEqual([detail.income.usd, detail.actual.usd, detail.grossProfitUsd, detail.split.basis], [2 * DAY, cost, 2 * DAY - cost, "period"]);
    const range = await service.profitPage({ preset: "custom", startMs: midnight - DAY * 1000, endMs: midnight + DAY * 1000 });
    assert.deepEqual([range.accountingTotals.income, range.accountingTotals.actual], [4 * DAY, DAY + cost]);
  });
}

test("Sub2API 同日将 Key 移给其他渠道后，双方都保留待核，账本不重复登记日费", async (t) => {
  const cut = SH("2026-10-11T09:00:00");
  const f = await setup(t, { upstreamType: "sub2api", keys: [9, 20], channelKey: { 1: 9, 2: 20 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  const old = (await f.rt.reconciliation.listRules()).find((rule) => rule.tokenId === 9);
  f.channelKey[2] = 9;
  await f.at("2026-10-11T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: cut });
  await f.round("2026-10-12T01:00:00");
  assert.equal(f.costOn("2026-10-11").length, 0);
  const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
  assert.equal(page.financialSummary.complete, false);
  assert.equal(page.accountingTotals.gross, null);
  const states = await f.repository.listSettlementStates((await f.rt.reconciliation.listRules({ includeArchived: true })).map((rule) => rule.id));
  const held = states.filter((state) => state.billDate === "2026-10-11");
  assert.ok(held.length && held.every((state) => state.manualReason === "SUB2_KEY_DAY_UNATTRIBUTED"), JSON.stringify(held.map((state) => [state.manualReason, state.retryReason])));
});

test("Sub2API 的非轮换同伴也不能使用有冲突的同日整笔 Key 成本", async (t) => {
  const f = await setup(t, { upstreamType: "sub2api", keys: [9, 20], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id,
    tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: SH("2026-10-11T09:00:00") });

  // 模拟历史上独立存在、没有轮换起点的同 Key 绑定。
  const current = f.state.now;
  f.state.now = SH("2026-10-11T08:00:00");
  const channel = f.rt.channelOnboarding.getSourceCatalogue().channels.find((item) => item.id === 2);
  const peer = await f.repository.createRule({ ...old, billingEffectiveFrom: f.state.now, initialRatio: 1,
    sourceBinding: { 2: channel.revision }, channels: [{ channelId: 2, name: channel.name }] });
  f.state.now = current;
  const result = (await f.rt.reconciliation.queryRules({ preset: "today", ruleIds: [peer.id] }, { mode: "evaluate", force: true })).results[0];
  assert.equal(result.calculation.profitUsd, null);
  assert.ok(result.health.issues.some((issue) => issue.code === "SUB2_KEY_DAY_UNATTRIBUTED"), JSON.stringify(result.health.issues));
});


test("跨站同号 Key 轮换后重结已固定的当天，旧版保留审计，两站成本按各自汇率列示", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9], secondKeys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.store.update(f.own.id, { cnyPerUsd: 3 });
  await f.store.update(f.supplier.id, { cnyPerUsd: 2 });
  await f.store.update(f.supplier2.id, { cnyPerUsd: 5 });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.round("2026-10-11T01:00:00");
  await f.round("2026-10-12T01:00:00");
  const day = { preset: "custom", startMs: SH("2026-10-11T00:00:00"), endMs: SH("2026-10-12T00:00:00") };
  const full = await f.repository.latestLedgerEntry(old.id, { ...day, timezone: old.timezone });
  assert.deepEqual([full.revision, full.revenueUsd, full.costUsd], [1, DAY * 2, DAY]);
  await f.store.update(f.own.id, { cnyPerUsd: 7 });
  const cut = SH("2026-10-11T04:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier2.id, tokenId: 9, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: cut });
  await f.round("2026-10-12T09:00:00");
  const page = await f.rt.reconciliation.profitPage(day);
  assert.equal(page.financialSummary.incomeCny, 2 * DAY * 3);
  const costs = page.financialSummary.costs;
  assert.deepEqual([page.pageTotals.incomeUsd, page.pageTotals.actualCostUsd, page.financialSummary.upstreamCostCny], [DAY * 2, DAY, 4 * 3600 * 2 + 20 * 3600 * 5]);
  assert.deepEqual([f.supplier.id, f.supplier2.id].map((id) => costs.find((part) => part.stationId === id)?.cny), [28800, 360000]);
  const oldEntries = f.costOn("2026-10-11").filter((row) => row.rule_id === old.id);
  assert.deepEqual(oldEntries.map((row) => [row.revision, Number(row.revenue_usd), Number(row.cost_usd)]), [[1, 2 * DAY, DAY], [2, 28800, 14400]]);
});

for (const scenario of ["newapi-disabled", "sub2api-expired", "sub2api-deleted-readable", "sub2api-deleted-denied"]) {
  test(`已轮换的旧 Key 按历史扣费结账，当前目录状态不改变已使用的金额（${scenario}）`, async (t) => {
    const [platform, status] = scenario.split("-"), cut = SH("2026-10-11T09:00:00");
    const f = await setup(t, { upstreamType: platform, keys: [9, 20], channelKey: { 1: 9 }, windows: { 9: [-Infinity, cut], 20: [cut, Infinity] } });
    await f.at("2026-10-10T10:00:00");
    await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
    await f.round("2026-10-11T01:00:00");
    const [old] = await f.rt.reconciliation.listRules();
    await f.at("2026-10-11T10:00:00");
    await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: cut });
    if (status === "deleted") f.state.hiddenKeys.add(9);
    else f.state.keyStatuses[9] = platform === "newapi" ? 2 : "expired";
    if (scenario.endsWith("denied")) f.state.deniedKeyBills.add(9);
    await f.round("2026-10-12T01:00:00");
    const entry = f.costOn("2026-10-11").find((row) => row.rule_id === old.id);
    const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
    if (scenario.endsWith("denied")) {
      assert.equal(entry, undefined);
      assert.equal(page.accountingTotals.gross, null);
    } else {
      assert.deepEqual([Number(entry?.cost_usd), page.accountingTotals.actual, page.accountingTotals.gross], [32400, DAY, DAY]);
    }
  });
}

test("普通停算后上游删 Key，仍按已核验的编号结算停算当天整天", async (t) => {
  const f = await setup(t, { upstreamType: "sub2api", keys: [9], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [rule] = await f.rt.reconciliation.listRules();
  await f.round("2026-10-11T09:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  f.state.hiddenKeys.add(9);
  await f.round("2026-10-12T01:00:00");
  const [entry] = f.costOn("2026-10-11").filter((row) => row.rule_id === rule.id);
  assert.deepEqual([Number(entry?.revenue_usd), Number(entry?.cost_usd)], [2 * DAY, DAY]);
  assert.equal((await f.repository.getRule(rule.id, { includeArchived: true })).rotationEndMs, undefined);
});

test("巡检写入前绑定已更正，不重新登记旧 Key 的未决事项", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  f.channelKey[1] = 20;
  await f.at("2026-10-11T10:00:00");
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  f.repository.hooks.beforeTransaction = async (name) => {
    if (name !== "markKeyIssue") return;
    waiting.resolve();
    await release.promise;
  };
  const observing = f.rt.reconciliation.queryRules({ preset: "today" }, { mode: "observe", force: true });
  await waiting.promise;
  try { await f.correctSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 20 }); }
  finally { release.resolve(); }
  const result = await observing;
  const current = await f.repository.getRule(old.id);
  assert.equal(current.tokenId, 20);
  assert.equal(current.keyIssue, null);
  assert.ok(result.results.every((row) => row.health?.issues.every((issue) => issue.code !== "KEY_ROTATION_TIME_REQUIRED")));
});

test("午夜轮换前后各一天只有一份账，日期选择和计算明细均排除非生效时段", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 }, rates: { 20: 2 } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T00:00:00");
  const cutoff = f.state.now;
  const changed = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: cutoff });
  await f.round("2026-10-12T01:00:00");
  const range = { preset: "custom", startMs: cutoff - DAY * 1000, endMs: cutoff + DAY * 1000 };
  await f.rt.reconciliation.requestHistory(range);
  await f.round("2026-10-12T09:00:00");
  const page = await f.rt.reconciliation.profitPage(range);
  assert.deepEqual(page.rows[0].daily.map(({ grossUsd }) => grossUsd), [DAY, 0]);
  for (const [day, id, usd] of [["2026-10-10", old.id, DAY], ["2026-10-11", changed.ruleId, 2 * DAY]]) {
    assert.deepEqual(f.costOn(day).map((entry) => entry.rule_id), [id]);
    const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [old.id, changed.ruleId], day });
    assert.deepEqual([detail.actual.usd, detail.income.usd, detail.keys.length], [usd, 2 * DAY, 1]);
  }
});

test("Sub2API 同渠道一天换出再换回同一把独占 Key，组和每把 Key 的日扣费各记一次", async (t) => {
  const f = await setup(t, { upstreamType: "sub2api", keys: [9, 20], channelKey: { 1: 9 }, rates: { 20: 2 }, windows: { 20: [SH("2026-10-11T09:00:00"), SH("2026-10-11T15:00:00")] } });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  await f.round("2026-10-11T01:00:00");
  const [first] = await f.rt.reconciliation.listRules();
  const rotate = async (iso, oldId, key) => {
    await f.at(iso);
    return f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: key, expectedRuleId: oldId, changeMode: "rotate", effectiveAtMs: f.state.now });
  };
  const middle = await rotate("2026-10-11T09:00:00", first.id, 20);
  const last = await rotate("2026-10-11T15:00:00", middle.ruleId, 9);
  await f.round("2026-10-12T01:00:00");
  await f.round("2026-10-12T09:00:00");
  const page = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
  const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [first.id, middle.ruleId, last.ruleId], day: "2026-10-11" });
  assert.deepEqual([page.financialSummary.complete, page.pageTotals.incomeUsd, page.pageTotals.actualCostUsd, detail.actual.usd], [true, 2 * DAY, DAY + 43200, DAY + 43200]);
  assert.deepEqual(detail.keys.map((key) => [key.tokenId, key.costUsd, key.incomeUsd]).sort((a, b) => a[0] - b[0]), [[9, DAY, 129600], [20, 43200, 43200]]);
  const lastEntry = await f.repository.latestLedgerEntry(last.ruleId, { startMs: SH("2026-10-11T00:00:00"), endMs: SH("2026-10-12T00:00:00"), timezone: first.timezone });
  assert.deepEqual([lastEntry.costUsd, lastEntry.detail.result.accounting.cost.amountUsd, lastEntry.detail.result.accounting.cost.dayCostOwners], [0, DAY, [{ day: "2026-10-11", ruleId: first.id }]]);
  const report = await f.rt.reconciliation.queryRules({ preset: "yesterday" }, { mode: "evaluate" });
  assert.deepEqual([report.windowGroups[0].totals.knownIncomeUsd, report.windowGroups[0].totals.knownCostUsd], [2 * DAY, DAY + 43200]);
});

test("New API 旧 Key 已删除，先按账号消费日志与总额校验，再只记原 token_id 的历史扣费", async (t) => {
  const at = SH("2026-10-11T08:00:00") / 1000;
  const upstreamLogs = [9, 99].map((id) => ({ token_id: id, quota: id === 9 ? 1750 : 9000, token_name: "Key 9", user_id: 42, created_at: at, type: 2 }));
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 20], channelKey: { 1: 9 }, upstreamLogs });
  await f.at("2026-10-10T10:00:00");
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T10:00:00");
  await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, upstreamStationId: f.supplier.id, tokenId: 20, expectedRuleId: old.id, changeMode: "rotate", effectiveAtMs: SH("2026-10-11T09:00:00") });
  f.state.hiddenKeys.add(9);
  await f.round("2026-10-12T01:00:00");
  const entry = await f.repository.latestLedgerEntry(old.id, { startMs: SH("2026-10-11T00:00:00"), endMs: SH("2026-10-12T00:00:00"), timezone: old.timezone });
  assert.deepEqual([entry?.costUsd, entry?.detail.result.accounting.cost.lookup, f.requests.includes("up.test/api/log/self")], [17.5, "token_id_logs", true]);
});

for (const [when, token, method] of [["same", 20, "select"], ["same", 30, "select"], ["next", 20, "reopen"], ["gap", 30, "start"], ["gap", 20, "auto"]]) {
  test(`轮换后停算并重绑（${when}, Key ${token}, ${method}）只接续新时段，旧账保留`, async (t) => {
    const f = await setup(t, { upstreamType: "newapi", keys: [9, 20, 30], channelKey: { 1: 9 }, rates: { 20: 2, 30: 3 } });
    const ownStationId = f.own.id, upstreamStationId = f.supplier.id, service = f.rt.reconciliation;
    await f.at("2026-10-10T09:00:00");
    const a = await f.setSourceAndSelect({ ownStationId, channelId: 1, upstreamStationId, tokenId: 9 });
    await f.at("2026-10-11T10:00:00");
    const rotation = SH("2026-10-11T09:00:00");
    const b = await f.setSourceAndSelect({ ownStationId, channelId: 1, upstreamStationId, tokenId: 20, changeMode: "rotate", effectiveAtMs: rotation, expectedRuleId: a.ruleId });
    await f.round("2026-10-12T08:00:00");
    await f.round("2026-10-12T09:00:00");
    const before = structuredClone(f.costOn("2026-10-11"));
    assert.deepEqual(new Set(before.map((row) => row.rule_id)), new Set([a.ruleId, b.ruleId]));
    await f.at("2026-10-12T12:00:00");
    await f.profit.stop({ ownStationId, channelIds: [1] });
    const date = { same: "2026-10-12", next: "2026-10-13", gap: "2026-10-14" }[when];
    await f.at(date + "T16:00:00");
    f.channelKey[1] = token;
    assert.deepEqual((await f.profit.autoStart(ownStationId)).started, [], "自动发现保留用户停算的标记");
    if (method === "auto") {
      await service.removeChannelOptouts(ownStationId, [1]);
      const result = await f.profit.autoStart(ownStationId);
      assert.equal(result.started.length, 1, JSON.stringify(result));
    } else if (method === "start") {
      const result = await f.profit.start({ ownStationId, channelIds: [1] });
      assert.equal(result.started.length, 1, JSON.stringify(result));
    } else if (method === "reopen") await service.reopenRule(b.ruleId);
    else await f.setSourceAndSelect({ ownStationId, channelId: 1, upstreamStationId, tokenId: token });
    const all = await service.listRules({ includeArchived: true });
    const active = all.find((rule) => rule.enabled && !rule.archivedAt);
    assert.equal(all.find((rule) => rule.id === a.ruleId).rotationEndMs, rotation);
    assert.equal(all.find((rule) => rule.id === b.ruleId).rotationEndMs, when === "same" ? f.state.now : SH("2026-10-13T00:00:00"));
    assert.equal(active.rotationStartMs, f.state.now);
    assert.equal(active.tokenId, token);
    await f.round("2026-10-15T02:00:00");
    await f.round("2026-10-15T09:00:00");
    assert.deepEqual(f.costOn("2026-10-11"), before);
    const page = (start, end) => service.profitPage({ preset: "custom", startMs: SH(start + "T00:00:00"), endMs: SH(end + "T00:00:00") });
    const original = await page("2026-10-11", "2026-10-12"), stopped = await page("2026-10-12", "2026-10-13");
    assert.equal(original.accountingTotals.income, 2 * DAY);
    assert.equal(stopped.accountingTotals.income, 2 * DAY);
    assert.equal(stopped.accountingTotals.actual, when === "same" && token === 30 ? 2 * 16 * 3600 + 3 * 8 * 3600 : 2 * DAY);
    if (when !== "same") {
      const resumed = await page(date, when === "next" ? "2026-10-14" : "2026-10-15");
      assert.equal(resumed.accountingTotals.income, 2 * 8 * 3600);
      assert.equal(resumed.accountingTotals.actual, (token === 30 ? 3 : 2) * 8 * 3600);
    }
    if (when === "gap") assert.equal(f.costOn("2026-10-13").length, 0);
  });
}

test("同日停算原组后只恢复一个渠道，交接日前后 Key 成本均只扣一次", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9, 2: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.round("2026-10-11T10:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1, 2] });
  f.channelKey[2] = null;
  await f.at("2026-10-11T15:00:00");
  const resumed = await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  assert.equal(resumed.started.length, 1, JSON.stringify(resumed));
  const before = await f.repository.getRule(old.id, { includeArchived: true });
  const next = await f.repository.getRule(resumed.started[0].ruleId);
  assert.equal(before.rotationEndMs, f.state.now);
  assert.equal(next.rotationStartMs, f.state.now);
  assert.deepEqual(before.channels.map((channel) => channel.channelId), [1, 2]);
  await f.round("2026-10-12T09:00:00");
  const day1 = await f.rt.reconciliation.financialFacts({ ownStationId: f.own.id, startMs: SH("2026-10-10T00:00:00"), endMs: SH("2026-10-11T00:00:00"), tz: old.timezone });
  const day2 = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
  assert.deepEqual(day1.map((row) => row.costUsd), [DAY]);
  assert.equal(day2.accountingTotals.actual, DAY);
  assert.equal(day2.financialSummary.complete, true);
});

test("补录到同 Key 仍由旧规则使用的时刻会被拒绝，原规则和历史保留", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9, 2: 10 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1, 2] });
  const [old, other] = [9, 10].map((token) => f.repository.tables.rules.find((row) => Number(row.token_id) === token));
  await f.round("2026-10-11T14:00:00");
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  await f.at("2026-10-11T15:00:00");
  await assert.rejects(f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 2, tokenId: 9, changeMode: "rotate",
    expectedRuleId: other.id, effectiveAtMs: SH("2026-10-11T12:00:00") }), { code: "KEY_ROTATION_TIME_INVALID" });
  assert.equal((await f.repository.getRule(old.id, { includeArchived: true })).rotationEndMs ?? null, null);
  assert.equal((await f.repository.getRule(other.id)).tokenId, 10);
});

for (const scenario of ["连续变化", "停算后再换", "目标已有绑定", "同组另一渠道"]) {
  test(`停算未决事项可显式结束确认并释放整组渠道（${scenario}）`, async (t) => {
    const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9, 2: 9, 3: 10 } });
    await f.profit.start({ ownStationId: f.own.id, channelIds: scenario === "目标已有绑定" ? [1, 3] : [1] });
    const old = (await f.rt.reconciliation.listRules()).find((rule) => rule.tokenId === 9);
    await f.round("2026-10-11T10:00:00");
    f.channelKey[1] = 10;
    await f.round("2026-10-11T11:00:00");
    if (scenario === "连续变化") {
      f.channelKey[1] = 11;
      await f.round("2026-10-11T12:00:00");
      assert.equal((await f.repository.getRule(old.id)).keyIssue.multipleChanges, true);
    }
    await f.profit.stop({ ownStationId: f.own.id, channelIds: [1, 2] });
    if (scenario === "停算后再换") f.channelKey[1] = 11;
    await f.at("2026-10-12T10:00:00");
    const opts = await f.profit.options(f.own.id);
    for (const id of [1, 2]) {
      const member = opts.channels.find((channel) => channel.channelId === id);
      assert.deepEqual([member.ruleId, member.upstreamStationId, member.rotation], [null, null, undefined]);
    }
    const channelId = scenario === "同组另一渠道" ? 2 : 1;
    const call = () => f.profit.selectKey({ ownStationId: f.own.id, channelId, changeMode: "release", expectedRuleId: old.id });
    const callsBefore = f.requests.length;
    assert.equal((await call()).released, true);
    assert.equal(f.requests.length, callsBefore, "结束确认只保存本地状态");
    await assert.rejects(call(), { code: "STALE_SCOPE" });
    const closed = await f.repository.getRule(old.id, { includeArchived: true });
    assert.equal(closed.keyIssue.code, "KEY_ROTATION_UNRESOLVED");
    assert.equal((await f.rt.reconciliation.profitDetail({ ruleIds: [old.id], day: "2026-10-11" })).unavailable.code, "KEY_ROTATION_UNRESOLVED");
    assert.equal((await f.rt.reconciliation.profitDetail({ ruleIds: [old.id], day: "2026-10-10" })).settled, true);
    const current = await f.profit.selectKey({ ownStationId: f.own.id, channelId: 1, tokenId: f.channelKey[1] });
    assert.equal((await f.repository.getRule(current.ruleId)).rotationStartMs, f.state.now);
  });
}

test("并发打开 Key 待确认事项后另一轮 CAS 失败，不能沿用旧 Key 固定账本", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  f.channelKey[1] = 10;
  const write = f.repository.markKeyIssue.bind(f.repository);
  let lostRace = false;
  t.mock.method(f.repository, "markKeyIssue", async (id, issue, expected) => {
    if (id === old.id && expected && issue?.code === "KEY_ROTATION_TIME_REQUIRED" && !lostRace) {
      lostRace = true;
      assert.equal(await write(id, { ...issue, sinceMs: SH("2026-10-10T13:00:00"), multipleChanges: true }, expected), true);
    }
    return write(id, issue, expected);
  });
  await f.round("2026-10-11T10:00:00");
  assert.ok(lostRace);
  assert.equal(f.costOn("2026-10-10").length, 0);
  assert.equal((await f.repository.getRule(old.id)).keyIssue.multipleChanges, true);
});

test("补录 Sub2API 同日冲突后，原来按独占固定的日账从所有利润读侧退出并留存审计", async (t) => {
  const f = await setup(t, { upstreamType: "sub2api", channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [owner] = await f.rt.reconciliation.listRules();
  await f.round("2026-10-11T09:00:00");
  await f.round("2026-10-12T09:00:00");
  const day = "2026-10-11", startMs = SH(day + "T00:00:00"), endMs = SH("2026-10-12T00:00:00");
  const window = { preset: "custom", startMs, endMs, timezone: owner.timezone };
  const booked = await f.repository.latestLedgerEntry(owner.id, window);
  assert.equal(booked.costUsd, DAY);
  assert.equal((await f.rt.reconciliation.profitPage({ preset: "yesterday" })).accountingTotals.actual, DAY);

  // 导入历史上独立存在的另一个渠道时段；原规则的来源、范围和成本归属都没有改动。
  const peer = await f.repository.createRule({ ...owner, enabled: false, channels: [{ channelId: 2, name: "Channel 2" }] },
    { rotationStartMs: SH(day + "T12:00:00") });
  await f.repository.archiveRule(peer.id, { now: f.state.now, rotationEndMs: endMs });
  await f.repository.requestResettle(owner.id, [day], { reason: "key_rotation", now: f.state.now });

  const selected = { preset: "yesterday", ruleIds: [owner.id] };
  for (const options of [{ mode: "evaluate", noLivePast: true }, { mode: "evaluate" }]) {
    const { results: [result] } = await f.rt.reconciliation.queryRules(selected, options);
    assert.equal(result.health.code, "SUB2_KEY_DAY_UNATTRIBUTED");
    assert.equal(result.upstream, null);
  }
  const single = await f.rt.reconciliation.profitPage({ preset: "yesterday" });
  assert.equal(single.financialSummary.complete, false);
  assert.equal(single.accountingTotals.actual, null);
  const multi = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: startMs - DAY * 1000, endMs });
  assert.equal(multi.accountingTotals.actual, DAY, "仅前一日的费用进入合计");
  assert.equal(multi.financialSummary.complete, false);
  const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [owner.id], day });
  assert.equal(detail.unavailable.code, "SUB2_KEY_DAY_UNATTRIBUTED");
  assert.equal(detail.actual.usd, null);
  const facts = await f.rt.reconciliation.financialFacts({ ownStationId: f.own.id, startMs: startMs - DAY * 1000, endMs, tz: owner.timezone });
  assert.deepEqual(facts.map((row) => row.billDate), ["2026-10-10"]);
  assert.deepEqual(await f.repository.latestLedgerEntry(owner.id, window), booked);
});

test("老绑定从前段证据推断的起点在停算后仍匹配交接日已结账本", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9 }, rates: { 9: 1, 10: 2 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  const cut = SH("2026-10-11T10:00:00");
  await f.at("2026-10-11T10:00:00");
  const next = await f.setSourceAndSelect({ ownStationId: f.own.id, channelId: 1, tokenId: 10, changeMode: "rotate",
    effectiveAtMs: cut, expectedRuleId: old.id });
  await f.round("2026-10-12T10:00:00");
  const row = f.repository.tables.rules.find((rule) => rule.id === next.ruleId);
  row.rotation_start_ms = null;
  const day = "2026-10-11";
  const before = await f.rt.reconciliation.profitDetail({ ruleIds: [next.ruleId], day });
  assert.equal(before.settled, true);
  await f.profit.stop({ ownStationId: f.own.id, channelIds: [1] });
  const after = await f.rt.reconciliation.profitDetail({ ruleIds: [next.ruleId], day });
  assert.equal(after.settled, true);
  assert.equal(after.actual.usd, 2 * 14 * 3600);
  assert.deepEqual(after.actual, before.actual);
});

test("补录起点早于停算规则起点，但新旧占用区间相交时拒绝换 Key", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 2: 10 } });
  const ownStationId = f.own.id;
  await f.profit.start({ ownStationId, channelIds: [2] });
  const [moving] = await f.rt.reconciliation.listRules();
  await f.at("2026-10-11T09:00:00");
  f.channelKey[1] = 9;
  const { started: [key9] } = await f.profit.start({ ownStationId, channelIds: [1] });
  await f.round("2026-10-12T10:00:00");
  await f.profit.stop({ ownStationId, channelIds: [1] });
  const before = await f.repository.getRule(key9.ruleId, { includeArchived: true });
  assert.equal(reconciliationAccountingStart(before), SH("2026-10-11T00:00:00"));
  const booked = f.costOn("2026-10-11").filter((row) => row.rule_id === key9.ruleId);
  assert.equal(booked.length, 1);
  await assert.rejects(f.setSourceAndSelect({ ownStationId, channelId: 2, tokenId: 9, changeMode: "rotate",
    expectedRuleId: moving.id, effectiveAtMs: SH("2026-10-10T12:00:00") }), { code: "KEY_ROTATION_TIME_INVALID" });
  assert.deepEqual(await f.repository.getRule(key9.ruleId, { includeArchived: true }), before);
  assert.equal((await f.repository.getRule(moving.id)).tokenId, 10);
  assert.deepEqual(f.costOn("2026-10-11").filter((row) => row.rule_id === key9.ruleId), booked);
});

test("Sub2API 固定采购同日交接的两条收入在所有读侧保留，按入账时的成本计法", async (t) => {
  const f = await setup(t, { upstreamType: "sub2api", channelKey: { 1: 9 } });
  const ownStationId = f.own.id;
  await f.store.update(f.supplier.id, { fixedPurchases: [{ amount: 30, days: 30, startDate: "2026-10-10" }] });
  await f.profit.start({ ownStationId, channelIds: [1] });
  const [old] = await f.rt.reconciliation.listRules();
  await f.round("2026-10-11T09:00:00");
  await f.profit.stop({ ownStationId, channelIds: [1] });
  f.channelKey[1] = null;
  f.channelKey[2] = 9;
  const { ruleId } = await f.profit.selectKey({ ownStationId, channelId: 2, tokenId: 9 });
  await f.round("2026-10-12T09:00:00");
  const day = "2026-10-11", startMs = SH(day + "T00:00:00"), endMs = SH("2026-10-12T00:00:00");
  const facts = f.costOn(day);
  assert.deepEqual(facts.map((fact) => fact.cost_basis), ["fixed", "fixed"]);
  for (const basis of ["fixed", "usage"]) {
    if (basis === "usage") await f.store.update(f.supplier.id, { fixedPurchases: [] });
    const single = await f.rt.reconciliation.profitPage({ preset: "yesterday" }, { cacheOnly: true });
    assert.equal(single.accountingTotals.income, 2 * DAY);
    assert.equal(single.accountingTotals.actual, 0);
    const multi = await f.rt.reconciliation.profitPage({ preset: "custom", startMs: startMs - DAY * 1000, endMs });
    assert.equal(multi.accountingTotals.income, 4 * DAY);
    const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [old.id, ruleId], day });
    assert.deepEqual([detail.income.usd, detail.actual.usd, detail.unavailable], [2 * DAY, 0, null]);
    const dayFacts = await f.rt.reconciliation.financialFacts({ ownStationId, startMs, endMs, tz: old.timezone });
    assert.equal(dayFacts.reduce((sum, fact) => sum + fact.revenueUsd, 0), 2 * DAY);
    assert.equal(dayFacts.length, 2);
  }
});

test("结束停算确认同步切出受牵连活跃规则，保留前账与待核段，后续重新结账", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9, 2: 20 }, keys: [9, 20, 11] });
  const ownStationId = f.own.id;
  await f.profit.start({ ownStationId, channelIds: [1, 2] });
  const rules = await f.rt.reconciliation.listRules();
  const stopped = rules.find((rule) => rule.tokenId === 9), peer = rules.find((rule) => rule.tokenId === 20);
  await f.round("2026-10-11T09:00:00");
  assert.ok(f.costOn("2026-10-10").some((row) => row.rule_id === peer.id));
  f.channelKey[1] = 20;
  await f.round("2026-10-11T10:00:00");
  for (const rule of [stopped, peer]) assert.equal((await f.repository.getRule(rule.id)).keyIssue.code, "KEY_ROTATION_TIME_REQUIRED");
  await f.profit.stop({ ownStationId, channelIds: [1] });
  f.channelKey[1] = 11; // 上游不再用同一把 Key，原规则的覆盖可再次核实。
  await f.at("2026-10-11T11:00:00");
  await f.profit.selectKey({ ownStationId, channelId: 1, changeMode: "release", expectedRuleId: stopped.id });
  const [next] = await f.rt.reconciliation.listRules();
  const oldPeer = await f.repository.getRule(peer.id, { includeArchived: true });
  assert.deepEqual([next.tokenId, next.rotationStartMs, next.keyIssue], [20, f.state.now, null]);
  assert.deepEqual(next.channels.map((channel) => channel.channelId), [2]);
  assert.equal(oldPeer.rotationEndMs, f.state.now);
  assert.equal(oldPeer.keyIssue.code, "KEY_ROTATION_UNRESOLVED");
  assert.equal((await f.rt.reconciliation.profitDetail({ ruleIds: [peer.id], day: "2026-10-10" })).settled, true);

  await f.round("2026-10-12T09:00:00");
  const releasedDay = "2026-10-11";
  for (const preset of ["yesterday", "month"]) {
    const page = await f.rt.reconciliation.profitPage({ preset });
    const row = page.rows.find((item) => item.ruleIds.includes(stopped.id));
    const cell = row.daily.find((item) => item.day === releasedDay);
    assert.deepEqual([cell.state, cell.reason], ["attention", "KEY_ROTATION_UNRESOLVED"]);
  }
  const detail = await f.rt.reconciliation.profitDetail({ ruleIds: [peer.id], day: releasedDay });
  assert.deepEqual(detail.unavailable, { code: "KEY_ROTATION_UNRESOLVED", title: "部分账单待确认", detail: "这些日期的费用无法确认，暂不计入利润。" });
  await f.round("2026-10-13T09:00:00");
  assert.ok(f.costOn("2026-10-12").some((row) => row.rule_id === next.id));
  assert.equal((await f.repository.getRule(next.id)).keyIssue, null);
});

test("月末东京已跨月时历史刷新仍按上海当月登记缺账", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9 } });
  await f.profit.start({ ownStationId: f.own.id, channelIds: [1] });
  const [rule] = await f.rt.reconciliation.listRules();
  f.repository.tables.rules[0].timezone = "Asia/Tokyo";
  await f.at("2027-01-31T23:30:00");
  const result = await f.rt.reconciliation.requestHistory({ preset: "month" });
  const states = await f.repository.listSettlementStates([rule.id]);
  assert.equal(result.queued, 31);
  assert.deepEqual(states.map((state) => state.billDate).sort(),
    Array.from({ length: 31 }, (_, i) => `2027-01-${String(i + 1).padStart(2, "0")}`));
});

test("释放停算确认时若仍有停算渠道共用活跃 Key，保留现有的成本覆盖保护", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", channelKey: { 1: 9, 2: 20 }, keys: [9, 20] });
  const ownStationId = f.own.id;
  await f.profit.start({ ownStationId, channelIds: [1, 2] });
  const old = (await f.rt.reconciliation.listRules()).find((rule) => rule.tokenId === 9);
  await f.round("2026-10-11T09:00:00");
  f.channelKey[1] = 20;
  await f.round("2026-10-11T10:00:00");
  await f.profit.stop({ ownStationId, channelIds: [1] });
  await f.profit.selectKey({ ownStationId, channelId: 1, changeMode: "release", expectedRuleId: old.id });
  const [next] = await f.rt.reconciliation.listRules();
  assert.equal(next.keyIssue.code, "COST_COVERAGE_UNKNOWN");
  await f.at("2026-10-11T10:01:00");
  const { results: [live] } = await f.rt.reconciliation.queryRules({ preset: "today", ruleIds: [next.id] }, { mode: "evaluate" });
  assert.equal(live.calculation.profitUsd, null);
  f.channelKey[1] = 9;
  await f.round("2026-10-12T09:00:00");
  assert.equal((await f.repository.getRule(next.id)).keyIssue, null);
});

test("多条停算规则逐条解套，最后一条解除时恢复共同牵连的活跃规则", async (t) => {
  const f = await setup(t, { upstreamType: "newapi", keys: [9, 10, 11, 12, 13], channelKey: { 1: 9, 2: 10, 3: 11 } });
  const ownStationId = f.own.id;
  await f.profit.start({ ownStationId, channelIds: [1, 2, 3] });
  const rules = await f.rt.reconciliation.listRules();
  const [first, second, peer] = [9, 10, 11].map((tokenId) => rules.find((rule) => rule.tokenId === tokenId));
  await f.round("2026-10-11T09:00:00");
  f.channelKey[1] = 11;
  await f.round("2026-10-11T09:30:00");
  f.channelKey[2] = 11;
  await f.round("2026-10-11T10:00:00");
  assert.deepEqual((await f.repository.getRule(peer.id)).keyIssue.moves.map(([id]) => id), [1, 2]);
  await f.profit.stop({ ownStationId, channelIds: [1] });
  f.channelKey[1] = 12;
  await f.at("2026-10-11T10:15:00");
  await f.profit.stop({ ownStationId, channelIds: [2] });
  f.channelKey[2] = 13;
  await f.at("2026-10-11T11:00:00");
  await f.profit.selectKey({ ownStationId, channelId: 1, changeMode: "release", expectedRuleId: first.id });
  assert.equal((await f.repository.getRule(peer.id)).keyIssue.code, "KEY_ROTATION_TIME_REQUIRED");
  await f.profit.selectKey({ ownStationId, channelId: 2, changeMode: "release", expectedRuleId: second.id });
  const [active] = await f.rt.reconciliation.listRules();
  const ended = await f.repository.getRule(peer.id, { includeArchived: true });
  assert.deepEqual([ended.rotationEndMs, ended.keyIssue.code], [f.state.now, "KEY_ROTATION_UNRESOLVED"]);
  assert.deepEqual([active.tokenId, active.rotationStartMs, active.keyIssue], [11, f.state.now, null]);
  await f.round("2026-10-12T09:00:00");
  await f.round("2026-10-13T09:00:00");
  assert.ok(f.costOn("2026-10-12").some((row) => row.rule_id === active.id));
});
