import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mysql from "mysql2/promise";
import { Store, stationBusinessVersion } from "../db/store.js";
import { ensureSchema } from "../db/pool.js";
import { accumulateBuckets, OWN_CHANNEL_TEST_TOKEN_NAMES } from "../lib/own-log-bucket.js";
import { balanceEvidence, parseBalanceResponse, queryAccountIdentity, queryOwnLogWindow, readBalanceEvidence, readOwnChannelById, verifyBalanceAdmin } from "../lib/providers.js";
import { ChannelHealthStore, channelHealthSourceId, signedGrants } from "./channel-health-store.js";
import { actionRecord, allowsCoverage, beginBalanceObservation, currentBalanceObservation, balanceProbes, balanceTestModels, balanceWriteEpoch, drainPlan } from "./channel-health-actions.js";
import { balancePool, validBalanceSnapshot } from "./key-agent-identify.js";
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
  assert.equal(level(), "verified");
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
  const input = { actionId: randomUUID(), channelId: 1, dutyOperator: " 值班人 ", disposition: " 核对 ", observedStatus: 2, confirmed: true, action: "resolve" };
  for (const status of [1, 2, 3]) assert.equal(resolutionInput({ ...input, observedStatus: status }).disposition, "核对");
  assert.equal(resolutionInput({ ...input, disposition: "核".repeat(500) }).disposition.length, 500);
  for (const bad of [{ disposition: "" }, { disposition: " " }, { disposition: 1 }, { disposition: "核".repeat(501) },
    { dutyOperator: " " }, { observedStatus: 4 }, { observedStatus: "1" }, { observedStatus: 1.2 }, { confirmed: false },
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
  const rt = { pool, store: await new Store(pool).load() };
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
    for (const bad of [{ disposition: " " }, { disposition: "字".repeat(501) }, { observedStatus: 0 }, { previewHash: "invalid" }]) {
      const response = await handleChannelHealthActions(request("POST", { ownStationId, action: "resolve", confirmed: true,
        actionId: randomUUID(), channelId: 1, observedStatus: 2, disposition: "核实", dutyOperator: "值班人", ...bad }), rt, "execute", actor);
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

test("真实供应商与 HTTPS Agent 现读", async () => {
  required(["BALANCE_TEST_SUPPLIER", "BALANCE_TEST_AGENT_URL", "BALANCE_TEST_AGENT_SECRET"]);
  const station = JSON.parse(await readFile(process.env.BALANCE_TEST_SUPPLIER, "utf8"));
  assert.ok(station.baseUrl.startsWith("https://") && balancePool(station));
  const identity = await queryAccountIdentity(station, { redirect: "manual" });
  assert.ok(identity.accountId === String(station.verifiedIdentity.accountId));
  assert.ok(await readBalanceEvidence(station));
  const start = Date.now();
  const result = await fetchKeyAgentSnapshot({ url: process.env.BALANCE_TEST_AGENT_URL,
    token: deriveAgentKeys(process.env.BALANCE_TEST_AGENT_SECRET).token, fresh: true,
    fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error", cache: "no-store" }) });
  assert.ok(validBalanceSnapshot(result, start, Date.now(), Date.now()));
});

test("冻结账务基线按主键逐行核对", async (t) => {
  required(["BALANCE_TEST_ACCOUNTING"]);
  const data = JSON.parse(await readFile(process.env.BALANCE_TEST_ACCOUNTING, "utf8"));
  for (const key of ["logs", "rules", "rates", "window"]) assert.ok(data[key]);
  const pool = isolatedDatabase(t);
  const ruleIds = data.rules.map((rule) => rule.id);
  assert.ok(ruleIds.length && ruleIds.every((id) => typeof id === "string" && id.length));
  const tables = {
    segments: ["reconciliation_rule_segments", ["id"]], snapshots: ["reconciliation_snapshots", ["id"]],
    ledger: ["reconciliation_ledger", ["rule_id", "bill_date", "revision"]],
    keys: ["reconciliation_ledger_keys", ["rule_id", "bill_date", "revision", "token_id"]],
  };
  for (const [name, [table, columns]] of Object.entries(tables)) {
    const [rows] = await pool.query({ sql: `SELECT * FROM ${table} WHERE rule_id IN (?) LIMIT 100000`,
      dateStrings: true, supportBigNumbers: true, bigNumberStrings: true }, [ruleIds]);
    assert.ok(rows.length > 0 && rows.length < 100000 && rows.length === Object.keys(data.governed[name]).length);
    for (const row of rows) {
      const pk = JSON.stringify(columns.map((column) => row[column]));
      assert.ok(isDeepStrictEqual(row, data.governed[name][pk]), `${name} 与隔离库不符`);
    }
  }
  for (const key of ["profit", "segments", "snapshots", "ledger", "keys"]) {
    const rows = data.before[key];
    assert.ok(Object.keys(rows).length && !/\*\*\*|\[REDACTED\]|…|\.\.\./i.test(JSON.stringify(rows)));
    for (const after of [data.migrated, data.governed]) {
      assert.equal(Object.keys(after[key]).length, Object.keys(rows).length);
      for (const pk of Object.keys(rows)) assert.ok(isDeepStrictEqual(after[key][pk], rows[pk]), `${key} 主键内容变化`);
    }
  }
});

test("隔离同镜像、独立授权、原生状态回读、复测日志与客户路由", async (t) => {
  required(["BALANCE_ADMIN_BASE_URL", "BALANCE_ADMIN_USER_ID", "BALANCE_ADMIN_TOKEN", "BALANCE_TEST_CUSTOMER_TOKEN",
    "BALANCE_TEST_PROBE_TOKEN", "BALANCE_TEST_PROBE_USER_ID", "BALANCE_TEST_ROUTES", "BALANCE_WRITE_DISABLED"]);
  const baseUrl = process.env.BALANCE_ADMIN_BASE_URL;
  assert.ok(baseUrl.startsWith("https://") && balanceWriteEpoch());
  const routes = JSON.parse(await readFile(process.env.BALANCE_TEST_ROUTES, "utf8"));
  assert.ok(routes.isolated === true && routes.baseUrl === baseUrl && routes.channelId && routes.model && routes.group);
  const status = await fetch(baseUrl + "/api/status", { redirect: "error" });
  assert.equal((await status.json()).data.version, "v1.0.0-rc.51");
  assert.equal(new Set([process.env.BALANCE_ADMIN_TOKEN, process.env.BALANCE_TEST_CUSTOMER_TOKEN, process.env.BALANCE_TEST_PROBE_TOKEN]).size, 3);
  const admin = { baseUrl, userId: process.env.BALANCE_ADMIN_USER_ID, accessToken: process.env.BALANCE_ADMIN_TOKEN };
  await verifyBalanceAdmin(admin);
  const pool = isolatedDatabase(t), store = new ChannelHealthStore(pool);
  const sourceId = channelHealthSourceId(routes.stationId, routes.namespace);
  const drain = await store.getAction(sourceId, routes.drainActionId);
  const restore = await store.getAction(sourceId, routes.restoreActionId);
  assert.ok(drain?.action === "drain" && restore?.action === "restore" && restore.sourceActionId === drain.id);
  const target = (row) => row.items.find((item) => item.channelId === routes.channelId && item.source === "balance");
  const stopped = target(drain), restored = target(restore);
  for (const [item, from, to] of [[stopped, 1, 2], [restored, 2, 1]]) {
    assert.equal(item.fromStatus, from);
    assert.equal(item.observedStatus, to);
    assert.equal(item.ack, "changed");
    assert.equal(item.state, "confirmed");
  }
  assert.ok(restored.intentVerified && restored.windowVerified && restored.dutyOperator);
  const retest = stopped.retests.findLast((r) => r.model === routes.model);
  assert.ok(retest.success && retest.startedAtMs > stopped.confirmedAtMs && retest.finishedAtMs < restored.confirmedAtMs);
  assert.equal((await readOwnChannelById(admin, routes.channelId)).status, 1);
  const { items, total } = await queryOwnLogWindow(admin, { startMs: stopped.confirmedAtMs, endMs: restored.confirmedAtMs });
  assert.equal(total, items.length);
  const logs = items.filter((row) => row.type === 2 && Number(row.channel ?? row.channel_id) === routes.channelId
    && row.model_name === routes.model && Number(row.token_id) === 0 && OWN_CHANNEL_TEST_TOKEN_NAMES.includes(row.token_name));
  assert.ok(logs.length && logs.every((row) => String(row.user_id) === process.env.BALANCE_TEST_PROBE_USER_ID));
  for (const bucket of accumulateBuckets(logs).values()) assert.equal(bucket.quota - bucket.adminQuota - bucket.testQuota, 0);
  assert.ok(routes.customerStatus === 503 && routes.customerRequestId && routes.websocketClosedAtMs >= stopped.confirmedAtMs
    && routes.websocketClosedAtMs < restored.confirmedAtMs);
  for (const log of logs) t.diagnostic(`渠道 #${routes.channelId}，${log.token_name}，token_id=0，扣费 ${Number(log.quota)}`);
});
