import { ReconciliationRepository } from "./reconciliation-repository.js";
import { unitCostOn } from "../lib/profit.js";

export async function usageUnitCosts({ pool, store }, stations, start, end) {
  const ids = stations.filter(station => station.quote).map(station => station.id);
  const prices = new Map();
  if (ids.length && start && end) {
    const [rules] = await pool.query("SELECT id, upstream_station_id FROM reconciliation_rules WHERE upstream_station_id IN (?)", [ids]);
    const owners = new Map(rules.map(rule => [rule.id, rule.upstream_station_id]));
    const facts = await new ReconciliationRepository(pool).listLedgerDayFacts([...owners.keys()], start, end);
    for (const fact of facts) {
      if (fact.costBasis === "fixed") continue;
      const stationId = fact.purchaseStationId ?? fact.billedStationId ?? owners.get(fact.ruleId);
      const key = `${stationId}|${fact.billDate}`, rate = fact.costRate ?? 1;
      prices.set(key, prices.has(key) && prices.get(key) !== rate ? null : rate);
    }
  }
  return (station, day) => {
    const key = `${station.id}|${day}`;
    return prices.has(key) ? prices.get(key) : unitCostOn(station, day, store.exchangeRates);
  };
}

// 每站每日消耗（$）：从日汇总读取，不随原始历史规模增长而变慢。成本估算页（app/api/analytics/route.js）和合并上游清单里的
// 「合并前后成本估算」读的是这一份，两处的数分毫不差。start、end 是业务时区的日期（YYYY-MM-DD，含两头）。
export async function dailyUsageRows(pool, stationIds, start, end) {
  if (!stationIds.length) return [];
  const [rows] = await pool.query(
    `SELECT station_id AS stationId,
            DATE_FORMAT(date, '%Y-%m-%d') AS date,
            used_usd AS usd
     FROM station_daily_usage
     WHERE station_id IN (?) AND date >= ? AND date <= ?
     ORDER BY date, stationId`,
    [stationIds, start, end]
  );
  return rows;
}
