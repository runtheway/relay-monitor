// 用户运营（第一步：数据和后台）。「用户」是自营站点（用户自己的 New API）上的用户。
// 挂在站点余额轮询上：名单、余额和今日消费按刷新间隔更新，历史统计和余额快照每 10 分钟更新。
// 每 10 分钟：
//   1. 本轮重新读用户列表，给每个非管理员用户记一条余额快照（变了才写，没变每天补一条）；
//   2. 从连续成功水位所在小时追赶 /api/data/users，正常轮询重读最近 3 小时，按小时覆盖 user_usage_hours；
//   3. 第一次往回补 90 天（页面趋势图要画近 30 天和前 30 天，月留存要再往前 30 天）：每轮最多 3 个请求，一天一个，从最近的天往前；补完才算「回补完成」；
//   4. 算每个用户还能用几天（lib/user-balance.js）和重点用户（日均消费占全站八成），结果放在 rt._userOpsView 里（以后页面读）；
//   5. 站长提醒：规则「重点用户余额用完」「重点用户快用完」（rules.onUserExhaust / onUserEta，告警中心「用户」一组）开着、数据新鲜、回补完成时，只推送重点用户，几位一起推一条。
// 页面只读已采集的数据。手动同步读名单、余额和当日用量。
// 对用户自己 New API 的读取：每轮 1 个用户列表（每页 100 个）+ 1 个 data/users，回补期间再加最多 3 个，金额换算共用公开单位。发起采集前查询 lib/own-request-budget.js：
// 断路、或者最近 180 秒已经发了太多就整轮不读。总开关：settings.userOpsEnabled（默认开），关了一个请求都不发。
import { stationQuotaUnit, queryOwnData } from "../lib/providers.js";
import { channelsForEvent } from "../lib/alerts.js";
import { broadcast } from "../lib/notify.js";
import { businessTimeZone, dayKeyInTz, dayStartInTz, shiftDayLabel } from "../lib/business-time.js";
import { formatZonedDateTime } from "../lib/format.js";
import { OWN_RATE_LIMIT, ownRequestState } from "../lib/own-request-budget.js";
import { USER_BALANCE, bigUsersOf, dailyAverages, planUserAlerts, userBalanceMessage, userRunway } from "../lib/user-balance.js";
import { getOwnUsers } from "./own-helpers.js";
import { UserOpsStore } from "./user-ops-store.js";
import { usersPage } from "./user-ops-page.js";
import { applyUserSelection, queueUserOpsWrite, resolveUserSelection, userSelectionOf } from "./user-ops-selection.js";
import { selectOwnStation } from "./stations.js";

const HOUR_MS = 3600000, DAY_MS = 86400000;

export const USER_OPS = Object.freeze({
  INTERVAL_MS: 10 * 60000,
  SNAPSHOT_REFRESH_MS: DAY_MS, // 余额没变的用户每天补一条
  USAGE_LOOKBACK_HOURS: 3,
  BACKFILL_DAYS: 90, // 趋势图近 30 天 + 前 30 天，月留存要再往前 30 天
  BACKFILL_CORE_DAYS: 60, // 提醒要等补到这么多天（和以前一样）；再往前的 30 天后补，不拦提醒
  BACKFILL_PER_RUN: 3,
  USAGE_KEEP_MS: 95 * DAY_MS, // 90 天，再留 5 天余量
  BALANCE_KEEP_MS: 14 * DAY_MS, // 7 天窗口 + 余量
  EVAL_LOOKBACK_MS: 8 * DAY_MS,
  // 最近 180 秒这个站点已经发了这么多请求（共 360 个额度）就整轮不读：后台轮询保持 60% 保守份额；用户主动点刷新放宽到 85%（仍保留断路保护和 54 个余量）
  BUDGET_MAX_USED: Math.floor(OWN_RATE_LIMIT * 0.6),
  MANUAL_BUDGET_MAX_USED: Math.floor(OWN_RATE_LIMIT * 0.85),
  PRUNE_EVERY_MS: 6 * HOUR_MS,
});

export const ownStationOf = (rt) => selectOwnStation(rt).station;

// 站点彻底删除、或者自营站点换了地址（同一个 id 读另一个站）：快照、用量、进度、提醒状态全清，从头来。
// 先把「代数」加一：正在跑的那一轮每次 await 回来都比一下代数，变了就不再写（不然迟到的写会把进度行写回来，回补目标是空的，一路往 1970 年读；
// 删除站点以后用户名和用量又被写回去，永远留在库里）；下一轮开头发现代数变了，把内存里的快照缓存和用户列表也清掉
export async function forgetUserOps(rt, stationId) {
  if (!rt?.pool && !rt?._userOpsStore) return;
  rt._userOpsGen = (rt._userOpsGen || 0) + 1;
  rt._userOpsView = null;
  if (rt._userOpsSelection?.stationId === stationId) rt._userOpsSelection = null;
  rt._userOpsDirectory = null;
  rt._userOpsToday = null;
  rt._userOpsPageCache = null; rt._userOpsDayCache = null; rt._userOpsHourCache = null; rt._userOpsModels = null; rt._userOpsChurnModels = null; rt._userOpsChurnView = null;
  rt._userOpsModelsInflight = null;
  await queueUserOpsWrite(rt, async () => {
    rt._userOpsUsageCutoffs?.delete(stationId);
    await (rt._userOpsStore ||= new UserOpsStore(rt.pool)).deleteStation(stationId);
  });
}

// 接口用：同一个运行时共用的后台和存储（轮询里建的就是它）
export function userOpsOf(rt) {
  return { ops: (rt.userOps ||= createUserOps(rt)), store: rt.pool ? (rt._userOpsStore ||= new UserOpsStore(rt.pool)) : null };
}

const STALE = "USER_OPS_STALE";
// 包一层存储：每次调用前后都比一下代数，变了抛 STALE（读到的是删除以前的数，写了会写回脏数据，都不要）
function guardedStore(ops, alive) {
  return new Proxy(ops, {
    get(target, prop) {
      const fn = target[prop];
      if (typeof fn !== "function") return fn;
      return async (...args) => {
        alive();
        const out = await fn.apply(target, args);
        alive();
        return out;
      };
    },
  });
}

export function createUserOps(rt, { store = null, now = () => Date.now(), send = broadcast } = {}) {
  const opsStore = () => store || (rt.pool ? (rt._userOpsStore ||= new UserOpsStore(rt.pool)) : null);
  const lastPoints = new Map(); // 站点 id → Map(用户 id → { t, balanceUsd })，第一次从库里读，之后在内存里跟着写
  const state = { stationId: null, lastRunAt: 0, lastBalanceAt: 0, lastPruneAt: 0, inflight: null, liveInflight: null, directory: null, lastUsers: null, gen: 0, error: null, runwayInputs: new Map(), usageSyncedMs: null };

  function selectStation() {
    const own = ownStationOf(rt);
    if (own && state.stationId !== own.id) {
      lastPoints.clear();
      state.runwayInputs.clear();
      Object.assign(state, { stationId: own.id, lastUsers: null, error: null, directory: null,
        lastRunAt: 0, lastBalanceAt: 0, lastPruneAt: 0, usageSyncedMs: null, inflight: null, liveInflight: null });
      rt._userOpsSyncErrors = [];
    }
    return own;
  }

  function stationGuard(own) {
    const gen = rt._userOpsGen;
    return () => {
      if (rt._userOpsGen !== gen || ownStationOf(rt)?.id !== own.id) throw Object.assign(new Error("stale"), { code: STALE });
    };
  }

  const budgetOk = (own, needed = 1, { manual = false } = {}) => {
    const at = now();
    const request = ownRequestState(String(own.baseUrl || "").replace(/\/+$/, ""), at);
    const maxUsed = manual ? USER_OPS.MANUAL_BUDGET_MAX_USED : USER_OPS.BUDGET_MAX_USED;
    return !request.broken && request.used + needed <= maxUsed;
  };
  const directoryBudget = (own) => {
    const saved = rt._userOpsDirectory;
    // 每 100 人一页，留出账号身份、额度换算和本轮用量读取。
    return Math.max(1, Math.ceil((saved?.stationId === own.id ? saved.users.length : 0) / 100)) + 3;
  };

  function readDirectory(own, store, at, since, { manual = false } = {}) {
    if (state.directory) return state.directory;
    const promise = (async () => {
      const list = await getOwnUsers(rt, own, { since, beforePage: (pages) => {
        if (!budgetOk(own, pages + 1, { manual })) throw Object.assign(new Error("busy"), { code: "USER_DATA_BUSY" });
      } });
      // 管理员只存目录身份，用于区分已选用户升为管理员和账号消失。
      const users = list.map((user) => user.role < 10 ? user : { id: user.id, username: user.username, role: user.role, status: user.status });
      await queueUserOpsWrite(rt, async () => {
        await store.saveDirectory(own.id, users, at);
        rt._userOpsDirectory = { stationId: own.id, users, at };
        state.lastUsers = list;
        state.error = null;
      });
      return list;
    })().catch((error) => {
      if (state.directory === promise && error?.code !== STALE) state.error = error?.code || "USER_DATA_UNAVAILABLE";
      throw error;
    }).finally(() => { if (state.directory === promise) state.directory = null; });
    state.directory = promise;
    return promise;
  }

  async function snapshotBalances(ops, own, at) {
    const list = await readDirectory(own, ops, at, at);
    let known = lastPoints.get(own.id);
    if (!known) lastPoints.set(own.id, known = await ops.lastBalancePoints(own.id));
    const rows = [];
    for (const user of list) {
      if (user.role >= 10) continue; // 管理员不记
      const id = Number(user.id), last = known.get(id);
      if (last && Math.abs(last.balanceUsd - user.quotaUsd) <= 1e-9 && at - last.t < USER_OPS.SNAPSHOT_REFRESH_MS) continue;
      rows.push({ userId: id, t: at, balanceUsd: user.quotaUsd });
    }
    await queueUserOpsWrite(rt, async () => {
      if (rows.length) await ops.addBalancePoints(own.id, rows);
      for (const row of rows) known.set(row.userId, { t: row.t, balanceUsd: row.balanceUsd });
      await ops.saveProgress(own.id, { balanceSyncedMs: at }, at);
    });
    return rows.length;
  }

  const usageRows = (rows) => rows.map((row) => ({ username: row.key, hourMs: row.t, quota: row.quotaUnits, requests: row.requests }));

  function writeUsage(ops, stationId, rows, cutoff, progress, at) {
    return queueUserOpsWrite(rt, async () => {
      const byStation = (rt._userOpsUsageCutoffs ||= new Map());
      const hours = byStation.get(stationId) ?? new Map();
      // 分钟同步读今天，保留两天的小时水位以覆盖跨午夜的并发采集。
      const keepFrom = Math.floor(now() / HOUR_MS) * HOUR_MS - 47 * HOUR_MS;
      for (const hour of hours.keys()) if (hour < keepFrom) hours.delete(hour);
      const newer = rows.filter((row) => cutoff >= (hours.get(row.hourMs) ?? -Infinity));
      const written = await ops.upsertUsageHours(stationId, newer);
      for (const { hourMs } of newer) if (hourMs >= keepFrom) hours.set(hourMs, cutoff);
      if (hours.size) byStation.set(stationId, hours);
      if (progress) await ops.saveProgress(stationId, progress, at);
      return written;
    });
  }

  async function syncUsage(ops, own, at) {
    const recent = Math.floor(at / HOUR_MS) * HOUR_MS - (USER_OPS.USAGE_LOOKBACK_HOURS - 1) * HOUR_MS;
    const previous = (await ops.getProgress(own.id))?.usageSyncedMs;
    let start = Math.min(recent, Math.floor((previous ?? recent) / HOUR_MS) * HOUR_MS);
    start = Math.max(start, Math.floor((at - USER_OPS.USAGE_KEEP_MS) / HOUR_MS) * HOUR_MS);
    const tz = businessTimeZone();
    let written = 0, catchupSteps = 0;
    while (start < at && budgetOk(own)) {
      const behind = start < recent;
      if (behind && catchupSteps >= USER_OPS.BACKFILL_PER_RUN) break;
      const end = behind ? Math.min(at, dayStartInTz(shiftDayLabel(dayKeyInTz(start, tz), 1), tz)) : at;
      const rows = await queryOwnData(own, start, end, "user", { includeQuotaUnits: true });
      written += await writeUsage(ops, own.id, usageRows(rows), end, { usageSyncedMs: end }, at);
      if (behind) {
        catchupSteps += 1;
        rt._userOpsDayCache = rt._userOpsHourCache = rt._userOpsPageCache = null;
      }
      start = end;
    }
    return { written, catchupSteps };
  }

  const backfillView = (backfillState) => ({ done: backfillState.done, core: !!backfillState.core, days: Math.max(0, Math.min(USER_OPS.BACKFILL_DAYS, Math.ceil((backfillState.startedMs - backfillState.cursor) / DAY_MS))), total: USER_OPS.BACKFILL_DAYS, cursorMs: backfillState.cursor });

  // 回补：从「现在」往前一天一个请求，补到 90 天前的 0 点；每轮最多 BACKFILL_PER_RUN 个，每个之前问额度。
  // 目标从开始回补的那一天算起：以前只补 60 天的站，目标往前挪到 90 天，接着从补到的地方往前补（不重补）
  async function backfill(ops, own, at, maxSteps) {
    const tz = businessTimeZone();
    const targetOf = (startedMs, days) => dayStartInTz(shiftDayLabel(dayKeyInTz(startedMs, tz), -(days - 1)), tz);
    let progress = await ops.getProgress(own.id);
    if (progress?.usageSyncedMs == null) return { done: false, core: false, steps: 0, cursor: at, target: at, startedMs: at };
    // 进度行没有、或者只有半截（别的字段先写进去、回补目标是空的）：重新初始化，不然目标是空就一路往 1970 年读
    if (progress?.backfillCursorMs == null || progress.backfillTargetMs == null) {
      const first = progress.usageSyncedMs;
      progress = await queueUserOpsWrite(rt, () => ops.saveProgress(own.id, { backfillCursorMs: first, backfillStartedMs: first, backfillTargetMs: targetOf(first, USER_OPS.BACKFILL_DAYS) }, at));
    } else if (progress.backfillStartedMs != null && progress.backfillTargetMs > targetOf(progress.backfillStartedMs, USER_OPS.BACKFILL_DAYS)) {
      progress = await queueUserOpsWrite(rt, () => ops.saveProgress(own.id, { backfillTargetMs: targetOf(progress.backfillStartedMs, USER_OPS.BACKFILL_DAYS) }, at));
    }
    let cursor = progress.backfillCursorMs, steps = 0;
    while (cursor > progress.backfillTargetMs && steps < maxSteps && budgetOk(own)) {
      const from = Math.max(progress.backfillTargetMs, dayStartInTz(dayKeyInTz(cursor - 1, tz), tz));
      let rows;
      try { rows = await queryOwnData(own, from, cursor, "user", { includeQuotaUnits: true }); } catch { break; }
      await writeUsage(ops, own.id, usageRows(rows), cursor, { backfillCursorMs: from }, at);
      cursor = from;
      steps += 1;
    }
    const startedMs = progress.backfillStartedMs;
    return { steps, done: cursor <= progress.backfillTargetMs, core: startedMs != null && cursor <= targetOf(startedMs, USER_OPS.BACKFILL_CORE_DAYS), cursor, target: progress.backfillTargetMs, startedMs };
  }

  function publishView(ops, own, view, at, check) {
    return queueUserOpsWrite(rt, async () => {
      const selection = await userSelectionOf(rt, ops, own.id);
      check();
      const resolved = resolveUserSelection(own.id, selection, rt._userOpsDirectory, view, at);
      rt._userOpsView = applyUserSelection(view, resolved);
      return rt._userOpsView;
    });
  }

  async function evaluate(ops, own, at, { backfillState, fresh }, check) {
    const quotaPerUnit = await stationQuotaUnit(own);
    const tz = businessTimeZone();
    const since = at - USER_OPS.EVAL_LOOKBACK_MS;
    const [pointsByUser, hourRows, progress] = await Promise.all([ops.listBalancePoints(own.id, since), ops.listUsageHours(own.id, since), ops.getProgress(own.id)]);
    // 重点用户按「近 7 天」算：最近 7 个整天，不含今天（和页面上的近 7 天同一个口径）
    const todayKey = dayKeyInTz(at, tz);
    const weekStart = dayStartInTz(shiftDayLabel(todayKey, -7), tz), weekEnd = dayStartInTz(todayKey, tz);
    const rules = rt.store?.rules || {};
    const level1Days = Number(rules.userEtaDays) > 0 ? Number(rules.userEtaDays) : USER_BALANCE.LEVEL1_DAYS;
    const hoursByName = new Map();
    const weekRows = [];
    for (const row of hourRows) {
      let hours = hoursByName.get(row.username);
      if (!hours) hoursByName.set(row.username, hours = new Map());
      const usd = row.quota / quotaPerUnit;
      hours.set(row.hourMs, usd);
      if (row.hourMs >= weekStart && row.hourMs < weekEnd) weekRows.push({ username: row.username, hourMs: row.hourMs, usd });
    }
    const averages = dailyAverages(weekRows, tz);
    state.runwayInputs.clear();
    state.usageSyncedMs = progress?.usageSyncedMs ?? null;
    for (const user of state.lastUsers || []) {
      state.runwayInputs.set(Number(user.id), { points: pointsByUser.get(Number(user.id)), hours: hoursByName.get(user.username) });
    }
    const eligible = (state.lastUsers || []).filter((user) => user.role < 10 && user.status === 1);
    const weekByName = new Map();
    for (const row of weekRows) weekByName.set(row.username, (weekByName.get(row.username) || 0) + row.usd);
    const autoBigIds = bigUsersOf(eligible.map((user) => ({ id: Number(user.id), week: weekByName.get(user.username) || 0 })));
    const users = new Map();
    for (const user of eligible) {
      const id = Number(user.id), points = pointsByUser.get(id);
      const runway = points?.length ? userRunway({ points, hours: hoursByName.get(user.username), now: at, syncedMs: progress?.usageSyncedMs ?? at, level1Days }) : { state: "warming", level: 0, days: null, burnPerDay: null, balanceUsd: user.quotaUsd, hasConsumption: false };
      users.set(id, { id, username: user.username, dailyAvg: averages.get(user.username) || 0, ...runway });
    }
    const pushAllowed = fresh && backfillState.core;
    // 页面要的两个数顺手在这里算（这一轮已经读了 8 天的快照）：快照最早一条的时刻（余额记满 24 小时才判可用天数）、7 天前的预收（客户余额合计）。页面不再自己读快照
    let pointsFirstMs = null, prepaidAgo = null;
    const weekAgo = at - 7 * DAY_MS;
    for (const list of pointsByUser.values()) if (list.length && (pointsFirstMs == null || list[0][0] < pointsFirstMs)) pointsFirstMs = list[0][0];
    if (pointsFirstMs != null && pointsFirstMs <= weekAgo) {
      prepaidAgo = 0;
      for (const list of pointsByUser.values()) { let last = null; for (const [t, usd] of list) if (t <= weekAgo) last = usd; prepaidAgo += last ?? 0; }
    }
    return publishView(ops, own, { at, statsSyncedMs: state.usageSyncedMs, quotaPerUnit, balanceAt: rt._userOpsDirectory?.at ?? at, stationId: own.id, users, autoBigIds, level1Days, pointsFirstMs, prepaidAgo, backfill: backfillView(backfillState), fresh, pushAllowed }, at, check);
  }

  // 站长提醒：只推送重点用户；规矩（防刷屏）在 lib/user-balance.js 的 planUserAlerts：快用完要持续 30 分钟才推、余额用完当轮就推、
  // 上一条推出去不满 30 分钟新触发的快用完攒着合成一条、余额用完插队时带上攒着的。
  // 状态先写再推，一条都没送到就退回原状态（第一次判成快用完的时刻留着），下一轮再试；第一次判成快用完的时刻、上一条推出去的时刻都存在库里，重启以后接着算
  async function alerts(ops, own, at, view, check) {
    const attempt = await queueUserOpsWrite(rt, async () => {
      const selection = await userSelectionOf(rt, ops, own.id);
      check();
      if (rt._userOpsView !== view || selection.revision !== view.bigRevision) return { pushed: 0 };
      const prevStates = await ops.getAlertStates(own.id);
      const resolved = resolveUserSelection(own.id, selection, rt._userOpsDirectory, view, at);
      return startAlerts(ops, own, at, view, resolved.big, prevStates, check);
    });
    if (!attempt.delivery) return attempt;
    const sent = await attempt.delivery;
    return queueUserOpsWrite(rt, async () => {
      check();
      if (sent.some((result) => result.ok)) {
        await ops.saveProgress(own.id, { alertPushedMs: at }, at);
        return { pushed: attempt.push.length };
      }
      // 名单在投递期间改变时，只撤销这次未送出的提醒，沿用数据库里最新的计时。
      const changed = rt._userOpsView?.bigRevision !== view.bigRevision;
      const current = changed ? await ops.getAlertStates(own.id) : null;
      for (const item of attempt.push) {
        const state = current?.get(item.id);
        if (changed && (state?.notifiedAt !== item.state.notifiedAt || state?.level !== item.state.level)) continue;
        await ops.saveAlertState(own.id, item.id, {
          level: item.prev?.level ?? 0, notifiedAt: item.prev?.notifiedAt ?? null, lastBalanceUsd: item.prev?.lastBalanceUsd ?? null,
          soonSince: changed ? state.soonSince : item.state.soonSince,
        }, at);
      }
      return { pushed: 0, failed: attempt.push.length };
    });
  }

  async function startAlerts(ops, own, at, view, big, prevStates, check) {
    const rules = rt.store?.rules || {};
    // 规则「重点用户余额用完」「重点用户快用完」两个都关、或者数据不靠谱（快照不满 24 小时、读到的数超过 30 分钟没更新、回补没完）：不推；
    // 看不见这段时间的数，不能算「持续」，第一次判成快用完的时刻也清掉，数据恢复以后重新计 30 分钟
    if (!(rules.onUserExhaust === true || rules.onUserEta === true) || !view.pushAllowed) {
      for (const [id, prev] of prevStates) if (prev.soonSince != null) await ops.saveAlertState(own.id, id, { ...prev, soonSince: null }, at);
      return { pushed: 0 };
    }
    const entries = [];
    for (const { id } of big) {
      const user = view.users.get(id);
      if (!user || user.state === "warming") continue;
      // 只算开着的那几种：余额用完只看「余额用完」规则，快用完（可用天数到线）只看「快用完」规则；都没开的这位当没事
      const level = user.state === "empty" ? (rules.onUserExhaust === true ? 2 : 0) : user.state === "soon" && rules.onUserEta === true ? user.level : 0;
      entries.push({ id, runway: user, level, prev: prevStates.get(id) || null });
    }
    // 不在重点用户名单里的（掉出名单、停用）：持续不再有意义，清掉
    const inList = new Set(entries.map((entry) => entry.id));
    for (const [id, prev] of prevStates) if (!inList.has(id) && prev.soonSince != null) await ops.saveAlertState(own.id, id, { ...prev, soonSince: null }, at);
    const progress = await ops.getProgress(own.id);
    const plan = planUserAlerts({ entries, now: at, repushHours: Number(rules.renotifyHours) || 0, level1Days: view.level1Days, lastPushAt: progress?.alertPushedMs ?? null });
    for (const item of plan.updates) await ops.saveAlertState(own.id, item.id, item.state, at);
    if (!plan.push.length) return { pushed: 0, ...(plan.held ? { held: plan.held } : {}) };
    for (const item of plan.push) await ops.saveAlertState(own.id, item.id, item.state, at);
    check();
    // 一条推出去（几位一起）：只有一种发到那种的「发到」；既有余额用完又有快用完（合成一条）发到两个「发到」的并集
    const kinds = new Set(plan.push.map((item) => item.kind));
    const byId = new Map();
    for (const eventKey of [kinds.has("empty") ? "userExhaust" : null, kinds.has("soon") ? "userEta" : null]) {
      if (eventKey) for (const channel of channelsForEvent(rt.store?.channels, rules, eventKey)) byId.set(channel.id, channel);
    }
    const { title, body } = userBalanceMessage(plan.push.map((item) => view.users.get(item.id)), formatZonedDateTime(at, businessTimeZone()));
    const delivery = (async () => {
      try { return await send([...byId.values()], title, body); } catch { return []; }
    })();
    return { delivery, push: plan.push };
  }

  async function pruneIfDue(ops, own, at) {
    if (at - state.lastPruneAt < USER_OPS.PRUNE_EVERY_MS) return;
    state.lastPruneAt = at;
    for (let i = 0; i < 20; i += 1) {
      const deleted = await ops.prune(own.id, { usageBeforeMs: at - USER_OPS.USAGE_KEEP_MS, balanceBeforeMs: at - USER_OPS.BALANCE_KEEP_MS });
      if (deleted.usage + deleted.balance < 5000) break;
    }
  }

  // 手动刷新只同步当前余额和今天的用量，不等待正在进行的历史回补。
  async function refreshLive(own, { manual = false } = {}) {
    if (rt.store?.settings?.userOpsEnabled === false) return { skipped: "off" };
    const rawOps = opsStore();
    if (!own || !rawOps) return { skipped: "no-own" };
    if (!state.directory && !budgetOk(own, directoryBudget(own), { manual })) return { skipped: "budget" };
    const at = now(), check = stationGuard(own);
    const ops = guardedStore(rawOps, check);
    const out = { snapshots: 0, usageRows: 0, errors: [], liveOnly: true };
    state.lastBalanceAt = at;
    try {
      await readDirectory(own, ops, at, at, { manual });
      await queueUserOpsWrite(rt, () => ops.saveProgress(own.id, { balanceSyncedMs: at }, at));
    } catch (error) {
      if (error?.code === STALE) return { skipped: "changed" };
      out.errors.push(`users:${error?.code || "ERROR"}`);
    }
    const tz = businessTimeZone(), day = dayKeyInTz(at, tz), start = dayStartInTz(day, tz);
    try {
      if (!budgetOk(own, 1, { manual })) throw Object.assign(new Error("busy"), { code: "BUSY" });
      const rows = await queryOwnData(own, start, at, "user", { includeQuotaUnits: true });
      const hours = usageRows(rows);
      out.usageRows = await writeUsage(ops, own.id, hours, at);
      const quotaPerUnit = await stationQuotaUnit(own);
      check();
      rt._userOpsToday = { stationId: own.id, day, at, rows: hours, quotaPerUnit };
    } catch (error) {
      if (error?.code === STALE) return { skipped: "changed" };
      out.errors.push(`usage:${error?.code || "ERROR"}`);
    }
    const previous = rt._userOpsView;
    if (previous?.stationId === own.id && rt._userOpsDirectory?.stationId === own.id) {
      const users = new Map();
      const todayHours = new Map();
      const today = rt._userOpsToday?.stationId === own.id && rt._userOpsToday.day === day ? rt._userOpsToday : null;
      const syncedMs = Math.max(state.usageSyncedMs ?? 0, today?.at ?? 0);
      if (today) for (const row of today.rows) {
        if (!todayHours.has(row.username)) todayHours.set(row.username, []);
        todayHours.get(row.username).push([row.hourMs, row.quota / today.quotaPerUnit]);
      }
      for (const user of (state.lastUsers || []).filter((item) => item.role < 10 && item.status === 1)) {
        const id = Number(user.id), inputs = state.runwayInputs.get(id);
        const points = inputs?.points?.length ? [...inputs.points, [rt._userOpsDirectory.at, user.quotaUsd]] : [[rt._userOpsDirectory.at, user.quotaUsd]];
        const hours = new Map(inputs?.hours);
        if (today) {
          for (const hour of hours.keys()) if (hour >= start) hours.delete(hour);
          for (const [hour, usd] of todayHours.get(user.username) || []) hours.set(hour, usd);
        }
        const runway = userRunway({ points, hours, now: at, syncedMs, level1Days: previous.level1Days });
        users.set(id, { ...previous.users.get(id), id, username: user.username, ...runway });
      }
      const fresh = state.usageSyncedMs != null && at - state.usageSyncedMs <= USER_BALANCE.FRESH_MS && at - rt._userOpsDirectory.at <= USER_BALANCE.FRESH_MS;
      try {
        const view = await publishView(ops, own, { ...previous, users, balanceAt: rt._userOpsDirectory.at, fresh, pushAllowed: fresh && previous.backfill.core }, at, check);
        await usersPage(rt, api, ops, { now: at });
        out.alerts = await alerts(ops, own, at, view, check);
      } catch (error) {
        if (error?.code === STALE) return { skipped: "changed" };
        throw error;
      }
    }
    if (ownStationOf(rt)?.id !== own.id) return { skipped: "changed" };
    rt._userOpsSyncErrors = out.errors;
    return out;
  }

  async function run(own, { force = false } = {}) {
    if (rt.store?.settings?.userOpsEnabled === false) return { skipped: "off" };
    const rawOps = opsStore();
    if (!own || !rawOps) return { skipped: "no-own" };
    const at = now();
    const intervalMs = (rt.store.settings?.refreshIntervalSec || 60) * 1000;
    const full = force || at - state.lastRunAt >= USER_OPS.INTERVAL_MS;
    if (!full && Math.floor(at / intervalMs) === Math.floor(state.lastBalanceAt / intervalMs)) return { skipped: "interval" };
    if (!full) return api.refreshLive();
    if (!state.directory && !budgetOk(own, directoryBudget(own))) return { skipped: "budget" };
    state.lastBalanceAt = at;
    state.lastRunAt = at;
    // 站点被删、换了地址（forgetUserOps 把代数加一）：内存里的快照缓存、用户列表是旧站的，清掉；这一轮从头记住自己的代数
    const gen = rt._userOpsGen || 0;
    if (state.gen !== gen) { lastPoints.clear(); state.runwayInputs.clear(); state.lastUsers = null; state.error = null; state.gen = gen; }
    const alive = stationGuard(own);
    const ops = guardedStore(rawOps, alive);
    // STALE 不记成错误，一路抛到最外面结束这一轮
    const note = (out, tag, error) => { if (error?.code === STALE) throw error; out.errors.push(`${tag}:${error?.code || "ERROR"}`); };
    const out = { snapshots: 0, usageRows: 0, errors: [] };
    try {
      try { out.snapshots = await snapshotBalances(ops, own, at); } catch (error) { note(out, "users", error); }
      alive();
      let remainingSteps = USER_OPS.BACKFILL_PER_RUN;
      if (budgetOk(own)) {
        try {
          const { written, catchupSteps } = await syncUsage(ops, own, at);
          out.usageRows = written;
          remainingSteps -= catchupSteps;
        } catch (error) { note(out, "usage", error); remainingSteps = 0; }
      }
      alive();
      let backfillState = { done: false, core: false, steps: 0, cursor: at, target: at, startedMs: at };
      try { backfillState = await backfill(ops, own, at, remainingSteps); } catch (error) { note(out, "backfill", error); }
      try {
        const progress = await ops.getProgress(own.id);
        const fresh = progress?.balanceSyncedMs != null && progress?.usageSyncedMs != null && at - progress.balanceSyncedMs <= USER_BALANCE.FRESH_MS && at - progress.usageSyncedMs <= USER_BALANCE.FRESH_MS;
        if (progress?.usageSyncedMs == null || progress.usageSyncedMs < at - USER_BALANCE.FRESH_MS) {
          backfillState = { ...backfillState, done: false, core: false, cursor: at };
        }
        const view = await evaluate(ops, own, at, { backfillState, fresh }, alive);
        alive();
        try { await usersPage(rt, api, ops, { now: at }); } catch (error) { note(out, "page", error); }
        out.alerts = await alerts(ops, own, at, view, alive);
        await pruneIfDue(ops, own, at);
      } catch (error) { note(out, "evaluate", error); }
      alive();
      out.backfill = backfillState;
      rt._userOpsSyncErrors = out.errors;
      return out;
    } catch (error) {
      if (error?.code === STALE) return { skipped: "changed" };
      throw error;
    }
  }

  const api = {
    refreshLive(options = {}) {
      const own = selectStation();
      if (state.liveInflight) return state.liveInflight;
      const promise = refreshLive(own, options).finally(() => { if (state.liveInflight === promise) state.liveInflight = null; });
      return state.liveInflight = promise;
    },
    // 同一时间只跑一轮；调用方不用等（轮询里不阻塞）
    runOnce(options) {
      const own = selectStation();
      // 历史任务较慢时，分钟同步仍独立进行。
      const intervalMs = (rt.store.settings?.refreshIntervalSec || 60) * 1000;
      if (state.inflight && Math.floor(now() / intervalMs) > Math.floor(state.lastBalanceAt / intervalMs)) return api.refreshLive();
      if (state.inflight) return state.inflight;
      const promise = run(own, options).finally(() => { if (state.inflight === promise) state.inflight = null; });
      return state.inflight = promise;
    },
    async syncDirectory() {
      if (rt.store?.settings?.userOpsEnabled === false) return { code: "USER_DATA_DISABLED", status: 403 };
      const own = selectStation(), rawOps = opsStore();
      if (!own || !rawOps) return { code: "USER_DATA_UNAVAILABLE", status: 503 };
      if (!budgetOk(own)) return { code: "USER_DATA_BUSY", status: 503 };
      const at = now(), store = guardedStore(rawOps, stationGuard(own));
      try {
        await readDirectory(own, store, at, at);
        return {};
      } catch (error) {
        return { code: error?.code === STALE ? "USER_DATA_UNAVAILABLE" : state.error, status: 502 };
      }
    },
    getView: () => rt._userOpsView || null,
    getLiveAt: () => rt._userOpsView?.at || 0,
    getDirectoryError: () => state.stationId === ownStationOf(rt)?.id ? state.error : null,
    // 最近一次读到的用户列表（用户运营页用）；还没读到过是 null
    getUsers: () => state.stationId === ownStationOf(rt)?.id ? state.lastUsers : null,
    _state: state,
  };
  return api;
}
