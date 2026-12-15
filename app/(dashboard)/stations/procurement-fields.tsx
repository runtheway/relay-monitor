"use client";

import { Button, InputNumber, Radio, Select } from "antd";
import type { DailyRate, PublicResource } from "../../../lib/client";
import { purchaseQuote, rechargeTotals } from "../../../lib/procurement";
import { dayKeyInTz } from "../../../lib/business-time";
import { formatMoney } from "../../../lib/format";
import { More } from "../../components/more";

type Currency = "USD" | "CNY";
type Recharge = { day: string; currency: Currency; paid: number | null; credited: number | null; actualCny: number | null; feeCny: number | null };
type Purchase = { currency: Currency; ratio: number | null; mode: "daily" | "fixed" | "weighted"; fixedRate: number | null; recharges: Recharge[] };

export function ProcurementTags({ station }: {
  station: { isOwn?: boolean; type: string; quote?: PublicResource["quote"] };
}) {
  if (station.isOwn || station.type === "fixed") return null;
  const { quote } = station;
  const usd = quote?.currency === "USD";
  return <div className="jy-station-tags">
    {quote ? <>
      <em className={`jy-tag jy-stations-flag ${usd ? "jy-tag--info" : "jy-tag--type"}`}>{usd ? "美元站" : "人民币站"}</em>
      <em className="jy-tag jy-tag--muted jy-stations-flag">{quote.mode === "weighted" ? "充值均价" : quote.mode === "daily" ? "自动汇率" : usd ? "固定汇率" : "充值比例"}</em>
    </> : <em className="jy-tag jy-tag--muted jy-stations-flag">币种未设置</em>}
  </div>;
}

export function ProcurementFields({ value, onChange, latest, tz, ratios }: {
  value?: Purchase | null; onChange?: (value: Purchase) => void; latest?: DailyRate | null; tz: string; ratios: number[];
}) {
  const today = dayKeyInTz(Date.now(), tz);
  const usd = value?.currency === "USD";
  const update = (part: Partial<Purchase>) => onChange?.({ ...value!, ...part });
  const rows = value?.recharges ?? [];
  const revise = (index: number, patch: Partial<Recharge>) => update({ recharges: rows.map((r, i) => i === index ? { ...r, ...patch } : r) });
  const recharges = rows.map((r) => r.currency === "CNY" ? { ...r, actualCny: r.paid } : r);
  const quote = value && purchaseQuote({ ...value, recharges }, today, latest ? [latest] : []);
  const complete = recharges.every(r => r.currency !== value?.currency || (r.day && r.day <= today && r.actualCny && r.credited && r.paid));
  const totals = quote?.totals ?? rechargeTotals(recharges, today, value?.currency);
  const price = value?.mode === "weighted" && !complete ? null : quote?.cnyPerUnit;
  return <div className="jy-procurement">
    <div className="jy-station-currency">
      <span>结算币种</span>
      <Radio.Group aria-label="结算币种" optionType="button" buttonStyle="solid" value={value?.currency} onChange={({ target: { value: currency } }) => {
        onChange?.({ currency, ratio: value?.ratio ?? 1, mode: currency === "USD" ? "daily" : "fixed", fixedRate: null, recharges: rows });
      }} options={[{ value: "CNY", label: "人民币站" }, { value: "USD", label: "美元站" }]} />
      {!value && <span className="jy-caption">币种未设置，沿用原采购系数。</span>}
    </div>
    {value && <>
      <label>成本计算方式<Select aria-label="成本计算方式" value={value.mode} onChange={(mode) => update({ mode })}
        options={[...(usd ? [{ value: "daily", label: "每日自动汇率" }] : []), { value: "fixed", label: usd ? "手动固定汇率" : "人民币结算" }, { value: "weighted", label: "按充值均价" }]} /></label>
      {value.mode !== "weighted" && <label>充值比例
        <InputNumber min={0} aria-label="充值比例" value={value.ratio} onChange={(ratio) => update({ ratio })} />
        <span className="jy-caption">实付金额 ÷ 到账额度。原价充值填 1，八折填 0.8。</span>
      </label>}
      {usd && value.mode === "fixed" && <label>固定汇率（元 / 美元）
        <InputNumber min={0} aria-label="固定汇率" value={value.fixedRate} onChange={(fixedRate) => update({ fixedRate })} />
      </label>}
      <div className="jy-procurement-preview" role="status">
        {value.mode === "daily" && <p>{latest ? `结算汇率 1 美元 = ${latest.rate.toFixed(4)} 元 · ${latest.day}` : "等待美元汇率"} <a href="/settings#exchange-rates" target="_blank" rel="noreferrer">汇率管理</a></p>}
        <strong>每单位额度成本　{price != null && price > 0 ? `¥${Number(price.toFixed(6))}` : "待确认"}</strong>
        {price != null && price > 0 && ratios.map((ratio) => <p key={ratio}>分组倍率 ×{ratio}　参考成本 ¥{(ratio * price).toFixed(4)}</p>)}
        <p className="jy-caption">分组倍率只用于参考成本。账单实扣按单位成本换算一次。</p>
      </div>
      <More label={`充值流水（${rows.length} 笔）`} key={value.mode} defaultOpen={value.mode === "weighted"}>
        <p className="jy-caption">只累计当前币种截至当日的充值。充值均价 =（购汇实付或人民币实付 + 手续费）÷ 到账总额度。已结算的日期保留原价。</p>
        {rows.map((item, index) => <fieldset key={index} className="jy-recharge">
          <legend>第 {index + 1} 笔 · {item.currency === "USD" ? "美元" : "人民币"}</legend>
          <label>充值日期<input type="date" max={today} value={item.day} onChange={(e) => revise(index, { day: e.target.value })} /></label>
          <label>实付{item.currency === "USD" ? "美元" : "人民币"}<InputNumber min={0} value={item.paid} onChange={(paid) => revise(index, { paid })} /></label>
          <label>到账额度<InputNumber min={0} value={item.credited} onChange={(credited) => revise(index, { credited })} /></label>
          <label>手续费（元）<InputNumber min={0} value={item.feeCny} onChange={(feeCny) => revise(index, { feeCny })} /></label>
          {item.currency === "USD" && <label>购汇实付（元，不含手续费）<InputNumber min={0} value={item.actualCny} onChange={(actualCny) => revise(index, { actualCny })} /></label>}
          {item.currency === "USD" && !!item.paid && !!item.actualCny && <span className="jy-caption">购汇汇率 {(item.actualCny / item.paid).toFixed(4)}</span>}
          <Button type="text" danger size="small" onClick={() => update({ recharges: rows.filter((_, i) => i !== index) })}>移除此笔</Button>
        </fieldset>)}
        {rows.length > 0 && complete && <p>累计实付 {formatMoney(totals.paidCny + totals.feesCny)}　到账 {totals.credited}　均价 {totals.average != null ? `¥${totals.average.toFixed(6)}` : "—"}</p>}
        <Button onClick={() => update({ recharges: [...rows, { day: today, currency: value.currency, paid: null, credited: null, actualCny: null, feeCny: 0 }] })}>新增充值</Button>
      </More>
    </>}
  </div>;
}
