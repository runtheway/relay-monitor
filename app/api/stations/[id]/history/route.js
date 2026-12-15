// GET /api/stations/:id/history?hours=（趋势图用历史数据）——对应 v1 server.js 同名路由
import { withAuth, json } from "../../../../../lib/api.js";
import { dayKeyInTz, businessTimeZone } from "../../../../../lib/business-time.js";
import { usageUnitCosts } from "../../../../../server/station-usage.js";
import { dailySpendOf } from "../../../../../server/stations.js";

export const GET = withAuth(async (request, rt, params) => {
  const s = rt.store.get(params.id);
  if (!s) return json({ error: "找不到这个上游", code: "UPSTREAM_NOT_FOUND" }, 404);
  const searchParams = new URL(request.url).searchParams;
  const hours = Math.min(24 * 30, Math.max(1, Number(searchParams.get("hours")) || 72));
  const points = rt.history.points(s.id, hours);
  const dailySpend = dailySpendOf(rt, s);
  let unitCosts;
  if (s.quote) {
    const tz = businessTimeZone();
    const days = new Set(dailySpend.days.map(({ day }) => day));
    for (const [time] of points) days.add(dayKeyInTz(time, tz));
    const dates = [...days].sort();
    const rateOf = await usageUnitCosts(rt, [s], dates[0], dates.at(-1));
    unitCosts = Object.fromEntries(dates.map(day => [day, rateOf(s, day)]));
  }
  return json({
    points, unitCosts,
    prediction: rt.history.predict(s.id),
    dailySpend,
  });
});
