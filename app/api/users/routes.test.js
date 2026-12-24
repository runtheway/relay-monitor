// 用户运营的三个接口（/api/users、/api/users/[id]、/api/users/big）：没设置自营站点、后台还没读到过数、用户不存在时返回什么。
// 算数本身在 server/user-ops.test.js 里测；这里只测接口把结果翻成状态码和码。只替换鉴权适配层，路由是真的。
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createUserOps } from "../../../server/user-ops.js";
import { MemoryUserOpsStore } from "../../../server/test-support/user-ops-memory-store.js";

const hook = registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
    source: "export const withAuth = handler => handler; export const json = (value, status = 200) => Response.json(value, {status});" };
  return nextLoad(url, context);
} });
let list, sync, balance, one, big, setBig, churn;
try {
  ({ GET: list, POST: sync } = await import("./route.js"));
  balance = (await import("./[id]/balance/route.js")).POST;
  one = (await import("./[id]/route.js")).GET;
  ({ GET: big, PUT: setBig } = await import("./big/route.js"));
  churn = (await import("./churn/route.js")).GET;
} finally { hook.deregister(); }

const own = { id: "own1", name: "我的站点", isOwn: true, type: "newapi", baseUrl: "https://own.test", accessToken: "tok" };
const request = (path) => new Request(`https://local.test${path}`);
const bigRequest = (body) => new Request("https://local.test/api/users/big", { method: "PUT", body: JSON.stringify(body) });
const emptyBig = { ready: false, stationId: own.id, mode: "auto", revision: 0, userIds: [], big: [], inactiveSaved: [] };
// 有自营站点、有存储、后台一轮都没跑过
const fresh = () => {
  const rt = { store: { list: () => [own], settings: {}, rules: {}, channels: [] }, pool: {} };
  rt._userOpsStore = new MemoryUserOpsStore();
  rt.userOps = createUserOps(rt, { store: rt._userOpsStore });
  return rt;
};
const none = () => ({ store: { list: () => [], settings: {}, rules: {}, channels: [] }, pool: {} , _userOpsStore: new MemoryUserOpsStore() });

test("没设置自营站点：四个接口都是 400 OWN_STATION_UNSET（页面走设置引导）", async () => {
  const rt = none();
  rt.userOps = createUserOps(rt, { store: rt._userOpsStore });
  for (const response of [await list(request("/api/users"), rt), await one(request("/api/users/1"), rt, { id: "1" }), await big(request("/api/users/big"), rt), await setBig(bigRequest({}), rt), await churn(request("/api/users/churn"), rt)]) {
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "OWN_STATION_UNSET");
  }
});

test("后台还没读到过数：整页和名单未就绪，抽屉收到可重试的 503", async () => {
  const rt = fresh();
  const page = await (await list(request("/api/users"), rt)).json();
  assert.equal(page.starting, true);
  assert.deepEqual([page.backfill.done, page.backfill.days, page.backfill.total, page.list.rows.length, page.list.total], [false, 0, 90, 0, 0]);
  assert.equal(page.users, undefined, "整页不再带全部用户，只有筛出来的一页");
  assert.equal(typeof page.tz, "string");
  assert.equal(page.summary, null);
  assert.deepEqual(await (await big(request("/api/users/big"), rt)).json(), emptyBig);
  assert.equal((await (await churn(request("/api/users/churn"), rt)).json()).starting, true, "流失页也是 starting");
  const missing = await one(request("/api/users/7"), rt, { id: "7" });
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).code, "USER_DATA_UNAVAILABLE");
  await rt._userOpsStore.saveDirectory(own.id, [{ id: 8, username: "known", role: 1, status: 1 }], Date.now());
  const unknown = await one(request("/api/users/7"), rt, { id: "7" });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, "USER_NOT_FOUND");
});

test("打开概览或流失不采集，手动同步批量读取普通用户余额和今天消费", async (t) => {
  const rt = fresh();
  const fetch = t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input);
    if (pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    if (pathname === "/api/user/self") return Response.json({ success: true, data: { id: 1 } });
    if (pathname === "/api/data/users") return Response.json({ success: true, data: [] });
    return Response.json({
      success: true, data: { items: [{ id: 7, username: "alice", role: 1, status: 1, quota: 625000 }], total: 1 },
    });
  });
  await list(request("/api/users"), rt);
  await churn(request("/api/users/churn"), rt);
  assert.equal(fetch.mock.callCount(), 0);
  const response = await sync(request("/api/users"), rt);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.basicOnly, true);
  assert.deepEqual(page.list.rows.map(({ username, balanceUsd }) => [username, balanceUsd]), [["alice", 1.25]]);
  assert.deepEqual(
    fetch.mock.calls.map(call => new URL(call.arguments[0]).pathname).filter(p => p !== "/api/status"),
    ["/api/user/self", "/api/user/", "/api/data/users"],
  );
});

test("核对最新余额只发一次单用户请求，返回余额和读取时间，保留真实的零", async (t) => {
  const rt = fresh();
  const fetch = t.mock.method(globalThis, "fetch", async (input) => new URL(input).pathname === "/api/status" ? Response.json({ data: { quota_per_unit: 500000 } }) : Response.json({
    success: true, data: { id: 7, role: 1, quota: 0, email: "private@example.test", access_token: "fixture-secret" },
  }));
  const response = await balance(request("/api/users/7/balance"), rt, { id: "7" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data.readMs > 0);
  assert.deepEqual(data, { balanceUsd: 0, readMs: data.readMs });
  assert.equal(fetch.mock.calls.filter(call => new URL(call.arguments[0]).pathname === "/api/user/7").length, 1);
  assert.equal(new URL(fetch.mock.calls[0].arguments[0]).pathname, "/api/user/7");
  assert.equal(rt._userOpsStore.calls.addBalancePoints, 0, "手动查余额不改告警快照");
});

test("核对最新余额后会同步更新内存目录余额并清理页面缓存", async (t) => {
  const rt = fresh();
  rt._userOpsDirectory = {
    stationId: own.id,
    at: 1000,
    users: [{ id: 7, username: "alice", role: 1, status: 1, quotaUsd: 1.5 }],
  };
  rt._userOpsPageCache = { key: "cached", payload: {} };
  t.mock.method(globalThis, "fetch", async (input) => new URL(input).pathname === "/api/status"
    ? Response.json({ data: { quota_per_unit: 500000 } })
    : Response.json({ success: true, data: { id: 7, role: 1, quota: 2500000 } }));
  const response = await balance(request("/api/users/7/balance"), rt, { id: "7" });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.balanceUsd, 5);
  assert.equal(rt._userOpsDirectory.users[0].quotaUsd, 5);
  assert.equal(rt._userOpsPageCache, null);
});

test("手动同步（POST /api/users）在后台对账占用 60%–85% 预算时仍可完成刷新，不误报 USER_DATA_BUSY", async (t) => {
  const { noteOwnRequest, resetOwnRequestBudget } = await import("../../../lib/own-request-budget.js");
  resetOwnRequestBudget();
  try {
    const rt = fresh();
    const now = Date.now();
    // 模拟午夜对账已用掉 220/360（超过 60% 后台阈值 216，但低于 85% 手动阈值 306）
    for (let i = 0; i < 220; i += 1) noteOwnRequest(own.baseUrl, { status: 200, elapsedMs: 50, now });
    t.mock.method(globalThis, "fetch", async (input) => {
      const { pathname } = new URL(input);
      if (pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
      if (pathname === "/api/user/self") return Response.json({ success: true, data: { id: 1 } });
      if (pathname === "/api/data/users") return Response.json({ success: true, data: [] });
      return Response.json({ success: true, data: { items: [{ id: 7, username: "alice", role: 1, status: 1, quota: 500000 }], total: 1 } });
    });
    const bgResult = await rt.userOps.refreshLive();
    assert.equal(bgResult.skipped, "budget", "后台轮询仍保守让路");
    const response = await sync(request("/api/users"), rt);
    assert.equal(response.status, 200, "手动点击刷新仍可成功同步");
  } finally {
    resetOwnRequestBudget();
  }
});

test("关闭采集后仍可读本地数据，首次同步和最新余额都不发请求", async (t) => {
  const rt = fresh();
  rt.store.settings.userOpsEnabled = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected upstream call"); });
  assert.equal((await (await list(request("/api/users"), rt)).json()).paused, true);
  const responses = [await sync(request("/api/users"), rt), await balance(request("/api/users/7/balance"), rt, { id: "7" })];
  for (const response of responses) {
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "USER_DATA_DISABLED");
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("没有数据库（rt.pool 空）：整页是 starting，抽屉提示暂不可用；没设置自营站点仍是 400", async () => {
  const rt = { store: { list: () => [own], settings: {}, rules: {}, channels: [] } };
  assert.equal((await (await list(request("/api/users"), rt)).json()).starting, true);
  assert.equal((await one(request("/api/users/1"), rt, { id: "1" })).status, 503);
  assert.equal((await (await churn(request("/api/users/churn"), rt)).json()).starting, true);
  assert.deepEqual(await (await big(request("/api/users/big"), rt)).json(), emptyBig);
  const unset = { store: { list: () => [], settings: {}, rules: {}, channels: [] } };
  assert.equal((await list(request("/api/users"), unset)).status, 400);
  assert.equal((await one(request("/api/users/1"), unset, { id: "1" })).status, 400);
});

test("自选名单校验站点、目录和修订号，冷启动时按目录显示且可筛选", async (t) => {
  const rt = fresh();
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("自选名单只读本地"));
  const save = (patch) => setBig(bigRequest({ stationId: own.id, mode: "manual", revision: 0, userIds: [1], ...patch }), rt);
  for (const [patch, status, code] of [
    [{ stationId: "other" }, 409, "STATION_CHANGED"],
    [{ revision: -1 }, 400, "INVALID_PARAMS"],
    [{ userIds: ["1"] }, 400, "INVALID_PARAMS"],
    [{ mode: "both" }, 400, "INVALID_PARAMS"],
    [{}, 409, "DIRECTORY_NOT_READY"],
  ]) {
    const response = await save(patch);
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }
  const users = [
    { id: 1, username: "alice", role: 1, status: 1 },
    { id: 2, username: "bob", role: 1, status: 1 },
    { id: 3, username: "carol", role: 1, status: 1 },
    { id: 4, username: "dan", role: 1, status: 1 },
    { id: 99, username: "admin", role: 10, status: 1 },
  ];
  await rt._userOpsStore.saveDirectory(own.id, users, 1);
  for (const id of [99, 100]) {
    const invalid = await save({ userIds: [id] });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error, "包含无效的用户");
  }
  const saved = await save({ userIds: [4, 3, 1, 2, 1] });
  assert.equal(saved.status, 200);
  const first = await saved.json();
  assert.deepEqual(first, { ready: true, stationId: own.id, mode: "manual", revision: 1,
    userIds: [1, 2, 3, 4], big: users.slice(0, 4).map(({ id, username }) => ({ id, username })), inactiveSaved: [] });
  const conflict = await save({});
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "REVISION_CONFLICT");

  await rt._userOpsStore.saveDirectory(own.id, [
    { ...users[0], username: "alice-renamed" }, { ...users[1], status: 2 }, { ...users[2], role: 10 },
  ], 2);
  const restart = fresh();
  restart._userOpsStore = rt._userOpsStore;
  restart.userOps = createUserOps(restart, { store: restart._userOpsStore });
  const summary = await (await big(request("/api/users/big"), restart)).json();
  assert.deepEqual(summary.big, [{ id: 1, username: "alice-renamed" }]);
  assert.deepEqual(summary.inactiveSaved, [
    { id: 2, username: "bob", reason: "disabled" },
    { id: 3, username: "carol", reason: "admin" },
    { id: 4, username: null, reason: "missing" },
  ]);
  const page = await (await list(request("/api/users?big=1"), restart)).json();
  assert.equal(page.basicOnly, true);
  assert.deepEqual(page.big, { ready: true, mode: "manual", revision: 1, ids: [1], count: 1 });
  assert.equal(page.list.rows[0].big, true);
  assert.deepEqual(page.list.rows.map(({ id }) => id), [1]);
  assert.equal(page.summary.bigWeek, null);
  assert.equal(page.facts.soonBig, null);

  const kept = await save({ revision: 1, userIds: [1, 4] });
  assert.equal(kept.status, 200);
  assert.deepEqual((await kept.json()).userIds, [1, 4]);
  const auto = await save({ revision: 2, mode: "auto" });
  assert.deepEqual(await auto.json(), { ...emptyBig, revision: 3 });
  assert.equal(fetch.mock.callCount(), 0);
});
