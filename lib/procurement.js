import { shiftDayLabel } from "./business-time.js";

export function readProcurement(input, today, rates = []) {
  const invalid = (message) => { throw Object.assign(new Error(message), { code: "INVALID_PROCUREMENT" }); };
  const amount = (value, label, zero = false) => {
    const n = Number(value);
    if (!["number", "string"].includes(typeof value) || !Number.isFinite(n) || (zero ? n < 0 : n <= 0))
      invalid(`请填写有效的${label}`);
    return n;
  };
  if (!["USD", "CNY"].includes(input?.currency)) invalid("请选择结算币种");
  const currency = input.currency;
  if (!["daily", "fixed", "weighted"].includes(input.mode)) invalid("请选择采购成本计算方式");
  const mode = currency === "CNY" && input.mode !== "weighted" ? "fixed" : input.mode;
  const ratio = amount(input.ratio === undefined || mode === "weighted" && input.ratio == null ? 1 : input.ratio, "充值比例");
  const fixedRate = mode === "fixed" ? currency === "CNY" ? 1 : amount(input.fixedRate, "固定汇率") : null;
  if (!Array.isArray(input.recharges ?? [])) invalid("充值记录格式有误");
  const recharges = (input.recharges ?? []).map((item) => {
    if (typeof item?.day !== "string" || shiftDayLabel(item.day, 0) !== item.day || item.day > today) invalid("请填写有效的充值日期");
    const paid = amount(item.paid, "实付金额");
    const unit = item.currency ?? currency;
    if (!["CNY", "USD"].includes(unit)) invalid("请填写充值币种");
    return { day: item.day, currency: unit, paid, credited: amount(item.credited, "到账额度"),
      actualCny: unit === "CNY" ? paid : amount(item.actualCny, "购汇实付人民币"), feeCny: amount(item.feeCny ?? 0, "手续费", true) };
  });
  const result = { currency, mode, ratio, fixedRate, recharges };
  if (mode === "weighted" && !recharges.some(item => item.currency === currency)) invalid("请添加当前结算币种的充值记录");
  const quote = purchaseQuote(result, today, rates);
  if (mode === "daily" && quote.rate == null ? ratio < 1e-6 || ratio >= 1e6 : quote.cnyPerUnit == null) invalid("每单位采购成本应在 0.000001 到 999999.999999 元之间");
  return result;
}

export function rechargeTotals(recharges, day, currency) {
  let paidCny = 0, credited = 0, feesCny = 0;
  for (const item of recharges) {
    if (item.day > day || item.currency !== currency) continue;
    paidCny += item.actualCny;
    feesCny += item.feeCny;
    credited += item.credited;
  }
  return { paidCny, feesCny, credited, average: credited > 0 ? (paidCny + feesCny) / credited : null };
}

export function purchaseQuote(config, day, rates) {
  const { currency, mode, ratio, fixedRate, recharges } = config;
  const daily = mode === "daily" ? rates.find((entry) => entry.day <= day) : null;
  const rate = mode === "daily" ? daily?.rate ?? null : mode === "weighted" ? null : currency === "CNY" ? 1 : fixedRate;
  const totals = mode === "weighted" ? rechargeTotals(recharges, day, currency) : null;
  const cost = totals ? totals.average : rate > 0 && ratio > 0 ? ratio * rate : null;
  const price = cost == null ? null : Math.round(cost * 1e6) / 1e6;
  return { currency, mode, ratio: totals ? null : ratio, rate, rateDay: daily?.day ?? null,
    cnyPerUnit: price > 0 && price < 1e6 ? price : null, ...(totals ? { totals } : {}) };
}

export function applyPurchaseQuote(station, day, rates) {
  if (!station?.procurement || station.isOwn || station.type === "fixed") return;
  station.quote = purchaseQuote(station.procurement, day, rates);
  station.cnyPerUsd = station.quote.cnyPerUnit;
}
