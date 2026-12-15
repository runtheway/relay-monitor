import { createRequire } from "node:module";
import { dayKeyInTz, dayStartInTz, shiftDayLabel } from "../lib/business-time.js";

const { parse } = createRequire(import.meta.url)("next/dist/compiled/node-html-parser/index.js");
const zone = "Asia/Shanghai";
const source = "https://www.safe.gov.cn/AppStructured/hlw/RMBQuery.do";

export function readExchangeTable(html, endDay) {
  const table = parse(html).querySelector("table.list");
  const headers = table?.querySelectorAll("th").map((cell) => cell.text.trim()) ?? [];
  const date = headers.indexOf("日期"), usd = headers.indexOf("美元");
  if (date < 0 || usd < 0) throw new Error("汇率表缺少日期或美元列");
  const rows = [];
  for (const tr of table.querySelectorAll("tr")) {
    const cells = tr.querySelectorAll("td");
    if (!cells.length) continue;
    const day = cells[date]?.text.trim(), value = Number(cells[usd]?.text.trim());
    if (!day || shiftDayLabel(day, 0) !== day || day > endDay || !Number.isFinite(value) || value <= 0)
      throw new Error("汇率表内容有误");
    rows.push([day, Number((value / 100).toFixed(4))]);
  }
  if (!rows.length) throw new Error("没有读到美元汇率");
  return rows;
}

export function nextRateCheck(now, latest, failed) {
  if (failed) return now + 15 * 60000;
  const day = dayKeyInTz(now, zone);
  const release = dayStartInTz(day, zone) + 560 * 60000;
  if (now < release) return release;
  if (latest !== day && now < release + 2 * 3600000) return now + 15 * 60000;
  if (latest !== day && now < release + 8 * 3600000) return now + 3600000;
  return release + 86400000;
}

export async function startExchangeRates(rt) {
  const load = async () => {
    const [rows] = await rt.pool.query("SELECT DATE_FORMAT(rate_day, '%Y-%m-%d') AS day, cny_per_usd AS rate FROM usd_cny_rates ORDER BY rate_day DESC");
    rt.store.setExchangeRates(rows.map(({ day, rate }) => ({ day, rate: Number(rate) })));
  };
  await load();
  let timer, pending, lastChecked = null, nextCheck = null, error = null;
  const status = () => ({ history: rt.store.exchangeRates, source, lastChecked, nextCheck, error });
  const update = async () => {
    const endDate = dayKeyInTz(Date.now(), zone);
    const latest = rt.store.exchangeRates[0]?.day;
    const startDate = latest && latest > shiftDayLabel(endDate, -358) ? shiftDayLabel(latest, -7) : shiftDayLabel(endDate, -365);
    const url = new URL(source);
    url.search = new URLSearchParams({ startDate, endDate, queryYN: "true" });
    try {
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error("汇率读取失败");
      const rows = readExchangeTable(await response.text(), endDate);
      await rt.pool.query("INSERT INTO usd_cny_rates (rate_day, cny_per_usd) VALUES ? ON DUPLICATE KEY UPDATE cny_per_usd = VALUES(cny_per_usd)", [rows]);
      await load();
      error = null;
    } catch (cause) {
      console.warn("美元汇率读取失败", cause.message);
      error = "汇率更新失败，15 分钟后重试";
    }
    lastChecked = Date.now();
    nextCheck = nextRateCheck(lastChecked, rt.store.exchangeRates[0]?.day, error);
    timer = setTimeout(refresh, nextCheck - lastChecked);
    timer.unref();
    return status();
  };
  const refresh = () => {
    clearTimeout(timer);
    pending ??= update().finally(() => { pending = null; });
    return pending;
  };
  rt.exchange = { status, refresh, ready: refresh(), stop: () => clearTimeout(timer) };
}
