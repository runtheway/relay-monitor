// GET/PUT /api/settings —— 更新全局设置；历史留存变更可能需要不可逆删除确认。
// 返回带业务时区 tz：页面上历史记录的日期时间按它写（design/ui-copy-spec.md §6）；
// secretsEncrypted：登录信息是否加密保存（没配 RELAY_SECRET_KEY 时为 false，页顶提示一条，§8.1）
import { selectOwnStation } from "../../../server/stations.js";
import { CHANNEL_HEALTH_LIMITS } from "../../../lib/channel-health.js";
import { withAuth, json } from "../../../lib/api.js";
import { ScryptOverloadedError, verifyPassword } from "../../../lib/auth.js";
import { businessTimeZone } from "../../../lib/business-time.js";
import { errorText } from "../../../lib/error-copy.js";
import { modelsModuleEnabled } from "../../../lib/features.js";
import { restartPolling, refreshAll } from "../../../server/refresh.js";
import { ERROR_SPEC, OwnLogStore } from "../../../server/own-log-store.js";
import { errorLogQuiet } from "../../../server/own-log-ingest.js";
import { dayKeyInTz, dayStartInTz, shiftDayLabel } from "../../../lib/business-time.js";

function parseRetentionDays(value) {
  if (value == null) return null;
  const days = Number(value);
  return Number.isSafeInteger(days) && days > 0 ? days : undefined;
}

// ownLog（应付成本 V1-a，审核 #123 第二轮）：自营站点的收费记录读到哪儿了——coveredFromMs / coveredToMs 进度两头，behindMs 落后多少，
// incompleteDays 哪几天还没读全（业务时区，从读到的那天到昨天）；设置页「算应付成本」开关下面那一行和每日利润表下面的提示用。没有自营站点、没有进度、读不到都是 null
async function ownLogProgress(rt, now = Date.now()) {
  try {
    const own = selectOwnStation(rt).station;
    if (!own || !rt.pool) return null;
    const cursor = await (rt._ownLogStore ||= new OwnLogStore(rt.pool)).getCursor(own.id);
    if (!cursor) return null;
    const tz = businessTimeZone();
    const today = dayKeyInTz(now, tz), incompleteDays = [];
    for (let day = dayKeyInTz(cursor.coveredToMs, tz), guard = 0; day < today && guard < 400; day = shiftDayLabel(day, 1), guard += 1) incompleteDays.push(day);
    // 读到的那一天如果正好读到了天结束（进度 = 第二天 0 点），这一天是全的
    if (incompleteDays.length && dayStartInTz(shiftDayLabel(incompleteDays[0], 1), tz) <= cursor.coveredToMs) incompleteDays.shift();
    return { coveredFromMs: cursor.coveredFromMs, coveredToMs: cursor.coveredToMs, behindMs: Math.max(0, now - cursor.coveredToMs), incompleteDays };
  } catch { return null; }
}

// 「读取错误日志」下面那句提示用：连续 24 小时一条错误都没读到（可能自营站点没开 ERROR_LOG_ENABLED）；没有自营站点、没有进度、读不到是 false
async function ownErrorLogQuiet(rt) {
  try {
    const own = selectOwnStation(rt).station;
    // 模块隐藏中不查库（lib/features.js）
    if (!modelsModuleEnabled() || !own || !rt.pool || rt.store.settings?.ownErrorLog === false) return false;
    return await errorLogQuiet(rt._ownErrorStore ||= new OwnLogStore(rt.pool, ERROR_SPEC), own.id);
  } catch { return false; }
}

export const GET = withAuth(async (request, rt) => {
  const fx = rt.exchange?.status();
  return json({ ...(fx ? { exchange: { ...fx, history: fx.history.slice(0, 1) } } : {}), settings: rt.store.settings, channelHealthHasProbeToken: Boolean(rt.store.channelHealthProbeToken), history: await rt.history.getSummary(), tz: businessTimeZone(), secretsEncrypted: rt.store.secretsEncrypted, ownLog: await ownLogProgress(rt), errorLogQuiet: await ownErrorLogQuiet(rt) });
});

export const PUT = withAuth(async (request, rt) => {
  const input = await request.json().catch(() => ({}));
  const body = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const patch = {};
  const invalidHealthSetting = () => json({ error: "渠道健康设置无效", code: "INVALID_REQUEST" }, 400);
  for (const [key, [min, max]] of Object.entries(CHANNEL_HEALTH_LIMITS)) {
    if (!(key in body)) continue;
    if (!Number.isInteger(body[key]) || body[key] < min || body[key] > max) return invalidHealthSetting();
    patch[key] = body[key];
  }
  if ("channelHealthEnabled" in body) {
    if (typeof body.channelHealthEnabled !== "boolean") return invalidHealthSetting();
    patch.channelHealthEnabled = body.channelHealthEnabled;
  }
  if ("channelHealthProbeUserId" in body) {
    const id = body.channelHealthProbeUserId;
    if (id !== null && (typeof id !== "string" || !/^[1-9][0-9]{0,19}$/.test(id))) return invalidHealthSetting();
    patch.channelHealthProbeUserId = id;
  }
  if ("channelHealthProbeToken" in body) {
    const token = typeof body.channelHealthProbeToken === "string" ? body.channelHealthProbeToken.trim() : body.channelHealthProbeToken;
    if (token !== null && (typeof token !== "string" || !/^[ -~]{1,4096}$/.test(token))) return invalidHealthSetting();
    if (token && !rt.store.secretsEncrypted) {
      return json({ error: "保存渠道测活令牌需要配置加密密钥", code: "SECRET_KEY_MISSING" }, 400);
    }
    patch.channelHealthProbeToken = token;
  }
  if (body?.refreshIntervalSec != null)
    patch.refreshIntervalSec = Math.max(10, Number(body.refreshIntervalSec) || 60);
  if (body?.lowBalanceUsd != null)
    patch.lowBalanceUsd = Math.max(0, Number(body.lowBalanceUsd) || 0);
  if (body && "expectedCost" in body) patch.expectedCost = body.expectedCost === true; // 「算应付成本」开关（应付成本 V1，用语规范 §8.3）：只认真正的 true / false
  if (body && "userOpsEnabled" in body) patch.userOpsEnabled = body.userOpsEnabled !== false; // 「用户运营数据采集」总开关：只有明确关（false）才关
  if (body && "ownErrorLog" in body) patch.ownErrorLog = body.ownErrorLog !== false; // 「读取错误日志」总开关（模型供需）：同上
  if ("groupPricingUserAssignEnabled" in body) {
    if (typeof body.groupPricingUserAssignEnabled !== "boolean") {
      return json({ error: "功能开关参数无效", code: "INVALID_REQUEST" }, 400);
    }
    if (body.groupPricingUserAssignEnabled === true && rt.store.settings?.groupPricingUserAssignEnabled !== true) {
      const auth = rt.store.auth;
      let verified = false;
      try {
        verified = Boolean(auth?.salt && auth?.hash) && await verifyPassword(body.confirmPassword || "", auth.salt, auth.hash);
      } catch (err) {
        if (err instanceof ScryptOverloadedError) {
          return json({ error: errorText({ code: "LOGIN_RATE_LIMITED" }), code: "LOGIN_RATE_LIMITED" }, 429);
        }
        verified = false;
      }
      if (!verified) {
        return json({ error: errorText({ code: "WRONG_PASSWORD" }), code: "WRONG_PASSWORD" }, 400);
      }
    }
    patch.groupPricingUserAssignEnabled = body.groupPricingUserAssignEnabled;
  }
  if (body?.dailyReport && typeof body.dailyReport === "object")
    patch.dailyReport = body.dailyReport; // store 内部做字段校验合并

  const hasRetention = Object.prototype.hasOwnProperty.call(body || {}, "historyRetentionDays");
  let previousRetention = null;
  if (hasRetention) {
    const nextRetention = parseRetentionDays(body.historyRetentionDays);
    if (nextRetention === undefined)
      return json({ error: "历史留存天数必须是正整数，或设为永久保留" }, 400);
    previousRetention = rt.store.settings.historyRetentionDays ?? null;
    const isShortening = nextRetention != null &&
      (previousRetention == null || nextRetention < previousRetention);
    if (isShortening && body.confirmRetentionCleanup !== true) {
      const preview = await rt.history.previewCleanup(nextRetention);
      return json({
        error: "缩短历史留存期限会删除超期监测快照，请确认后重试",
        code: "HISTORY_CLEANUP_CONFIRMATION_REQUIRED",
        preview,
      }, 409);
    }
    patch.historyRetentionDays = nextRetention;
  }

  const refreshIntervalChanged = "refreshIntervalSec" in patch &&
    patch.refreshIntervalSec !== rt.store.settings.refreshIntervalSec;
  const needsImmediateCleanup = hasRetention && patch.historyRetentionDays != null &&
    (previousRetention == null || patch.historyRetentionDays < previousRetention);
  const enableChannelHealth = patch.channelHealthEnabled === true && rt.store.settings.channelHealthEnabled !== true;
  const settings = await rt.store.updateSettings(patch);
  if (enableChannelHealth) rt.channelHealth?.wake();
  if (hasRetention) rt.history.syncCleanupSchedule();
  if (refreshIntervalChanged) {
    restartPolling(rt);
    // 重置定时器后第一次触发要等满整个周期，不主动刷会显得设置没生效。
    refreshAll(rt).catch(() => {});
  }
  // 新设或缩短为有限期限时立即执行一次；同一策略的普通保存仍遵守每日一次的节奏。
  if (needsImmediateCleanup) await rt.history.runScheduledCleanup({ force: true });
  return json({ settings, channelHealthHasProbeToken: Boolean(rt.store.channelHealthProbeToken), history: await rt.history.getSummary(), tz: businessTimeZone(), secretsEncrypted: rt.store.secretsEncrypted });
});
