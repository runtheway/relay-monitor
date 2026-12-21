import test from "node:test";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { registerHooks } from "node:module";
import WebSocket from "next/dist/compiled/ws/index.js";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mysql from "mysql2/promise";
import { Store, stationBusinessVersion } from "../db/store.js";
import { ingestAllowance, ownProbeRestriction, ownRequestState } from "../lib/own-request-budget.js";
import { readOwnAdminDirectory } from "./own-helpers.js";
import { redactDiagnostic } from "../lib/connection-test.js";
import { History } from "../db/history.js";
import { loadSecretKey } from "../db/secrets.js";
import { COOKIE_NAME, SessionManager, verifyPassword } from "../lib/auth.js";
import { OwnLogStore } from "./own-log-store.js";
import { ReconciliationRepository } from "./reconciliation-repository.js";
import { createReconciliationModule } from "./reconciliation.js";
import { createUpstreamKeyLogReader } from "./upstream-key-log.js";
import { refreshStation } from "./refresh.js";
import { ensureSchema } from "../db/pool.js";
import { accumulateBuckets, bucketKeyOf, OWN_CHANNEL_TEST_TOKEN_NAMES } from "../lib/own-log-bucket.js";
import { balanceEvidence, parseBalanceResponse, queryAccountIdentity, queryNewApiKeyLogPage, queryNewApiStatus, queryOwnChannels, queryOwnChannelRevenue, queryOwnLogWindow, readBalanceEvidence, readOwnChannelById, singleKeyChannel, updateOwnChannelStatus, validBalanceTokenPage, verifyBalanceAdmin } from "../lib/providers.js";
import { approved, ChannelHealthStore, channelHealthSourceId, signedGrants } from "./channel-health-store.js";
import { stopDigest, frozenConfiguration, withChannelHealthActionLock, withCurrentCoverage, sameChannelStop, actionRecord, allowsCoverage, beginBalanceObservation, currentBalanceObservation, balanceProbes, balanceTestModels, balanceWriteEpoch, drainPlan } from "./channel-health-actions.js";
import { channelSummary } from "./channel-health-view.js";
import { balanceFingerprint, balancePool, balanceSlot, readBalanceChannels, readBalanceDirectory, validBalanceSnapshot } from "./key-agent-identify.js";
import { createChannelHealth } from "./channel-health.js";
import { createChannelOnboardingModule } from "./channel-onboarding.js";
import { handleChannelHealth } from "../app/api/channel-health/handler.js";
import { handleChannelHealthActions, resolutionInput } from "../app/api/channel-health/actions/handler.js";
import { fetchKeyAgentSnapshot } from "../lib/key-agent-client.js";
import { deriveAgentKeys } from "../lib/key-fingerprint.js";

const evidence = (provider, fields) => balanceEvidence(provider, parseBalanceResponse(`{"data":{${fields}}}`).data);

test("额度按数字原文精确运算，未知输入不得视为耗尽", () => {
  for (const [raw, sign] of [["0.004", 1], ["-0", 0], ["-0.001", -1], ["1e-20", 1], ['"0.004"', 1]]) {
    assert.equal(evidence("newapi", `"quota":${raw},"used_quota":999`).sign, sign);
  }
  for (const value of ['" "', '"0 "', '""', "null", "false", '"***"', '"[REDACTED]"', '"1…"', "1e-400", "-1e-999", "1e999", "[]"]) {
    assert.equal(evidence("newapi", `"quota":${value}`), null);
  }
  assert.equal(evidence("newapi", '"quota":0,"unlimited_quota":true'), null);
  assert.equal(evidence("newapi-key", '"quota":0'), null);
  assert.equal(evidence("sub2api", '"quota":9007199254740993.00000000001,"quota_used":9007199254740993').sign, 1);
  assert.equal(evidence("sub2api", '"quota":1,"quota_used":2,"used_quota":"2.00"').sign, 0);
  assert.equal(evidence("sub2api", '"quota":1,"used_quota":1e-3').sign, 1);
  assert.equal(evidence("sub2api", '"quota":0,"balance":-1.003,"credit_limit":"1.004","quota_used":null').sign, 1);
  assert.equal(evidence("sub2api", '"quota":-1,"balance":-1,"credit_limit":-2,"total_recharged":100').sign, -1);
  for (const raw of ['"balance":0,"credit_limit":0', '"quota":1', '"quota":0,"balance":0', '"quota":0,"credit_limit":0',
    '"quota":1,"quota_used":null,"used_quota":0', '"quota":1,"quota_used":1,"used_quota":2', '"quota":1,"quota_used":-1']) {
    assert.equal(evidence("sub2api", raw), null);
  }
});

test("同名跨账号隔离，Sub2API 两登录方式共用同池", () => {
  const baseUrl = "https://localhost/";
  const s = { type: "sub2api", baseUrl, name: "同名", verifiedIdentity: { provider: "sub2api", baseUrl, accountId: "1" } };
  assert.ok(balancePool(s));
  const runtime = {};
  const obs = beginBalanceObservation(runtime, s, 1000);
  assert.equal(obs.version, stationBusinessVersion(s));
  assert.ok(currentBalanceObservation(obs, obs, s, 31000));
  assert.equal(currentBalanceObservation(obs, obs, s, 31001), false);
  assert.equal(currentBalanceObservation(obs, obs, s, 999), false);
  assert.equal(currentBalanceObservation(obs, obs, { ...s, authVersion: 2 }, 1100), false);
  const next = beginBalanceObservation(runtime, { ...s, type: "sub2api-password" }, 1050);
  assert.equal(next.sequence, obs.sequence + 1);
  assert.equal(currentBalanceObservation(runtime._balanceObservations.get(obs.pool), obs, s, 1100), false);
  assert.equal(balancePool(s), balancePool({ ...s, type: "sub2api-password" }));
  assert.notEqual(balancePool(s), balancePool({ ...s, verifiedIdentity: { ...s.verifiedIdentity, accountId: "2" } }));
  assert.equal(balancePool({ ...s, isOwn: true }), null);
});

test("Agent 只接受本轮非过期 200，时差及消费年龄含边界", () => {
  const snapshot = { ok: true, stale: false, readAt: 10000, status: 200 };
  assert.equal(validBalanceSnapshot(snapshot, 12000, 12100, 40000), true);
  assert.equal(validBalanceSnapshot(snapshot, 7900, 8000, 8000), true);
  for (const [start, end, now] of [[12001, 13000, 13000], [7000, 7999, 8000], [9000, 10000, 40001]]) {
    assert.equal(validBalanceSnapshot(snapshot, start, end, now), false);
  }
  for (const bad of [{ status: 304 }, { stale: true }, { readAt: null }]) {
    assert.equal(validBalanceSnapshot({ ...snapshot, ...bad }, 9999, 10001, 10001), false);
  }
});

test("使用已有指纹向量核实同池不同 Key，拒绝单掩码、缺页、多槽及未声明单 Key", async () => {
  const vectors = JSON.parse(await readFile(new URL("../lib/key-fingerprint.vectors.json", import.meta.url), "utf8"));
  const { fingerprintKey } = deriveAgentKeys(vectors.secret);
  const refs = new Map();
  for (const [i, tokenId] of [[0, 335], [12, 334]]) {
    const key = vectors.keys[i];
    assert.equal(balanceFingerprint(key.mask, fingerprintKey), null);
    assert.equal(balanceFingerprint(key.input, fingerprintKey), key.fingerprint);
    refs.set(key.fingerprint, { pool: "up", tokenId });
  }
  const slot = (info, keys) => balanceSlot({ singleKey: singleKeyChannel(info) }, { keys }, keys.map((k) => refs.get(k.f)));
  const first = { i: 0, f: vectors.keys[0].fingerprint };
  const other = { i: 0, f: vectors.keys[12].fingerprint };
  const info = { is_multi_key: false };
  assert.deepEqual([first, other].map((key) => slot(info, [key]).tokenId), [335, 334]);
  for (const value of [null, {}, { is_multi_key: true }, { is_multi_key: "false" }, { is_multi_key: 0 }]) {
    assert.ok(!slot(value, [first]));
  }
  for (const keys of [[], [first, other], [{ ...first, i: 1 }], [{ i: 0, m: vectors.keys[0].mask }]]) {
    assert.ok(!slot(info, keys));
  }
  const page = (data) => validBalanceTokenPage({ success: true, data }, 1, 100);
  assert.ok(page({ page: 2, total: 100, items: [] }));
  assert.ok(!page({ page: 2, total: 101, items: [] }));
  assert.ok(!page({ page: 3, total: 100, items: [] }));
  assert.ok(!page({ page: 2, items: [] }));
});

test("跨 8 项的计划一次移除，未核实备选与已知无备选分开", () => {
  const ids = Array.from({ length: 9 }, (_, i) => i + 1);
  const facts = { balance: true, time: 0, channels: new Map(), states: new Map(), domains: new Map(), summaries: new Map() };
  for (const id of [...ids, 10]) {
    facts.channels.set(id, { id, name: String(id), status: 1, models: ["m"], groups: ["g"], type: 1 });
    facts.domains.set(id, { accountId: "a", addresses: ["a"], fingerprints: [String(id)] });
    facts.summaries.set(id, { failedModels: [] });
  }
  const level = () => drainPlan(ids, facts).coverage[0].level;
  assert.equal(level(), "none");
  facts.domains.delete(10);
  assert.equal(level(), "unknown");
  facts.domains.set(10, { accountId: "b", addresses: ["b"], fingerprints: ["10"] });
  assert.equal(level(), "unknown");
  facts.states.set(10, { state: { models: { m: { outcome: 1, observedAtMs: 0, channelStatus: 1 } } } });
  assert.equal(level(), "unknown");
  facts.unavailable = new Set([10]);
  assert.equal(level(), "unknown");
});

test("最后一路须单独核准并覆盖全部组合，未知范围或其他故障不能豁免", () => {
  const pair = { group: "g", model: "m" };
  const grant = { allowLastRoute: true, combinations: [pair] };
  for (const level of ["none", "unknown"]) {
    const gaps = [{ ...pair, level }];
    assert.equal(allowsCoverage(grant, gaps, []), true);
    assert.equal(allowsCoverage({ ...grant, allowLastRoute: false }, gaps, []), false);
    assert.equal(allowsCoverage(grant, gaps, ["m"]), false);
    assert.equal(allowsCoverage(grant, [...gaps, { ...pair, model: "other", level }], []), false);
  }
  assert.equal(allowsCoverage(grant, [], []), false);
});

test("冻结全部故障模型，任何超限、未完成、停前或过期复测均阻断", () => {
  const channel = { models: ["a"], revision: "r", configHash: "c" };
  const fault = { fault: true, channelRevision: "r", configHash: "c" };
  const saved = { grant: { models: ["a", "b", "c", "d", "e", "f"] }, state: { models: { b: fault } } };
  assert.deepEqual(balanceTestModels(channel, saved).requiredModels, ["a", "b"]);
  for (const model of ["c", "d", "e", "f"]) saved.state.models[model] = fault;
  assert.equal(balanceTestModels(channel, saved).valid, false);
  assert.equal(balanceTestModels({ ...channel, testModel: "a".repeat(129) }, saved).valid, false);
  const attempt = { model: "a", success: true, startedAtMs: 101, finishedAtMs: 120, version: "7", bindingHash: "b", configHash: "c" };
  const item = { requiredModels: ["a"], confirmedAtMs: 100, bindingHash: "b", balanceConfig: "c", retests: [attempt] };
  const state = { balanceVersion: "7", actionId: "id", state: { models: { a: { channelStatus: 2, restoreActionId: "id", observedAtMs: 120 } } } };
  for (const [age, count] of [[0, 1], [600000, 1], [600001, 0], [-1, 0]]) assert.equal(balanceProbes(item, state, 120 + age).length, count);
  for (const bad of [{ startedAtMs: 100 }, { startedAtMs: 121 }, { finishedAtMs: null }, { success: false }, { version: "8" }]) {
    assert.deepEqual(balanceProbes({ ...item, retests: [attempt, { ...attempt, ...bad }] }, state, 120), []);
  }
  state.state.models.a.fault = true;
  assert.deepEqual(balanceProbes(item, state, 120), []);
});

test("结案字段互斥、长度与整数状态，公有记录隐藏内部证据", () => {
  const input = { actionId: randomUUID(), channelId: 1, disposition: " 核对 ", observedStatus: 2, confirmed: true, action: "resolve" };
  for (const status of [1, 2, 3]) assert.equal(resolutionInput({ ...input, observedStatus: status }).disposition, "核对");
  assert.equal(resolutionInput({ ...input, disposition: "核".repeat(500) }).disposition.length, 500);
  for (const bad of [{ disposition: "" }, { disposition: " " }, { disposition: 1 }, { disposition: "核".repeat(501) },
    { sessionActor: "other" }, { observedStatus: 4 }, { observedStatus: "1" }, { observedStatus: 1.2 }, { confirmed: false },
    { previewHash: "x" }, { intentVerified: true }, { windowVerified: true }]) assert.equal(resolutionInput({ ...input, ...bad }), null);
  const { items: [item] } = actionRecord({ items: [{ channelId: 1, source: "balance", state: "not_sent",
    evidence: { sign: 1 }, bindingHash: "private", retests: [{ model: "m", attemptNo: 0 }] }] });
  assert.equal(item.resolution, null);
  assert.deepEqual(item.retests, []);
  assert.deepEqual(item.actualGaps, []);
  assert.ok(!("bindingHash" in item || "evidence" in item));
});

test("停写开关每次现读，重开后旧队列过期", async (t) => {
  const old = process.env.BALANCE_WRITE_DISABLED;
  const dir = await mkdtemp(join(tmpdir(), "balance-"));
  const path = join(dir, "disabled");
  t.after(async () => {
    if (old == null) delete process.env.BALANCE_WRITE_DISABLED;
    else process.env.BALANCE_WRITE_DISABLED = old;
    await rm(dir, { recursive: true });
  });
  delete process.env.BALANCE_WRITE_DISABLED;
  assert.equal(balanceWriteEpoch(), null);
  process.env.BALANCE_WRITE_DISABLED = path;
  assert.equal(balanceWriteEpoch(), null);
  await writeFile(path, "0\n");
  const epoch = balanceWriteEpoch();
  assert.ok(epoch);
  for (const value of ["", "1", "invalid"]) {
    await writeFile(path, value);
    assert.equal(balanceWriteEpoch(), null);
  }
  await rm(path);
  await writeFile(path, "0");
  assert.notEqual(balanceWriteEpoch(), epoch);
});

const required = (names) => {
  const missing = names.filter((key) => !process.env[key]?.trim());
  assert.ok(!missing.length, `缺少隔离配置或输入 ${missing.join(", ")}`);
};

function isolatedDatabase(t) {
  required(["BALANCE_TEST_MYSQL_DSN"]);
  const url = new URL(process.env.BALANCE_TEST_MYSQL_DSN);
  assert.ok(url.hostname === "127.0.0.1" && url.port && url.pathname === "/relay_balance_test"
    && url.username === "balance_test" && url.password && !url.search);
  const pool = mysql.createPool(url.href);
  t.after(() => pool.end());
  return pool;
}

const loadStore = (pool) => new Store(pool, { secretKey: loadSecretKey({ RELAY_SECRET_KEY: process.env.BALANCE_TEST_SECRET_KEY }) }).load();
const readInput = async (name) => JSON.parse(await readFile(process.env[name], "utf8"));
async function grantInputs() {
  required(["BALANCE_TEST_SNAPSHOT", "BALANCE_TEST_APPROVAL"]);
  const raw = await readFile(process.env.BALANCE_TEST_SNAPSHOT, "utf8");
  const approval = await readInput("BALANCE_TEST_APPROVAL");
  return { raw, approval, ...signedGrants(raw, approval) };
}

function indexBy(rows, fields) {
  const result = new Map(rows.map((row) => {
    const key = fields.map((field) => row[field]);
    assert.ok(key.every((value) => value != null));
    return [JSON.stringify(key), row];
  }));
  assert.ok(result.size > 0 && result.size === rows.length);
  return result;
}

function sameRecords(name, before, after) {
  assert.equal(before.size, after.size, name);
  for (const [key, row] of before) assert.ok(isDeepStrictEqual(row, after.get(key)), `${name} 主键 ${key} 内容变化`);
}

async function accounting(pool, input) {
  const { stationId, nowMs, window, logs, adminUsers, rules, rates } = input;
  const { startMs, endMs, timezone } = window;
  assert.ok([startMs, endMs, nowMs].every(Number.isSafeInteger) && startMs < endMs && endMs < nowMs);
  const store = await loadStore(pool), own = store.get(stationId);
  assert.ok(own?.isOwn && own.resoldAdminKeys.length && adminUsers.length && logs.length);
  const [storedRates] = await pool.query("SELECT DATE_FORMAT(rate_day, '%Y-%m-%d') day, cny_per_usd rate FROM usd_cny_rates ORDER BY rate_day DESC");
  const actualRates = storedRates.map(({ day, rate }) => ({ day, rate: Number(rate) }));
  sameRecords("汇率", indexBy(rates, ["day"]), indexBy(actualRates, ["day"]));
  store.setExchangeRates(actualRates);
  const repo = new ReconciliationRepository(pool);
  const actualRules = (await repo.listRules({ includeArchived: true })).filter((rule) => rule.ownStationId === stationId);
  const byRule = indexBy(actualRules, ["id"]);
  sameRecords("冻结规则", indexBy(rules, ["id"]), byRule);
  const ids = rules.map((rule) => rule.id);
  const adminSet = new Set(adminUsers), resoldKeys = own.resoldAdminKeys;
  assert.ok(logs.every((r) => Number.isSafeInteger(r.created_at) && r.created_at * 1000 >= startMs && r.created_at * 1000 < endMs
    && Number.isSafeInteger(r.quota) && !/\*\*\*|\[REDACTED\]|…|\.\.\./i.test([r.username, r.token_name, r.model_name].join(" "))));
  const buckets = accumulateBuckets(logs, { adminSet, resoldKeys });
  const persisted = await new OwnLogStore(pool).listBuckets(stationId, startMs, endMs);
  sameRecords("消费小时桶", buckets, new Map(persisted.map((row) => [bucketKeyOf(row), row])));
  const paid = logs.filter((r) => r.type === 2);
  const resold = (row) => resoldKeys.some((key) => row.username === key.username && row.token_name.toLowerCase() === key.tokenName.toLowerCase());
  assert.ok(paid.length < logs.length && paid.some((row) => adminSet.has(row.username) && resold(row) && row.quota > 0));
  const customers = paid.filter((r) => adminSet.has(r.username) ? resold(r)
    : !(Number(r.token_id) === 0 && OWN_CHANNEL_TEST_TOKEN_NAMES.includes(r.token_name)));
  assert.equal(persisted.reduce((n, b) => n + b.quota - b.adminQuota - b.testQuota, 0), customers.reduce((n, r) => n + r.quota, 0));
  assert.ok(persisted.some((b) => b.adminQuota > 0) && persisted.some((b) => b.testQuota > 0));
  assert.equal(persisted.reduce((n, b) => n + b.quota, 0), paid.reduce((n, r) => n + r.quota, 0));
  const rt = { pool, store };
  rt.channelOnboarding = await createChannelOnboardingModule(rt).load();
  const page = await createReconciliationModule(rt).profitPage({ preset: "custom", startMs, endMs },
    { cacheOnly: true, passive: true, nowMs, ownStationId: stationId });
  assert.ok(page.range.startMs === startMs && page.range.endMs === endMs && page.range.timezone === timezone);
  assert.ok(page.financialSummary.complete && page.financialSummary.fixedCostCny > 0
    && page.rows.some((r) => r.counted && r.billingComplete && r.keys.length));
  const tables = {
    segments: ["reconciliation_rule_segments", ["id"], "rule_id IN (?)", [ids]],
    segmentKeys: ["reconciliation_segment_keys", ["segment_id", "upstream_station_id", "token_id"],
      "segment_id IN (SELECT id FROM reconciliation_rule_segments WHERE rule_id IN (?))", [ids]],
    snapshots: ["reconciliation_snapshots", ["id"], "rule_id IN (?)", [ids]],
    ledger: ["reconciliation_ledger", ["rule_id", "bill_date", "revision"], "rule_id IN (?)", [ids]],
    keys: ["reconciliation_ledger_keys", ["rule_id", "bill_date", "revision", "token_id"], "rule_id IN (?)", [ids]],
    fixed: ["reconciliation_fixed_cost_days", ["station_id", "bill_date"], "basis = 'fixed'", []],
  };
  const result = { rules: byRule, buckets, profit: indexBy(page.rows, ["rowKey"]),
    summary: new Map([["summary", page.financialSummary]]) };
  for (const [name, [table, columns, filter, args]] of Object.entries(tables)) {
    const [rows] = await pool.query({ sql: `SELECT * FROM ${table} WHERE ${filter} LIMIT 100001`,
      dateStrings: true, supportBigNumbers: true, bigNumberStrings: true }, args);
    assert.ok(rows.length <= 100000);
    result[name] = indexBy(rows, columns);
  }
  return result;
}

let frozen;
async function compareAccounting(t, pool, phase) {
  const actual = await accounting(pool, frozen.input);
  for (const [name, records] of Object.entries(frozen.before)) sameRecords(phase + name, records, actual[name]);
  t.diagnostic(phase + "逐主键一致 " + Object.entries(actual).map(([name, rows]) => name + "=" + rows.size).join(" "));
}

// 必须在其余用例首次 ensureSchema 之前取数，旧库由同一份已初始化的隔离备份恢复。
test("F8 冻结库实读历史利润、分段、快照、账本、固定成本与 Key，跨迁移和治理逐主键比较", async (t) => {
  required(["BALANCE_TEST_ACCOUNTING"]);
  const input = await readInput("BALANCE_TEST_ACCOUNTING");
  const pool = isolatedDatabase(t);
  const columns = async () => (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE()
    AND table_name = 'channel_health_state' AND column_name IN ('balance_grant','balance_version','balance_action_id')`))[0].length;
  assert.equal(await columns(), 0, "须从未加治理列的已初始化冻结库开始");
  const [[{ existing }]] = await pool.query(`SELECT COUNT(*) existing FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'channel_health_state' AND column_name IN ('source_id','channel_id','state_json')`);
  assert.equal(existing, 3, "缺少初始化后的旧版渠道健康表");
  const before = await accounting(pool, input);
  frozen = { input, before };
  await ensureSchema(pool);
  assert.equal(await columns(), 3);
  await compareAccounting(t, pool, "迁移后");
  const { raw, approval, sourceId } = await grantInputs();
  assert.equal(approval.stationId, input.stationId);
  const store = new ChannelHealthStore(pool);
  await store.importGrants(raw, approval);
  const [id, saved] = [...await store.states(sourceId)].find(([, s]) => s.grant?.models);
  await store.configure(sourceId, id, saved.balanceVersion, false, false, approval.approver);
  await compareAccounting(t, pool, "录入和撤权后");
  frozen.imported = true;
});

test("隔离 MySQL 8 重复迁移、原子回滚、单执行者、无审批拒绝、清站与接口校验", async (t) => {
  const pool = isolatedDatabase(t);
  const [[version]] = await pool.query("SELECT VERSION() version");
  assert.match(version.version, /^8\./);
  await ensureSchema(pool);
  await ensureSchema(pool);
  const store = new ChannelHealthStore(pool), id = randomUUID(), source = channelHealthSourceId(id, "balance");
  await store.executor();
  await assert.rejects(new ChannelHealthStore(pool).executor(), { code: "CHANNEL_ACTION_BUSY" });
  await assert.rejects(store.configure(source, 1, "0", true, false, "admin"), { code: "BALANCE_APPROVAL_REQUIRED" });
  await assert.rejects(store.configure(source, 1, "9007199254740993", false, false, "admin"), { code: "BALANCE_VERSION_CONFLICT" });
  assert.equal((await store.states(source)).size, 0);
  assert.deepEqual(await store.activeGrants(source, "unused"), []);
  assert.deepEqual(await store.currentActions(source), []);
  await store.assertDrained(id);
  const rt = { pool, store: await loadStore(pool) };
  rt.channelOnboarding = createChannelOnboardingModule(rt);
  rt.channelHealth = createChannelHealth(rt, { store });
  const own = rt.store.list().find((station) => station.isOwn);
  const ownStationId = own?.id ?? (await rt.store.add({ type: "newapi", isOwn: true, baseUrl: "https://127.0.0.1" })).id;
  try {
    const actor = rt.store.auth.username;
    const request = (method, body) => new Request("https://localhost/api/channel-health/1/config?ownStationId=" + ownStationId,
      { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const toggles = { balanceEnabled: true, allowLastRoute: false, expectedVersion: "0" };
    for (const bad of [{ monitored: true }, { expectedVersion: 0 }, { expectedVersion: "00" }, { expectedVersion: "18446744073709551616" },
      { balanceEnabled: false, allowLastRoute: true }]) {
      const response = await handleChannelHealth(request("PATCH", { ...toggles, ...bad }), rt, "config", { id: "1" }, actor);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, "INVALID_REQUEST");
    }
    const resolution = { ownStationId, action: "resolve", confirmed: true, actionId: randomUUID(), channelId: 1, observedStatus: 2, disposition: "核实" };
    const other = randomUUID();
    for (const response of [await handleChannelHealth(request("PATCH", toggles), rt, "config", { id: "1" }, other),
      await handleChannelHealthActions(request("POST", resolution), rt, "execute", other)]) {
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, "PERMISSION_DENIED");
    }
    for (const bad of [{ disposition: " " }, { disposition: "字".repeat(501) }, { observedStatus: 0 }, { previewHash: "invalid" }]) {
      const response = await handleChannelHealthActions(request("POST", { ...resolution, ...bad }), rt, "execute", actor);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, "INVALID_REQUEST");
    }
  } finally {
    if (!own) await rt.store.remove(ownStationId);
  }
  await store.transaction((conn) => store.purgeActions(id, conn));
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (let i = 0; i < 100; i++) {
      const key = i === 0 ? source : channelHealthSourceId(id, String(i));
      await conn.query("INSERT INTO channel_health_state (source_id, channel_id) VALUES ?",
        [Array.from({ length: 100 }, (_, j) => [key, j + 1])]);
    }
    const [[plan]] = await conn.query("EXPLAIN SELECT * FROM channel_health_state WHERE source_id = ? AND channel_id = ? FOR UPDATE", [source, 1]);
    assert.equal(plan.key, "PRIMARY");
    assert.equal(plan.type, "const");
    const [[batch]] = await conn.query("EXPLAIN SELECT * FROM channel_health_state WHERE source_id = ?", [source]);
    assert.equal(batch.key, "PRIMARY");
    const reader = new ChannelHealthStore(conn);
    const measurements = [[], []];
    for (let i = 0; i < 51; i++) {
      for (const phase of [0, 1]) {
        const start = performance.now();
        if (phase === 0) await conn.query("SELECT source_id,channel_id,monitored,auto_enabled,test_models,state_json FROM channel_health_state WHERE source_id = ?", [source]);
        else assert.equal((await reader.states(source)).size, 100);
        if (i) measurements[phase].push(performance.now() - start);
      }
    }
    const p95 = measurements.map((ms) => ms.sort((a, b) => a - b)[47].toFixed(3));
    t.diagnostic(`MySQL ${version.version} 10000 行，主键锁 ${plan.type} ${plan.key} ${plan.rows}，来源 ${batch.type} ${batch.key} ${batch.rows}，旧列查询与当前读取 p95(ms) ${p95.join("/")}`);
  } finally {
    await conn.rollback();
    conn.release();
  }
});

test("签核快照按原始 ID 核对，替换一项即拒绝", async () => {
  required(["BALANCE_TEST_SNAPSHOT", "BALANCE_TEST_APPROVAL"]);
  const raw = await readFile(process.env.BALANCE_TEST_SNAPSHOT, "utf8");
  const approval = JSON.parse(await readFile(process.env.BALANCE_TEST_APPROVAL, "utf8"));
  const { entries } = signedGrants(raw, approval);
  assert.throws(() => signedGrants(raw, null), { code: "BALANCE_APPROVAL_REQUIRED" });
  for (const [channelId, grant] of entries) {
    if (grant.baseline === "eligible") continue;
    assert.throws(() => signedGrants(raw, { ...approval, channels: [{ ...approval.channels[0], channelId }] }));
  }
  assert.equal([...entries.values()].filter((g) => g.baseline === "eligible").length, 43);
  assert.ok([...entries.values()].every((g) => !g.enabled && !g.allowLastRoute));
  for (const key of ["enabledIds", "ruledIds", "stoppedIds"]) {
    assert.throws(() => signedGrants(raw, { ...approval, [key]: [...approval[key].slice(1), -1] }));
  }
});

test("真实供应商身份与可用额现读", async () => {
  required(["BALANCE_TEST_SUPPLIER"]);
  const station = await readInput("BALANCE_TEST_SUPPLIER");
  assert.ok(station.baseUrl.startsWith("https://") && balancePool(station));
  const identity = await queryAccountIdentity(station, { redirect: "manual" });
  assert.ok(identity.accountId === String(station.verifiedIdentity.accountId));
  assert.ok(await readBalanceEvidence(station));
});

test("HTTPS Agent 实读、条件请求和禁止复用 304", async (t) => {
  required(["BALANCE_TEST_AGENT_URL", "BALANCE_TEST_AGENT_SECRET"]);
  const client = { url: process.env.BALANCE_TEST_AGENT_URL, token: deriveAgentKeys(process.env.BALANCE_TEST_AGENT_SECRET).token,
    fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error", cache: "no-store" }) };
  assert.ok(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0");
  const start = Date.now();
  const result = await fetchKeyAgentSnapshot({ ...client, fresh: true });
  assert.ok(validBalanceSnapshot(result, start, Date.now(), Date.now()) && result.etag);
  const cached = await fetchKeyAgentSnapshot({ ...client, etag: result.etag });
  assert.equal(cached.status, 304);
  assert.ok(!validBalanceSnapshot(cached, start, Date.now(), Date.now()));
  const next = Date.now();
  const fresh = await fetchKeyAgentSnapshot({ ...client, fresh: true });
  assert.ok(validBalanceSnapshot(fresh, next, Date.now(), Date.now()) && fresh.readAt > result.readAt);
  t.diagnostic(`/keys HTTPS 200→304→200，${fresh.channels.length} 条渠道，readAt=${fresh.readAt}`);
});

async function until(name, read, timeout = 120000, interval = 400) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(interval);
  }
  assert.fail(name + " 超时");
}

function traceTransport(t, baseUrl, timeoutId, agentUrl) {
  const events = [], pending = new Map();
  const watch = (name, handler) => {
    const topic = channel("undici:" + name);
    topic.subscribe(handler);
    t.after(() => topic.unsubscribe(handler));
  };
  watch("client:sendHeaders", ({ request, socket }) => {
    const url = new URL(request.path, request.origin);
    const path = url.pathname;
    const agent = url.href === agentUrl;
    if (!agent && (url.origin !== baseUrl || !path.startsWith("/api/"))) return;
    const event = { method: request.method, path, start: Date.now(), agent };
    events.push(event);
    pending.set(request, event);
    // 只阻断指定实发 POST 的回包，保留服务器处理及客户端自身的超时和回读。
    if (timeoutId && request.method === "POST" && path === `/api/channel/${timeoutId}/status`) {
      socket.removeAllListeners("readable");
      socket.pause();
      timeoutId = null;
    }
  });
  watch("request:headers", ({ request, response }) => {
    const event = pending.get(request);
    if (!event) return;
    event.status = response.statusCode;
    const index = response.headers.findIndex((key, i) => i % 2 === 0 && key.toString().toLowerCase() === "x-oneapi-request-id");
    event.requestId = index < 0 ? null : response.headers[index + 1].toString();
    pending.delete(request);
  });
  watch("request:error", ({ request }) => {
    const event = pending.get(request);
    if (event) event.errorAfterMs = Date.now() - event.start;
    pending.delete(request);
  });
  return events;
}

test("F6 隔离 rc.51 原生管理员自查、目录实读和未授权访问", async (t) => {
  required(["BALANCE_ADMIN_BASE_URL", "BALANCE_ADMIN_USER_ID", "BALANCE_ADMIN_TOKEN"]);
  const baseUrl = process.env.BALANCE_ADMIN_BASE_URL;
  const base = new URL(baseUrl);
  assert.ok(base.origin === baseUrl && base.protocol === "https:" && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0");
  if (base.hostname !== "127.0.0.1") {
    required(["BALANCE_TEST_ROUTES"]);
    const routes = await readInput("BALANCE_TEST_ROUTES");
    assert.ok(routes.isolated === true && routes.baseUrl === baseUrl);
  }
  const admin = { baseUrl, userId: process.env.BALANCE_ADMIN_USER_ID, accessToken: process.env.BALANCE_ADMIN_TOKEN };
  const events = traceTransport(t, baseUrl, null, process.env.BALANCE_TEST_AGENT_URL?.replace(/\/+$/, "") + "/keys");
  const status = await fetch(baseUrl + "/api/status", { redirect: "error" });
  assert.equal((await status.json()).data.version, "v1.0.0-rc.51");
  const unauthorized = await fetch(baseUrl + "/api/channel/", { redirect: "error" });
  assert.ok([401, 403].includes(unauthorized.status));
  await verifyBalanceAdmin(admin);
  const channels = await queryOwnChannels(admin, { fresh: true });
  assert.ok(channels.totalValidated && events.length >= 4 && events.every((e) => e.requestId));
  t.diagnostic(`管理员 #${admin.userId}，目录 ${channels.length} 项，${events.map((e) => [e.path, e.status, e.requestId].join(" ")).join("，")}`);
  await t.test("治理目录两次全量核对，只有目标逐项读取详情", async (t) => {
    required(["BALANCE_TEST_AGENT_URL", "BALANCE_TEST_AGENT_SECRET"]);
    assert.ok(channels.length, "隔离目录须有渠道");
    const config = { url: process.env.BALANCE_TEST_AGENT_URL, token: deriveAgentKeys(process.env.BALANCE_TEST_AGENT_SECRET).token };
    const pages = events.filter((e) => e.path === "/api/channel/" && e.status === 200).length;
    const target = channels.at(-1).id;
    const offset = events.length, used = ownRequestState(baseUrl).used;
    await queryAccountIdentity({ ...admin, type: "newapi" }, { redirect: "manual" });
    const actual = await readBalanceChannels(admin, config, [target]);
    assert.ok(actual.current() && actual.channels.size === channels.length);
    for (const c of channels) assert.equal(actual.channels.get(c.id)?.configHash, c.configHash);
    const reads = events.slice(offset);
    const sweep = [...Array(pages).fill("/api/channel/"), "/api/channel/" + target];
    assert.deepEqual(reads.map((e) => e.agent ? "Agent" : e.path), ["/api/user/self", ...sweep, "Agent", ...sweep]);
    assert.ok(reads.every((e) => e.method === "GET" && e.status === 200 && (e.agent || e.requestId)));
    assert.equal(ownRequestState(baseUrl).used - used, reads.length - 1);
    t.diagnostic(`目录 ${channels.length} 项，${pages} 页，单目标自营 GET ${reads.length - 1} 次，Agent ${actual.snapshot.status}，readAt=${actual.snapshot.readAt}`);
  });
});

// Node ESM 需要显式扩展名，路由使用安装的 Next.js 和实际 withAuth。
const nextServer = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "next/server" ? "next/server.js" : specifier, context);
  },
});
const actionRoutes = {
  list: (await import("../app/api/channel-health/actions/route.js")).GET,
  preview: (await import("../app/api/channel-health/actions/preview/route.js")).POST,
  execute: (await import("../app/api/channel-health/actions/execute/route.js")).POST,
};
nextServer.deregister();

async function consoleClient(t, pool, routes) {
  const store = await loadStore(pool), auth = store.auth;
  assert.ok(!auth.isDefault && await verifyPassword(process.env.BALANCE_TEST_RELAY_PASSWORD, auth.salt, auth.hash));
  const sessions = new SessionManager(null);
  sessions.secret = store.sessionSecret;
  const cookie = sessions.issue(auth.username, sessions.sessionVersion(auth));
  const session = sessions.verify(cookie);
  assert.ok(session?.u === auth.username && session.v === sessions.sessionVersion(auth));
  const history = await new History(pool, () => store.settings.historyRetentionDays).load();
  const rt = { pool, store, history, sessions };
  rt.channelOnboarding = await createChannelOnboardingModule(rt).load();
  rt.reconciliation = createReconciliationModule(rt);
  rt.channelHealth = createChannelHealth(rt);
  globalThis.__RELAY_RT = Promise.resolve(rt);
  t.after(() => { delete globalThis.__RELAY_RT; });
  const ownStationId = routes.stationId;
  const request = async (op, id, data, status = 200, token = cookie) => {
    const actionRoute = actionRoutes[op];
    const route = actionRoute ? (op === "list" ? "actions" : "actions/" + op)
      : id + ({ config: "/config", submit: "/probe", job: "/probe", detail: "" })[op];
    const method = { config: "PATCH", submit: "POST", execute: "POST", preview: "POST" }[op] ?? "GET";
    const query = new URLSearchParams({ ownStationId, ...(method === "GET" && data) });
    const req = new Request("https://localhost/api/channel-health/" + route + "?" + query, {
      method, headers: { "content-type": "application/json", cookie: `${COOKIE_NAME}=${token}` },
      ...(method === "GET" ? {} : { body: JSON.stringify(actionRoute ? { ownStationId, ...data } : data) }),
    });
    const response = actionRoute ? await actionRoute(req)
      : await handleChannelHealth(req, rt, op, { id: String(id) }, session.u);
    const result = await response.json();
    assert.equal(response.status, status, `${op} HTTP ${response.status} ${result.code ?? ""}`);
    return result;
  };
  return { rt, request };
}

async function regressionSource(t, channelId) {
  required(["BALANCE_TEST_REGRESSION", "BALANCE_TEST_RELAY_PASSWORD", "BALANCE_TEST_SECRET_KEY"]);
  const pool = isolatedDatabase(t);
  const { raw, approval, sourceId } = await grantInputs();
  const { stationId } = approval;
  assert.equal(process.env.BALANCE_TEST_REGRESSION, stationId);
  const { rt, request } = await consoleClient(t, pool, { stationId });
  const { actions, store } = rt.channelHealth, ctx = rt.channelHealth.context(stationId);
  assert.ok(ctx.sourceId.equals(sourceId) && ctx.station.baseUrl === process.env.BALANCE_ADMIN_BASE_URL
    && new URL(ctx.station.baseUrl).hostname === "127.0.0.1" && balanceWriteEpoch()
    && new URL(ctx.station.keyAgentUrl).hostname === "127.0.0.1"
    && !rt.store.channels.length && rt.store.list({ includeUnmonitored: true }).every(s => new URL(s.baseUrl).hostname === "127.0.0.1"));
  const channel = await actions.read(ctx, channelId);
  assert.equal(channel.name, "gov79-" + channelId);
  assert.equal(channel.status, 1);
  const state = async () => (await store.states(sourceId, channelId)).get(channelId);
  const input = approval.channels.find(c => c.channelId === channelId);
  return { pool, rt, store, ctx, actions, request, channel, state, input, raw, approval };
}

async function nativeStop(t, f, balance, timeout) {
  const { rt, store, ctx, actions, channel: c, state, input } = f;
  const { station, sourceId } = ctx;
  if (balance) {
    if (!(await state())?.grant) await store.importGrants(f.raw, f.approval);
    const saved = await state();
    await store.configure(sourceId, c.id, saved.balanceVersion, true, true, rt.store.auth.username, input.catalogueHash);
  }
  const item = { channelId: c.id, name: c.name, fromStatus: 1, toStatus: 2, revision: c.revision, configHash: c.configHash,
    state: "sending", requiredModels: [c.testModel], ...(balance && { source: "balance", planId: randomUUID(),
      version: (await state()).balanceVersion, balanceConfig: input.balanceConfig, bindingHash: input.bindingHash,
      evidence: { pool: input.pool }, plannedGaps: input.combinations.map(p => ({ ...p, level: "unknown" })), actualGaps: [], retests: [] }) };
  const row = { id: randomUUID(), sourceId, stationId: station.id, ownNamespaceKey: ctx.namespace, action: "drain",
    actor: rt.store.auth.username, sourceActionId: null, status: "pending", items: [item], createdAtMs: Date.now(), updatedAtMs: Date.now() };
  await store.createAction(row);
  await store.transition(sourceId, c.id, saved => {
    assert.equal(saved.actionId, null);
    return { row, reference: row.id };
  });
  const events = traceTransport(t, station.baseUrl, timeout ? c.id : null, null);
  const write = status => updateOwnChannelStatus(station, c.id, status);
  t.after(async () => {
    if ((await actions.read(ctx, c.id)).status === 2) await write(1);
  });
  if (timeout) {
    await assert.rejects(write(2));
    assert.ok(events.some(e => e.method === "POST" && e.errorAfterMs >= 8500));
    await actions.reconcilePending(ctx);
  } else {
    assert.ok((await write(2)).changed);
    const observed = await actions.read(ctx, c.id);
    assert.equal(observed.status, 2);
    assert.equal(observed.configHash, c.configHash);
    await store.transition(sourceId, c.id, saved => {
      Object.assign(saved.item, { state: "confirmed", ack: "changed", observedStatus: observed.status,
        statusTime: observed.statusTime, stopDigest: stopDigest(observed), confirmedAtMs: Date.now() });
      saved.action.status = "confirmed";
      return { row: saved.action, reference: row.id };
    });
  }
  const observedStatus = (await actions.read(ctx, c.id)).status;
  assert.equal(observedStatus, 2);
  t.diagnostic(`渠道 #${c.id} 原生写 ${events[0].requestId ?? events[0].errorAfterMs + "ms 超时"}，回读 ${observedStatus}`);
  return { action: "resolve", actionId: row.id, channelId: c.id, observedStatus, disposition: "已实查隔离源站", confirmed: true };
}

test("终验 同源跨池并发停用在锁内作废旧目录，重读后保留最后一路", async t => {
  const { rt, ctx, approval } = await regressionSource(t, 1);
  const ids = [1, 3], { station } = ctx;
  const grants = new Map(approval.channels.map(g => [g.channelId, g]));
  assert.notEqual(grants.get(1).pool, grants.get(3).pool);
  const ready = Promise.withResolvers(), firstDone = Promise.withResolvers(), reads = [];
  const config = { url: station.keyAgentUrl, token: deriveAgentKeys(station.keyAgentSecret).token };
  const { domains } = await readBalanceDirectory(rt, ctx, grants.get(1).pool,
    (_, c) => ({ ...c, revision: ctx.channels.get(c.id).revision }), ids);
  const states = await rt.channelHealth.store.states(ctx.sourceId);
  const stop = id => withCurrentCoverage(rt, station.id, async () => {
    const { channels } = await readBalanceChannels(station, config, [id]);
    const summaries = new Map([...channels].map(([id, c]) => [id, channelSummary(c, states.get(id))]));
    const { coverage } = drainPlan([id], { channels, states, summaries, domains, balance: true, time: Date.now() });
    reads.push([id, coverage[0].level]);
    if (id === 3) ready.resolve();
    await (id === 1 ? ready : firstDone).promise;
    return coverage;
  }, async coverage => {
    if (!allowsCoverage({ ...grants.get(id), allowLastRoute: id === 1 }, coverage, [])) return false;
    return (await updateOwnChannelStatus(station, id, 2)).changed;
  });
  t.after(async () => {
    for (const id of ids) if ((await readOwnChannelById(station, id)).status === 2) await updateOwnChannelStatus(station, id, 1);
  });
  for (const id of [2, 3]) assert.equal((await readOwnChannelById(station, id)).name, "gov79-" + id);
  assert.ok((await updateOwnChannelStatus(station, 2, 2)).changed);
  t.after(() => updateOwnChannelStatus(station, 2, 1));
  const issued = await Promise.all([stop(1).finally(() => firstDone.resolve()), stop(3).finally(() => ready.resolve())]);
  assert.deepEqual(issued, [true, false]);
  assert.deepEqual(reads.filter(([id]) => id === 3), [[3, "unknown"], [3, "none"]]);
  assert.equal((await readOwnChannelById(station, 3)).status, 1);
  t.diagnostic(`同源两池覆盖 ${JSON.stringify(reads)}，实发 ${issued.join("/")}`);
});

test("终验 普通健康超时由当前管理会话结案，无签核也能释放占用", async t => {
  const f = await regressionSource(t, 2);
  assert.ok(!(await f.state())?.grant);
  const switchPath = process.env.BALANCE_WRITE_DISABLED;
  delete process.env.BALANCE_WRITE_DISABLED;
  t.after(() => { process.env.BALANCE_WRITE_DISABLED = switchPath; });
  const input = await nativeStop(t, f, false, true);
  await assert.rejects(f.store.assertDrained(f.ctx.station.id), { code: "CHANNEL_ACTION_BUSY" });
  await f.request("execute", null, { ...input, actionId: randomUUID() }, 409);
  const { action } = await f.request("execute", null, input);
  assert.equal(action.items[0].resolution.sessionActor, f.rt.store.auth.username);
  const saved = await f.state();
  assert.ok(!saved.grant && !saved.actionId);
  await f.store.assertDrained(f.ctx.station.id);
  assert.equal((await f.store.getAction(f.ctx.sourceId, input.actionId)).status, "resolved");
});

async function withNotices({ rt, ctx }, run) {
  const notices = [];
  const receiver = createServer(async (req, res) => {
    const locked = rt._channelHealthActionLocks.has(ctx.station.id);
    let text = "";
    for await (const chunk of req) text += chunk;
    notices.push({ locked, ...JSON.parse(text) });
    res.end();
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const webhook = await rt.store.addChannel({ type: "webhook", config: { url: "http://127.0.0.1:" + receiver.address().port } });
  try {
    await run(notices);
  } finally {
    receiver.close();
    await rt.store.removeChannel(webhook.id);
  }
}

test("终验 余额治理按管理会话结案，重算缺口并在锁外通知，迟到保存保留结案", async t => {
  const f = await regressionSource(t, 1);
  const { store, ctx, request } = f;
  const input = await nativeStop(t, f, true, true);
  const stale = await store.getAction(ctx.sourceId, input.actionId);
  assert.equal(stale.items[0].state, "unconfirmed");
  await request("execute", null, { ...input, sessionActor: randomUUID() }, 400);
  assert.equal((await f.state()).actionId, stale.id);
  assert.equal((await f.actions.read(ctx, 3)).name, "gov79-3");
  assert.ok((await updateOwnChannelStatus(ctx.station, 3, 2)).changed);
  t.after(() => updateOwnChannelStatus(ctx.station, 3, 1));
  await withNotices(f, async notices => {
    const conflict = await request("execute", null, { ...input, observedStatus: 1 }, 409);
    assert.equal(conflict.code, "CHANNEL_STATUS_CHANGED");
    assert.equal((await f.state()).actionId, stale.id);
    assert.deepEqual(await store.getAction(ctx.sourceId, stale.id), stale);
    assert.equal(notices.length, 0);
    t.diagnostic(`#1 ${stale.id} 回读 2，提交 1 返回 409 ${conflict.code}，保留占用，通知 ${notices.length}`);
    const { action } = await request("execute", null, input);
    await store.updateAction(stale.id, { ...stale, updatedAtMs: Date.now() + 1 });
    const actual = await store.getAction(ctx.sourceId, stale.id);
    assert.deepEqual([actual.status, actual.items[0].state, action.items[0].actualGaps.map(p => p.level),
      notices.map(n => n.locked)], ["resolved", "resolved", ["none", "none"], [false]]);
    const { resolvedAtMs } = action.items[0].resolution;
    assert.ok(resolvedAtMs >= stale.updatedAtMs && resolvedAtMs <= Date.now());
    assert.deepEqual(actual.items[0].resolution, { sessionActor: f.rt.store.auth.username,
      observedStatus: input.observedStatus, disposition: input.disposition, resolvedAtMs });
    assert.deepEqual(action.items[0].resolution, actual.items[0].resolution);
    assert.match(notices[0].body, /实际.*无备用.*已停用/);
    assert.ok(notices[0].body.includes(stale.items[0].planId));
    assert.ok(!(await f.state()).actionId && (await f.state()).grant.invalidated);
  });
});

test("终验 详情读状态后并发提交停用引用，缺记录及代次不符均阻断", async t => {
  const f = await regressionSource(t, 5);
  const { pool, rt, ctx, request } = f;
  const input = await nativeStop(t, f, true, false);
  await rt.channelOnboarding.sync();
  const change = "UPDATE channel_health_state SET balance_action_id = ? WHERE source_id = ? AND channel_id = ?";
  await pool.query(change, [null, ctx.sourceId, 5]);
  const single = mysql.createPool(process.env.BALANCE_TEST_MYSQL_DSN + "?connectionLimit=1");
  t.after(() => single.end());
  rt.channelHealth = createChannelHealth(rt, { store: new ChannelHealthStore(single) });
  const detail = () => request("detail", 5, {});
  const [first] = await Promise.all([detail(), single.query(change, [input.actionId, ctx.sourceId, 5])]);
  assert.equal(first.summary.blockedCode, "RESTORE_NOT_OWNED");
  assert.equal(first.summary.restoreActionId, null);
  assert.equal((await detail()).summary.blockedCode, "RESTORE_RETEST_REQUIRED");
  await pool.query("UPDATE channel_health_state SET balance_version = balance_version + 1 WHERE source_id = ? AND channel_id = 5", [ctx.sourceId]);
  assert.equal((await detail()).summary.blockedCode, "RESTORE_NOT_OWNED");
  await pool.query(change, [randomUUID(), ctx.sourceId, 5]);
  assert.equal((await detail()).summary.blockedCode, "RESTORE_NOT_OWNED");
  await pool.query(change, [input.actionId, ctx.sourceId, 5]);
});

test("终验 实读目标在 Agent 两侧变更立即撤权，改回后旧授权失效", async t => {
  const f = await regressionSource(t, 4);
  const { ctx, rt, input, actions } = f;
  const stop = await nativeStop(t, f, true, false);
  const current = await f.state();
  const upstream = rt.store.get(input.upstreamStationId);
  const change = nativeConfig(ctx, f.channel);
  let changed = false;
  onHeaders(t, ({ request }) => {
    if (request.origin !== ctx.station.keyAgentUrl || changed) return;
    changed = true;
    change({ auto_ban: 1 });
  });
  const observation = beginBalanceObservation(rt, upstream, Date.now());
  const amount = await readBalanceEvidence(upstream);
  try {
    await assert.rejects(rt.channelHealth.balanceSaved(observation, amount), { code: "SOURCE_BINDING_UNCONFIRMED" });
    assert.ok(changed);
  } finally {
    change({});
  }
  const saved = await checkInvalidated(t, f, current);
  await assert.rejects(actions.restoreProbe(ctx, 4, stop.actionId), { code: "RESTORE_NOT_OWNED" });
  await assert.rejects(f.store.configure(ctx.sourceId, 4, saved.balanceVersion, true, false, rt.store.auth.username), { code: "BALANCE_APPROVAL_REQUIRED" });
});

function nativeConfig(ctx, c) {
  const config = { id: c.id, type: c.type, name: c.name, weight: c.weight, base_url: c.baseUrl,
    group: c.rawGroup, models: c.rawModels, setting: JSON.stringify({ responses_websocket_enabled: c.responsesWebSocket }),
    auto_ban: Number(c.autoBan), test_model: c.testModel };
  return patch => nativeRequest(ctx, "PUT", "channel/", { ...config, ...patch });
}

function nativeRequest(ctx, method, path, body, proof) {
  const header = "Authorization: " + ctx.station.accessToken + "\nNew-Api-User: " + ctx.station.userId
    + (proof ? "\nX-Security-Proof: " + proof : "");
  const result = execFileSync("curl", ["-fsS", "--noproxy", "*", "--cacert", process.env.NODE_EXTRA_CA_CERTS,
    "-X", method, "-H", "@-", "--json", JSON.stringify(body), ctx.station.baseUrl + "/api/" + path], { input: header });
  assert.ok(JSON.parse(result).success);
}

test("终验 恢复末次详情的测试模型和自动禁用均须匹配停前冻结摘要", async t => {
  const f = await regressionSource(t, 6);
  const { ctx, actions, store } = f;
  const stop = await nativeStop(t, f, true, false);
  const change = nativeConfig(ctx, f.channel);
  await actions.restoreProbe(ctx, 6, stop.actionId);
  try {
    for (const patch of [{}, { auto_ban: 1 }, { test_model: "gpt-4o" }]) {
      change(patch);
      const current = await actions.read(ctx, 6);
      assert.equal(current.configHash, f.channel.configHash);
      await store.transition(ctx.sourceId, 6, saved => {
        assert.equal(frozenConfiguration(current, saved, saved.item), !Object.keys(patch).length);
        return { row: saved.action, reference: saved.actionId };
      });
    }
    await assert.rejects(actions.restoreProbe(ctx, 6, stop.actionId), { code: "CHANNEL_CONFIG_CHANGED" });
  } finally {
    change({});
  }
  assert.equal((await f.state()).grant.invalidated, true);
});

function onHeaders(t, handle) {
  const topic = channel("undici:request:headers");
  topic.subscribe(handle);
  t.after(() => topic.unsubscribe(handle));
}

async function checkInvalidated(t, f, prior) {
  const saved = await f.state();
  assert.deepEqual([saved.balanceVersion, saved.grant.invalidated, saved.grant.enabled],
    [String(BigInt(prior.balanceVersion) + 1n), true, false]);
  t.diagnostic(`#${f.channel.id} 撤权 ${prior.balanceVersion}→${saved.balanceVersion}，当前引用 ${saved.actionId}`);
  return saved;
}

test("终验 Agent 两侧前序状态变化与多目标配置变更并存，全部变化目标撤权", async t => {
  const a = await regressionSource(t, 7), b = await regressionSource(t, 8);
  const { ctx, rt, input } = a;
  await nativeStop(t, a, true, false);
  await nativeStop(t, b, true, false);
  const prior = await Promise.all([a.state(), b.state()]);
  const upstream = rt.store.get(input.upstreamStationId);
  const changeA = nativeConfig(ctx, a.channel), changeB = nativeConfig(ctx, b.channel);
  assert.equal((await a.actions.read(ctx, 1)).name, "gov79-1");
  let changed = false;
  onHeaders(t, ({ request }) => {
    if (request.origin !== ctx.station.keyAgentUrl || changed) return;
    changed = true;
    nativeRequest(ctx, "POST", "channel/1/status", { status: 2 });
    changeA({ test_model: "gpt-4o" });
    changeB({ auto_ban: 1 });
  });
  try {
    const observation = beginBalanceObservation(rt, upstream, Date.now());
    const amount = await readBalanceEvidence(upstream);
    await assert.rejects(rt.channelHealth.balanceSaved(observation, amount), { code: "SOURCE_BINDING_UNCONFIRMED" });
    assert.ok(changed);
  } finally {
    changeA({});
    changeB({});
    await updateOwnChannelStatus(ctx.station, 1, 1);
  }
  for (const [index, f] of [a, b].entries()) assert.equal((await checkInvalidated(t, f, prior[index])).actionId, null);
});

async function probeResult(f, stop) {
  const id = f.channel.id;
  // 隔离站单页目录核对用 5 次请求，另有两次详情、一次管理员自查和一次专测。
  await until("本机探测限流恢复", () => ingestAllowance(f.ctx.station.baseUrl).allowed >= 9, 190000, 500);
  const { jobId } = await f.request("submit", id, { restoreActionId: stop.actionId }, 202);
  return until("专测结束", async () => {
    const job = await f.request("job", id, { jobId });
    return !["queued", "running", "waiting"].includes(job.state) && job;
  }, 45000, 50);
}

for (const [id, stage, patch] of [[9, "前", { test_model: "gpt-4o" }], [10, "后", { auto_ban: 1 }]]) {
  test(`终验 专测${stage}直接详情变化，目录复核前改回仍撤权并取消资格`, async t => {
    const f = await regressionSource(t, id);
    const stop = await nativeStop(t, f, true, false), prior = await f.state();
    const change = nativeConfig(f.ctx, f.channel);
    let changed = false, reverted = false, probes = 0;
    onHeaders(t, ({ request }) => {
      if (request.origin !== f.ctx.station.baseUrl || reverted) return;
      const detail = request.path === "/api/channel/" + id;
      const probe = request.path.startsWith("/api/channel/test/" + id + "?");
      if (probe) probes++;
      if (!changed && (stage === "前" ? detail : probe)) {
        change(patch);
        changed = true;
      } else if (changed && detail) {
        change({});
        reverted = true;
      }
    });
    try {
      const job = await probeResult(f, stop);
      assert.ok(reverted);
      assert.equal(probes, stage === "前" ? 0 : 1);
      assert.equal(job.state, "cancelled");
      const saved = await checkInvalidated(t, f, prior);
      assert.equal(saved.actionId, null);
      const { items: [item] } = await f.store.getAction(f.ctx.sourceId, stop.actionId);
      assert.ok(!item.retests.some(r => r.success));
      assert.ok(frozenConfiguration(await f.actions.read(f.ctx, id), prior, item));
      await assert.rejects(f.actions.restoreProbe(f.ctx, id, stop.actionId), { code: "RESTORE_NOT_OWNED" });
    } finally {
      if (!reverted) change({});
    }
  });
}

async function readyRestore(t, id) {
  const f = await regressionSource(t, id);
  const stop = await nativeStop(t, f, true, false);
  const job = await probeResult(f, stop);
  assert.equal(job.state, "complete");
  const { previewHash, blockedCode } = await f.request("preview", null, { action: "restore", channelIds: [id] });
  assert.ok(previewHash, blockedCode);
  const body = { previewHash, confirmed: true, intentVerified: true, windowVerified: true };
  return { ...f, stop, body, execute: () => f.request("execute", null, body) };
}

test("终验 恢复记录当前管理会话，拒绝冒名和跨账号重放，同一预览只发送一次", async t => {
  const { ctx, rt, store, actions, request, body, execute } = await readyRestore(t, 22);
  const events = traceTransport(t, ctx.station.baseUrl, null, null);
  await t.test("真实预览、恢复和结案路由拒绝缺失、空白或不匹配的会话和管理员账号", async t => {
    const { auth } = rt.store;
    t.after(() => { rt.store.data.auth = auth; });
    const operations = [
      ["preview", { action: "restore", channelIds: [22] }],
      ["execute", body],
      ["execute", { action: "resolve", actionId: randomUUID(), channelId: 22, confirmed: true, observedStatus: 2, disposition: "维持停用" }],
    ];
    for (const [op, data] of operations) {
      assert.equal((await request(op, null, data, 401, "")).code, "UNAUTHORIZED");
    }
    for (const [username, u] of [
      ["admin", undefined], ["admin", ""], ["admin", "  "], ["admin", " admin "], ["admin", "other"],
      [undefined, "admin"], ["", "admin"], ["  ", "admin"], [" admin ", "admin"], [" admin ", " admin "], ["  ", "  "], [42, 42],
    ]) {
      rt.store.data.auth = { ...auth, username };
      const token = rt.sessions.issue(u, rt.sessions.sessionVersion(rt.store.auth));
      for (const [op, data] of operations) {
        assert.equal((await request(op, null, data, 403, token)).code, "PERMISSION_DENIED");
      }
    }
    assert.equal(events.length, 0);
  });
  await request("execute", null, { previewHash: body.previewHash, confirmed: true }, 400);
  for (const bad of [{ intentVerified: false }, { windowVerified: false }, { sessionActor: randomUUID() }]) {
    await request("execute", null, { ...body, ...bad }, 400);
  }
  const { action } = await execute();
  assert.equal(action.actor, rt.store.auth.username);
  assert.equal(action.items[0].state, "confirmed");
  const [item] = (await store.getAction(ctx.sourceId, action.id)).items;
  assert.equal(item.sessionActor, action.actor);
  assert.ok(item.intentVerified && item.windowVerified);
  await assert.rejects(actions.execute(ctx, body.previewHash, randomUUID(), body), { code: "ACTION_PREVIEW_STALE" });
  assert.deepEqual(await execute(), { action, catalogueRefreshed: false });
  await t.test("隔离 MySQL 的旧结案记录在列表、单查和重放回执中只返回四个字段", async t => {
    const resolution = { sessionActor: action.actor, observedStatus: 1, disposition: "核实已启用", resolvedAtMs: Date.now() };
    const legacy = { ...resolution, dutyOperator: "历史值班人", extra: "旧字段" };
    const update = (status, items) => rt.pool.query("UPDATE channel_health_actions SET status = ?, items_json = ? WHERE id = ?",
      [status, JSON.stringify(items), action.id]);
    await update("resolved", [{ ...item, state: "resolved", resolution: legacy }]);
    t.after(() => update(action.status, [item]));
    assert.deepEqual((await store.getAction(ctx.sourceId, action.id)).items[0].resolution, legacy);
    const list = await request("list", null, {});
    const single = await request("list", null, { actionId: action.id });
    const replay = await execute();
    for (const row of [list.items.find(row => row.id === action.id), single.action, replay.action]) {
      assert.deepEqual(row.items[0].resolution, resolution);
    }
  });
  const posts = events.filter(e => e.method === "POST" && e.path === "/api/channel/22/status");
  assert.equal(posts.length, 1);
  assert.equal((await actions.read(ctx, 22)).status, 1);
  t.diagnostic(`#22 POST ${posts[0].requestId}，回读 1，重放无重复 POST`);
});

for (const [id, field, expected] of [[13, "代次", "BALANCE_VERSION_CONFLICT"], [14, "引用", "CHANNEL_ACTION_BUSY"]]) {
  test(`终验 sending 已提交，等待执行者检查时${field}失效，中止原生恢复`, async t => {
    const f = await readyRestore(t, id);
    const { store, ctx, pool, rt } = f;
    const events = traceTransport(t, ctx.station.baseUrl, null, null);
    const lock = randomUUID(), blocker = await pool.getConnection();
    await blocker.query("SELECT GET_LOCK(?, 0)", [lock]);
    let waiting, invalidation;
    onHeaders(t, ({ request }) => {
      if (!waiting && request.path === "/api/channel/" + id && rt._channelHealthActionLocks?.has(ctx.station.id)) {
        waiting = store.lease.query("SELECT GET_LOCK(?, 15)", [lock]);
      }
    });
    const result = f.execute();
    try {
      const saved = await Promise.race([result, until("提交 sending", async () => {
        const state = await f.state();
        return state.actionId !== f.stop.actionId && state;
      }, 10000, 10)]);
      assert.ok(waiting);
      const row = await store.getAction(ctx.sourceId, saved.actionId);
      assert.equal(row.items[0].state, "sending");
      if (field === "代次") {
        await store.invalidate(ctx.sourceId, id, saved.grant.approvalRef);
      } else {
        const locked = rt._channelHealthActionLocks.get(ctx.station.id);
        invalidation = f.actions.invalidate(ctx, id, saved);
        assert.notEqual(rt._channelHealthActionLocks.get(ctx.station.id), locked);
        await pool.query("UPDATE channel_health_state SET balance_action_id = NULL WHERE source_id = ? AND channel_id = ?",
          [ctx.sourceId, id]);
      }
    } finally {
      await blocker.query("SELECT RELEASE_LOCK(?)", [lock]);
      blocker.release();
      await waiting;
    }
    const { action } = await result;
    await invalidation;
    assert.equal((await f.state()).grant.invalidated, true);
    assert.deepEqual([action.status, action.items[0].code], ["failed", expected]);
    assert.equal((await f.state()).actionId, null);
    assert.equal((await f.actions.read(ctx, id)).status, 2);
    assert.equal(events.filter(e => e.method === "POST" && e.path.endsWith("/status")).length, 0);
    t.diagnostic(`#${id} ${action.id} ${expected}，状态 POST 0 次`);
  });
}

for (const [id, rejected] of [[11, false], [12, true]]) {
  test(`终验 恢复 POST ${rejected ? "明确拒绝" : "成功"}后详情变化，目录失败仍撤权并${rejected ? "清除原停用引用" : "保留未决引用"}`, async t => {
    const f = await readyRestore(t, id);
    const { ctx } = f;
    const { station } = ctx;
    const prior = await f.state(), change = nativeConfig(ctx, f.channel);
    const events = traceTransport(t, station.baseUrl, null, null);
    let disable, enable;
    if (rejected) {
      required(["BALANCE_TEST_REGRESSION_ADMIN_PASSWORD"]);
      const userId = Number(process.env.BALANCE_ADMIN_USER_ID);
      const headers = { Authorization: station.accessToken, "New-Api-User": station.userId, "Content-Type": "application/json" };
      const account = await fetch(station.baseUrl + "/api/user/" + userId, { headers, redirect: "error" });
      assert.equal((await account.json()).data.username, "govwrite");
      const permission = async action => {
        const res = await fetch(station.baseUrl + "/api/verify", { method: "POST", headers, redirect: "error",
          body: JSON.stringify({ method: "password", password: process.env.BALANCE_TEST_REGRESSION_ADMIN_PASSWORD,
            scope: "admin.user.manage", context: { user_id: userId, action } }) });
        const { data } = await res.json();
        assert.ok(data.proof_token);
        return () => nativeRequest(ctx, "POST", "user/manage", { id: userId, action }, data.proof_token);
      };
      disable = await permission("disable");
      enable = await permission("enable");
    }
    let changed = false, reverted = false, disconnected = false;
    onHeaders(t, ({ request }) => {
      if (request.origin !== station.baseUrl || reverted) return;
      if (request.path === "/api/channel/" + id + "/status") {
        change({ auto_ban: 1 });
        changed = true;
      } else if (request.path === "/api/channel/" + id) {
        if (changed) {
          change({});
          reverted = true;
        } else if (f.rt._channelHealthActionLocks?.has(station.id)) disable?.();
      }
    });
    const cut = ({ request, socket }) => {
      if (reverted && request.origin === station.keyAgentUrl) {
        disconnected = true;
        socket.destroy();
      }
    };
    const topic = channel("undici:client:sendHeaders");
    topic.subscribe(cut);
    try {
      const { action } = await f.execute();
      assert.ok(reverted && disconnected);
      const post = events.find(e => e.path === "/api/channel/" + id + "/status");
      assert.ok(post.requestId);
      const item = action.items[0];
      t.diagnostic(`#${id} POST ${post.requestId} ${item.ack}，回读 ${item.observedStatus}，${item.state}`);
      assert.deepEqual([item.ack, item.observedStatus, item.state],
        rejected ? ["rejected", 2, "failed"] : ["changed", 1, "unconfirmed"]);
      const saved = await checkInvalidated(t, f, prior);
      assert.equal(saved.actionId, rejected ? null : action.id);
      await assert.rejects(f.actions.restoreProbe(ctx, id, f.stop.actionId), { code: "RESTORE_NOT_OWNED" });
    } finally {
      topic.unsubscribe(cut);
      enable?.();
      if (changed && !reverted) change({});
    }
  });
}

async function changeFirstBinding(t, { actions, ctx }) {
  const first = await actions.read(ctx, 1), other = await actions.read(ctx, 3);
  assert.equal(first.name, "gov79-1");
  assert.notEqual(first.baseUrl, other.baseUrl);
  const change = nativeConfig(ctx, first);
  change({ base_url: other.baseUrl });
  t.after(() => change({}));
}

test("终验 其他渠道归属失败时，结案锁内独立回读目标，冲突保留占用且不告警", async t => {
  const f = await regressionSource(t, 15);
  const { rt, ctx, store, request } = f;
  const input = await nativeStop(t, f, true, true);
  const prior = await store.getAction(ctx.sourceId, input.actionId);
  await changeFirstBinding(t, f);
  const directory = readBalanceDirectory(rt, ctx, f.input.pool,
    (_, c) => ({ ...c, revision: ctx.channels.get(c.id).revision }), [15]);
  await assert.rejects(directory, { code: "SOURCE_BINDING_UNCONFIRMED", changedIds: [1] });
  let lockedReads = 0;
  onHeaders(t, ({ request }) => {
    if (request.origin === ctx.station.baseUrl && request.path === "/api/channel/15"
        && rt._channelHealthActionLocks.has(ctx.station.id)) lockedReads++;
  });
  await withNotices(f, async notices => {
    for (const [status, observedStatus] of [[2, 1], [2, 3], [1, 2]]) {
      if (status === 1) assert.ok((await updateOwnChannelStatus(ctx.station, 15, 1)).changed);
      const conflict = await request("execute", null, { ...input, observedStatus }, 409);
      assert.equal(conflict.code, "CHANNEL_STATUS_CHANGED");
      assert.equal((await f.state()).actionId, prior.id);
      assert.deepEqual(await store.getAction(ctx.sourceId, prior.id), prior);
      assert.equal(notices.length, 0);
      t.diagnostic(`#15 ${prior.id} 回读 ${status}，提交 ${observedStatus} 返回 409 ${conflict.code}，保留占用，通知 0`);
    }
    assert.ok((await updateOwnChannelStatus(ctx.station, 15, 2)).changed);
    const { action } = await request("execute", null, input);
    assert.equal(lockedReads, 4);
    assert.deepEqual(action.items[0].actualGaps, f.input.combinations.map(pair => ({ ...pair, level: "unknown" })));
    assert.deepEqual(notices.map(n => n.locked), [false]);
  });
});

for (const [id, failure, patch] of [[16, "状态", { test_model: "gpt-4o" }], [17, "归属", { auto_ban: 1 }]]) {
  test(`终验 前序渠道${failure}异常，首轮前已变化且两轮一致的目标配置仍须撤权`, async t => {
    const f = await regressionSource(t, id);
    const { ctx, rt, input } = f;
    await nativeStop(t, f, true, false);
    const prior = await f.state(), change = nativeConfig(ctx, f.channel);
    const upstream = rt.store.get(input.upstreamStationId);
    if (failure === "归属") await changeFirstBinding(t, f);
    let reads = 0;
    onHeaders(t, ({ request }) => {
      if (request.origin === ctx.station.baseUrl && request.path === "/api/channel/" + id) reads++;
      if (failure === "状态" && request.origin === ctx.station.keyAgentUrl) {
        nativeRequest(ctx, "POST", "channel/1/status", { status: 2 });
      }
    });
    change(patch);
    try {
      const observation = beginBalanceObservation(rt, upstream, Date.now());
      const amount = await readBalanceEvidence(upstream);
      await assert.rejects(rt.channelHealth.balanceSaved(observation, amount),
        { code: "SOURCE_BINDING_UNCONFIRMED", changedIds: failure === "归属" ? [1] : undefined });
      assert.equal(reads, 2);
    } finally {
      change({});
      if (failure === "状态") await updateOwnChannelStatus(ctx.station, 1, 1);
    }
    assert.equal((await checkInvalidated(t, f, prior)).actionId, null);
  });
}

for (const [id, bindingError] of [[20, false], [21, true]]) {
  test(`终验 目录${bindingError ? "归属异常" : "核对完成"}后读取授权前重新签核，旧配置变化保留新签核`, async t => {
    const f = await regressionSource(t, id);
    const { ctx, rt, store, input } = f;
    await nativeStop(t, f, true, false);
    const prior = await f.state(), reference = randomUUID(), change = nativeConfig(ctx, f.channel);
    if (bindingError) await changeFirstBinding(t, f);
    const upstream = rt.store.get(input.upstreamStationId);
    const observation = beginBalanceObservation(rt, upstream, Date.now());
    const amount = await readBalanceEvidence(upstream);
    // 执行者独占一个连接，第二轮详情返回时占住另一个，让目录之后的数据库操作排队。
    const pool = mysql.createPool(process.env.BALANCE_TEST_MYSQL_DSN + "?connectionLimit=2");
    t.after(() => pool.end());
    const health = createChannelHealth(rt, { store: new ChannelHealthStore(pool) });
    let reads = 0, blocker;
    onHeaders(t, ({ request }) => {
      if (request.origin === ctx.station.baseUrl && request.path === "/api/channel/" + id && ++reads === 2) {
        blocker = pool.getConnection();
      }
    });
    change({ auto_ban: 1 });
    const pending = assert.rejects(health.balanceSaved(observation, amount), bindingError
      ? { code: "SOURCE_BINDING_UNCONFIRMED", changedIds: [1] } : { code: "CHANNEL_CONFIG_CHANGED" });
    try {
      assert.ok(await Promise.race([once(pool, "enqueue"), pending]));
      assert.equal(reads, 2);
      change({});
      await store.importGrants(f.raw, { ...f.approval, reference,
        channels: [{ ...input, expectedVersion: prior.balanceVersion }] });
    } finally {
      (await blocker)?.release();
      if (reads < 2) change({});
    }
    await pending;
    const saved = await f.state();
    assert.deepEqual([saved.grant.approvalRef, approved(saved.grant), saved.balanceVersion],
      [reference, true, String(BigInt(prior.balanceVersion) + 1n)]);
    t.diagnostic(`#${id} 详情读取 ${reads} 次，签核 ${prior.grant.approvalRef}→${reference}，代次 ${prior.balanceVersion}→${saved.balanceVersion}`);
  });
}

for (const [id, renew] of [[18, false], [19, true]]) {
  test(`终验 人工关闭先增代，排队的系统撤权${renew ? "保留新签核" : "作废同一签核"}`, async t => {
    const f = await regressionSource(t, id);
    const { actions, ctx, store, rt } = f;
    const stop = await nativeStop(t, f, true, false);
    const prior = await f.state(), change = nativeConfig(ctx, f.channel);
    const reference = renew ? randomUUID() : prior.grant.approvalRef;
    let pending, closed;
    await withChannelHealthActionLock(rt, ctx.station.id, async () => {
      const lock = rt._channelHealthActionLocks.get(ctx.station.id);
      change({ auto_ban: 1 });
      try {
        pending = assert.rejects(actions.restoreProbe(ctx, id, stop.actionId), { code: "CHANNEL_CONFIG_CHANGED" });
        await until("系统撤权排队", () => rt._channelHealthActionLocks.get(ctx.station.id) !== lock, 5000, 10);
      } finally {
        change({});
      }
      closed = await store.configure(ctx.sourceId, id, prior.balanceVersion, false, false, rt.store.auth.username);
      assert.equal(closed.balanceVersion, String(BigInt(prior.balanceVersion) + 1n));
      if (renew) await store.importGrants(f.raw, { ...f.approval, reference,
        channels: [{ ...f.input, expectedVersion: closed.balanceVersion }] });
    });
    await pending;
    const saved = await f.state(), { grant } = saved;
    assert.equal(saved.balanceVersion, String(BigInt(closed.balanceVersion) + 1n));
    assert.deepEqual([grant.approvalRef, !!grant.invalidated, grant.enabled, grant.allowLastRoute, saved.actionId],
      [reference, !renew, false, false, null]);
    assert.ok((await updateOwnChannelStatus(ctx.station, id, 1)).changed);
    const channel = await actions.read(ctx, id);
    const { items: [item] } = await store.getAction(ctx.sourceId, stop.actionId);
    assert.equal(channel.status, 1);
    assert.ok(frozenConfiguration(channel, saved, item));
    const enable = store.configure(ctx.sourceId, id, saved.balanceVersion, true, false, rt.store.auth.username, f.input.catalogueHash);
    if (renew) assert.equal((await enable).balanceEnabled, true);
    else await assert.rejects(enable, { status: 403, code: "BALANCE_APPROVAL_REQUIRED" });
    const current = await f.state();
    assert.equal(current.grant.enabled, renew);
    t.diagnostic(`#${id} 代次 ${prior.balanceVersion}→${closed.balanceVersion}→${saved.balanceVersion}，改回后开启 ${current.grant.enabled}`);
  });
}

async function operatorDecision(routes, actionId, operation, deadline, since) {
  console.log(`等待管理员核验 ${operation}，原动作 ${actionId}，请在指定确认文件提交本次决定`);
  return until("管理员确认", async () => {
    const raw = await readFile(routes.confirmationFile, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!raw) return;
    const input = JSON.parse(raw);
    if (input.actionId !== actionId || input.action !== operation || !(input.verifiedAtMs >= since && input.verifiedAtMs <= Date.now())) return;
    assert.equal(input.confirmed, true);
    return input;
  }, deadline - Date.now());
}

async function customerRequest(t, routes, expected) {
  const response = await fetch(routes.baseUrl + "/v1/responses", {
    redirect: "error", method: "POST", signal: AbortSignal.timeout(30000),
    headers: { Authorization: "Bearer " + process.env.BALANCE_TEST_CUSTOMER_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(routes.customerRequest),
  });
  const id = response.headers.get("x-oneapi-request-id");
  const data = await response.json().catch(() => null);
  t.diagnostic(`客户请求 ${id} HTTP ${response.status}，响应 ${JSON.stringify({ type: data?.error?.type, status: data?.status, model: data?.model })}`);
  assert.equal(response.status, expected);
  assert.ok(id && (expected === 503 ? data?.error : data?.id && data.status === "completed"));
  return id;
}

async function activeSocket(t, routes) {
  const url = new URL("/v1/responses", routes.baseUrl);
  url.protocol = "wss:";
  url.searchParams.set("model", routes.model);
  const socket = new WebSocket(url, {
    headers: { Authorization: "Bearer " + process.env.BALANCE_TEST_CUSTOMER_TOKEN, "OpenAI-Beta": "responses_websockets=2026-02-06" },
    handshakeTimeout: 15000,
  });
  t.after(() => socket.terminate());
  const state = {};
  socket.on("upgrade", (response) => { state.upgradeStatus = response.statusCode; });
  socket.on("close", (code) => { state.closedAt = Date.now(); state.closeCode = code; });
  socket.on("error", () => { state.error = true; });
  socket.on("message", (raw) => {
    let event;
    try { event = JSON.parse(raw.toString()); } catch { state.invalid = true; return; }
    if (event.type === "response.created") state.created = event.response?.id;
    if (event.type === "response.completed") {
      state.completed = event.response?.id;
      state.usage = event.response?.usage;
    }
    if (["error", "response.failed"].includes(event.type)) state.error = true;
  });
  await once(socket, "open", { signal: AbortSignal.timeout(16000) });
  assert.equal(state.upgradeStatus, 101);
  state.sentAt = Date.now();
  socket.send(JSON.stringify(routes.wsMessage));
  await until("WebSocket 实际路由", () => {
    assert.ok(!state.error && !state.invalid && !state.closedAt);
    return state.created && state.completed === state.created;
  }, 30000);
  assert.ok(Number.isSafeInteger(state.usage?.input_tokens) && Number.isSafeInteger(state.usage.output_tokens));
  return state;
}

async function verifyBilling(t, rt, routes, startMs, customerIds, socket, rejectedId, attempts, events) {
  const { stationId, channelId, group, model, customerTokenId, customerUserId } = routes;
  const own = rt.store.get(stationId);
  const repository = new ReconciliationRepository(rt.pool);
  const rules = (await repository.listRules()).filter((rule) => rule.ownStationId === stationId && rule.enabled);
  const owners = rules.filter((rule) => rule.channels.some((c) => c.channelId === channelId));
  assert.equal(owners.length, 1);
  const [rule] = owners, supplier = rt.store.get(rule.upstreamStationId);
  const endMs = Math.ceil(Date.now() / 1000) * 1000;
  await delay(3000);
  const window = { startMs, endMs, timezone: rule.timezone };
  const logs = await queryOwnLogWindow(own, window);
  assert.equal(logs.total, logs.items.length);
  const rows = logs.items.filter((log) => log.type === 2 && Number(log.channel ?? log.channel_id) === channelId);
  assert.ok(!logs.items.some((row) => row.request_id === rejectedId));
  const customers = rows.filter((row) => Number(row.token_id) === customerTokenId);
  // rc.51 的 101 握手不带请求 ID，首轮 WebSocket 请求在原生消费日志中以 -ws-0 结尾。
  const socketRows = customers.filter((row) => row.request_id?.endsWith("-ws-0"));
  assert.equal(socketRows.length, 1);
  const [turn] = socketRows;
  assert.ok(turn.created_at * 1000 >= socket.sentAt - 1000 && turn.created_at * 1000 <= socket.closedAt);
  assert.equal(turn.prompt_tokens, socket.usage.input_tokens);
  assert.equal(turn.completion_tokens, socket.usage.output_tokens);
  assert.deepEqual(customers.map((row) => row.request_id).sort(), [...customerIds, turn.request_id].sort());
  assert.ok(customers.every((row) => String(row.user_id) === String(customerUserId) && row.group === group && row.model_name === model));
  const probes = rows.filter((row) => Number(row.token_id) === 0 && OWN_CHANNEL_TEST_TOKEN_NAMES.includes(row.token_name));
  assert.ok(probes.length && probes.every((row) => String(row.user_id) === process.env.BALANCE_TEST_PROBE_USER_ID));
  for (const attempt of attempts.filter((a) => a.success)) assert.ok(probes.some((row) =>
    row.model_name === attempt.model && row.created_at * 1000 >= attempt.startedAtMs - 1000 && row.created_at * 1000 <= attempt.finishedAtMs));
  assert.equal(rows.length, probes.length + customers.length);
  const { adminSet } = await readOwnAdminDirectory(rt, own, { fresh: true });
  const buckets = accumulateBuckets(rows, { adminSet, resoldKeys: own.resoldAdminKeys });
  const sum = (rows, key) => rows.reduce((n, r) => n + Number(r[key]), 0);
  const entry = { quotaUnits: sum(rows, "quota"), excludedUnits: sum([...buckets.values()], "adminQuota") + sum([...buckets.values()], "testQuota") };
  const net = sum(customers, "quota");
  assert.ok(net > 0 && entry.quotaUnits - entry.excludedUnits === net);
  const opts = { ...window, channelIds: [channelId] };
  const fromBuckets = new Map([[channelId, entry]]);
  const byChannel = new Map([[channelId, entry.excludedUnits]]);
  const statCount = () => events.filter((e) => e.path === "/api/log/stat").length;
  const previous = statCount();
  const bucketRevenue = await queryOwnChannelRevenue(own, { ...opts, fromBuckets });
  assert.equal(statCount(), previous);
  const statRevenue = await queryOwnChannelRevenue(own, { ...opts, exclusion: { byChannel } });
  assert.equal(statCount(), previous + 1);
  for (const bill of [bucketRevenue, statRevenue]) {
    assert.equal(bill.state, "complete");
    assert.equal(bill.channels[0].quotaUnits, net);
    assert.deepEqual(bill.window, window);
  }
  const { rows: upstream, total } = await queryNewApiKeyLogPage(supplier, window);
  assert.equal(total, upstream.length);
  const costs = upstream.filter((r) => Number(r.token_id) === rule.tokenId && Number(r.type) === 2);
  assert.ok(costs.length > 0 && costs.every((row) => row.quota >= 0 && row.created_at * 1000 >= startMs && row.created_at * 1000 < endMs));
  for (const attempt of attempts.filter((a) => a.success)) {
    assert.ok(costs.some((c) => c.quota > 0 && c.model_name === (routes.upstreamModels?.[attempt.model] ?? attempt.model)
      && c.created_at * 1000 >= attempt.startedAtMs - 1000 && c.created_at * 1000 <= attempt.finishedAtMs));
  }
  const [segments] = await rt.pool.query(`SELECT s.rule_id, s.effective_from_ms, s.effective_to_ms FROM reconciliation_segment_keys k
    JOIN reconciliation_rule_segments s ON k.segment_id = s.id WHERE k.upstream_station_id = ? AND k.token_id = ?
    AND s.effective_from_ms < ? AND (s.effective_to_ms IS NULL OR s.effective_to_ms > ?)`, [supplier.id, rule.tokenId, endMs, startMs]);
  for (const row of costs) {
    const at = row.created_at * 1000;
    const hits = segments.filter((s) => s.effective_from_ms <= at && (s.effective_to_ms == null || at < s.effective_to_ms));
    assert.ok(hits.length === 1 && hits[0].rule_id === rule.id);
  }
  const accountId = supplier.verifiedIdentity.accountId;
  const metadata = { ...await queryNewApiStatus(supplier), accountId, userId: accountId };
  const verified = await createUpstreamKeyLogReader({ pool: rt.pool }).read(supplier, {
    ...window, metadata, token: { id: rule.tokenId }, freshAfterMs: endMs,
  });
  assert.ok(verified.complete && verified.quotaUnits > 0 && verified.quotaUnits === sum(costs, "quota"));
  for (const [kind, entries] of [["客户", customers], ["探测", probes], ["上游", costs]]) {
    for (const row of entries) {
      assert.ok(row.request_id && row.token_name && !/\*\*|…|\[REDACTED\]/i.test(row.request_id));
      t.diagnostic(`${kind} ${row.request_id}，身份 #${row.user_id ?? accountId}，日志 ${redactDiagnostic(row.token_name, [own, supplier])}，token_id=${row.token_id}，扣费 ${row.quota}`);
    }
  }
  t.diagnostic(`净收费 ${net}，排除探测 ${entry.excludedUnits}，单一有效归属段实扣 ${verified.quotaUnits}`);
}

test("F6/F9 从真实启用渠道触发耗尽停用、营业中断、专测和逐次人工确认恢复", async (t) => {
  required(["BALANCE_TEST_MYSQL_DSN", "BALANCE_TEST_SNAPSHOT", "BALANCE_TEST_APPROVAL", "BALANCE_TEST_SUPPLIER",
    "BALANCE_TEST_AGENT_URL", "BALANCE_TEST_AGENT_SECRET", "BALANCE_ADMIN_BASE_URL", "BALANCE_ADMIN_USER_ID",
    "BALANCE_ADMIN_TOKEN", "BALANCE_TEST_CUSTOMER_TOKEN", "BALANCE_TEST_PROBE_TOKEN", "BALANCE_TEST_PROBE_USER_ID",
    "BALANCE_TEST_ROUTES", "BALANCE_WRITE_DISABLED", "BALANCE_TEST_RELAY_PASSWORD", "BALANCE_TEST_SECRET_KEY"]);
  const routes = await readInput("BALANCE_TEST_ROUTES");
  if (process.env.BALANCE_TEST_ACCOUNTING) assert.ok(frozen?.imported, "冻结账务未通过，暂停实发");
  const { stationId, channelId, restopId, timeoutId, model, group, baseUrl } = routes;
  const { raw, approval, sourceId, entries } = await grantInputs();
  const ids = [channelId, restopId, timeoutId].filter((id) => id != null);
  const grant = entries.get(channelId);
  assert.ok(routes.isolated === true && routes.paidRequestsApproved === true && routes.confirmationFile
    && routes.approvalRef === approval.reference
    && grant?.models.includes(model) && approval.stationId === stationId && grant.combinations.some((p) => p.model === model && p.group === group)
    && routes.customerRequest?.model === model && routes.customerRequest.stream !== true
    && routes.wsMessage?.type === "response.create" && (routes.wsMessage.response?.model ?? routes.wsMessage.model) === model
    && Number.isSafeInteger(routes.customerTokenId) && routes.customerTokenId > 0 && routes.customerUserId);
  assert.ok(ids.every((id, index) => (index === 0 || id > ids[index - 1]) && entries.get(id)?.pool === grant.pool
    && entries.get(id).models && entries.get(id).combinations.length));
  assert.ok(new URL(baseUrl).origin === baseUrl && baseUrl.startsWith("https://") && baseUrl === process.env.BALANCE_ADMIN_BASE_URL
    && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" && balanceWriteEpoch());
  let disarm;
  t.after(() => disarm?.());
  const pool = isolatedDatabase(t);
  const { rt, request } = await consoleClient(t, pool, routes);
  const own = rt.store.get(stationId), supplier = rt.store.get(grant.upstreamStationId);
  const approvedSupplier = await readInput("BALANCE_TEST_SUPPLIER");
  assert.ok(own?.isOwn && own.baseUrl === baseUrl && own.keyAgentUrl === process.env.BALANCE_TEST_AGENT_URL
    && own.keyAgentSecret === process.env.BALANCE_TEST_AGENT_SECRET && rt.store.channelHealthProbeToken === process.env.BALANCE_TEST_PROBE_TOKEN
    && String(rt.store.settings.channelHealthProbeUserId) === process.env.BALANCE_TEST_PROBE_USER_ID);
  assert.ok(supplier?.type === "newapi" && balancePool(supplier) === grant.pool && supplier.baseUrl === approvedSupplier.baseUrl
    && supplier.accessToken === approvedSupplier.accessToken && supplier.baseUrl.startsWith("https://")
    && balancePool(approvedSupplier) === grant.pool);
  assert.ok(!rt.store.settings.channelHealthEnabled && !rt.store.channels.some((c) => c.enabled !== false)
    && rt.store.list({ includeUnmonitored: true }).every((s) => s.id === stationId || s.type === "fixed" || balancePool(s) === grant.pool),
  "只允许隔离自营站和本轮获准的供应商账号，须关闭常规探测与对外通知");
  const admin = { baseUrl, userId: process.env.BALANCE_ADMIN_USER_ID, accessToken: process.env.BALANCE_ADMIN_TOKEN };
  const tokens = [admin.accessToken, own.accessToken, rt.store.channelHealthProbeToken, process.env.BALANCE_TEST_CUSTOMER_TOKEN];
  assert.equal(new Set(tokens.map((token) => token.trim().replace(/^Bearer\s+/i, ""))).size, 4);
  const status = await fetch(baseUrl + "/api/status", { redirect: "error" });
  assert.equal((await status.json()).data.version, "v1.0.0-rc.51");
  await verifyBalanceAdmin(admin);
  const probe = { ...own, accessToken: rt.store.channelHealthProbeToken, userId: process.env.BALANCE_TEST_PROBE_USER_ID };
  const probeAccount = await queryAccountIdentity(probe, { redirect: "manual" });
  const ownAccount = await queryAccountIdentity(own, { redirect: "manual" });
  assert.equal(new Set([ownAccount.accountId, probeAccount.accountId, admin.userId, String(routes.customerUserId)]).size, 4);
  const denied = await fetch(baseUrl + "/api/channel/", { redirect: "error",
    headers: { Authorization: "Bearer " + process.env.BALANCE_TEST_CUSTOMER_TOKEN, "New-Api-User": String(routes.customerUserId) } });
  assert.ok([401, 403].includes(denied.status));
  t.diagnostic(`隔离 ${new URL(baseUrl).hostname.replace(/^([^.]+).*(\.[^.]+)$/, "$1***$2")}，管理 #${admin.userId}，普通 #${ownAccount.accountId}，探测 #${probeAccount.accountId}，客户拒绝 HTTP ${denied.status} ${denied.headers.get("x-oneapi-request-id")}`);
  const { store, actions } = rt.channelHealth;
  await rt.channelOnboarding.sync();
  const context = () => rt.channelHealth.context(stationId);
  assert.ok(context()?.sourceId.equals(sourceId) && !context().catalogue.stale);
  if (!frozen?.imported) await store.importGrants(raw, approval);
  const state = async (id) => (await store.states(sourceId, id)).get(id);
  const detail = async (id) => (await request("detail", id)).summary;
  const config = async (id, enabled, version, status = 200) => request("config", id, {
    expectedVersion: version, balanceEnabled: enabled, allowLastRoute: enabled,
  }, status);
  const preview = (id) => request("preview", id, { action: "restore", channelIds: [id] });
  const record = async (id) => (await request("list", null, { actionId: id })).action;
  const read = (id) => readOwnChannelById(admin, id);
  const events = traceTransport(t, baseUrl, timeoutId);
  const posts = (id) => events.filter((e) => e.method === "POST" && e.path === `/api/channel/${id}/status`);
  const probes = () => events.filter((e) => e.path === `/api/channel/test/${channelId}`);
  const refresh = async () => {
    const result = await refreshStation(rt, supplier);
    assert.ok(result.ok && !("evidence" in result || "sign" in result));
    const [[row]] = await pool.query("SELECT doc FROM stations WHERE id = ?", [supplier.id]);
    assert.ok(!("evidence" in row.doc.balance || "basis" in row.doc.balance || "sign" in row.doc.balance));
  };
  const cutoff = approval.windowEndMs;
  const ensureWindow = () => assert.ok(balanceWriteEpoch() && approval.windowStartMs <= Date.now() && Date.now() < cutoff);
  ensureWindow();
  assert.ok((await readBalanceEvidence(supplier))?.sign > 0);
  const active = await read(channelId);
  assert.ok(active?.status === 1 && active.singleKey && active.responsesWebSocket && active.groups.includes(group) && active.models.includes(model));
  assert.equal((await store.activeGrants(sourceId, grant.pool)).length, 0);
  const enabled = new Set();
  disarm = async () => {
    await rt.history.flush({ throwOnError: true });
    for (const id of enabled) {
      const saved = await state(id);
      if (saved.grant.enabled) await config(id, false, saved.balanceVersion);
    }
  };
  for (const id of ids) {
    const summary = await detail(id);
    assert.equal(summary.monitored, (await state(id)).monitored);
    assert.match(summary.balanceVersion, /^\d+$/);
    assert.ok(!summary.balanceEnabled && !summary.allowLastRoute);
    const granted = await config(id, true, summary.balanceVersion);
    enabled.add(id);
    assert.ok(granted.balanceEnabled && granted.allowLastRoute && granted.balanceVersion === String(BigInt(summary.balanceVersion) + 1n));
    assert.equal((await config(id, false, summary.balanceVersion, 409)).code, "BALANCE_VERSION_CONFLICT");
    assert.equal((await detail(id)).balanceVersion, granted.balanceVersion);
  }
  await assert.rejects(store.assertDrained(stationId), { code: "CHANNEL_ACTION_BUSY" });
  ensureWindow();
  const startMs = Math.floor(Date.now() / 1000) * 1000;
  const first = await customerRequest(t, routes, 200);
  const socket = await activeSocket(t, routes);
  console.log("已验证客户路由和活跃 WebSocket，等待签核账号的真实耗尽读数");
  await until("真实账号耗尽", async () => (await readBalanceEvidence(supplier))?.sign <= 0, Math.min(300000, cutoff - Date.now()), 4000);
  ensureWindow();
  assert.ok(!socket.closedAt);
  await refresh();
  const drain = await until("停用动作落库", async () => {
    const row = (await store.listActions(sourceId, { limit: 1 }))[0];
    return row?.createdAtMs >= startMs && row.action === "drain" && row.status !== "pending" && row;
  });
  const stopped = drain.items.find((i) => i.channelId === channelId);
  const [send] = posts(channelId);
  assert.ok(stopped?.state === "confirmed" && stopped.ack === "changed" && stopped.fromStatus === 1 && stopped.observedStatus === 2);
  assert.ok(send?.status === 200 && send.requestId && posts(channelId).length === 1);
  assert.ok(stopped.plannedGaps.some((g) => g.model === model && g.group === group && g.level !== "verified"));
  assert.equal((await read(channelId)).status, 2);
  await until("被停渠道 WebSocket 断流", () => socket.closedAt, 10000);
  assert.ok(socket.closedAt >= send.start && socket.closedAt <= stopped.confirmedAtMs + 10000 && !socket.invalid);
  t.diagnostic(`渠道 #${channelId} 1→2 changed=true HTTP 200 ${send.requestId}，WebSocket 101 响应 ${socket.completed} 断开 ${socket.closedAt} 代码 ${socket.closeCode}`);
  const rejectedId = await customerRequest(t, routes, 503);
  const blocked = await preview(channelId);
  assert.ok(blocked.blockedCode && blocked.previewHash === null);
  await request("submit", channelId, {}, 409);
  assert.equal(probes().length, 0);
  const publicDrain = await record(drain.id);
  for (const item of publicDrain.items) {
    for (const pair of [...item.plannedGaps, ...item.actualGaps]) {
      assert.deepEqual(Object.keys(pair).sort(), ["group", "level", "model"]);
      assert.ok(["verified", "none", "unknown"].includes(pair.level));
    }
    assert.ok(!item.resolution && !("evidence" in item || "bindingHash" in item));
  }
  if (timeoutId) {
    const unresolved = drain.items.find((i) => i.channelId === timeoutId);
    const [timeout] = posts(timeoutId);
    assert.ok(drain.status === "partial" && unresolved.state === "unconfirmed" && unresolved.ack === "unknown");
    assert.ok(timeout.errorAfterMs >= 8900 && posts(timeoutId).length === 1 && !timeout.status);
    assert.equal((await state(timeoutId)).actionId, drain.id);
    const saved = await state(timeoutId);
    await config(timeoutId, false, saved.balanceVersion);
    assert.equal((await state(timeoutId)).actionId, drain.id);
    await assert.rejects(store.assertDrained(stationId), { code: "CHANNEL_ACTION_BUSY" });
    await actions.reconcilePending(context());
    assert.equal((await record(drain.id)).items.find((i) => i.channelId === timeoutId).state, "unconfirmed");
    const decision = await operatorDecision(routes, drain.id, "resolve", cutoff, drain.updatedAtMs);
    const observed = await read(timeoutId);
    assert.ok(decision.channelId === timeoutId && decision.noInFlight === true && observed.status === decision.observedStatus);
    const { disposition, observedStatus } = decision;
    const resolution = { action: "resolve", actionId: drain.id, channelId: timeoutId, confirmed: true, disposition, observedStatus };
    await request("execute", null, { ...resolution, sessionActor: randomUUID() }, 400);
    const { action } = await request("execute", null, resolution);
    const item = action.items.find((i) => i.channelId === timeoutId);
    assert.equal(item.state, "resolved");
    assert.deepEqual(Object.keys(item.resolution).sort(), ["disposition", "observedStatus", "resolvedAtMs", "sessionActor"]);
    assert.ok(item.resolution.sessionActor === rt.store.auth.username
      && item.resolution.observedStatus === observedStatus && item.resolution.disposition && item.resolution.resolvedAtMs >= timeout.start);
    assert.deepEqual((await record(drain.id)).items.find((i) => i.channelId === timeoutId).resolution, item.resolution);
    const after = await state(timeoutId);
    assert.ok(!after.actionId && !after.grant.enabled && after.grant.invalidated && BigInt(after.balanceVersion) > BigInt(saved.balanceVersion));
    assert.equal((await preview(timeoutId)).previewHash, null);
    assert.equal(posts(timeoutId).length, 1);
  }
  if (restopId) {
    const initial = drain.items.find((i) => i.channelId === restopId);
    assert.equal(initial.state, "confirmed");
    console.log(`等待管理员通过隔离原生管理台核验意图后启用并再次停用 #${restopId}`);
    await until("原生重停痕迹", async () => {
      const channel = await read(restopId);
      return channel.status === 2 && !sameChannelStop(channel, initial);
    }, Math.min(300000, cutoff - Date.now()), 3000);
    assert.equal((await preview(restopId)).previewHash, null);
    const after = await state(restopId);
    assert.ok(!after.actionId && after.grant.invalidated && !after.grant.enabled && posts(restopId).length === 1);
    await request("submit", restopId, { restoreActionId: drain.id }, 409);
  }
  await t.test("部分成功、超时人工结案和同态重停须提供两条独立的签核辅助渠道", () => {
    assert.ok(restopId && timeoutId, "缺少 BALANCE_TEST_ROUTES 中的 restopId 或 timeoutId");
  });
  console.log("等待真实正余额和自营站探测限流恢复");
  await until("真实账号恢复", async () => !ownProbeRestriction(baseUrl)
    && (await readBalanceEvidence(supplier))?.sign > 0, Math.min(600000, cutoff - Date.now()), 5000);
  ensureWindow();
  await refresh();
  const tested = await until("停用态专测", async () => {
    const latest = (await store.getAction(sourceId, drain.id)).items.find((i) => i.channelId === channelId);
    return latest.autoScheduled && latest.requiredModels.every((m) => latest.retests.findLast((a) => a.model === m)?.success) && latest;
  }, 180000);
  assert.equal((await read(channelId)).status, 2);
  const attempts = tested.retests.filter((a) => a.attemptNo > 0);
  assert.equal(probes().length, attempts.length);
  for (const name of tested.requiredModels) {
    const selected = attempts.filter((a) => a.model === name);
    assert.ok(selected.length >= 1 && selected.length <= 2 && new Set(selected.map((a) => a.slotMs)).size === 1);
    for (const attempt of selected) {
      assert.ok(attempt.startedAtMs > stopped.confirmedAtMs && attempt.finishedAtMs >= attempt.startedAtMs
        && attempt.sourceId === sourceId.toString("hex") && attempt.channelId === channelId && attempt.version === stopped.version);
      const actual = await store.jobAttempts(sourceId, channelId, attempt.triggerKind, attempt.slotMs);
      assert.ok(actual.some((r) => r.model === name && r.attemptNo === attempt.attemptNo && r.observedAtMs === attempt.finishedAtMs));
    }
  }
  const publicTests = (await record(drain.id)).items.find((i) => i.channelId === channelId).retests;
  assert.equal(publicTests.length, attempts.length);
  for (const r of publicTests) {
    assert.deepEqual(Object.keys(r).sort(), ["errorCode", "finishedAtMs", "model", "startedAtMs", "success"]);
    assert.equal(typeof r.success, "boolean");
  }
  const restore = await actions.restoreProbe(context(), channelId, drain.id);
  await assert.rejects(actions.reserveProbes(context(), restore, stopped.requiredModels, Date.now(), true), { code: "CHANNEL_ACTION_BUSY" });
  await assert.rejects(actions.reserveProbes(context(), restore, [attempts[0].model], attempts[0].slotMs + 29999, false),
    { code: "PROBE_COOLDOWN", status: 429 });
  const switchPath = process.env.BALANCE_WRITE_DISABLED;
  try {
    delete process.env.BALANCE_WRITE_DISABLED;
    store.lease.destroy();
    rt.channelHealth = createChannelHealth(rt);
    await rt.channelHealth.actions.reconcilePending(context());
    assert.ok(!(await preview(channelId)).previewHash);
    const disabled = await rt.channelHealth.actions.restoreProbe(context(), channelId, drain.id);
    await assert.rejects(rt.channelHealth.actions.reserveProbes(context(), disabled, tested.requiredModels, Date.now(), false),
      { code: "BALANCE_WRITE_DISABLED", status: 503 });
    assert.equal(probes().length, attempts.length);
  } finally {
    process.env.BALANCE_WRITE_DISABLED = switchPath;
  }
  await refresh();
  if (routes.verifyProbeExhaustion) {
    const started = Date.now();
    const exhausted = await preview(channelId);
    assert.ok(exhausted.previewHash);
    console.log("专测后额度耗尽分支，等待管理员核实停用意图和窗口");
    const verified = await operatorDecision(routes, drain.id, "restore", Math.min(cutoff, exhausted.expiresAtMs), started);
    assert.ok(verified.channelId === channelId && verified.intentVerified === true && verified.windowVerified === true);
    assert.ok((await readBalanceEvidence(supplier))?.sign <= 0);
    const refused = await request("execute", null, { previewHash: exhausted.previewHash, confirmed: true,
      intentVerified: verified.intentVerified, windowVerified: verified.windowVerified }, 409);
    assert.equal(refused.code, "BALANCE_UNVERIFIED");
    assert.equal(posts(channelId).length, 1);
    assert.equal((await read(channelId)).status, 2);
    console.log("已核对专测后余额耗尽阻断，等待重新取得正余额");
    await until("专测后恢复正余额", async () => (await readBalanceEvidence(supplier))?.sign > 0, Math.min(180000, cutoff - Date.now()), 4000);
  }
  await t.test("须实际验证专测后耗尽", () => assert.equal(routes.verifyProbeExhaustion, true));
  const previewStarted = Date.now();
  const proposal = await preview(channelId);
  assert.ok(proposal.items[0].sourceActionId === drain.id && !proposal.blockedCode && proposal.previewHash);
  assert.ok(proposal.expiresAtMs <= Date.now() + 120000
    && tested.requiredModels.every((m) => proposal.expiresAtMs <= attempts.findLast((a) => a.model === m).finishedAtMs + 600000));
  const legacy = { previewHash: proposal.previewHash, confirmed: true };
  await request("execute", null, legacy, 400);
  await request("execute", null, { ...legacy, intentVerified: true, windowVerified: false }, 400);
  await request("execute", null, { ...legacy, sessionActor: randomUUID(), intentVerified: true, windowVerified: true }, 400);
  assert.equal(posts(channelId).length, 1);
  const confirmation = await operatorDecision(routes, drain.id, "restore", Math.min(cutoff, proposal.expiresAtMs), previewStarted);
  assert.ok(confirmation.channelId === channelId && confirmation.intentVerified === true && confirmation.windowVerified === true);
  ensureWindow();
  const body = { ...legacy, intentVerified: confirmation.intentVerified, windowVerified: confirmation.windowVerified };
  const { action } = await request("execute", null, body);
  assert.equal(action.actor, rt.store.auth.username);
  assert.equal(action.sourceActionId, drain.id);
  const [restored] = action.items;
  assert.ok(restored.state === "confirmed" && restored.ack === "changed" && restored.fromStatus === 2 && restored.observedStatus === 1);
  assert.equal((await read(channelId)).status, 1);
  const replay = await request("execute", null, body);
  assert.deepEqual(replay.action, action);
  assert.equal(replay.catalogueRefreshed, false);
  assert.ok(posts(channelId).length === 2 && posts(channelId)[1].requestId && posts(channelId)[1].status === 200);
  assert.equal(probes().length, attempts.length);
  const saved = await state(channelId);
  assert.equal(saved.actionId, null);
  await request("submit", channelId, { restoreActionId: drain.id }, 409);
  assert.equal((await preview(channelId)).previewHash, null);
  await config(channelId, false, saved.balanceVersion);
  await store.assertDrained(stationId);
  const rollback = new Error("回滚清站检查");
  await assert.rejects(store.transaction(async (conn) => {
    await store.purgeActions(stationId, conn);
    const [rows] = await conn.query("SELECT id FROM channel_health_actions WHERE id IN (?)", [[drain.id, action.id]]);
    assert.equal(rows.length, 2);
    throw rollback;
  }), (error) => error === rollback);
  t.diagnostic(`渠道 #${channelId} 2→1 changed=true HTTP 200 ${posts(channelId)[1].requestId}，操作回放无重复 POST，专测 ${probes().map((e) => e.requestId).join(",")}`);
  ensureWindow();
  const last = await customerRequest(t, routes, 200);
  await verifyBilling(t, rt, routes, startMs, [first, last], socket, rejectedId, attempts, events);
  const originalModels = saved.testModels;
  const different = originalModels ? null : [model];
  try {
    await request("config", channelId, { testModels: different });
  } finally {
    await request("config", channelId, { testModels: originalModels });
  }
  const reverted = await state(channelId);
  assert.ok(reverted.grant.invalidated && !reverted.grant.enabled && BigInt(reverted.balanceVersion) > BigInt(saved.balanceVersion));
  assert.equal((await config(channelId, true, reverted.balanceVersion, 403)).code, "BALANCE_APPROVAL_REQUIRED");
  if (frozen?.imported) await compareAccounting(t, pool, "停用、专测和人工恢复后");
});
