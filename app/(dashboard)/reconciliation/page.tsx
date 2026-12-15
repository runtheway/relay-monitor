"use client";
// 每日利润（设计 10-29）：页顶一句 + 四个数 + 每天的毛利小柱状图（选了好几天才有）+ 一张渠道表；点开一个渠道看每天一行，再点「计算明细」。
// 日期选项按所选范围登记缺账，后台补算；页面数据来自 /profit 和 /profit/detail（只读）。
// 默认打开今天，每分钟更新今日汇总。这一页只看结果，不改设置。用语按 design/ui-copy-spec.md；报错原文只放进「查看详细原因」（§8.2）。
import "../../styles/pages/reconciliation.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { OWN_CONSUME_LOG_CHECKED } from "../../components/recheck-consume-log";
import { Alert, Button, Drawer, Grid, Segmented } from "antd";
import { api, readWorkflowDestination } from "../../../lib/client";
import type { ProfitPageResponse, ProfitRow, WorkflowDestination } from "../../../lib/client";
import { DESTINATION_CHANGED, workflowActionMeta } from "../../../lib/workflow-actions";
import { reconciliationAccountingStart, sameReconciliationWindow } from "../../../lib/reconciliation-contract";
import { INCOME_UNREAD, OWN_STATION_UNSET, formatZonedTime, formatZonedWindow } from "../../../lib/format";
import { describeError, failureSentence, NO_INCLUDED_GROUPS_TEXT } from "../../../lib/error-copy";
import { ErrorState, PanelSkeleton, RefreshFailedBanner } from "../../components/data-state";
import { More } from "../../components/more";
import { Sym } from "../../components/icons";
import { useShellPage } from "../../components/shell-context";
import { useDrawerEscape } from "../../components/drawer-escape";
import { loadWorkflowActions } from "../../components/use-workflow-actions";
import { RECON_BUTTONS, SETUP_HREF } from "./recon-format";
import { COPY } from "./copy";
import { useProfitPage } from "./use-profit-page";
import type { ProfitWindow } from "./use-profit-page";
import { ProfitRangePicker } from "./profit-range-picker";
import { ProfitSummary } from "./profit-summary";
import { ProfitChart } from "./profit-chart";
import { ProfitTable } from "./profit-table";
import { ProfitDetail, detailTitle } from "./profit-detail";
import { footerNotes, isSingleDay, nextSort, rangeCaption, rangeDays, rowName } from "./profit-format";
import type { Ctx, Sort, SortKey } from "./profit-format";
import { dayKeyInTz } from "../../../lib/business-time";

// 从提醒或上游账单的链接进来时，链接指的那条绑定对不上（§8.1、§8.2）
const REMOVED = describeError({ code: "RULE_NOT_FOUND" }).text;
const UPSTREAMS_HREF = "/stations";
const SETTINGS_HREF = "/settings";

export default function ReconciliationPage() {
  const compact = !Grid.useBreakpoint().xl;
  const state = useProfitPage();
  const { config, data, loading, querying, error, activeWindow, switching, retryingKeys, retryErrors, detail } = state;
  // null = 默认排法（看今天分三组，看别的范围按毛利排、已解绑的放最后）；点了表头才是按那一列排
  const [sort, setSort] = useState<Sort | null>(null);
  const [destination, setDestination] = useState<WorkflowDestination | null>(null);
  const [workflowError, setWorkflowError] = useState("");
  const [destinationClosed, setDestinationClosed] = useState(false);
  const destinationResolved = useRef(false);

  const tz = data?.tz || data?.range?.timezone;
  // 这一行上游算一天的时区：从绑定配置里取（只给「这个上游按 UTC+5:30 算一天」那一句用）
  const rules: any[] = config?.rules || [];
  const [unit, setUnit] = useState<"CNY" | "USD" | null>(null);
  const ctx: Ctx = useMemo(() => ({ currency: unit ?? data?.displayCurrency ?? "CNY", tz: tz || "",
    zoneOf: (row: ProfitRow) => rules.find((rule) => row.ruleIds.includes(rule.id))?.timezone || tz }), [unit, data?.displayCurrency, tz, rules]);
  // 自营站点的收费记录读到哪儿了（表下面那一行）：页面加载时顺带读一次 /api/settings
  const [ownLog, setOwnLog] = useState<{ coveredToMs?: number | null; behindMs?: number | null } | null>(null);
  // 「重新检查」按钮（app/components/recheck-consume-log.tsx）点完以后，重读自己这一页的数据（按钮点了才读，不是打开页面就读；R2）
  useEffect(() => {
    const onChecked = () => { void state.load(activeWindow); };
    window.addEventListener(OWN_CONSUME_LOG_CHECKED, onChecked);
    return () => window.removeEventListener(OWN_CONSUME_LOG_CHECKED, onChecked);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWindow]);
  useEffect(() => { api("/api/settings").then((settings) => setOwnLog(settings?.ownLog ?? null)).catch(() => setOwnLog(null)); }, []);
  const asOf = data?.asOf ? Date.parse(data.asOf) : NaN;

  // 首屏：读链接里要处理的那条（来自提醒或上游账单），按它决定初始日期；没有就是今天
  const initialize = () => {
    const target = readWorkflowDestination(window.location.search, "reconciliation");
    const initialPreset = new URLSearchParams(window.location.search).get("preset") === "yesterday" ? "yesterday" : "today";
    setDestination(target);
    return state.initialize((current: any): ProfitWindow => {
      const rule = current?.rules?.find((item: any) => item.id === target?.ruleId);
      if (target?.error) setWorkflowError(target.error);
      else if (target && (!rule || !rule.enabled || rule.archivedAt)) setWorkflowError(REMOVED);
      return target?.action === "retry" && target.window && !target.error && rule?.enabled && !rule.archivedAt
        ? { preset: "custom", startMs: target.window.startMs, endMs: target.window.endMs }
        : { preset: initialPreset };
    });
  };
  // 首次配置读取失败时，「重新读取」也重走这一入口。
  useEffect(() => {
    void initialize();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 第一次读到数据后定位到链接指的那一行：日期还是链接那天就打开那天的计算明细；不是了写「这条已经变了」
  const workflowRow = data?.rows.find((row) => destination?.ruleId && row.ruleIds.includes(destination.ruleId)) || null;
  useEffect(() => {
    if (!destination || destinationResolved.current || !data || workflowError) return;
    destinationResolved.current = true;
    if (destination.action === "retry" && !sameReconciliationWindow(destination.window, { startMs: data.range.startMs, endMs: data.range.endMs, timezone: data.range.timezone })) {
      setWorkflowError(DESTINATION_CHANGED);
      return;
    }
    if (!workflowRow) return;
    requestAnimationFrame(() => document.querySelector(`[data-row-key="${CSS.escape(workflowRow.rowKey)}"]`)?.scrollIntoView({ block: "center" }));
    if (destination.action === "retry") void state.openDetail(workflowRow, dayKeyInTz(data.range.startMs, data.range.timezone));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destination, data, workflowError]);

  const refresh = async () => { await state.refresh(); void loadWorkflowActions(true, ["bills"]); };
  const retryRow = async (row: ProfitRow) => { await state.retryRow(row); void loadWorkflowActions(true, ["bills"]); };

  const closeDrawer = () => { state.closeDetail(); };
  const drawerOpen = !!detail;
  useDrawerEscape(drawerOpen, closeDrawer);

  const starts = rules.map(reconciliationAccountingStart).filter(Number.isFinite);
  const sinceMs = starts.length ? Math.min(...starts) : undefined;
  const rangeControl = useMemo(
    () => <ProfitRangePicker value={activeWindow} range={state.loadedWindow === activeWindow ? data?.range : undefined} tz={tz || "Asia/Shanghai"} sinceMs={sinceMs} onApply={state.applyWindow} />,
    // applyWindow 只接收新的范围；弹窗草稿由控件自己保存，自动刷新不重置正在编辑的日期。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeWindow, state.loadedWindow, data?.range, tz, sinceMs],
  );
  const ready = !loading && !!config;
  useShellPage({ onRefresh: ready ? refresh : undefined, asOf: Number.isFinite(asOf) ? asOf : null, range: ready ? rangeControl : undefined, autoRefreshMs: state.pollMs, tz });

  if (loading) {
    return <div className="jy-page jy-profit-page">
      <PanelSkeleton title={COPY.metric.gross} lines={2} />
      <PanelSkeleton title={COPY.table.title} lines={6} />
    </div>;
  }
  if (!data && error) {
    return <div className="jy-page jy-profit-page">
      <ErrorState center what={COPY.notice.readFailed} error={error} onRetry={() => void (config ? state.load(activeWindow) : initialize())} retrying={querying} />
    </div>;
  }

  const drawer = <Drawer
    className="jy-drawer jy-profit-drawer" placement="right" size={compact ? "100%" : 560} open={drawerOpen} onClose={closeDrawer} keyboard={false} destroyOnHidden
    title={detail ? detailTitle(detail.row, detail.day, ctx) : COPY.detail.expected}
  >
    {detail && data ? <ProfitDetail detail={detail} page={data} ctx={ctx} onRetry={() => void state.openDetail(detail.row, detail.day)} /> : null}
  </Drawer>;

  if (!data) return <>{drawer}</>;
  const page: ProfitPageResponse = data;
  const ownIncome = page.ownIncomeUnavailable;
  const retryHere = Boolean(workflowRow && destination?.action === "retry" && !workflowError);
  const destinationAlert = destination && !destinationClosed && (workflowError || (destination.action === "retry" && workflowRow)) ? <Alert
    type={workflowError ? "warning" : "info"} showIcon closable={{ "aria-label": "关闭" }} onClose={() => setDestinationClosed(true)}
    title={workflowError || `${rowName(workflowRow!)} · ${formatZonedWindow(destination.window)}`}
    description={!workflowError && workflowRow?.attention ? workflowRow.attention.title : undefined}
    action={<div className="jy-profit-buttons">
      {retryHere ? <Button size="small" loading={retryingKeys.has(workflowRow!.rowKey)} onClick={() => void retryRow(workflowRow!)}>{RECON_BUTTONS.retry}</Button> : null}
      {workflowError && workflowError !== REMOVED ? <Button size="small" href="/reconciliation">{RECON_BUTTONS.refresh}</Button> : null}
    </div>}
  /> : null;

  const notes = footerNotes(page, ctx, { upstreams: UPSTREAMS_HREF, settings: SETTINGS_HREF }, ownLog);
  const scopeNote = notes.find((note) => note.key === "coverage");
  const otherNotes = notes.filter((note) => note.key !== "coverage" && note.key !== "timing");
  const emptyAction = config?.ownStation ? { href: UPSTREAMS_HREF, label: COPY.table.goUpstreams } : { href: SETUP_HREF, label: COPY.table.setupOwnStation };

  return <div className="jy-page jy-profit-page">
    <div className="jy-profit-head">
      {page.financialSummary && <Segmented size="small" aria-label="金额单位" options={[{ value: "CNY", label: "人民币" }, { value: "USD", label: "主站额度" }]} value={ctx.currency} onChange={(value) => setUnit(value === "CNY" ? "CNY" : "USD")} />}
      <span className="jy-profit-caption">{switching ? "" : rangeCaption(page, ctx)}</span>
      {!switching && page.timing?.provisional ? <span className="jy-profit-timing">
        收入截至 {page.timing.incomeThroughMs == null ? "未确认" : formatZonedTime(page.timing.incomeThroughMs, tz)}
        <span aria-hidden="true"> · </span>成本截至 {page.timing.costThroughMs == null ? "未确认" : formatZonedTime(page.timing.costThroughMs, tz)}
        <span>今日利润暂估</span>
      </span> : null}
    </div>

    {!!page.pendingPurchases?.length && <Alert type="warning" showIcon title={`${page.pendingPurchases.join("、")} 等待采购成本，今天的利润尚未计入`} />}
    {destinationAlert}
    {error ? <RefreshFailedBanner asOf={Number.isFinite(asOf) ? asOf : null} tz={tz} error={error} onRetry={() => void state.load(activeWindow)} retrying={querying} /> : null}
    {ownIncome ? <div className="jy-banner" role="alert">
      <Sym kind="warn" />
      <div className="jy-banner__body"><b>{failureSentence(INCOME_UNREAD.title, describeError({ code: ownIncome.code }).text)}</b><p className="jy-caption">{INCOME_UNREAD.costOnly}</p></div>
      <Button size="small" loading={querying} onClick={() => void refresh()}>{workflowActionMeta("refresh")!.label}</Button>
    </div> : null}
    {!config?.ownStation && page.rows.length ? <Alert type="warning" showIcon title={OWN_STATION_UNSET} action={<Button size="small" href={SETUP_HREF}>{RECON_BUTTONS.setup}</Button>} /> : null}

    {page.rows.length ? <section className={`jy-profit-summary-block${switching ? " jy-profit-switching" : ""}`} aria-label="渠道利润汇总">
      <ProfitSummary page={page} ctx={ctx} />
      {page.financialSummary?.incomeUnconfirmed?.errorCode === "NO_INCLUDED_GROUPS" && <p className="jy-caption">{NO_INCLUDED_GROUPS_TEXT}</p>}
      {scopeNote ? <p className="jy-profit-scope"><span>计入渠道</span>{scopeNote.text}</p> : null}
    </section> : null}
    {page.rows.length ? <div className={`jy-profit-chart-wrap${switching ? " jy-profit-switching" : ""}`}><ProfitChart page={page} ctx={ctx} compact={compact} /></div> : null}

    <ProfitTable
      page={page} ctx={ctx} compact={compact} switching={switching} sort={sort} onSort={(key: SortKey) => setSort((current) => nextSort(current, key))} onSortChange={setSort} detailDay={isSingleDay(page) ? rangeDays(page).first : null} hold={!!detail}
      onOpenDetail={(row, day) => void state.openDetail(row, day)} onRetry={(row) => void retryRow(row)} onRefresh={() => void refresh()}
      retryingKeys={retryingKeys} retryErrors={retryErrors} empty={emptyAction}
      revealRuleId={destination?.ruleId}
    />

    {!switching && !!page.legacyInclusionDays?.length && <More label={COPY.notice.legacyInclusion(page.legacyInclusionDays.length)}>
      <p>{COPY.notice.legacyAmounts}</p>
      <p className="jy-caption">{page.legacyInclusionDays.join("、")}</p>
    </More>}
    {otherNotes.length && page.rows.length ? <p className="jy-caption jy-profit-notes">
      {otherNotes.map((note) => <span key={note.key}>{note.text}{note.link ? <> <a className="jy-link" href={note.link.href}>{note.link.text}</a></> : null}</span>)}
    </p> : null}

    {drawer}
  </div>;
}

