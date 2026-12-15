"use client";

import { useEffect, useState } from "react";
import { Button, Modal, Table } from "antd";
import { api, type ExchangeStatus } from "../../../lib/client";
import { formatZonedDateTime } from "../../../lib/format";
import { Panel } from "../../components/panel";

export function ExchangePanel({ initial }: { initial: ExchangeStatus }) {
  const [data, setData] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const current = data.history[0];
  const load = async (refresh: boolean) => {
    setLoading(true);
    try {
      setData(await api("/api/exchange-rates", { method: refresh ? "POST" : "GET" }));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    const timer = setTimeout(() => void load(false), data.nextCheck ? Math.max(data.nextCheck - Date.now() + 16000, 30000) : 16000);
    return () => clearTimeout(timer);
  }, [data]);
  return <div id="exchange-rates">
    <Panel title="汇率管理" extra={<Button size="small" loading={loading} onClick={() => void load(true)}>立即更新</Button>}>
      <p className="jy-num"><strong>{current ? `1 美元 = ${current.rate.toFixed(4)} 元` : "等待美元汇率"}</strong>　{current?.day}</p>
      <p className="jy-caption">中国外汇交易中心中间价 · <a href={data.source} target="_blank" rel="noreferrer">国家外汇管理局</a></p>
      <p className="jy-caption">北京时间每天 09:20 更新。新汇率公布前及休市日沿用最近公布值。</p>
      {data.lastChecked && <p className="jy-caption">上次检查 {formatZonedDateTime(data.lastChecked, "Asia/Shanghai")}</p>}
      {data.nextCheck && <p className="jy-caption">下次更新 {formatZonedDateTime(data.nextCheck, "Asia/Shanghai")}</p>}
      {(failed || data.error) && <p role="alert">{failed ? "暂时读不到汇率" : data.error}。{current ? `暂用 ${current.day} 的汇率。` : "美元站等待汇率。"}</p>}
      <Button type="link" onClick={() => { setOpen(true); void load(false); }}>历史汇率</Button>
    </Panel>
    <Modal open={open} onCancel={() => setOpen(false)} title="历史汇率" footer={null}>
      <Table loading={loading} dataSource={data.history} rowKey="day" size="small" pagination={{ pageSize: 10, showSizeChanger: false }}
        columns={[{ title: "公布日期", dataIndex: "day" }, { title: "每美元折合人民币", dataIndex: "rate", align: "right", render: (n: number) => n.toFixed(4) }]} />
    </Modal>
  </div>;
}
