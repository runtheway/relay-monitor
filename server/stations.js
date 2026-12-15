// 站点响应拼装助手（v1 server.js redact 的平移版，改为显式接收 rt）。
// 隐藏敏感凭证，仅返回是否已配置；告警的去重状态（alertState，里面有通知发送失败的原文）前端用不到，不返回
import { businessTimeZone, dayBoundsInTz } from "../lib/business-time.js";
import { connectionDiagnostic } from "../lib/connection-test.js";
import { errorText } from "../lib/error-copy.js";
import { spendReadable } from "../lib/upstream-spend.js";
import { isActiveOwnStation } from "../db/store.js";

export function selectOwnStation(rt) {
  const active = (rt.store?.list?.() || []).filter(isActiveOwnStation);
  if (active.length > 1) {
    const code = "OWN_STATION_ALREADY_EXISTS";
    return { station: null, conflict: { code, error: errorText({ code }), stationIds: active.map((station) => station.id) } };
  }
  const station = active[0];
  return { station: station?.type === "newapi" && !rt._purgingStations?.has(station.id) ? station : null, conflict: null };
}

const stationWriteStatus = new Map([
  [400, ["INVALID_BASE_URL", "ACCESS_TOKEN_REQUIRED", "OWN_STATION_TYPE_INVALID", "OWN_STATION_MONITOR_REQUIRED", "AUTHORIZATION_CHANGED", "RESOURCE_CHANGED",
    "SECRET_TOO_SHORT", "SECRET_TOO_WEAK", "KEY_AGENT_URL_NOT_HTTPS", "INVALID_SUB2_SESSION", "ENDPOINT_CHANGED_SECRET_REQUIRED"]],
  [403, ["OWN_TOKEN_REJECTED", "OWN_USER_ID_MISMATCH", "OWN_CHANNEL_READ_DENIED", "OWN_IDENTITY_UNVERIFIED"]],
  [409, ["OWN_STATION_ALREADY_EXISTS", "OWN_STATION_ARCHIVED_EXISTS", "OWN_STATION_ARCHIVE_CONFLICT", "OWN_STATION_BASE_URL_LOCKED",
    "OWN_STATION_ARCHIVE_REQUIRED", "OWN_STATION_RESTORE_REQUIRED", "OWN_ACCOUNT_MISMATCH", "OWN_SOURCE_UNCONFIRMED"]],
  [500, ["SAVE_FAILED"]],
  [503, ["NOT_READY", "OWN_IDENTITY_UNAVAILABLE", "OWN_CHANNEL_CATALOGUE_UNAVAILABLE"]],
].flatMap(([status, codes]) => codes.map((code) => [code, status])));

export function stationWriteError(error) {
  const { code, archivedStations, expectedAccountId, actualAccountId, scope } = error;
  if (code === "INVALID_PROCUREMENT") return { status: 400, body: { code, error: error.message } };
  const status = stationWriteStatus.get(code);
  if (!status) throw error;
  return { status, body: { code, error: code === "SAVE_FAILED" ? "保存失败，请稍后重试" : errorText({ code }), ...(archivedStations ? { archivedStations } : {}),
    ...(expectedAccountId && actualAccountId ? { expectedAccountId, actualAccountId } : {}), ...(scope ? { scope } : {}),
  } };
}

// 今天花了多少：sub2api 直接用站点仪表盘接口的值；拿不到就按余额历史从业务时区零点推算（前端标 ≈）
export function todaySpendOf(rt, s) {
  const midnight = dayBoundsInTz(Date.now(), businessTimeZone()).startMs;
  const fromSite = Date.parse(s.balance?.checkedAt) >= midnight ? s.balance.todayUsed : null;
  const points = rt.history.data?.[s.id];
  const estimated = points?.length >= 2 && points.at(-1)[0] >= midnight;
  return { usd: fromSite ?? (estimated ? rt.history.usedSince(s.id, midnight) : null), estimate: fromSite == null && estimated === true };
}

// 余额趋势柱状图用：近 30 天每天花了多少 { state, source, days: [{ day, usd }], since, todayEstimate }（说明在 db/history.js dailySpendView）
//   state：ok 读到了 / denied 对方不给读以前的用量 / pending 读不到（新上游正在读，或读失败后台会再试）/ none 这种上游没有这个数（自营站点、固定成本、sk 密钥）
export function dailySpendOf(rt, station, today = null) {
  return spendReadable(station) ? rt.history.dailySpendView(station.id, today ?? todaySpendOf(rt, station), station.createdAt) : { state: "none", source: null, days: [], since: null, todayEstimate: false };
}

export function redact(rt, s) {
  const { accessToken, refreshToken, apiKey, password, s2Tokens, keyAgentSecret, onboardingOrigin, authorizationUpdateRef, alertState, profitInclusionChanges, resoldAdminKeysChangedAtMs, ...rest } = s;
  const balance = s.balance && !s.balance.ok
    ? { ...s.balance, error: connectionDiagnostic(s.balance.error, s) }
    : s.balance;
  const today = todaySpendOf(rt, s);
  return {
    ...rest,
    balance,
    hasAccessToken: !!accessToken,
    hasRefreshToken: !!s2Tokens?.refreshToken,
    hasApiKey: !!apiKey,
    hasPassword: !!password,
    hasKeyAgentSecret: !!keyAgentSecret,
    tokenInfo: s2Tokens
      ? { expiresAt: s2Tokens.expiresAt || null, lastLoginAt: s2Tokens.lastLoginAt || null }
      : null,
    prediction: rt.history.predict(s.id),
    dailySpend: dailySpendOf(rt, s, today),
    spark: rt.history.sparkline(s.id, 48),
    todayUsed: today.usd,
    todayIsEstimate: today.estimate,
    todayTokens: s.balance?.todayTokens ?? null,
    todayRequests: s.balance?.todayRequests ?? null,
  };
}
