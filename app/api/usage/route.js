// ---- 用量统计（分模型 / 分时间）------------------------------------------------
import { withAuth, json } from "../../../lib/api.js";
import { queryStationUsage } from "../../../lib/providers.js";
import { usageUnitCosts } from "../../../server/station-usage.js";
import { errorCodeOf } from "../../../lib/error-copy.js";
import { dayKeyInTz, dayStartInTz, isValidTimeZone, shiftDayLabel } from "../../../lib/business-time.js";

// 各站点用量接口逐个查开销不小，按范围缓存 60 秒（缓存挂 rt 上，不用模块级变量）
export const GET = withAuth(async (request, rt) => {
  const { store } = rt;
  const usageCache = (rt._usageCache ||= new Map());
  const sp = new URL(request.url).searchParams;
  const range = ["today", "24h", "7d", "30d"].includes(sp.get("range")) ? sp.get("range") : "today";
  const stationId = sp.get("station");
  // 用浏览器时区分桶：sub2api 站点面板也是按浏览器时区统计的，
  // 这样「今天」的口径和用户在站点上看到的完全一致
  let tz = String(sp.get("tz") || "");
  if (!isValidTimeZone(tz)) tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const cacheKey = `${range}|${tz}|${stationId || "*"}`;
  const hit = usageCache.get(cacheKey);
  if (request.method !== "POST" && hit && Date.now() - hit.at < 60000) return json(hit.payload);

  const now = Date.now();
  let startMs, granularity;
  if (range === "24h") {
    // 滚动 24 小时窗口（非自然日）
    startMs = now - 24 * 3600000;
    granularity = "hour";
  } else {
    // 自然日按浏览器时区的日历标签推进；跨夏令时时一天可能是 23 或 25 小时。
    const days = range === "30d" ? 29 : range === "7d" ? 6 : 0;
    startMs = dayStartInTz(shiftDayLabel(dayKeyInTz(now, tz), -days), tz);
    granularity = range === "today" ? "hour" : "day";
  }
  const endMs = now;

  const selected = store.list().filter((s) => s.type !== "fixed" && (!stationId || (stationId === "all" ? !s.isOwn : s.id === stationId)));
  const rateOf = await usageUnitCosts(rt, selected, dayKeyInTz(startMs, tz), dayKeyInTz(now, tz));
  const stations = await Promise.all(selected.map(async (s) => {
    const meta = { id: s.id, name: s.name, type: s.type, cnyPerUsd: s.cnyPerUsd ?? null, isOwn: !!s.isOwn };
    const previousSession = JSON.stringify(s.s2Tokens);
    try {
      const prices = new Map();
      const unitCostAt = s.quote ? (time) => {
        if (time == null) return null;
        if (!prices.has(time)) prices.set(time, rateOf(s, dayKeyInTz(time, tz)));
        return prices.get(time);
      } : null;
      const u = await queryStationUsage(s, {
        startMs, endMs, granularity, tz, unitCostAt,
        exactWindow: range === "24h",
        wantToday: range === "today",
      });
      if (s.quote) meta.quote = s.quote;
      if (unitCostAt) {
        let debit = 0, cost = 0;
        for (const point of u.trend) {
          const rate = unitCostAt(point.t);
          point.costCny = rate == null && point.cost > 0 ? null : point.cost * rate;
          if (point.costCny == null) meta.purchasePending = true;
          debit += point.cost;
          cost += point.costCny;
        }
        if (s.type !== "newapi" && range !== "today") {
          const vary = new Set(prices.values()).size > 1;
          meta.modelEstimate = vary;
          for (const model of u.models) {
            model.costCny = debit > 0 ? model.cost * cost / debit : model.cost > 0 ? null : 0;
            if (model.costCny == null) meta.purchasePending = true;
          }
        }
        if (range === "today" && s.quote.cnyPerUnit == null) meta.purchasePending = true;
      }
      return { ...meta, ok: true, ...u };
    } catch (err) {
      // code 给界面归类（§8.2），error 是原文（lib/providers.js 已打码）
      return { ...meta, ok: false, error: err?.message || String(err), code: errorCodeOf(err) };
    } finally {
      if (JSON.stringify(s.s2Tokens) !== previousSession) await store.save(s.id);
    }
  }));

  const payload = { range, station: stationId, granularity, startMs, endMs, tz, stations, generatedAt: new Date().toISOString() };
  usageCache.set(cacheKey, { at: Date.now(), payload });
  return json(payload);
});

export const POST = GET;
