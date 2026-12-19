// 后台余额刷新循环：查询→写余额→记历史→告警评估→失败快速重试 + 定时轮询节拍。
// 平移自 v1 server.js（refreshOne/doRefreshOne/scheduleErrorRetry/refreshAll/restartPolling），
// 全局 store/history → rt.store/rt.history，模块级状态改挂 rt 字段（多实例/HMR 安全）。
import { beginBalanceObservation } from "./channel-health-actions.js";
import { refreshPricingMonitor } from "./group-pricing.js";
import { selectOwnStation } from "./stations.js";
import { queryStation } from "../lib/providers.js";
import { evaluateStation } from "../lib/alerts.js";
import { OWN_LOAD } from "../lib/own-load.js";
import { userOpsOf } from "./user-ops.js";

// ---------------------------------------------------------------------------
// 余额刷新 + 历史 + 告警
// ---------------------------------------------------------------------------
// 同一站点同一授权版本只允许一个刷新在途：定时器、手动刷新、保存后刷新可能重叠，
// 并发会重复发告警、并让 Sub2API 轮换的 refresh_token 相互作废
// options.background：后台定时轮询（自营站点按 OWN_LOAD.STATION_POLL_MS 才轮询一次，并和渠道目录同步、账号身份共用 /api/user/self 的读取）
export function refreshStation(rt, station, options = {}) {
  station = station && rt.store.get(station.id);
  if (!station || station.archivedAt || station.monitorEnabled === false) return Promise.resolve(null);
  if (station.isOwn && selectOwnStation(rt).station?.id !== station.id) return Promise.resolve(null);
  if (station.type === "fixed") return Promise.resolve(null); // 固定成本渠道不访问任何接口
  const inflight = rt._inflightRefresh || (rt._inflightRefresh = new Map());
  const authVersion = station.authVersion || 1;
  const running = inflight.get(station.id);
  if (running?.authVersion === authVersion) return running.promise;
  const refresh = { authVersion, promise: doRefreshOne(rt, { ...station }, authVersion, options).finally(() => {
    if (inflight.get(station.id) === refresh) inflight.delete(station.id);
  }) };
  inflight.set(station.id, refresh);
  return refresh.promise;
}

// 查询失败后的快速重试：不等下一次轮询（可能是几分钟），隔 errorRetrySec 秒再探一次，
// 好尽快累积「连续失败」次数、达到通知阈值。只在仍失败且未达阈值时续排，天然自限。
function scheduleErrorRetry(rt, station) {
  const timers = rt._errorRetryTimers || (rt._errorRetryTimers = new Map());
  const old = timers.get(station.id);
  if (old) { clearTimeout(old); timers.delete(station.id); }
  if (station.archivedAt || station.monitorEnabled === false) return;

  const r = rt.store.rules || {};
  const delaySec = Number(r.errorRetrySec);
  if (!Number.isFinite(delaySec) || delaySec <= 0) return; // 0/未配置 = 关闭快速重试

  const failing = station.balance && !station.balance.ok;
  const threshold = Math.max(1, Math.floor(Number(r.errorThreshold) || 1));
  const count = station.alertState?.errorCount || 0;
  if (!failing || count >= threshold) return; // 已恢复或已达阈值（已通知）就交回常规轮询

  const t = setTimeout(() => {
    timers.delete(station.id);
    const cur = rt.store.get(station.id); // 期间可能已被删除
    if (cur && !cur.archivedAt && cur.monitorEnabled !== false) refreshStation(rt, cur).catch(() => {});
  }, delaySec * 1000);
  if (t.unref) t.unref();
  timers.set(station.id, t);
}

async function doRefreshOne(rt, station, authVersion, options) {
  const currentStation = () => {
    const current = rt.store.get(station.id);
    return current && !current.archivedAt && current.monitorEnabled !== false && (current.authVersion || 1) === authVersion ? current : null;
  };
  const observation = beginBalanceObservation(rt, station, Date.now());
  let amount;
  const tokensBefore = station.s2Tokens;
  const { result } = await queryStation(station, {
    shareOwnSelf: options.background && station.isOwn ? "write" : undefined,
    isCurrent: () => !!currentStation(),
    onBalance: (value) => { amount = value; },
  });
  const current = currentStation();
  if (!current) return result;

  // 告警评估（异步失败不影响主流程）
  let next;
  try {
    const prediction = rt.history.predict(station.id);
    next = await evaluateStation(
      { ...current, balance: result }, prediction, rt.store.rules, rt.store.channels, rt.store.settings.lowBalanceUsd
    );
  } catch (err) {
    console.error("告警评估失败:", err?.message);
  }

  const latest = currentStation();
  if (!latest) return result;
  latest.balance = result;
  if (station.s2Tokens !== tokensBefore) latest.s2Tokens = station.s2Tokens;
  if (next) latest.alertState = next;
  if (result.ok) {
    rt.history.append(latest.id, result.remaining, result.used);
    rt.upstreamSpend?.noteBalanceOk(latest);
  }
  await rt.store.save(latest.id); // balance / s2Tokens / alertState 一并落盘
  if (currentStation()) {
    scheduleErrorRetry(rt, latest);
    if (result.ok && observation && amount && rt.channelHealth) rt.channelHealth.balanceSaved(observation, amount).catch(() => console.error("渠道余额治理未完成"));
  }
  return result;
}

// background：定时器来的。自营站点（只用来发现读不到、令牌失效）每 OWN_LOAD.STATION_POLL_MS 才读一次，别的站点每轮都读；
// 手动刷新、保存设置后的刷新（background 不给）所有站点都读
export async function refreshAll(rt, { background = false, now = Date.now(), scope = "all" } = {}) {
  // 用户余额共用站点刷新节拍；采集在后台进行，用户统计或回补不会拖住供应商余额。
  if (rt.pool && scope === "all") userOpsOf(rt).ops.runOnce().catch(() => {});
  const { station: own } = selectOwnStation(rt);
  if (own && scope === "all" && rt.reconciliation?.cachedGroupPricingSources && now - (rt._pricingCheckedAt ?? 0) >= 5 * 60_000) {
    rt._pricingCheckedAt = now;
    refreshPricingMonitor(rt).catch(() => {});
  }
  const polledAt = (rt._ownPolledAt ||= new Map());
  return Promise.all(rt.store.list({ includeArchived: false }).filter((s) => !s.isOwn || scope !== "upstreams" && s.id === own?.id).map((s) => {
    if (background && s.isOwn) {
      if (now - (polledAt.get(s.id) ?? -Infinity) < OWN_LOAD.STATION_POLL_MS) return null;
      polledAt.set(s.id, now);
    } else if (s.isOwn) polledAt.set(s.id, now);
    return refreshStation(rt, s, { background });
  }));
}

// ---------------------------------------------------------------------------
// 后台定时刷新
// ---------------------------------------------------------------------------
export function restartPolling(rt) {
  const sec = rt.store.settings.refreshIntervalSec || 60;
  if (rt._pollTimer && sec === rt._pollSec) return; // 间隔没变（比如只改了阈值）就不重置节拍
  rt._pollSec = sec;
  if (rt._pollTimer) clearInterval(rt._pollTimer);
  rt._pollTimer = setInterval(() => {
    if (rt._pollRunning) return; // 上一轮还没结束（慢站点超时可达几十秒）就跳过本轮
    rt._pollRunning = true;
    refreshAll(rt, { background: true }).catch(() => {}).finally(() => { rt._pollRunning = false; });
  }, sec * 1000);
}
