// 用户运营的后台（server/user-ops.js）：假的自营站点（用户列表、按小时用量），内存存储，假时钟；一步 10 分钟
import test from "node:test";
import assert from "node:assert/strict";
import { createUserOps, forgetUserOps } from "./user-ops.js";
import { localUsersPage, userDetail, userModels, usersPage, usersResponse } from "./user-ops-page.js";
import { currentUserSelection, saveUserSelection, userDirectoryOf } from "./user-ops-selection.js";
import { churnResponse } from "./user-ops-churn.js";
import { userRunway } from "../lib/user-balance.js";
import { MemoryUserOpsStore } from "./test-support/user-ops-memory-store.js";
import { noteOwnRequest, resetOwnRequestBudget } from "../lib/own-request-budget.js";
import { businessTimeZone, dayKeyInTz, dayStartInTz, shiftDayLabel } from "../lib/business-time.js";

const H = 3600000, MIN = 60000;
const START = Date.parse("2026-11-01T12:00:00Z");
const QUOTA_PER_UNIT = 500000;
const own = { id: "own1", name: "我的站点", isOwn: true, type: "newapi", baseUrl: "https://own.test", accessToken: "tok" };

test("遗留双活时用户运营跳过自动和手动采集", async (t) => {
  const stations = [own, { ...own, id: "own2" }];
  const store = new MemoryUserOpsStore();
  const ops = createUserOps({ store: { list: () => stations } }, { store });
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("双活时不读取任一站点"));
  assert.deepEqual(await ops.runOnce({ force: true }), { skipped: "no-own" });
  assert.deepEqual(await ops.refreshLive(), { skipped: "no-own" });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await Promise.all(stations.map(({ id }) => store.getProgress(id))), [null, null]);
});

test("用户模型缓存与在途请求按站点和授权版本隔离", async (t) => {
  resetOwnRequestBudget();
  const first = { ...own, authVersion: 1 }, second = { ...first, id: "own2", baseUrl: "https://other.test" };
  let current = first;
  const rt = { store: { list: () => [current] }, _userOpsStore: new MemoryUserOpsStore() };
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const reads = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ success: true, data: { quota_per_unit: QUOTA_PER_UNIT } });
    const username = url.searchParams.get("username");
    reads.push([url.host, username]);
    if (url.host === "own.test" && username === "pending") {
      started.resolve();
      await gate.promise;
    }
    return Response.json({ success: true, data: [{ model_name: url.host, quota: QUOTA_PER_UNIT }] });
  });
  const models = (station, username) => userModels(rt, station, username, { now: START });
  assert.equal((await models(first, "cached")).models[0].model, "own.test");
  const oldRequest = models(first, "pending");
  await started.promise;
  current = second;
  try {
    assert.equal((await models(second, "cached")).models[0].model, "other.test");
    assert.equal((await models(second, "pending")).models[0].model, "other.test");
    assert.equal((await models(second, "cached")).models[0].model, "other.test");
    second.authVersion += 1;
    await models(second, "cached");
  } finally {
    gate.resolve();
  }
  assert.deepEqual(await oldRequest, { models: null, error: "USER_DATA_UNAVAILABLE" });
  assert.deepEqual(reads, [["own.test", "cached"], ["own.test", "pending"], ["other.test", "cached"], ["other.test", "pending"], ["other.test", "cached"]]);
  await forgetUserOps(rt, second.id);
  assert.equal(rt._userOpsModelsInflight, null);
  assert.equal(rt._userOpsModels, null);
});

// users：[{ id, username, role?, status?, balance, burn（每小时花多少美元，余额每步跟着降，用量表按小时生成） }]
function makeSite(t, users, { rules = {}, settings = {}, channels = [{ id: "c1", enabled: true, type: "webhook", name: "钉" }], send = null, tweak = {} } = {}) {
  resetOwnRequestBudget();
  const clock = { now: START };
  t.mock.method(Date, "now", () => clock.now);
  const site = { users: users.map((user) => ({ role: 1, status: 1, burn: 0, ...user })), requests: [], soft: false, softBackfill: false, hard: false };
  // 累计消费：用户可以自己给（used），也可以写 "auto"：从 since 起每小时 burn 美元一直到现在（since 之前没花过）
  const usedOf = (user) => (user.used === "auto" ? user.burn * Math.max(0, Math.floor(clock.now / 3600000) - Math.ceil((user.since ?? 0) / 3600000) + 1) : user.used ?? 0);
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.host !== "own.test") return { status: 404, text: async () => "{}" };
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: QUOTA_PER_UNIT } });
    site.requests.push(`${url.pathname}${url.pathname === "/api/data/users" ? `?${Number(url.searchParams.get("end_timestamp")) - Number(url.searchParams.get("start_timestamp")) > 4 * 3600 ? "day" : "recent"}` : ""}`);
    if (site.gate) await site.gate;
    if (site.hard) return { status: 500, text: async () => "{}" };
    const reply = (data) => ({ status: 200, text: async () => JSON.stringify({ success: true, data }) });
    const soft = { status: 200, text: async () => JSON.stringify({ success: false, message: "busy" }) };
    if (url.pathname === "/api/user/self") return reply({ id: Number(own.userId || 99) });
    if (url.pathname === "/api/user/") {
      if (site.soft) return soft;
      return reply({ total: site.users.length, items: site.users.map((user) => ({ id: user.id, username: user.username, display_name: "", role: user.role, status: user.status, quota: Math.round(user.balance * QUOTA_PER_UNIT), used_quota: Math.round(usedOf(user) * QUOTA_PER_UNIT), group: user.group || "default", created_at: Math.floor((user.createdAt ?? START - 200 * 24 * H) / 1000) })) });
    }
    if (url.pathname === "/api/data/users") {
      const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp"));
      const isDay = end - start > 4 * 3600;
      if (site.invalidUsage) return reply({ items: [] });
      if (site.soft || site.softUsage || (isDay && site.softBackfill)) return soft;
      const rows = [];
      for (const user of site.users) {
        if (!(user.burn > 0)) continue;
        for (let hour = Math.max(Math.ceil(start / 3600) * 3600, Math.ceil((user.since ?? 0) / 3600000) * 3600); hour <= Math.min(end, Math.floor(clock.now / 3600000) * 3600 - 0, user.until != null ? Math.floor(user.until / 1000) : Infinity); hour += 3600) {
          rows.push({ username: user.username, created_at: hour, token_used: 100, quota: Math.round(user.burn * QUOTA_PER_UNIT), count: 3 });
        }
      }
      return reply(rows);
    }
    if (url.pathname === "/api/data/flow") {
      if (site.flowFail) return { status: 500, text: async () => "{}" };
      return reply(site.flow || []);
    }
    if (url.pathname === "/api/data/") {
      // 一个用户按模型分（/api/data/?username=）：6 个模型，占比 40/25/15/10/6/4
      const username = url.searchParams.get("username"), user = site.users.find((item) => item.username === username);
      if (!user || !(user.burn > 0)) return reply([]);
      const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp"));
      const weights = [40, 25, 15, 10, 6, 4], rows = [];
      for (let hour = Math.ceil(start / 3600) * 3600; hour <= Math.min(end, Math.floor(clock.now / 3600000) * 3600); hour += 3600) {
        weights.forEach((weight, index) => rows.push({ username, model_name: `model-${index + 1}`, created_at: hour, token_used: 10, quota: Math.round(user.burn * QUOTA_PER_UNIT * weight / 100), count: 1 }));
      }
      return reply(rows);
    }
    return { status: 404, text: async () => "{}" };
  });
  const sent = [];
  const rt = { store: { list: () => [own], settings: { ...settings }, rules: { onUserExhaust: true, onUserEta: true, renotifyHours: 24, etaDays: 3, userEtaDays: 3, ...rules }, channels } };
  const store = new MemoryUserOpsStore();
  const api = { ops: createUserOps(rt, { store, send: send || (async (list, title, body) => { sent.push({ title, body }); return [{ ok: true }]; }) }) };
  // 一步：时钟走 10 分钟，余额按每小时的花费降，然后跑一轮（api.ops 可以换成「重启以后」新建的那个）
  const step = async (options) => {
    clock.now += 10 * MIN;
    for (const user of site.users) if (user.burn > 0) user.balance = Math.max(0, user.balance - user.burn / 6);
    return api.ops.runOnce(options);
  };
  const stepsTo = async (hours) => { while (clock.now < START + hours * H) await step(); };
  const count = (path) => site.requests.filter((item) => item.startsWith(path)).length;
  return Object.assign(api, { site, clock, rt, store, sent, step, stepsTo, count, rules: rt.store.rules, newOps: () => createUserOps(rt, { store, send: async (list, title, body) => { sent.push({ title, body }); return [{ ok: true }]; } }) });
}

// 一群用户：两位重点用户（日均 120、72）、十位中等用户（日均 48，凑出全站的八成要用到这些人）、一位小用户、一位闲置号、一位管理员
const crowd = (extra = {}) => [
  { id: 1, username: "big1", balance: 280, burn: 5 },
  { id: 2, username: "big2", balance: 280, burn: 3 },
  ...Array.from({ length: 10 }, (_, index) => ({ id: 10 + index, username: `mid${index}`, balance: 5000, burn: 2 })),
  { id: 30, username: "small", balance: 3, burn: 0.1 },
  { id: 31, username: "idle", balance: 0, burn: 0 },
  { id: 99, username: "root", role: 100, balance: 1, burn: 0 },
  ...(extra.users || []),
];

test("第一轮给普通用户记余额，读账号身份和名单，再读最近用量及回补三天", async (t) => {
  const f = makeSite(t, crowd());
  const out = await f.step();
  assert.deepEqual([out.snapshots, out.errors.length, out.backfill.steps], [14, 0, 3], "管理员不记");
  assert.deepEqual(f.site.requests.filter(path => path.startsWith("/api/user/")), ["/api/user/self", "/api/user/"]);
  assert.equal(f.count("/api/data/users?recent"), 1);
  assert.equal(f.count("/api/data/users?day"), 3);
  const points = await f.store.listBalancePoints("own1", 0);
  assert.equal(points.size, 14);
  assert.equal(points.has(99), false);
  const usage = await f.store.listUsageHours("own1", 0);
  assert.ok(usage.length > 0 && usage.every((row) => row.quota > 0));
});

test("迟到的十分钟同步不会覆盖分钟同步写入的同一小时", async (t) => {
  const { rt, store, ops, clock } = makeSite(t, [{ id: 1, username: "alice", balance: 8 }]);
  clock.now += 15000;
  const earlier = Math.floor(clock.now / 1000) - 1, hourMs = Math.floor(clock.now / H) * H;
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== "/api/data/users") return fetch(input, init);
    const end = Number(url.searchParams.get("end_timestamp"));
    if (end === earlier) {
      started.resolve();
      await finish.promise;
    }
    const data = end < hourMs / 1000 ? [] : [{ username: "alice", created_at: hourMs / 1000, quota: end === earlier ? 100 : 500, count: 1 }];
    return Response.json({ success: true, data });
  });

  const full = ops.runOnce({ force: true });
  try {
    await Promise.race([started.promise, full.then(() => assert.fail("较旧的用量请求没有发出"))]);
    clock.now += MIN;
    await ops.refreshLive();
    assert.deepEqual(await store.listUsageHours(own.id, hourMs), [{ username: "alice", hourMs, quota: 500 }]);
  } finally {
    finish.resolve();
    await full;
  }
  assert.deepEqual(await store.listUsageHours(own.id, hourMs), [{ username: "alice", hourMs, quota: 500 }]);
  assert.equal(rt._userOpsToday.rows[0].quota, 500);
});

test("回补 90 天：每轮最多补三天，30 轮补完；之后只读账号、名单和最近用量", async (t) => {
  const f = makeSite(t, crowd());
  const progress = [];
  for (let run = 1; run <= 30; run += 1) { await f.step(); progress.push(f.ops.getView().backfill); }
  assert.deepEqual([progress[0].done, progress[0].days, progress[0].total], [false, 3, 90], "补全中 3/90");
  assert.deepEqual([progress[4].done, progress[4].days], [false, 15]);
  assert.deepEqual([progress[18].done, progress[18].core, progress[18].days], [false, false, 57]);
  assert.deepEqual([progress[19].done, progress[19].core, progress[19].days], [false, true, 60], "补到 60 天：提醒可以判了，后 30 天接着补");
  assert.deepEqual([progress[28].done, progress[28].days], [false, 87]);
  assert.deepEqual([progress.at(-1).done, progress.at(-1).days], [true, 90]);
  assert.equal(f.count("/api/data/users?day"), 90, "一天一个请求，共 90 个");
  const before = f.site.requests.length;
  await f.step();
  assert.deepEqual(f.site.requests.slice(before), ["/api/user/self", "/api/user/", "/api/data/users?recent"]);
});

test("已经补完 60 天的站升级以后：目标往前挪到 90 天，从补到的地方接着往前补 30 天（一天一个请求，不重补前 60 天），提醒不被拦", async (t) => {
  const f = makeSite(t, crowd());
  for (let run = 0; run < 20; run += 1) await f.step();
  assert.equal(f.ops.getView().backfill.core, true);
  // 模拟升级前的库：目标是 60 天（比现在的目标晚 30 天），而且已经补完
  const progress = await f.store.getProgress("own1");
  const day = 86400000;
  await f.store.saveProgress("own1", { backfillTargetMs: progress.backfillTargetMs + 30 * day, backfillCursorMs: progress.backfillTargetMs + 30 * day }, f.clock.now);
  const before = f.count("/api/data/users?day");
  await f.step();
  assert.equal(f.count("/api/data/users?day") - before, 3, "接着往前补，每轮 3 个");
  const view = f.ops.getView();
  assert.deepEqual([view.backfill.done, view.backfill.core], [false, true], "还在补，但提醒照常（前 60 天都有）");
  for (let run = 0; run < 9; run += 1) await f.step();
  assert.equal(f.ops.getView().backfill.done, true);
  assert.equal(f.count("/api/data/users?day") - before, 30, "只多读了 30 天");
});

test("总开关关了：一个请求都不发；10 分钟内再跑一次：跳过；额度断路了：整轮不读", async (t) => {
  const off = makeSite(t, crowd(), { settings: { userOpsEnabled: false } });
  assert.deepEqual(await off.step(), { skipped: "off" });
  assert.equal(off.site.requests.length, 0);
  const g = makeSite(t, crowd());
  await g.step();
  assert.deepEqual(await g.ops.runOnce(), { skipped: "interval" });
  const h = makeSite(t, crowd());
  noteOwnRequest("https://own.test/api/x", { status: 500, now: h.clock.now + 10 * MIN });
  assert.deepEqual(await h.step(), { skipped: "budget" });
  assert.equal(h.site.requests.length, 0);
  const i = makeSite(t, crowd());
  for (let n = 0; n < 220; n += 1) noteOwnRequest("https://own.test/api/x", { status: 200, now: i.clock.now + 10 * MIN - 1000 });
  assert.deepEqual(await i.step(), { skipped: "budget" }, "最近 180 秒已经发了很多请求：让给别的读取");
});

test("余额快照：变了才写，没变的每天补一条", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "a", balance: 10, burn: 0 }, { id: 2, username: "b", balance: 20, burn: 0 }]);
  assert.equal((await f.step()).snapshots, 2);
  assert.equal((await f.step()).snapshots, 0, "没变不写");
  f.site.users[0].balance = 9;
  assert.equal((await f.step()).snapshots, 1, "只写变了的那位");
  await f.stepsTo(26);
  const points = await f.store.listBalancePoints("own1", 0);
  assert.equal(points.get(2).length, 2, "b 没变，满 24 小时补了一条");
});

test("端到端：两位重点用户一起快用完 → 24 小时后一条推送、按日均消费从高到低；余额用完再推一次（只有快用完、余额用完两档）；小用户不是重点用户不推送；没有重复", async (t) => {
  const f = makeSite(t, crowd(), { rules: { renotifyHours: 0 } }); // 0 = 同一级只提醒一次；每天重复提醒另有用例
  await f.stepsTo(72);
  assert.equal(f.sent.length, 2, f.sent.map((item) => `${item.title}\n${item.body}`).join("\n=====\n"));
  const [first, second] = f.sent;
  assert.equal(first.title, "【重点用户快用完】big1 等 2 位");
  assert.match(first.body.split("\n")[0], /^用户：big1 /);
  assert.match(first.body.split("\n")[1], /^用户：big2 /);
  assert.equal(second.title, "【重点用户余额用完】big1", "big1 余额用完是单独一档，当轮就推；中间没有「1 天以内」那一档");
  assert.equal(second.body.split("\n").filter((line) => line.startsWith("用户：")).length, 1);
  assert.ok(f.sent.every((item) => !item.body.includes("small") && !item.body.includes("mid") && !item.body.includes("idle") && !item.body.includes("root")), "不是重点用户、闲置号、管理员都不推");
  const view = f.ops.getView();
  assert.equal(view.users.get(30).big, false);
  assert.ok(view.users.get(30).level >= 1, "小用户列表里照样有状态，只是不推送");
  assert.deepEqual([view.users.get(1).big, view.users.get(2).big], [true, true]);
  assert.equal(view.users.get(31).state, "idle", "余额 0、近 7 天没消费的号不算用完");
});

test("推送在 24 小时之后才出：快照不满 24 小时写「—」、不判、不推", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(23);
  assert.equal(f.sent.length, 0);
  assert.equal(f.ops.getView().users.get(1).state, "warming");
  assert.equal(f.ops.getView().users.get(1).days, null);
  await f.stepsTo(25);
  assert.equal(f.sent.length, 1);
});

test("两条规则（重点用户余额用完、重点用户快用完）都关：不推送，也不记提醒状态", async (t) => {
  const f = makeSite(t, crowd(), { rules: { onUserExhaust: false, onUserEta: false } });
  await f.stepsTo(40);
  assert.equal(f.sent.length, 0);
  assert.equal((await f.store.getAlertStates("own1")).size, 0);
});

test("重启以后不重复推：提醒状态在库里", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(25);
  assert.equal(f.sent.length, 1);
  f.ops = f.newOps(); // 重启：内存里的快照缓存、限频都没了，只剩库
  for (let n = 0; n < 6; n += 1) await f.step();
  assert.equal(f.sent.length, 1, "同一级 24 小时内不重复");
});

test("充到够用：预计天数回到一级线的 1.2 倍以上，这一级的提醒清零重新计数，这一刻不推送", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(25);
  assert.equal(f.sent.length, 1);
  assert.equal((await f.store.getAlertStates("own1")).get(1).level, 1);
  f.site.users[0].balance += 1000;
  await f.step();
  assert.equal(f.sent.length, 1);
  assert.equal((await f.store.getAlertStates("own1")).get(1).level, 0);
});

test("没有可用的通知方式：一条都没送到，提醒状态退回，下一轮再试", async (t) => {
  const f = makeSite(t, crowd(), { channels: [], send: async () => [] });
  await f.stepsTo(26);
  assert.equal((await f.store.getAlertStates("own1")).get(1)?.level ?? 0, 0, "没送到不记已发");
  f.ops = f.newOps();
  await f.step();
  assert.equal(f.sent.length, 1, "通知方式配好以后下一轮补推");
});

test("数据过期不推送：用户列表和用量超过 30 分钟没读成，到了该推的时候也不推；恢复以后再推", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(22);
  f.site.soft = true;
  await f.stepsTo(26);
  assert.equal(f.sent.length, 0, "读不到的这几个小时：快照和用量都过期了");
  assert.equal(f.ops.getView().fresh, false);
  f.site.soft = false;
  await f.step();
  assert.equal(f.sent.length, 0, "数据恢复了，但中间看不见的这段不能算「持续」：重新计 30 分钟");
  assert.ok([...(await f.store.getAlertStates("own1")).values()].every((state) => state.soonSince == null || state.soonSince >= f.clock.now - 10 * 60000), "第一次判成快用完的时刻在数据过期时清掉了");
  for (let n = 0; n < 3; n += 1) await f.step();
  assert.equal(f.sent.length, 1, "恢复以后持续满 30 分钟才推");
});

test("回补没完成之前不推送：回补读不成，到了 24 小时也不推；补完以后再推", async (t) => {
  const f = makeSite(t, crowd());
  f.site.softBackfill = true;
  await f.stepsTo(30);
  assert.equal(f.sent.length, 0);
  assert.equal(f.ops.getView().backfill.done, false);
  f.site.softBackfill = false;
  await f.stepsTo(36);
  assert.equal(f.ops.getView().backfill.done, true);
  assert.equal(f.sent.length >= 1, true);
});

test("读用户列表失败不拖垮别的：这一轮用量照样读、错误记在结果里", async (t) => {
  const f = makeSite(t, crowd());
  await f.step();
  f.site.users.forEach((user) => { user.balance -= 1; });
  const original = f.site.soft;
  f.site.soft = true;
  const out = await f.step();
  assert.ok(out.errors.some((error) => error.startsWith("users")));
  f.site.soft = original;
});

test("一级提醒一直没好：按 renotifyHours（默认 24 小时）每天最多再提醒一次", async (t) => {
  // 三位用户都是重点用户；A 每天花 24 美元，24 小时时余额 60（还够 2.5 天，一级），到 49 小时还是一级（还够 1.5 天）
  const f = makeSite(t, [{ id: 1, username: "A", balance: 84, burn: 1 }, { id: 2, username: "B", balance: 9000, burn: 1 }, { id: 3, username: "C", balance: 9000, burn: 1 }], { rules: { renotifyHours: 24 } });
  await f.stepsTo(24 + 23);
  assert.equal(f.sent.length, 1, "A 一级推过一次，23 小时后还没到再提醒的时候");
  await f.stepsTo(24 + 25);
  assert.equal(f.sent.length, 2, "过了 24 小时仍然在一级：再提醒一次");
});

// ===== 用户运营页的接口（server/user-ops-page.js）=====
const pageOf = (f) => usersPage(f.rt, f.ops, f.store, { now: f.clock.now });

test("整页：补完 90 天以后，用户表、概览的数、重点用户、趋势都出来；状态来自余额和用量", async (t) => {
  const f = makeSite(t, crowd());
  for (let run = 0; run < 32; run += 1) await f.step();
  const page = await pageOf(f);
  assert.deepEqual([page.starting, page.ready.backfillDone, page.ready.week, page.ready.compare, page.ready.down, page.ready.balance], [undefined, true, true, true, true, false], "余额快照才记了 2 小时：可用天数还不出");
  assert.equal(page.users.length, 14, "15 个账号里管理员不进表；闲置号（余额 0、没消费）也在表里，只是不标状态");
  const names = page.users.map((row) => row.username);
  assert.ok(names.includes("big1") && names.includes("idle") && !names.includes("root"));
  assert.equal(page.trend.length, 30);
  assert.equal(page.prevTrend.length, 30);
  assert.ok(page.prevTrend.every((day) => day.available && day.cost > 0), "前 30 天也补到了");
  assert.ok(page.trend.every((day) => day.available));
  const big1 = page.users.find((row) => row.username === "big1");
  assert.equal(big1.week, 5 * 24 * 6 + big1.today, "近 7 天包含今天，只加此前 6 个完整日");
  assert.equal(big1.closedWeek, 5 * 24 * 7, "完整日环比仍使用截至昨天的 7 天");
  assert.equal(big1.big, true);
  assert.equal(page.big.ready, true);
  assert.ok(page.big.count >= 3);
  assert.equal(page.rate, 1);
  assert.ok(page.summary.weekCost > 0 && page.summary.prevWeekCost > 0);
  assert.equal(page.users.find((row) => row.username === "idle").status, null);
});

test("整页：回补没补完时，比前 7 天、在下滑这些不判，重点用户不出；没读到过数时是 starting", async (t) => {
  const f = makeSite(t, crowd());
  const before = await pageOf(f);
  assert.equal(before.starting, true);
  assert.deepEqual([before.backfill.done, before.backfill.days, before.backfill.total], [false, 0, 90]);
  await f.step();
  const page = await pageOf(f);
  assert.deepEqual([page.ready.week, page.ready.compare, page.ready.down, page.big.ready, page.big.count], [false, false, false, false, 0]);
  assert.equal(page.backfill.done, false);
  assert.ok(page.users.length > 0, "用户表照常有（余额、今天的数先有）");
});

test("整页只在采集那一轮变了才重算；整天的消费记在内存里，下一轮只重读最近两天的按小时用量", async (t) => {
  const f = makeSite(t, crowd());
  for (let run = 0; run < 32; run += 1) await f.step();
  const first = await pageOf(f);
  const afterFirst = f.store.calls.usageRowsRead;
  assert.equal(await pageOf(f), first, "同一轮：直接用缓存，对象都是同一个");
  assert.equal(f.store.calls.usageRowsRead, afterFirst, "没读库");
  const readUsage = f.store.listUsageHours.bind(f.store);
  const readWindows = [];
  f.store.listUsageHours = async (...args) => {
    readWindows.push([args[1], args[2]]);
    return readUsage(...args);
  };
  await f.step();
  const second = await pageOf(f);
  assert.equal(readWindows.length, 2, "后台计算预测和页面各读一次，没有请求时重算");
  const [from, to] = readWindows.at(-1);
  assert.ok(second !== first);
  assert.ok(to - from <= 3 * 24 * H, "页面只重读最近两天");
  assert.deepEqual(second.users.map((row) => row.week), first.users.map((row) => row.week), "整天的数没变");
});

test("抽屉：近 30 天每天、今天每小时、余额变化和充值、近 7 天按模型分（前 4 个 + 其他）；按用户名缓存 10 分钟", async (t) => {
  const f = makeSite(t, crowd());
  for (let run = 0; run < 32; run += 1) await f.step();
  f.site.users.find((user) => user.username === "big1").balance += 500; // 充值
  await f.step();
  const modelRequests = () => f.site.requests.filter((item) => item === "/api/data/").length;
  const before = modelRequests();
  const detail = await userDetail(f.rt, f.ops, f.store, 1, { now: f.clock.now });
  assert.equal(detail.username, "big1");
  assert.equal(detail.dayBars.length, 30);
  assert.equal(detail.dayBars.at(-2).cost, 5 * 24);
  assert.ok(detail.hourBars.length >= 1);
  assert.equal(detail.recharges.length, 1);
  assert.ok(detail.recharges[0].usd > 400);
  assert.deepEqual(detail.models.models.map((item) => [item.model, Math.round(item.share * 100)]), [["model-1", 40], ["model-2", 25], ["model-3", 15], ["model-4", 10]]);
  assert.deepEqual([detail.models.others.count, Math.round(detail.models.others.share * 100)], [2, 10]);
  assert.equal(modelRequests() - before, 1, "点开读 1 个");
  await userDetail(f.rt, f.ops, f.store, 1, { now: f.clock.now });
  assert.equal(modelRequests() - before, 1, "10 分钟内再点开：用缓存，不再读");
  assert.equal(detail.user.status, null);
  assert.equal(detail.user.big, true);
});

test("抽屉：额度紧或断路时不读按模型分（BUSY），别的照给；用户不存在、是管理员是 notFound；没设置自营站点是 unset", async (t) => {
  const f = makeSite(t, crowd());
  for (let run = 0; run < 3; run += 1) await f.step();
  for (let n = 0; n < 220; n += 1) noteOwnRequest("https://own.test/api/x", { status: 200, now: f.clock.now });
  const before = f.site.requests.length;
  const busy = await userDetail(f.rt, f.ops, f.store, 1, { now: f.clock.now });
  assert.deepEqual([busy.models.models, busy.models.error], [null, "BUSY"]);
  assert.equal(busy.dayBars.length, 30);
  assert.equal(f.site.requests.length, before, "一个请求都没发");
  assert.equal((await userDetail(f.rt, f.ops, f.store, 99, { now: f.clock.now })).notFound, true, "管理员不给看");
  assert.equal((await userDetail(f.rt, f.ops, f.store, 12345, { now: f.clock.now })).notFound, true);
  const none = { store: { list: () => [], settings: {}, rules: {}, channels: [] } };
  assert.equal((await usersPage(none, f.ops, f.store)).unset, true);
});

test("同一个用户同时点几次，按模型分只读一次", async (t) => {
  const f = makeSite(t, crowd());
  for (let run = 0; run < 3; run += 1) await f.step();
  const before = f.site.requests.filter((item) => item === "/api/data/").length;
  await Promise.all([1, 2, 3].map(() => userDetail(f.rt, f.ops, f.store, 1, { now: f.clock.now })));
  assert.equal(f.site.requests.filter((item) => item === "/api/data/").length - before, 1);
});

// 余额用完和快用完各有各的「发到」：big1 的余额在 20 小时时被清零（余额用完），big2 余额不多（快用完），两个在同一轮到点
const bigPair = () => [
  { id: 1, username: "big1", balance: 5000, burn: 5 },
  { id: 2, username: "big2", balance: 100, burn: 3 },
  ...Array.from({ length: 10 }, (_, index) => ({ id: 10 + index, username: `mid${index}`, balance: 5000, burn: 2 })),
];
const twoChannels = [{ id: "c1", enabled: true, type: "webhook", name: "钉" }, { id: "c2", enabled: true, type: "webhook", name: "飞书" }];
const perEvent = { renotifyHours: 0, channelsFor: { userExhaust: ["c1"], userEta: ["c2"] } };

test("「发到」各管各的：同一轮既有余额用完又有快用完，分两条推，余额用完只发到它选的通知方式，快用完只发到它选的", async (t) => {
  const sentTo = [];
  const send = async (list, title, body) => { sentTo.push({ ids: list.map((channel) => channel.id), title, body }); return [{ ok: true }]; };
  const f = makeSite(t, bigPair(), { channels: twoChannels, send, rules: perEvent });
  await f.stepsTo(20);
  f.site.users[0].balance = 0;
  await f.stepsTo(26);
  assert.equal(sentTo.length, 2, sentTo.map((item) => `${item.ids}\n${item.body}`).join("\n=====\n"));
  const exhaust = sentTo.find((item) => item.ids.join() === "c1"), eta = sentTo.find((item) => item.ids.join() === "c2");
  assert.ok(exhaust && eta);
  assert.match(exhaust.body, /用户：big1 /);
  assert.ok(!exhaust.body.includes("big2"));
  assert.match(eta.body, /用户：big2 /);
  assert.ok(!eta.body.includes("big1"));
  assert.equal(f.ops.getView().users.get(1).state, "empty");
});

test("一条都没送到：退回级别和提醒时刻（第一次判成快用完的时刻留着），下一轮再试；合成一条发到两个「发到」的并集，只要有一个通知方式收到就算送到", async (t) => {
  const calls = [];
  let down = true;
  const send = async (list, title, body) => { calls.push({ ids: list.map((channel) => channel.id), title, body }); return list.map(() => ({ ok: !down })); };
  const f = makeSite(t, bigPair(), { channels: twoChannels, send, rules: perEvent });
  await f.stepsTo(20);
  f.site.users[0].balance = 0; // big1 余额用完，big2 快用完
  for (let n = 0; n < 400 && !calls.length; n += 1) await f.step();
  assert.equal(calls[0].title, "【重点用户余额用完】big1", "余额用完当轮就推，不等");
  assert.deepEqual(calls[0].ids, ["c1"], "只有余额用完时发到它选的");
  let states = await f.store.getAlertStates("own1");
  assert.equal(states.get(1)?.level ?? 0, 0, "没送到：退回");
  assert.equal(await f.store.getProgress("own1").then((progress) => progress.alertPushedMs ?? null), null, "没送到：不算推过");
  assert.ok(states.get(2).soonSince != null, "big2 第一次判成快用完的时刻留着");
  await f.step(); await f.step();
  down = false; // 通知方式好了
  await f.step(); // 离 big2 第一次快用完满 30 分钟：和 big1 的余额用完合成一条
  const merged = calls.at(-1);
  assert.equal(merged.title, "【重点用户余额用完】big1 等 2 位");
  assert.deepEqual(merged.ids.sort(), ["c1", "c2"], "合成一条：两个「发到」的并集");
  states = await f.store.getAlertStates("own1");
  assert.deepEqual([states.get(1).level, states.get(2).level], [2, 1]);
  assert.ok((await f.store.getProgress("own1")).alertPushedMs != null);
});

// ===== 防刷屏：快用完要持续 30 分钟才推；30 分钟内新触发的合成一条；余额用完不等 =====
// 一群大户：A（id 1）余额少，一开始就快用完；B、C、D 钱多，用例里再把余额拨低；十位中等用户垫底。提醒线 3 天
const calmUsers = () => [
  { id: 1, username: "alice", balance: 300, burn: 5 },
  { id: 2, username: "bob", balance: 5000, burn: 5 },
  { id: 3, username: "carol", balance: 5000, burn: 5 },
  { id: 4, username: "dave", balance: 5000, burn: 5 },
  ...Array.from({ length: 10 }, (_, index) => ({ id: 10 + index, username: `mid${index}`, balance: 5000, burn: 2 })),
];
// 数据凑够 24 小时、alice 第一次判成快用完的那一轮（r0）；返回这一轮的时刻
async function toFirstSoon(f) {
  for (let n = 0; n < 400 && f.ops.getView()?.users.get(1)?.state !== "soon"; n += 1) await f.step();
  assert.equal(f.ops.getView()?.users.get(1)?.state, "soon", "alice 应该判成快用完");
  return f.clock.now;
}
const titles = (f) => f.sent.map((item) => item.title);

test("防刷屏：一阵突发，20 分钟后就不是快用完了：不推，第一次判成快用完的时刻清掉，下次重新计", async (t) => {
  const f = makeSite(t, calmUsers(), { rules: { renotifyHours: 0 } });
  const t0 = await toFirstSoon(f);
  assert.equal(f.sent.length, 0, "第一轮判成快用完：先记时刻，不推");
  assert.equal((await f.store.getAlertStates("own1")).get(1).soonSince, t0);
  await f.step(); await f.step(); // r1、r2：20 分钟
  assert.equal(f.sent.length, 0);
  f.rules.userEtaDays = 0.0001; // 速度降下来、不再算快用完（提醒线拉到很小，等价于这一轮不是快用完）
  await f.step();
  assert.equal((await f.store.getAlertStates("own1")).get(1).soonSince, null, "有一轮不是快用完，时刻清掉");
  f.rules.userEtaDays = 3;
  for (let n = 0; n < 3; n += 1) await f.step();
  assert.equal(f.sent.length, 0, "又是快用完：从头计，还没满 30 分钟");
  await f.step();
  assert.equal(f.sent.length, 1, "重新持续满 30 分钟才推");
});

test("防刷屏：一直是快用完，第一次判成快用完之后满 30 分钟的那一轮推一次，之后不重复", async (t) => {
  const f = makeSite(t, calmUsers(), { rules: { renotifyHours: 0 } });
  const t0 = await toFirstSoon(f);
  for (let n = 1; n <= 2; n += 1) { await f.step(); assert.equal(f.sent.length, 0, `第 ${n * 10} 分钟`); }
  await f.step();
  assert.equal(f.clock.now - t0, 30 * 60000);
  assert.equal(f.sent.length, 1, "第 30 分钟推一次");
  assert.match(f.sent[0].title, /^【重点用户快用完】alice 可用约 /);
  assert.match(f.sent[0].body, /用户：alice /);
  for (let n = 0; n < 6; n += 1) await f.step();
  assert.equal(f.sent.length, 1, "同一档不重复");
});

test("防刷屏：余额用完不等，当轮就推；快用完还没满 30 分钟的不带", async (t) => {
  const f = makeSite(t, calmUsers(), { rules: { renotifyHours: 0 } });
  await toFirstSoon(f); // alice 快用完（刚记时刻）
  f.site.users[1].balance = 0; // bob 余额用完
  await f.step();
  assert.deepEqual(titles(f), ["【重点用户余额用完】bob"], "余额用完当轮就推，只有 bob：alice 才快用完 10 分钟，不带");
});

test("防刷屏：推完 10 分钟内又有两人触发，先攒着，满 30 分钟合成一条推（重启以后也一样）", async (t) => {
  const f = makeSite(t, calmUsers(), { rules: { renotifyHours: 0 } });
  await toFirstSoon(f); // r0：alice 快用完
  await f.step();       // r1
  f.site.users[1].balance = 60; // bob 在 r2 前后触发快用完（第一次判成快用完是 r2）
  await f.step();       // r2
  f.site.users[2].balance = 60; // carol 在 r3 触发
  await f.step();       // r3：alice 满 30 分钟，推（上一条用户提醒是这一刻）
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].body, /用户：alice /);
  assert.ok(!f.sent[0].body.includes("bob") && !f.sent[0].body.includes("carol"));
  await f.step();       // r4：bob 满 30 分钟的是 r5，这里都还不到
  await f.step();       // r5：bob 满 30 分钟，但上一条推出去才 20 分钟：攒着
  assert.equal(f.sent.length, 1, "上一条推出去不满 30 分钟：攒着不推");
  f.ops = f.newOps();   // 重启：攒着的状态（第一次快用完的时刻、上一条推出去的时刻）都在库里
  await f.step();       // r6：carol 也满了，上一条推出去 30 分钟：合成一条
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].title, "【重点用户快用完】bob 等 2 位", "bob、carol 合成一条");
  assert.match(f.sent[1].body, /用户：bob /);
  assert.match(f.sent[1].body, /用户：carol /);
  await f.step(); await f.step();
  assert.equal(f.sent.length, 2, "之后不重复");
});

test("防刷屏：余额用完插队时，带上已经满足 30 分钟、攒着的快用完，合成同一条", async (t) => {
  const f = makeSite(t, calmUsers(), { rules: { renotifyHours: 0 } });
  await toFirstSoon(f); // r0
  await f.step();       // r1
  f.site.users[1].balance = 60;
  await f.step();       // r2：bob 开始
  f.site.users[2].balance = 60;
  await f.step();       // r3：alice 推（第一条）；carol 开始
  await f.step();       // r4
  assert.equal(f.sent.length, 1);
  f.site.users[3].balance = 0; // dave 余额用完
  await f.step();       // r5：bob 已满 30 分钟（攒着），carol 才 20 分钟；dave 插队，带上 bob，不带 carol
  assert.equal(f.sent.length, 2, titles(f).join("\n"));
  assert.equal(f.sent[1].title, "【重点用户余额用完】dave 等 2 位");
  const lines = f.sent[1].body.split("\n").filter((line) => line.startsWith("用户："));
  assert.match(lines[0], /^用户：dave /, "余额用完的排在前面");
  assert.match(lines[1], /^用户：bob /);
  assert.equal(lines.length, 2, "carol 才满 20 分钟，不带");
  await f.step(); await f.step(); // r6：carol 满 30 分钟，但上一条（r5）才推出去 10 分钟：攒着；r7 同
  assert.equal(f.sent.length, 2, "carol 攒着");
  await f.step(); // r8：上一条推出去满 30 分钟：carol 自己推
  assert.equal(f.sent.length, 3);
  assert.match(f.sent[2].title, /^【重点用户快用完】carol /);
});

test("防刷屏：重启以后接着算——第一次判成快用完的时刻在库里，重启不重新计，也不提前推", async (t) => {
  const f = makeSite(t, calmUsers(), { rules: { renotifyHours: 0 } });
  const t0 = await toFirstSoon(f);
  await f.step();
  f.ops = f.newOps(); // 重启
  await f.step(); // t0 + 20
  assert.equal(f.sent.length, 0);
  assert.equal((await f.store.getAlertStates("own1")).get(1).soonSince, t0, "时刻没变");
  f.ops = f.newOps();
  await f.step(); // t0 + 30：满了，推
  assert.equal(f.sent.length, 1);
});

test("自动重点名单等 7 天数据，按日均消费从高到低排", async (t) => {
  const f = makeSite(t, crowd());
  const read = () => currentUserSelection(f.rt, f.store, own.id, f.clock.now);
  const empty = { ready: false, stationId: own.id, mode: "auto", revision: 0, userIds: [], big: [], inactiveSaved: [] };
  assert.deepEqual(await read(), empty, "一轮都没跑");
  await f.step();
  assert.deepEqual(await read(), empty, "回补才补了 3 天");
  for (let run = 0; run < 2; run += 1) await f.step();
  const half = await read();
  assert.equal(half.ready, true, "补到 7 个整天（第 3 轮 9 天）就能算");
  assert.deepEqual(half.big.slice(0, 2).map((user) => user.username), ["big1", "big2"], "每天花得多的在前（big1 日均 120、big2 72）");
  assert.ok(half.big.length >= 3);
});

test("保存名单同时更新用户视图和本地页面，保留消费缓存及仍在名单里的计时", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(6);
  const previous = await pageOf(f);
  const priorHours = f.store.calls.listUsageHours;
  const priorRequests = f.site.requests.length;
  for (const id of [1, 2]) await f.store.saveAlertState(own.id, id, { level: 1, notifiedAt: 7, soonSince: 9, lastBalanceUsd: 10 });
  await f.store.saveProgress(own.id, { alertPushedMs: 11 });
  const result = await saveUserSelection(f.rt, f.store, own, { mode: "manual", revision: 0, userIds: [2, 31] }, f.clock.now);
  assert.deepEqual(result.big.map(({ id }) => id), [2, 31]);
  assert.deepEqual(f.rt._userOpsView.bigIds, [2, 31]);
  assert.equal(f.rt._userOpsView.users.get(1).big, false);
  const page = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.deepEqual(page.big, { ready: true, mode: "manual", revision: 1, ids: [2, 31], count: 2 });
  assert.equal(page.summary.weekCost, previous.summary.weekCost);
  for (const scope of ["", "&scope=", "&scope=all"]) {
    assert.deepEqual(usersResponse(page, new URLSearchParams(`big=1&sort=user${scope}`)).list.rows.map(({ id }) => id), [2, 31]);
  }
  assert.deepEqual(usersResponse(page, new URLSearchParams("big=1&scope=active30")).list.rows.map(({ id }) => id), [2]);
  const states = await f.store.getAlertStates(own.id);
  assert.deepEqual([states.get(1).soonSince, states.get(2).soonSince, states.get(1).notifiedAt], [null, 9, 7]);
  assert.equal((await f.store.getProgress(own.id)).alertPushedMs, 11);
  assert.equal(f.store.calls.listUsageHours, priorHours);
  assert.equal(f.site.requests.length, priorRequests);
});

test("运行中的旧告警看到名单变更后，不能推送或写回移出用户的计时；重启后保留自选空名单", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(24.5);
  const readAlerts = t.mock.method(f.store, "getAlertStates");
  const readSelection = f.store.getSelection.bind(f.store);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let held = false;
  t.mock.method(f.store, "getSelection", async (id) => {
    // 视图发布后，页面回填先读名单，此时本轮告警尚未进入写入队列。
    if (!held && f.rt._userOpsView?.at === f.clock.now) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return readSelection(id);
  });
  await f.store.saveAlertState(own.id, 1, { level: 0, soonSince: f.clock.now - 31 * MIN, lastBalanceUsd: 100 });
  const pending = f.step();
  await entered.promise;
  const previousSends = f.sent.length;
  const selection = await saveUserSelection(f.rt, f.store, own, { mode: "manual", revision: 0, userIds: [] }, f.clock.now)
    .finally(release.resolve);
  assert.deepEqual(selection.big, []);
  assert.deepEqual(f.rt._userOpsView.bigIds, []);
  await pending;
  assert.equal(f.sent.length, previousSends);
  assert.equal(readAlerts.mock.callCount(), 0, "旧视图在读取提醒状态前就被跳过");
  assert.equal((await f.store.getAlertStates(own.id)).get(1).soonSince, null);
  const restarted = { store: f.rt.store };
  const ops = createUserOps(restarted, { store: f.store, send: async () => assert.fail("空名单没有提醒对象") });
  await ops.runOnce({ force: true });
  assert.equal(ops.getView().bigMode, "manual");
  assert.deepEqual(ops.getView().bigIds, []);
  assert.equal((await currentUserSelection(restarted, f.store, own.id, f.clock.now)).revision, 1);
});

test("历史计算进行中保存自选名单，较晚发布的视图仍使用最新修订号", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(1);
  const original = f.store.listBalancePoints.bind(f.store);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(f.store, "listBalancePoints", async (...args) => {
    entered.resolve();
    await release.promise;
    return original(...args);
  });
  const pending = f.step();
  await entered.promise;
  await saveUserSelection(f.rt, f.store, own, { mode: "manual", revision: 0, userIds: [31] }, f.clock.now);
  release.resolve();
  await pending;
  assert.deepEqual(f.ops.getView().bigIds, [31]);
  assert.equal(f.ops.getView().bigRevision, 1);
  assert.equal(f.ops.getView().users.get(1).big, false);
  assert.equal(f.ops.getView().users.get(31).big, true);
});

test("预收「比 7 天前」：快照满 7 天才有；7 天前的预收 = 那一刻每个用户最后一次记下的余额加起来（管理员不算）", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(30);
  const early = await pageOf(f);
  assert.equal(early.ready.prepaidCompare, false);
  assert.equal(early.summary.prepaidAgo, null);
  await f.stepsTo(8 * 24);
  const page = await pageOf(f);
  assert.equal(page.ready.prepaidCompare, true);
  // 起点后 24 小时（= 现在往前 7 天）：big1 280−120、big2 280−72、十位中等用户各 5000−48、small 3−2.4、idle 0
  assert.ok(Math.abs(page.summary.prepaidAgo - (160 + 208 + 10 * 4952 + 0.6)) < 0.01, String(page.summary.prepaidAgo));
  assert.ok(page.summary.prepaid < page.summary.prepaidAgo, "余额一直在降");
});

test("删除自营站点（或改地址）时正在跑的那一轮：迟到的写不会把数据写回来，下一轮从头来", async (t) => {
  const f = makeSite(t, crowd());
  f.rt.pool = {};
  f.rt._userOpsStore = f.store;
  await f.step();
  await saveUserSelection(f.rt, f.store, own, { mode: "manual", revision: 0, userIds: [1] }, f.clock.now);
  const another = { ...own, id: "own2" };
  await f.store.saveDirectory(another.id, [{ id: 1, username: "different-user", role: 1, status: 1 }], f.clock.now);
  f.rt.store.list = () => [another];
  assert.deepEqual((await currentUserSelection(f.rt, f.store, another.id, f.clock.now)).big, []);
  assert.equal((await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now })).users[0].big, false);
  f.rt.store.list = () => [own];
  assert.ok((await f.store.listUsageHours("own1", 0)).length > 0);
  let release;
  f.site.gate = new Promise((resolve) => { release = resolve; });
  const running = f.step(); // 对自营站点的第一个请求挂住
  await new Promise((resolve) => setTimeout(resolve, 20));
  await forgetUserOps(f.rt, "own1");
  release();
  assert.deepEqual(await running, { skipped: "changed" }, "站点没了，这一轮结束，不记成错误");
  assert.equal((await f.store.listUsageHours("own1", 0)).length, 0);
  assert.equal((await f.store.listBalancePoints("own1", 0)).size, 0);
  assert.equal(await f.store.getProgress("own1"), null, "进度行没有被写回来（写回来的话回补目标是空的，一路往 1970 年读）");
  assert.deepEqual(await f.store.getSelection(own.id), { mode: "auto", revision: 0, userIds: [] });
  assert.equal(f.ops.getView(), null);
  f.site.gate = null;
  const next = await f.step();
  assert.equal(next.backfill.steps, 3, "下一轮从头回补");
  assert.ok((await f.store.getProgress("own1")).backfillTargetMs > START - 91 * 24 * H);
  assert.equal(f.ops._state.lastUsers.length, f.site.users.length, "用户列表是新读的");
});

test("回补进度行只有半截（回补目标是空的）：重新初始化，不会一路往 1970 年读", async (t) => {
  const f = makeSite(t, crowd());
  await f.store.saveProgress("own1", { backfillCursorMs: START, balanceSyncedMs: START });
  const out = await f.step();
  assert.equal(out.backfill.steps, 3);
  const progress = await f.store.getProgress("own1");
  assert.ok(progress.backfillTargetMs > START - 91 * 24 * H && progress.backfillTargetMs < START - 89 * 24 * H, String(progress.backfillTargetMs));
  assert.equal(f.count("/api/data/users?day"), 3);
});

test("首次用量失败时不建回补游标，恢复后补齐中间经过的小时", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "alice", balance: 500, burn: 1 }]);
  f.site.softUsage = true;
  const failed = await f.step(), missedAt = f.clock.now;
  assert.equal(failed.backfill.steps, 0);
  const first = await f.store.getProgress(own.id);
  assert.equal(first.usageSyncedMs, null);
  assert.equal(first.backfillCursorMs, null);
  f.site.softUsage = false;
  f.clock.now += 5 * H;
  await f.step();
  const progress = await f.store.getProgress(own.id);
  assert.equal(progress.backfillStartedMs, progress.usageSyncedMs);
  const hour = Math.floor(missedAt / H) * H;
  const usage = await f.store.listUsageHours(own.id, hour, hour + 5 * H);
  assert.deepEqual(usage.map((row) => row.hourMs).sort((a, b) => a - b), Array.from({ length: 5 }, (_, i) => hour + i * H));
});

test("跨零点用本地统计重建用户页，回补期只读已覆盖的近几天", async (t) => {
  const f = makeSite(t, crowd());
  await f.step();
  const before = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(before.today, "2026-11-01");
  const listHours = f.store.listUsageHours.bind(f.store), starts = [];
  t.mock.method(f.store, "listUsageHours", (id, from, to) => { starts.push(from); return listHours(id, from, to); });
  const requests = f.site.requests.length;
  f.clock.now = Date.parse("2026-11-02T00:01:00+08:00");
  const after = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(after.today, "2026-11-02");
  assert.equal(after.basicOnly, undefined);
  assert.ok(after.users.length);
  assert.equal(f.site.requests.length, requests);
  assert.equal(starts.length, 1);
  assert.ok(starts[0] >= f.ops.getView().backfill.cursorMs);
});

test("用户页跨日重建期间切站或清理同站数据，抽屉不读旧站明细", async (t) => {
  const f = makeSite(t, crowd());
  await f.step();
  f.rt._userOpsStore = f.store;
  const nextDay = dayStartInTz(shiftDayLabel(dayKeyInTz(f.clock.now, businessTimeZone()), 1), businessTimeZone()) + MIN;
  const readHours = t.mock.method(f.store, "listUserUsageHours", async () => assert.fail("不应读旧站用户用量"));
  const original = f.store.listUsageHours.bind(f.store);
  t.mock.method(f.store, "listUsageHours", async (...args) => {
    const rows = await original(...args);
    await forgetUserOps(f.rt, own.id);
    return rows;
  });
  const detail = await userDetail(f.rt, f.ops, f.store, 1, { now: nextDay });
  assert.deepEqual(detail, { starting: true });
  assert.equal(readHours.mock.callCount(), 0);
  assert.equal(f.rt._userOpsPageCache, null, "旧视图不写回");
});

test("今日实时覆盖跨整点用于充值段的余额预测，历史水位仍保持原值", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "alice", balance: 12, burn: 6 }]);
  await f.step();
  const old = (await f.store.getProgress(own.id)).usageSyncedMs;
  const hour = Math.floor(old / H) * H + H;
  f.clock.now = hour + 40 * MIN;
  const points = [[hour - 25 * H, 5], [hour - 5 * MIN, 5], [hour + 10 * MIN, 12]];
  f.ops._state.runwayInputs.set(1, { points });
  await f.ops.refreshLive();
  const live = f.rt._userOpsToday;
  const hours = new Map(live.rows.map(({ hourMs, quota }) => [hourMs, quota / live.quotaPerUnit]));
  const input = { points: [...points, [f.clock.now, f.site.users[0].balance]], hours, now: f.clock.now, level1Days: f.ops.getView().level1Days };
  const expected = userRunway({ ...input, syncedMs: live.at });
  assert.ok(expected.burnPerDay > userRunway({ ...input, syncedMs: old }).burnPerDay);
  assert.equal(f.ops.getView().users.get(1).burnPerDay, expected.burnPerDay);
  assert.equal((await f.store.getProgress(own.id)).usageSyncedMs, old);
});

test("目录有 5000 人时先核对剩余分页配额，冷目录也不启动读不完的翻页", async (t) => {
  const f = makeSite(t, []);
  for (let i = 0; i < 180; i += 1) noteOwnRequest("https://own.test/api/other", { status: 200, now: f.clock.now });
  const original = globalThis.fetch;
  let pages = 0;
  t.mock.method(globalThis, "fetch", async (url, ...args) => {
    if (new URL(url).pathname !== "/api/user/") return original(url, ...args);
    pages += 1;
    return Response.json({ success: true, data: { total: 5000, items: Array.from({ length: 100 }, (_, id) => ({
      id: id + 1, username: `member${id}`, role: 1, status: 1, quota: 0, used_quota: 0,
    })) } });
  });
  const cold = await f.ops.refreshLive();
  assert.deepEqual(cold.errors, ["users:USER_DATA_BUSY"]);
  assert.equal(pages, 1, "从第一页获知人数后停止，不消耗余下的分页额度");
  assert.equal(await f.store.getDirectory(own.id), null);
  f.rt._userOpsDirectory = { stationId: own.id, users: new Array(5000), at: f.clock.now };
  assert.deepEqual(await f.ops.refreshLive(), { skipped: "budget" });
  assert.equal(pages, 1);
});

test("一直在充小额：余额每小时都在涨、预计天数一直在提醒线以内，不会每小时推一次", async (t) => {
  const f = makeSite(t, crowd());
  await f.stepsTo(25);
  assert.equal(f.sent.length, 1);
  for (let hour = 0; hour < 22; hour += 1) {
    for (let n = 0; n < 6; n += 1) await f.step();
    f.site.users[0].balance += 6; // big1 每小时花 5，充 6：余额涨，预计天数还在 3 天以内
  }
  assert.equal(f.sent.length, 1, f.sent.map((item) => item.title).join("\n"));
});

test("手动首次同步只读名单，重启仍能看到名单和余额，历史统计每 10 分钟更新", async (t) => {
  const f = makeSite(t, crowd());
  assert.deepEqual(await f.ops.syncDirectory(), {});
  assert.deepEqual(f.site.requests, ["/api/user/self", "/api/user/"]);
  assert.equal(f.store.calls.listUsageHours, 0);
  const directory = await f.store.getDirectory(own.id);
  assert.equal(directory.at, f.clock.now);
  assert.equal(directory.users.length, 15);
  assert.deepEqual(directory.users.find((user) => user.role >= 10), { id: 99, username: "root", role: 100, status: 1 }, "管理员只存目录身份");

  const restarted = { store: f.rt.store };
  const restartedOps = createUserOps(restarted, { store: f.store });
  const readDirectory = t.mock.method(f.store, "getDirectory");
  const basic = await localUsersPage(restarted, restartedOps, f.store, { now: f.clock.now });
  assert.equal(basic.basicOnly, true);
  assert.equal(basic.users.find((row) => row.username === "big1").balanceUsd, 280);
  assert.equal(usersResponse(basic, new URLSearchParams()).list.total, 14);
  await localUsersPage(restarted, restartedOps, f.store, { now: f.clock.now });
  assert.equal(readDirectory.mock.callCount(), 1, "连续读取冷启动页面只查一次目录");
  assert.equal(f.store.calls.listUsageHours, 0, "冷首屏不读小时表");
  assert.deepEqual(f.site.requests, ["/api/user/self", "/api/user/"]);

  await f.step();
  const after = f.site.requests.length;
  assert.equal((await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now })).basicOnly, undefined);
  f.clock.now += 5 * MIN;
  assert.equal((await f.ops.runOnce()).liveOnly, true);
  assert.deepEqual(f.site.requests.slice(after), ["/api/user/self", "/api/user/", "/api/data/users?day"]);
  f.clock.now += 5 * MIN;
  assert.equal((await f.ops.runOnce()).backfill.steps, 3);
});

test("目录读库期间优先使用采集到的新目录，站点清理后不回填旧目录", async () => {
  const old = { stationId: own.id, at: START, users: [] };
  const latest = { ...old, at: START + MIN };
  const read = Promise.withResolvers();
  const store = { getDirectory: () => read.promise, deleteStation: async () => {} };
  const rt = { store: { list: () => [own] }, _userOpsStore: store };
  const reading = userDirectoryOf(rt, store, own.id);
  rt._userOpsDirectory = latest;
  read.resolve(old);
  assert.equal(await reading, latest);
  assert.equal(rt._userOpsDirectory, latest);

  rt._userOpsDirectory = null;
  const readingBeforeForget = userDirectoryOf(rt, store, own.id);
  await forgetUserOps(rt, own.id);
  await readingBeforeForget;
  assert.equal(rt._userOpsDirectory, null);
});

test("余额按刷新间隔自动更新，绕过旧名单缓存，首页和客户详情读到同一份新余额", async (t) => {
  const f = makeSite(t, crowd(), { settings: { refreshIntervalSec: 30 } });
  f.ops = createUserOps(f.rt, { store: f.store, now: () => f.clock.now });
  t.mock.method(Date, "now", () => f.clock.now + 5); // 名单请求比轮询开始晚几毫秒，下一轮也要真读。
  await f.step();
  const user = f.site.users.find((item) => item.id === 1);
  const before = f.site.requests.length, reads = f.store.calls.listUsageHours, snapshots = f.store.calls.addBalancePoints;
  user.balance = 123.45;
  f.clock.now += 15000;
  assert.deepEqual(await f.ops.runOnce(), { skipped: "interval" });
  f.clock.now += 15000;
  assert.equal((await f.ops.runOnce()).liveOnly, true);
  assert.deepEqual(f.site.requests.slice(before), ["/api/user/self", "/api/user/", "/api/data/users?day"], "批量读取名单和今日消费，不触发历史回补");
  const page = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(page.users.find((item) => item.id === 1).balanceUsd, 123.45);
  assert.equal(page.balanceSyncedMs, f.clock.now);
  assert.equal(page.refreshIntervalMs, 30000);
  const detail = await userDetail(f.rt, f.ops, f.store, 1, { now: f.clock.now });
  assert.equal(detail.user.balanceUsd, 123.45);
  assert.equal(f.store.calls.listUsageHours, reads, "自动刷新复用消费数据，没有读整段小时历史");
  assert.equal(f.store.calls.addBalancePoints, snapshots, "长期快照仍按原来的 10 分钟写入");
});

test("分钟同步不因定时器几毫秒的偏差漏掉一轮", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "alice", balance: 100, burn: 1 }]);
  f.clock.now += 123;
  await f.ops.runOnce();
  f.clock.now += MIN - 1;
  assert.equal((await f.ops.runOnce()).liveOnly, true);
});

test("今天消费和余额自动同步：更新排名、今日合计和详情，不读取历史表", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "older", balance: 100, burn: 5 }, { id: 2, username: "today", balance: 100, burn: 1 }]);
  await f.step();
  const first = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  const historyReads = f.store.calls.listUsageHours;
  const before = f.site.requests.length;
  f.site.users[1].burn = 20;
  f.clock.now += MIN;
  await f.ops.runOnce();
  const page = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  const rows = usersResponse(page, new URLSearchParams("sort=today&dir=desc")).list.rows;
  assert.equal(rows[0].username, "today");
  assert.ok(rows[0].today > first.users.find((row) => row.id === 2).today);
  assert.equal(page.todaySyncedMs, f.clock.now);
  assert.equal(page.summary.todayCost, page.users.reduce((sum, row) => sum + row.today, 0));
  assert.equal(f.store.calls.listUsageHours, historyReads);
  assert.equal(f.site.requests.length - before, 3, "用户数量不改变这一轮批量请求的数量");
  const detail = await userDetail(f.rt, f.ops, f.store, 2, { now: f.clock.now });
  assert.equal(detail.user.today, rows[0].today);
});

test("跨天只统计新一天；消费同步失败保留旧消费，成功的余额仍更新", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "alice", balance: 100, burn: 2 }]);
  const tz = businessTimeZone(), next = shiftDayLabel(dayKeyInTz(f.clock.now, tz), 1);
  f.clock.now = dayStartInTz(next, tz) - MIN;
  await f.ops.runOnce();
  const yesterday = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  f.clock.now += 2 * MIN;
  await f.ops.runOnce();
  const today = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(today.today, next);
  assert.equal(today.users[0].today, 2);
  assert.ok(yesterday.users[0].today > today.users[0].today);
  f.site.softUsage = true;
  f.site.users[0].balance = 40;
  f.clock.now += MIN;
  await f.ops.refreshLive();
  const partial = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(partial.users[0].balanceUsd, 40);
  assert.equal(partial.todaySyncedMs, today.todaySyncedMs);
  assert.equal(partial.users[0].today, 2);
  assert.equal(partial.syncErrors.length, 1);
});

test("手动刷新不等待历史计算，并在同一分钟内真正同步新数据", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "alice", balance: 100, burn: 1 }]);
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const original = f.store.listUsageHours.bind(f.store);
  t.mock.method(f.store, "listUsageHours", async (...args) => { entered(); await gate; return original(...args); });
  const history = f.ops.runOnce();
  await started;
  try {
    f.site.users[0].balance = 42;
    f.clock.now += 1;
    const result = await f.ops.refreshLive();
    assert.equal(result.liveOnly, true);
    const page = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
    assert.equal(page.users[0].balanceUsd, 42);
    assert.ok(page.users[0].today > 0);
  } finally { release(); await history; }
});

test("重点用户余额用完：一分钟后的自动余额轮询当轮提醒，重读不重复提醒", async (t) => {
  const f = makeSite(t, crowd(), { rules: { onUserEta: false } });
  await f.stepsTo(25);
  assert.equal(f.sent.length, 0);
  const before = f.site.requests.length, reads = f.store.calls.listUsageHours;
  f.site.users.find((item) => item.id === 1).balance = 0;
  f.clock.now += MIN;
  const out = await f.ops.runOnce();
  assert.equal(out.liveOnly, true);
  assert.equal(out.alerts.pushed, 1);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].title, /余额用完/);
  assert.deepEqual(f.site.requests.slice(before), ["/api/user/self", "/api/user/", "/api/data/users?day"]);
  assert.equal(f.store.calls.listUsageHours, reads);
  const page = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(page.users.find((item) => item.id === 1).status, "empty");
  f.clock.now += MIN;
  await f.ops.runOnce();
  assert.equal(f.sent.length, 1);
});

test("自动余额读取失败保留旧余额和读取时刻，关闭读取以后不再请求自营站点", async (t) => {
  const f = makeSite(t, crowd());
  await f.step();
  const first = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  f.site.soft = true;
  f.clock.now += MIN;
  assert.equal((await f.ops.runOnce()).errors.length, 2);
  const failed = await localUsersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  assert.equal(failed.balanceSyncedMs, first.balanceSyncedMs);
  assert.equal(failed.users[0].balanceUsd, first.users[0].balanceUsd);
  f.rt.store.settings.userOpsEnabled = false;
  const before = f.site.requests.length;
  f.clock.now += MIN;
  assert.deepEqual(await f.ops.runOnce(), { skipped: "off" });
  assert.equal(f.site.requests.length, before);
});

test("重点用户快用完的提醒天数是自己的（rules.userEtaDays），和上游的提醒天数（etaDays）各设各的", async (t) => {
  const tight = makeSite(t, crowd(), { rules: { etaDays: 30, userEtaDays: 0.5 } }); // 上游设得很宽，重点用户设得很紧
  await tight.stepsTo(25);
  assert.equal(tight.sent.length, 0, "big1 还够约 1.3 天，没进 0.5 天，不推");
  assert.equal(tight.ops.getView().level1Days, 0.5);
  const wide = makeSite(t, crowd(), { rules: { etaDays: 0.5, userEtaDays: 3 } }); // 反过来
  await wide.stepsTo(25);
  assert.equal(wide.sent.length, 1, "上游设得再紧，重点用户照自己的 3 天");
  assert.equal(wide.ops.getView().level1Days, 3);
});

test("只有两档：快用完、余额用完；先推了「快用完」，之后余额变 0，当轮就推「余额用完」，不用等 24 小时", async (t) => {
  const sent = [];
  const send = async (list, title, body) => { sent.push({ title, body }); return [{ ok: true }]; };
  const f = makeSite(t, bigPair(), { send, rules: { renotifyHours: 0 } });
  await f.stepsTo(26);
  assert.ok(sent.some((item) => /^【重点用户快用完】big2 可用约 \d+ 小时$/.test(item.title)), sent.map((item) => item.title).join("\n")); // 还够 1.4 天，在提醒线（这里设的 3 天）以内
  const before = sent.length;
  f.site.users[1].balance = 0.0001; // 下一步降到 0
  await f.step();
  assert.equal(sent.length, before + 1, "余额变 0 的这一轮就推了");
  assert.equal(sent.at(-1).title, "【重点用户余额用完】big2");
  assert.equal((await f.store.getAlertStates("own1")).get(2).level, 2);
  await f.step();
  assert.equal(sent.length, before + 1, "同一档不重复");
});

// ===== v8：分组、累计消费、新消费用户、已流失、用户表分页 =====
test("整页：分组和累计消费来自用户列表；第一次花钱在近 7 天的算新消费用户（累计消费 = 这段数据里的消费），以前花过的老用户不算", async (t) => {
  const since = START - 3 * 24 * H;
  const f = makeSite(t, [
    ...crowd().filter((user) => user.id !== 1),
    { id: 1, username: "big1", balance: 5000, burn: 5, group: "vip", used: 99999 }, // 一直在花，累计消费远大于这段数据里的
    { id: 40, username: "fresh", balance: 100, burn: 2, since, used: "auto", group: "enterprise" }, // 3 天前第一次花钱
    { id: 41, username: "comeback", balance: 100, burn: 2, since, used: 5000 }, // 数据里 3 天前开始花，但累计消费 5000：以前花过
  ]);
  for (let run = 0; run < 32; run += 1) await f.step();
  const page = await pageOf(f);
  const row = (name) => page.users.find((item) => item.username === name);
  assert.deepEqual([row("big1").group, row("fresh").group, row("big1").usedUsd], ["vip", "enterprise", 99999]);
  assert.deepEqual([row("fresh").isNew, row("fresh").status, row("comeback").isNew, row("big1").isNew], [true, "new", false, false]);
  assert.deepEqual([page.summary.weekNewUsers, page.summary.newUsers30], [1, 1], "只有 fresh：crowd 里的其他人一开始就在花（第一次花钱在 90 天前）");
  assert.deepEqual(page.trend.filter((day) => day.newUsers > 0).map((day) => day.newTop.map((item) => item.username)), [["fresh"]]);
  // 分组：筛选的下拉列表按近 7 天消费从高到低排
  const response = usersResponse(page, new URLSearchParams("scope=all"));
  assert.deepEqual(response.list.groups, ["default", "vip", "enterprise"]);
  assert.equal(response.users, undefined);
});

test("整页：用户表在服务端筛选、分页——范围、重点、状态、分组、搜索、排序都在接口里，一页 50 个，合计行只算筛出来的", async (t) => {
  const many = Array.from({ length: 70 }, (_, index) => ({ id: 100 + index, username: `m${String(index).padStart(2, "0")}`, balance: 5000, burn: 0.05 + index / 1000, group: index % 2 ? "vip" : "default" }));
  const f = makeSite(t, [...crowd(), ...many, { id: 200, username: "quiet", balance: 5, burn: 0 }]);
  for (let run = 0; run < 32; run += 1) await f.step();
  const page = await pageOf(f);
  const ask = (query) => usersResponse(page, new URLSearchParams(query)).list;
  const first = ask("");
  assert.deepEqual([first.rows.length, first.total, first.pages, first.pageSize], [50, 83, 2, 50], "默认范围：近 30 天有消费的（crowd 里 13 位在花钱的 + 70 位），不含 quiet、idle 这类没消费的");
  assert.equal(first.counts.scope.all, 85);
  assert.equal(ask("scope=all").total, 85);
  assert.ok(first.rows.every((row, i) => i === 0 || first.rows[i - 1].today >= row.today), "默认按今天消费从高到低");
  assert.ok(ask("sort=balance&dir=asc").rows.every((row, i, arr) => i === 0 || arr[i - 1].balanceUsd <= row.balanceUsd), "余额排序仍可手动选择");
  assert.deepEqual(ask("sort=week&dir=desc").rows.map((row) => row.username).slice(0, 2), ["big1", "big2"], "消费排序仍可手动选择");
  const second = ask("page=2");
  assert.equal(second.rows.length, 33);
  assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.id)).size, 83, "两页没有重复");
  const vip = ask("group=vip");
  assert.deepEqual([vip.total, vip.rows.every((row) => row.group === "vip")], [35, true]);
  assert.equal(vip.totals.count, 35);
  assert.ok(Math.abs(vip.totals.week - vip.rows.reduce((sum, row) => sum + row.week, 0)) < 1e-6);
  assert.equal(ask("q=m07").total, 1);
  assert.equal(ask("big=1").total, page.big.count);
  assert.equal(ask("sort=user&dir=asc").rows[0].username, "big1");
  assert.equal(page.users.length, 85, "整页里全部的行还在内存里，给抽屉和概览用");
});

test("整页：已流失——前 30 天花过钱、近 7 天一分没花；只在更早以前花过的不算", async (t) => {
  const f = makeSite(t, [
    ...crowd(),
    { id: 50, username: "gone", balance: 5000, burn: 3, until: START - 25 * 24 * H }, // 25 天前停的
    { id: 51, username: "longgone", balance: 5000, burn: 3, until: START - 50 * 24 * H },
  ]);
  for (let run = 0; run < 32; run += 1) await f.step();
  const page = await pageOf(f);
  const row = (name) => page.users.find((item) => item.username === name);
  assert.equal(page.ready.churn, true);
  assert.deepEqual([row("gone").status, row("longgone").status], ["churned", null]);
  const counts = usersResponse(page, new URLSearchParams("scope=all")).list.counts;
  assert.equal(counts.only.churned, 1);
});

// ===== v8 流失页签（server/user-ops-churn.js）=====
const flowRow = (username, model, usd, extra = {}) => ({ username, use_group: "default", model_name: model, channel_id: 1, channel_name: "渠道一", token_used: 10, count: 2, quota: Math.round(usd * QUOTA_PER_UNIT), ...extra });
// 一位用户（drop）在今天（业务时区 11-02）0 点以后一分钱没花，之前一直每小时 5 美元；别人照常
const churnUsers = () => [...crowd().filter((user) => user.id !== 2), { id: 2, username: "drop", balance: 5000, burn: 5, until: Date.parse("2026-11-01T15:59:59Z") }];
const churnPage = (f, query = "", readModels = false) => churnResponse(f.rt, f.ops, f.store, new URLSearchParams(query), { now: f.clock.now, readModels });

test("流失页：今天明显少了——读库里过去 7 天同一时段的小时用量，同轮筛选和翻页复用分类", async (t) => {
  const f = makeSite(t, churnUsers());
  assert.equal((await churnPage(f)).starting, true, "后台还没读到过数");
  await f.stepsTo(10.5); // 业务时区 06:30：昨天已经结束 6 小时，可以按天记下来
  const first = f.store.calls.usageRowsRead;
  const page = await churnPage(f);
  const readFirst = f.store.calls.usageRowsRead - first;
  assert.equal(page.ready.today, true);
  const drop = page.list.rows.find((row) => row.username === "drop");
  assert.ok(drop, JSON.stringify(page.list.rows.map((row) => [row.username, row.status])));
  assert.deepEqual([drop.status, Math.round(drop.before), drop.after, Math.round(drop.loss)], ["todayLow", 30, 0, 120], "平时 0 点到 6 点 $30 → 今天 $0；一天少花 5 × 24 = 120");
  assert.equal(page.list.rows.some((row) => row.username === "big1"), false, "照常花的不在表里");
  const second = f.store.calls.usageRowsRead;
  await churnPage(f, "only=todayLow&page=2");
  assert.equal(f.store.calls.usageRowsRead, second, "同一轮筛选和翻页直接用缓存");
  assert.ok(readFirst > 7 * 24 * 10, "第一次读了过去 7 天的小时行");
  assert.deepEqual(page.summary.down.count, 0);
});

test("流失页读取期间缓存被清理或自营站被删除，返回就绪状态而非 500", async (t) => {
  const f = makeSite(t, churnUsers());
  await f.stepsTo(10.5);
  const original = f.store.listUsageHours.bind(f.store);
  t.mock.method(f.store, "listUsageHours", async (...args) => {
    const rows = await original(...args);
    f.rt._userOpsPageCache = null;
    return rows;
  });
  assert.deepEqual(await churnPage(f), { starting: true });
  t.mock.method(f.store, "listUsageHours", original);
  await f.step();
  f.rt._userOpsChurnView = null;
  t.mock.method(f.store, "listUsageHours", async (...args) => {
    const rows = await original(...args);
    f.rt.store.list = () => [];
    return rows;
  });
  assert.deepEqual(await churnPage(f), { unset: true });
});

test("流失页读取主要模型期间同站刷新分类，不丢掉模型", async (t) => {
  const f = makeSite(t, churnUsers());
  await f.stepsTo(10.5);
  f.site.flow = [flowRow("drop", "gpt-4o", 100)];
  const fetching = Promise.withResolvers(), release = Promise.withResolvers();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).pathname === "/api/data/flow") { fetching.resolve(); await release.promise; }
    return fetch(input, init);
  });
  const before = f.rt._userOpsPageCache;
  const reading = churnPage(f, "", true);
  await fetching.promise;
  try {
    f.clock.now += MIN;
    await f.ops.refreshLive();
    assert.notEqual(f.rt._userOpsPageCache, before);
  } finally { release.resolve(); }
  const page = await reading;
  assert.equal(page.starting, undefined);
  assert.equal(page.list.rows.find((row) => row.username === "drop").model, "gpt-4o");
});

test("流失页在回补中使用实际连续覆盖的整天，回流保留 37 天门槛", async (t) => {
  const f = makeSite(t, churnUsers());
  const tz = businessTimeZone();
  let completed = 0;
  for (const [runs, returned] of [[7, false], [15, true]]) {
    for (; completed < runs; completed += 1) await f.step();
    const page = await churnPage(f, "only=returned");
    const cursorMs = f.ops.getView().backfill.cursorMs;
    const today = dayKeyInTz(f.clock.now, tz);
    const cursorDay = dayStartInTz(dayKeyInTz(cursorMs, tz), tz);
    assert.equal(page.backfill.done, false);
    assert.equal(page.backfill.cursorMs, cursorMs);
    assert.equal(page.ready.available, (dayStartInTz(today, tz) - cursorDay) / (24 * H) - Number(cursorMs !== cursorDay));
    assert.equal(page.ready.today, true);
    assert.equal(page.ready.returned, returned);
    assert.equal(page.list.counts.only.returned, returned ? 0 : null);
  }
});

test("流失页：每位用户主要用的模型来自 /api/data/flow 一个请求，缓存 10 分钟；额度紧时不读、写 BUSY；读失败也不拦页面", async (t) => {
  const f = makeSite(t, churnUsers());
  f.site.flow = [flowRow("drop", "gpt-4o", 100), flowRow("drop", "claude", 30), flowRow("drop", "claude", 30, { channel_id: 2, channel_name: "渠道二" }), flowRow("big1", "gpt-4o", 5)];
  for (let run = 0; run < 32; run += 1) await f.step();
  const count = () => f.site.requests.filter((item) => item === "/api/data/flow").length;
  const before = count();
  const cached = await churnPage(f);
  assert.equal(cached.list.rows.find((row) => row.username === "drop").model, null);
  assert.equal(count(), before, "打开流失页不读取模型");
  const page = await churnPage(f, "", true);
  assert.equal(page.modelsError, null);
  assert.equal(page.list.rows.find((row) => row.username === "drop").model, "gpt-4o", "近 30 天花得最多：gpt-4o 100 比 claude 60 多（两个渠道的 claude 加起来）");
  assert.equal(count() - before, 1);
  assert.equal((await churnPage(f)).list.rows.find((row) => row.username === "drop").model, "gpt-4o");
  await churnPage(f, "", true);
  assert.equal(count() - before, 1, "10 分钟内再来：用缓存，不再读");
  await f.step(); // 10 分钟以后
  await churnPage(f, "", true);
  assert.equal(count() - before, 2);
  // 额度紧：不发请求
  const g = makeSite(t, churnUsers());
  g.site.flow = [flowRow("drop", "gpt-4o", 100)];
  for (let run = 0; run < 32; run += 1) await g.step();
  for (let n = 0; n < 220; n += 1) noteOwnRequest("https://own.test/api/x", { status: 200, now: g.clock.now });
  const flowBefore = g.site.requests.filter((item) => item === "/api/data/flow").length;
  const busy = await churnPage(g, "", true);
  assert.equal(busy.modelsError, "BUSY");
  assert.equal(busy.list.rows.find((row) => row.username === "drop").model, null, "主要用的模型写「—」，别的照常");
  assert.equal(g.site.requests.filter((item) => item === "/api/data/flow").length, flowBefore, "一个请求都没发");
  // 读失败
  const h = makeSite(t, churnUsers());
  h.site.flowFail = true;
  for (let run = 0; run < 32; run += 1) await h.step();
  const failed = await churnPage(h, "", true);
  assert.ok(failed.modelsError);
  assert.equal(failed.list.rows.find((row) => row.username === "drop").status, "todayLow");
  // 一直读不成（404、权限不够）：10 分钟内每分钟来取，也只去用户的站上读一次
  const flowCount = () => h.site.requests.filter((item) => item === "/api/data/flow").length;
  assert.equal(flowCount(), 1);
  for (let minute = 1; minute <= 9; minute += 1) { h.clock.now += MIN; await churnPage(h, "", true); }
  assert.equal(flowCount(), 1, "失败也挡 10 分钟");
  h.clock.now += MIN;
  await churnPage(h, "", true);
  assert.equal(flowCount(), 2, "过了 10 分钟再试一次");
});

test("流失页：没读到过数是 starting，没设置自营站点是 unset；过去 7 个整天没补全时今天明显少了不判（ready.today 是 false），别的照常", async (t) => {
  const f = makeSite(t, churnUsers());
  for (let run = 0; run < 2; run += 1) await f.step();
  const page = await churnPage(f);
  assert.deepEqual([page.ready.today, page.ready.churn, page.ready.down], [false, false, false]);
  assert.equal(page.list.counts.only.todayLow, null, "个数写「—」，不是 0");
  assert.deepEqual(page.summary.retention, null);
  const none = { store: { list: () => [], settings: {}, rules: {}, channels: [] } };
  assert.equal((await churnResponse(none, f.ops, f.store, new URLSearchParams())).unset, true);
});

test("流失页：用户数据超过 30 分钟没读到时，今天明显少了先不判（不会把所有人都标上）；恢复以后照常", async (t) => {
  const f = makeSite(t, churnUsers());
  await f.stepsTo(10.5);
  assert.equal((await churnPage(f)).list.rows.some((row) => row.status === "todayLow"), true);
  f.site.soft = true; // 用户列表、用量都读不到
  await f.stepsTo(13);
  assert.equal(f.ops.getView().fresh, false);
  const stale = await churnPage(f);
  assert.equal(stale.fresh, false);
  assert.equal(stale.ready.today, false);
  assert.equal(stale.sameUntilMs, null);
  assert.equal(stale.list.rows.some((row) => row.status === "todayLow"), false, "一个都没标");
  assert.equal(stale.list.counts.only.todayLow, null, "个数写「—」，不是 0");
  f.site.soft = false;
  await f.step();
  const back = await churnPage(f);
  assert.equal(back.ready.today, true);
  assert.equal(back.list.rows.find((row) => row.username === "drop")?.status, "todayLow");
});

test("停机跨两个业务日：手动刷新只更新今天，坏响应不越过缺口；重启后补齐每个小时且重复采集不叠加", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "before", balance: 5000, burn: 1 }]);
  await f.stepsTo(6);
  const watermark = (await f.store.getProgress(own.id)).usageSyncedMs;
  f.clock.now += 48 * H;
  const live = await f.ops.refreshLive();
  assert.equal(live.errors.length, 0);
  assert.equal((await f.store.getProgress(own.id)).usageSyncedMs, watermark);
  f.site.invalidUsage = true;
  const failed = await f.step();
  assert.ok(failed.errors.includes("usage:UPSTREAM_RESPONSE_INVALID"));
  assert.equal((await f.store.getProgress(own.id)).usageSyncedMs, watermark);
  assert.equal(f.ops.getView().backfill.core, false);
  f.site.invalidUsage = false;
  f.ops = f.newOps();
  await f.step();
  assert.equal((await f.store.getProgress(own.id)).usageSyncedMs, f.clock.now);
  const first = Math.floor(watermark / H) * H;
  const end = first + 48 * H;
  const rows = () => f.store.listUserUsageHours(own.id, "before", first, end);
  const expected = Array.from({ length: 48 }, (_, i) => ({ hourMs: first + i * H, quota: QUOTA_PER_UNIT }));
  assert.deepEqual(await rows(), expected);
  await f.step();
  assert.deepEqual(await rows(), expected);
});

test("确认没有用量的合法空数组可以推进历史进度", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "idle", balance: 10, burn: 0 }]);
  const result = await f.step();
  assert.deepEqual(result.errors, []);
  assert.equal((await f.store.getProgress(own.id)).usageSyncedMs, f.clock.now);
});

test("停机一周后按每轮三段追赶，进程重启从已提交的日期继续", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "active", balance: 5000, burn: 1 }]);
  await f.stepsTo(6);
  const previous = (await f.store.getProgress(own.id)).usageSyncedMs;
  f.clock.now += 7 * 24 * H;
  let start = f.count("/api/data/users");
  await f.step();
  const partial = (await f.store.getProgress(own.id)).usageSyncedMs;
  assert.ok(previous < partial && partial < f.clock.now);
  assert.equal(f.count("/api/data/users") - start, 3);
  assert.equal(f.ops.getView().backfill.core, false);
  assert.equal((await usersPage(f.rt, f.ops, f.store, { now: f.clock.now })).statsSyncedMs, partial);
  f.ops = f.newOps();
  start = f.count("/api/data/users");
  await f.step();
  assert.equal(f.count("/api/data/users") - start, 3);
  const next = (await f.store.getProgress(own.id)).usageSyncedMs;
  assert.ok(next > partial && next < f.clock.now);
  await f.step();
  assert.equal((await f.store.getProgress(own.id)).usageSyncedMs, f.clock.now);
  const first = Math.floor(previous / H) * H;
  const rows = await f.store.listUserUsageHours(own.id, "active", first, first + 7 * 24 * H);
  assert.equal(rows.length, 7 * 24);
  assert.ok(rows.every((row, i) => row.hourMs === first + i * H && row.quota === QUOTA_PER_UNIT));
});

test("用户升为管理员后，挂起的旧用户页不能覆盖新缓存，流失页也使用新快照", async (t) => {
  const f = makeSite(t, churnUsers());
  await f.stepsTo(10.5);
  const before = await churnPage(f);
  assert.ok(before.list.rows.some((row) => row.username === "drop"));
  const oldView = f.ops.getView();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const readHours = f.store.listUsageHours.bind(f.store);
  let first = true;
  t.mock.method(f.store, "listUsageHours", async (...args) => {
    if (first) {
      first = false;
      entered.resolve();
      await resume.promise;
    }
    return readHours(...args);
  });
  f.rt._userOpsPageCache = null;
  const reading = churnPage(f);
  await entered.promise;
  let newCache;
  try {
    f.site.users.find((user) => user.username === "drop").role = 100;
    f.clock.now += MIN;
    await f.ops.refreshLive();
    assert.notEqual(f.ops.getView(), oldView);
    assert.equal(f.ops.getView().at, oldView.at);
    newCache = f.rt._userOpsPageCache;
    assert.ok(newCache.payload.users.every((row) => row.username !== "drop"));
  } finally { resume.resolve(); }
  const page = await reading;
  assert.equal(f.rt._userOpsPageCache, newCache);
  assert.ok(page.list.rows.every((row) => row.username !== "drop"));
});

test("同一视图期间目录单独更新，旧用户页也不能发布缓存", async (t) => {
  const f = makeSite(t, crowd());
  await f.step();
  const oldView = f.ops.getView(), oldDirectory = f.rt._userOpsDirectory;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const readHours = f.store.listUsageHours.bind(f.store);
  t.mock.method(f.store, "listUsageHours", async (...args) => {
    entered.resolve();
    await resume.promise;
    return readHours(...args);
  });
  f.rt._userOpsPageCache = null;
  const old = usersPage(f.rt, f.ops, f.store, { now: f.clock.now });
  await entered.promise;
  f.rt._userOpsDirectory = { ...oldDirectory, at: oldDirectory.at + 1 };
  resume.resolve();
  await old;
  assert.equal(f.ops.getView(), oldView);
  assert.equal(f.rt._userOpsPageCache, null);
});

test("轮换自营站立即全量同步，读新站目录失败时不复用旧名单", async (t) => {
  const f = makeSite(t, [{ id: 1, username: "old-customer", balance: 10, burn: 1 }]);
  const own1 = { ...own }, own2 = { ...own, id: "own2", accessToken: "new-token" };
  const stations = [own1];
  f.rt.store.list = () => stations;
  await f.ops.runOnce();
  assert.equal(f.ops.getUsers()[0].username, "old-customer");
  const oldDirectory = await f.store.getDirectory(own1.id);
  own1.archivedAt = new Date(f.clock.now).toISOString();
  stations.push(own2);
  assert.equal(f.ops.getUsers(), null);
  f.site.soft = true;
  f.clock.now += MIN;
  const out = await f.ops.runOnce();
  assert.ok(out.backfill, "10 分钟内仍执行新站全量同步");
  assert.ok(out.errors.some((error) => error.startsWith("users:")));
  assert.equal(f.ops.getUsers(), null);
  assert.equal(await f.store.getDirectory(own2.id), null);
  assert.deepEqual(await f.store.getDirectory(own1.id), oldDirectory);
});
