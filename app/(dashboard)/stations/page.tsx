"use client";
// 上游资源：上游列表 + 编辑页 + 单个刷新 / 测试读取 / 归档 / 恢复 / 删除上游 + 余额趋势。
// 请求与旧版逐一对应（端点、方法、载荷不变）；页面标题、刷新按钮、数据截至时间交给外壳。
// 用语按 design/ui-copy-spec.md：共用的叫法从 lib/ 取，只在本页出现的写在下面的 COPY 里。
import "../../styles/pages/stations.css";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { App, Button, Checkbox, Dropdown, Grid, Input, Modal, Select, Tooltip } from "antd";
import type { MenuProps } from "antd";
import { api, readWorkflowDestination, type StationListResponse, type StationRates } from "../../../lib/client";
import { ProcurementTags } from "./procurement-fields";
import { keepOrder } from "../../../lib/keep-order.js";
import { OWN_LOAD } from "../../../lib/own-load.js";
import { orderUpstreams } from "../../../lib/upstream-order.js";
import { actionsByStation, buildOverviewActions, burnText, etaWindowDays, stationDisplayName } from "../../../lib/overview-actions";
import { basisText, EMPTY, formatAsOf, formatAsOfTime, formatCompact, formatMoney, formatZonedDateTime, LOADING_TEXT, NO_SPEND_TEXT, NO_UPSTREAM_TEXT, OWN_STATION_LABEL } from "../../../lib/format";
import { DEFAULT_BUSINESS_TIME_ZONE } from "../../../lib/business-time";
import { rateSnapshotOf, reportedBalanceOf } from "../../../lib/profit";
import { NAV_LABELS, STATION_TABS } from "../../../lib/brand";
import { testReadText, workflowActionMeta } from "../../../lib/workflow-actions";
import { failureText, refreshAllText, refreshOneText } from "../../../lib/error-copy";
import { CREDENTIAL_FIELDS, ONBOARDING_TYPES, UPSTREAM_FORM_TEXT, UPSTREAM_TYPES, onboardingBaseUrl } from "../../../lib/channel-onboarding.js";
import { EmptyState, ErrorState, RefreshFailedBanner, Skeleton } from "../../components/data-state";
import { ErrorDetail, noteOf } from "../../components/error-detail";
import { Icon, Sym } from "../../components/icons";
import { IssueBang, IssuePop } from "../../components/issue-bang";
import { Panel } from "../../components/panel";
import { RunwayTrack } from "../../components/runway";
import { Seg } from "../../components/seg";
import { SortHeader } from "../../components/sort-header";
import { useShellPage } from "../../components/shell-context";
import { Spark } from "../../components/spark";
import { LEVEL_ORDER, StatusText } from "../../components/status";
import { useUrlParams, useUrlState } from "../../components/use-url-state";
import { channelNameKey, channelNameOf, loadWorkflowActions, useWorkflowActions } from "../../components/use-workflow-actions";
import { workflowProblem } from "../../components/workflow-copy";
import TrendModal, { TREND_TEXT } from "../trend-modal";
import { buildStationView, resultIssue, testBalanceText, TYPES_MISSING_TEXT } from "./model";
import type { StationCheck, StationView } from "./model";
import { useAccountCenter } from "./account-center";
import { MergeNotice, useMergeUpstreams } from "../../components/merge-upstreams";
import type { MergeCounts } from "../../components/merge-upstreams";
import { MERGE_TEXT } from "../../../lib/upstream-merge-view.js";
import { StationDrawer } from "./station-drawer";
import { classifyOwnStations, formatOwnStationError } from "./own-station-state";
import { BindChannelModal, ChannelsDrawer, SwapKeyModal, UnbindModal, useChannelOptions } from "./channel-binding";
import type { ChannelOption, Upstream } from "./channel-binding";
import { BINDABLE_UPSTREAM_TYPES } from "../../../lib/channel-binding.js";
import { CHANNEL_BINDING } from "../../../lib/channel-binding-text";
import { hostOf } from "../../../lib/channel-binding.js";
import type { StationDrawerHandle } from "./station-drawer";

const FILTERS = ["all", "attention", "ok", "archived"] as const;
type Filter = (typeof FILTERS)[number];
const SORTS = ["", "-today", "today", "balance", "-balance", "days", "-days", "burn", "-burn"] as const;
type Sort = (typeof SORTS)[number];
const COLS = 7;
const STORAGE_PINNED = "jy-stations-pinned";
const STORAGE_SORT = "jy-stations-sort";
const STORAGE_ACTIVE_ONLY = "jy-stations-active-only";

const REFRESH = workflowActionMeta("refresh").label;
const DELETE = workflowActionMeta("delete_upstream");
const TEST_READ = workflowActionMeta("verify_identity").label;
const UPDATE_LOGIN = workflowActionMeta("update_authorization").label;
const FIXED_TYPE = UPSTREAM_TYPES.find((t) => t.value === "fixed")?.label || "";

// 状态格里「需处理」和页顶筛选同一个词（ui-copy-spec §5.2）
const ATTENTION = "需处理";
// 名称按钮的读屏提示「点名称打开编辑」：用 aria-describedby，不和行末的「编辑 上游名」重名
const EDIT_HINT_ID = "stations-edit-hint";

// 只在上游列表出现的说法（design/ui-copy-spec.md §3.3、§3.5、§6、§8.1）
const COPY = Object.freeze({
  readFailed: `读不到${STATION_TABS.list}`,
  refreshFailed: `${REFRESH}失败`,
  // 上游类型、汇率这些设置读不到时，还能看列表，只是不能新增、编辑
  metaFailed: TYPES_MISSING_TEXT,
  metaStale: "读不到最新的上游类型，先按上次读到的显示",
  testReadOk: (name: string, text: string) => `「${name}」${text}`,
  archive: "归档",
  archiveTitle: (name: string) => `归档「${name}」？`,
  archiveWhat: "不再刷新和提醒，历史数据保留。",
  archiveWhere: "归档后不出现在运营总览里，可以在「已归档」里恢复。",
  archiveOwnWhat: "归档自营站点会暂停全部渠道绑定、渠道健康监测、定价管理与日志同步。",
  archiveOwnWhere: "原历史数据会保留在「已归档」里，不会丢失。如果只是访问令牌过期，请直接点「去更新令牌」，不要归档后重新添加。",
  archiveOwnConfirm: "仍要归档",
  updateOwnTokenBtn: "去更新令牌",
  ownConflictTitle: "同时存在多个在用的自营站点",
  ownConflictDesc: (names: string) => `当前有多个自营站点在用（${names}），会导致渠道目录和历史记录错位。请先在下方列表把多余的自营站点归档，只保留原来那一个。`,
  archiveDone: (name: string) => `已归档「${name}」`,
  archiveGone: "这个上游已经归档或删除了",
  archiveFailed: "归档失败",
  toDelete: `改为${DELETE.label}…`,
  restore: "恢复",
  restoreOne: (name: string) => `恢复 ${name}`,
  restoreDone: (name: string) => `已恢复「${name}」，正在读取余额`,
  restoreFailed: "恢复失败",
  deleteTitle: (name: string) => `${DELETE.label}「${name}」？`,
  deleteWhat: "删除后不能恢复",
  deleteDesc: "这个上游的设置和历史数据会一起删掉。只想不再刷新和提醒，用「归档」。",
  deleteConfirm: "输入这个上游的名字确认：",
  deleteConfirmAria: (name: string) => `输入「${name}」确认${DELETE.label}`,
  deleteDone: (name: string) => `${DELETE.done}「${name}」`,
  deleteGone: "这个上游已经删除了",
  deleteFailed: "删除失败",
  edit: "编辑",
  editOne: (name: string) => `编辑 ${name}`,
  refreshOne: (name: string) => `${REFRESH} ${name}`,
  more: "更多操作",
  moreOf: (name: string) => `${name} 的更多操作`,
  trend: TREND_TEXT.title,
  trendOf: TREND_TEXT.of,
  trendTip: "近 48 小时的余额，点开看余额趋势",
  own: OWN_STATION_LABEL,
  notInProfit: "不算进利润",
  noRenewal: "不再续费",
  demo: "演示",
  noAddress: `还没填${CREDENTIAL_FIELDS.baseUrl.label}`,
  refreshing: "正在刷新",
  renewal: "请登录上游后更新授权。",
  loginUpstream: "前往上游登录",
  // 这个上游的数据比别的上游旧两轮刷新以上时，状态格下一行写「数据截至 14:20」（ui-copy-spec §6）
  staleTip: "后面几次刷新都没读到这个上游的新数据",
  // 一个上游有几件事（ui-copy-spec §5.2）：状态格「需处理 · 还有 1 个问题」，「⋯」里「按钮名：标题」
  moreTodos: (label: string, n: number) => `${label} · 还有 ${n} 个问题`,
  // 「还没确认这把 Key 属于哪个上游账号」放在上游这一行时，「这把 Key」说清是哪些渠道的（ui-copy-spec §5.2）；K 做完这条提示就没了
  ownerNames: (names: string[]) => `渠道${names.map((n) => `「${n}」`).join("")}用的 Key 还没确认属于哪个上游账号`,
  ownerMany: (first: string, n: number) => `渠道「${first}」等 ${n} 个渠道用的 Key 还没确认属于哪个上游账号`,
  ownerCount: (n: number) => `这个上游下 ${n} 个渠道用的 Key 还没确认属于哪个上游账号`,
  ownerNone: "这个上游的 Key 还没确认属于哪个上游账号",
  todoItem: (label: string, title: string) => `${label}：${title}`,
  editHint: "点名称打开编辑",
  today: (money: string) => `今天花费 ${money}`,
  todayTokens: (tokens: string) => `今天 ${tokens} Token`,
  emptyDesc: "加上上游、填好登录信息后，这里显示每个上游的余额、日均花费和可用天数。",
  pausedTitle: "没有在看余额的上游",
  pausedDesc: (n: number) => `另有 ${n} 个上游暂停了监控，`,
  archivedOnlyTitle: "没有在用的上游",
  archivedOnlyDesc: (n: number) => `另有 ${n} 个已归档的上游，可以在「已归档」里恢复。`,
  noMatch: "没有符合条件的上游。",
  clearFilters: "清除筛选",
  col: Object.freeze({ name: "上游", status: "状态", balance: "余额", burn: "日均花费", days: "可用天数", actions: "操作" }),
  views: "上游资源的标签页",
  search: "搜索上游、地址、渠道或 Key",
  searchAria: "搜索上游",
  summaryAria: "上游概况",
  summaryActive: "在用上游",
  summaryAttention: "需处理",
  summaryLowRunway: "快用完或已用完",
  summaryUnreadable: "读不到余额",
  summaryPendingRotation: "待确认换 Key",
  summaryUnbound: "未绑启用渠道",
  summaryRatedBalance: "已折算余额",
  summaryUnratedHint: (n: number) => `另有 ${n} 个上游未设汇率`,
  summaryPinned: "已置顶",
  summaryZombie: "空置可归档",
  activeOnly: "仅看跑量中",
  pin: "置顶关注",
  unpin: "取消置顶",
  pinAria: (name: string, pinned: boolean) => `${pinned ? "取消置顶" : "置顶关注"} ${name}`,
  markNoRenewal: "标为不再续费",
  resumeRenewal: "恢复续费",
  markedNoRenewal: (name: string) => `已将「${name}」标为不再续费，沉底并暂停余额提醒`,
  resumedRenewal: (name: string) => `已恢复「${name}」的续费提醒`,
  updateNoRenewalFailed: "修改续费状态失败",
  viewChannels: "查看渠道",
  zombieBarText: (n: number) => `当前筛出 ${n} 个空置上游（余额已空、没有启用渠道且今日无花费）`,
  batchArchiveBtn: "一键归档空置上游",
  batchArchiveTitle: (n: number) => `归档这 ${n} 个空置上游？`,
  batchArchiveDesc: "归档后不再刷新和提醒，历史数据完整保留，随时可在「已归档」里恢复。",
  batchArchiveDone: (n: number) => `已归档 ${n} 个空置上游`,
  batchArchiveFailed: "批量归档失败",
  byStatus: "按状态筛选",
  byType: "按类型筛选",
  allTypes: "全部类型",
  sortLabel: "排序",
  sortAria: "上游排序",
  sortOptions: [
    { value: "", label: "主力优先" },
    { value: "-today", label: "今日花费从高到低" }, { value: "today", label: "今日花费从低到高" },
    { value: "balance", label: "余额从低到高" }, { value: "-balance", label: "余额从高到低" },
    { value: "days", label: "可用时间从短到长" }, { value: "-days", label: "可用时间从长到短" },
    { value: "-burn", label: "日均花费从高到低" }, { value: "burn", label: "日均花费从低到高" },
  ],
  filter: Object.freeze({ all: "全部", attention: ATTENTION, ok: "无需处理", archived: "已归档" }),
  unownedBefore: (n: number) => `另有 ${n} 件需处理的事不在某一个上游上，在`,
  unownedAfter: "里处理。",
  cancel: "取消",
});

// 与 buildOverviewActions 的 stationId 同一口径，保证“需处理”与总览的待办完全对得上
const actionKey = (s: any) => String(s.id || stationDisplayName(s));


function compareNumbers(a: number | null, b: number | null, dir: 1 | -1) {
  if (a === b) return 0;
  if (a == null) return 1; // 无法计算的永远排最后
  if (b == null) return -1;
  return dir * (a - b);
}

function StationRateBar({ exchangeRate, exchangeError, spot, binance }: StationRates) {
  const [active, setActive] = useState("");
  const rates = [
    {
      label: "实时汇率", unit: "美元", rate: spot?.quote?.rate, error: spot?.failed && "更新失败，1 分钟后重试",
      source: <a href={spot?.source} target="_blank" rel="noreferrer">中国银行现汇卖出价</a>,
      info: "每分钟检查", time: spot?.quote && `北京时间 ${spot.quote.publishedAt}`,
    },
    {
      label: "结算汇率", unit: "美元", rate: exchangeRate?.rate, error: exchangeError,
      source: "外汇局公布的中间价", info: "美元站选择自动汇率时使用", time: exchangeRate?.day,
    },
    {
      label: "币安卖出", unit: "USDT", rate: binance?.quote?.rate, error: binance?.failed && "更新失败，1 分钟后重试",
      source: <a href="https://p2p.binance.com/zh-CN/trade/sell/USDT?fiat=CNY" target="_blank" rel="noreferrer">币安 C2C 卖出 USDT</a>,
      info: "每分钟检查", time: binance?.quote && `上次读取 ${formatZonedDateTime(binance.quote.checkedAt, "Asia/Shanghai")}（北京时间）`,
    },
  ];
  const detail = rates.find(({ label }) => label === active);
  return <section className="jy-station-rates" aria-label="上游汇率">
    {rates.map(({ label, unit, rate, error }) => <button key={label} type="button" className="jy-station-rate"
      aria-expanded={active === label} onClick={() => setActive(active === label ? "" : label)}>
      <span>{label}{error ? <><Sym kind="warn" /><span className="sr-only">更新失败</span></> : <Icon name="info" />}</span>
      <strong>{rate != null ? `1 ${unit} = ${rate.toFixed(4)} 元` : error ? "暂无报价" : "读取中"}</strong>
    </button>)}
    <Link href="/settings#exchange-rates" aria-label="汇率管理"><span>汇率</span>管理</Link>
    {detail && <div className="jy-station-rate-detail jy-caption">
      <span>{detail.source} · {detail.info}</span>
      {detail.time && <span>{detail.time}</span>}
      {detail.error && <span role="alert">{detail.error}{detail.rate != null && "，当前显示上次报价"}</span>}
    </div>}
  </section>;
}

export default function StationsPage() {
  const { message } = App.useApp();
  const compact = Grid.useBreakpoint().md === false;

  const [rates, setRates] = useState<StationRates>({});
  const [stations, setStations] = useState<any[]>([]);
  // 服务端返回列表的时刻：判断「数据旧了」的参照（staleAt）
  const [listAt, setListAt] = useState<number | null>(null);
  // 这次列表之后测试读取成功的上游：页面上显示的是刚读到的余额，下一次刷新列表之前不标「数据旧了」
  const [testedIds, setTestedIds] = useState<Record<string, true>>({});
  const [settings, setSettings] = useState<any>({ refreshIntervalSec: 60, lowBalanceUsd: 5 });
  const [types, setTypes] = useState<any[]>([]);
  const [rules, setRules] = useState<any>({});
  const [loaded, setLoaded] = useState(false);
  const [mergeCounts, setMergeCounts] = useState<MergeCounts>(null);
  const [ownConflictIds, setOwnConflictIds] = useState<string[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  // 每次读取资源后递增，上游账单随之重读
  const [accountsToken, setAccountsToken] = useState(0);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [metaError, setMetaError] = useState<Error | null>(null);
  // 业务时区（接口返回的 tz）：数据截至、归档日期、固定成本到期都按它写
  const [tz, setTz] = useState<string>(DEFAULT_BUSINESS_TIME_ZONE);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [refreshingIds, setRefreshingIds] = useState<Record<string, boolean>>({});
  const [retestingIds, setRetestingIds] = useState<Record<string, boolean>>({});
  const [restoringIds, setRestoringIds] = useState<Record<string, boolean>>({});
  // 列表内「测试读取」的结果只存在本地，不写库（同旧版）
  const [stationChecks, setStationChecks] = useState<Record<string, StationCheck>>({});
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);

  const [trendStation, setTrendStation] = useState<any>(null);
  // 上游的去留：默认归档，历史数据保留；删除上游要在单独的确认框里输入上游的名字
  const [archiveTarget, setArchiveTarget] = useState<any>(null);
  const [purgeTarget, setPurgeTarget] = useState<any>(null);
  const [purgeConfirm, setPurgeConfirm] = useState("");
  const [archiving, setArchiving] = useState(false);
  const [purging, setPurging] = useState(false);

  // 搜索词写进地址栏（停止输入 300ms 后），刷新与分享链接时保持
  const [queryParam, setQueryParam] = useUrlState<string>("q", "");
  const [query, setQuery] = useState(queryParam);
  const [filter, setFilter] = useUrlState<Filter>("filter", "all", FILTERS);
  const [kpiFilter, setKpiFilter] = useState<"" | "pinned" | "low" | "unreadable" | "rotation" | "zombie">("");
  const [typeFilter, setTypeFilter] = useUrlState<string>("type", "");
  const [sort, setSort] = useUrlState<Sort>("sort", "", SORTS);
  const [activeOnly, setActiveOnly] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [batchArchiveOpen, setBatchArchiveOpen] = useState(false);
  const [batchArchiving, setBatchArchiving] = useState(false);
  const [togglingRenewalIds, setTogglingRenewalIds] = useState<Record<string, boolean>>({});
  const [params, setParams] = useUrlParams();
  const editParam = params.get("edit"), focusParam = params.get("focus"), restoreParam = params.get("restore");

  // 记住用户的置顶关注、跑量开关与上次排序（地址栏显式传了 sort 时不覆盖）
  useEffect(() => {
    try {
      const savedPins = JSON.parse(localStorage.getItem(STORAGE_PINNED) || "[]");
      if (Array.isArray(savedPins)) setPinnedIds(savedPins.map(String));
      if (localStorage.getItem(STORAGE_ACTIVE_ONLY) === "1") setActiveOnly(true);
      const savedSort = localStorage.getItem(STORAGE_SORT) as Sort | null;
      if (!params.get("sort") && savedSort && (SORTS as readonly string[]).includes(savedSort)) {
        setSort(savedSort);
      }
    } catch {}
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onChangeSort = (next: Sort) => {
    setSort(next);
    try { localStorage.setItem(STORAGE_SORT, next); } catch {}
  };
  const onToggleActiveOnly = (checked: boolean) => {
    setActiveOnly(checked);
    try { localStorage.setItem(STORAGE_ACTIVE_ONLY, checked ? "1" : "0"); } catch {}
  };
  const togglePin = (id: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
      try { localStorage.setItem(STORAGE_PINNED, JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  // 写地址栏是异步的：记住自己写进去的值，回声到达时不回填输入框，否则会吞掉这期间新打的字
  const lastWrittenQuery = useRef(queryParam);
  useEffect(() => {
    if (query === queryParam) return;
    const t = setTimeout(() => {
      const next = query.trim() ? query : "";
      lastWrittenQuery.current = next;
      setQueryParam(next);
    }, 300);
    return () => clearTimeout(t);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps
  // 浏览器前进后退等外部改动了地址栏时才跟上
  useEffect(() => {
    if (queryParam === lastWrittenQuery.current) return;
    lastWrittenQuery.current = queryParam;
    setQuery(queryParam);
  }, [queryParam]);

  const drawerRef = useRef<StationDrawerHandle>(null);
  // 上游下面的渠道：右边抽屉 + 「绑定渠道」「解绑」小窗口；只管绑定、解绑，和利润没有关系；数据只有 /api/reconciliation/channels/options 一个读
  const ownState = useMemo(() => classifyOwnStations(stations), [stations]);
  const ownStation = ownState.status === "active" ? ownState.station : null;
  const channelOptions = useChannelOptions(ownStation?.id, accountsToken);
  // 绑定、解绑以后重读渠道，也刷新需处理（解绑的渠道那条「Key 没用量」要跟着消失）
  const afterChannelChange = async () => { await channelOptions.reload(); void loadWorkflowActions(true, ["bills"]); };
  const [channelsOf, setChannelsOf] = useState<Upstream | null>(null);
  const openChannelsOf = (stationId: string | null) => {
    const target = stations.find((item: any) => String(item.id) === stationId && !item.archivedAt && !item.isOwn);
    if (target) setChannelsOf({ id: target.id, name: stationDisplayName(target), address: hostOf(target.baseUrl) });
    return !!target;
  };
  const [binding, setBinding] = useState(false);
  // 打开抽屉、小窗口或某一行的「更多」菜单时，列表先不重排（免得点错行），关掉以后再按新顺序排
  const [editorOpen, setEditorOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [issueOpenId, setIssueOpenId] = useState<string | null>(null);
  const lastOrder = useRef<string[]>([]);
  const [unbinding, setUnbinding] = useState<ChannelOption | null>(null);
  const [swapping, setSwapping] = useState<ChannelOption | null>(null);
  // /stations?action=swap-key&stationId=&channelId=：先记下要换 Key 的渠道，渠道目录读到以后弹出它的「换 Key」小窗口
  const [pendingSwap, setPendingSwap] = useState<number | null>(null);
  // 更多菜单里的“编辑”：关闭抽屉后焦点回到这一行的更多按钮
  const moreTriggerRef = useRef<HTMLElement | null>(null);
  const uid = useId();

  // 轮询和手动刷新可能重叠，全部落地才算刷新结束
  const reloading = useRef(0);
  // 始终带上归档与暂停监控的资源：“已归档”只是一个筛选；暂停监控的资源在上游账单中管理
  const reload = useCallback(async (syncAux = true) => {
    reloading.current += 1;
    setLoadingList(true);
    try {
      const r: StationListResponse = await api("/api/stations?includeUnmonitored=true&includeArchived=true");
      setStations(r.stations);
      setRates({ exchangeRate: r.exchangeRate, exchangeError: r.exchangeError, spot: r.spot, binance: r.binance });
      setListAt(Date.parse(r.generatedAt || "") || null);
      setTestedIds({});
      setSettings(r.settings);
      setMergeCounts(r.merge ?? null);
      setOwnConflictIds(Array.isArray(r.ownStationConflict?.stationIds) ? r.ownStationConflict.stationIds : []);
      if (r.tz) setTz(r.tz);
      setLoaded(true);
      setLoadError(null);
      setRefreshedAt(r.asOf ?? null);
      return r.stations as any[];
    } catch (e: any) {
      setLoadError(e);
      throw e;
    } finally {
      reloading.current -= 1;
      if (!reloading.current) setLoadingList(false);
      if (syncAux) setAccountsToken((n) => n + 1);
    }
  }, []);

  // 合并重复的上游：列表顶上的提示和「合并记录」入口；抽屉里合并、退回成功后重读列表
  const merge = useMergeUpstreams({ onChanged: () => { reload().catch(() => {}); } });

  const loadMeta = useCallback(async () => {
    setLoadingMeta(true);
    try {
      const m = await api("/api/meta");
      setTypes(m.types);
      setRules(m.rules);
      setMetaError(null);
    } catch (e: any) {
      setMetaError(e);
      throw e;
    } finally {
      setLoadingMeta(false);
    }
  }, []);

  useEffect(() => {
    reload().catch(() => {});
    loadMeta().catch(() => {});
  }, [loadMeta, reload]);

  // 自动刷新跟随全局刷新间隔（下限 10 秒）；标签页在后台时跳过，回到前台的下一拍再拉
  // 「数据比别的旧」也按它算（staleAt）
  const refreshSec = Math.max(10, Number(settings.refreshIntervalSec) || 60);
  useEffect(() => {
    const t = setInterval(() => {
      if (document.hidden) return;
      reload(false).catch(() => {});
    }, refreshSec * 1000);
    return () => clearInterval(t);
  }, [refreshSec, reload]);

  // 顶部和列表工具栏共用同一刷新范围：更新上游余额和 Key 当前倍率。
  useShellPage({
    onRefresh: () => onRefreshAll(),
    asOf: refreshedAt,
    autoRefreshMs: refreshSec * 1000,
    tz,
  });

  const openEditor = (s: any | null, trigger?: HTMLElement | null, options?: { own?: boolean; restore?: boolean; focus?: "keyAgentUrl" | "keyAgentSecret" | "accessToken" | "apiKey" | "password" }) => drawerRef.current?.open(s, trigger, options);

  // /stations?edit=<id>：数据和类型都到齐后打开对应上游的抽屉，然后把参数从地址栏去掉；找不到就静默忽略。
  // edit=new 打开「新增上游」（运营总览的空状态用）
  useEffect(() => {
    if (!editParam || !loaded || loadingMeta || !types.length) return;
    const target = editParam === "new" ? null : stations.find((x) => String(x.id) === editParam);
    const focus = focusParam === "keyAgentUrl" || focusParam === "keyAgentSecret" || focusParam === "accessToken" || focusParam === "apiKey" || focusParam === "password" ? focusParam : undefined;
    const restore = restoreParam === "1" || (!!target?.isOwn && !!target?.archivedAt);
    if (target || editParam === "new") openEditor(target || null, null, { own: !!target?.isOwn, restore, focus });
    setParams({ edit: null, focus: null, restore: null });
  }, [editParam, loaded, loadingMeta, types.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // /stations?action=channels&stationId=<id>（运营总览的「去上游资源」）：数据到齐后打开这个上游的渠道抽屉，然后把参数从地址栏去掉；带 &bind=1 时连「绑定渠道」小窗口一起打开
  const actionParam = params.get("action");
  // 「去换 Key」：打开这个上游的渠道抽屉，直接弹出这个渠道的「换 Key」小窗口
  // 地址怎么读只有 lib/client.ts 的 readWorkflowDestination 一处（channelId 读成 channelIds:[id]）
  const openSwapKey = (search: string) => {
    const destination = readWorkflowDestination(search, "stations");
    if (!destination || destination.error) return;
    openChannelsOf(destination.stationId);
    if (destination.channelIds.length === 1) setPendingSwap(destination.channelIds[0]);
  };
  useEffect(() => {
    if (pendingSwap == null || !channelOptions.options?.ok) return;
    const channel = channelOptions.options.channels.find((item) => item.channelId === pendingSwap && item.ruleId != null);
    setPendingSwap(null);
    if (channel) setSwapping(channel);
  }, [pendingSwap, channelOptions.options]);
  useEffect(() => {
    if ((actionParam !== "channels" && actionParam !== "swap-key") || !loaded) return;
    if (actionParam === "swap-key") openSwapKey(window.location.search);
    else {
      const opened = openChannelsOf(params.get("stationId"));
      // 模型供需页的「去绑定渠道」：&bind=1 再把这个上游的「绑定渠道」小窗口也打开（上游找不到时不开，免得小窗口留着等下一次抽屉）
      if (opened && params.get("bind") === "1") setBinding(true);
    }
    setParams({ action: null, stationId: null, channelId: null, bind: null });
  }, [actionParam, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  const onRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      const r = await api("/api/refresh", { method: "POST", body: { scope: "upstreams" } });
      // /api/refresh 只返回在监控的上游；重新读取完整列表，归档与暂停监控的上游一并保留。
      // 刷新已经做完：读列表失败时由列表顶上的「读取失败」交代，这里照旧报刷新结果
      await reload().catch(() => {});
      if (metaError || !types.length) await loadMeta();
      await channelOptions.reload(true);
      // 和运营总览同一句：有读不到余额的说几个
      const done = refreshAllText(r?.stations);
      if (done.failed) message.warning(done.text);
      else message.success(done.text);
    } catch (e) {
      message.error(failureText(COPY.refreshFailed, e));
    } finally {
      setRefreshingAll(false);
    }
  };

  const onRefreshOne = async (s: any) => {
    setRefreshingIds((m) => ({ ...m, [s.id]: true }));
    try {
      const r = await api(`/api/stations/${s.id}/refresh`, { method: "POST", body: {} });
      setStations((list) => list.map((x) => (x.id === s.id ? { ...x, ...(r.station || {}), balance: r.balance } : x)));
      const done = refreshOneText(stationDisplayName(s), r.balance);
      if (done.ok) message.success(done.text);
      else message.warning(done.text);
    } catch (e) {
      message.error(failureText(COPY.refreshFailed, e));
    } finally {
      setRefreshingIds((m) => ({ ...m, [s.id]: false }));
    }
  };

  const onRetest = async (station: any) => {
    setRetestingIds((ids) => ({ ...ids, [station.id]: true }));
    setStationChecks((checks) => {
      const { [station.id]: _ignored, ...rest } = checks;
      return rest;
    });
    try {
      // 只传上游 ID 与类型；测试接口用已保存的登录信息读取，不写库、不刷新、不告警
      const result = await api("/api/stations/test", {
        body: { stationId: station.id, type: station.type },
      });
      if (!result.ok) {
        const issue = resultIssue(result);
        setStationChecks((checks) => ({ ...checks, [station.id]: { issue, checkedAt: new Date().toISOString() } }));
        return;
      }
      // 测试读取不写库：读取时刻不改（不拿浏览器的时刻），这一行在下一次刷新列表之前不标「数据旧了」——
      // 显示的是刚读到的余额，不是「读得比别的旧」（ui-design-spec §5.2）
      setTestedIds((ids) => ({ ...ids, [station.id]: true }));
      setStations((list) => list.map((item) => (item.id === station.id ? {
        ...item,
        balance: {
          ...(item.balance && item.balance.ok ? item.balance : {}),
          ok: true,
          checkedAt: item.balance?.checkedAt || null,
          latencyMs: result.latencyMs,
          account: result.account || null,
          remaining: result.remaining,
          currency: result.currency || null,
        },
      } : item)));
      message.success(COPY.testReadOk(stationDisplayName(station), testReadText({ ok: true, balance: testBalanceText(result) || "", bill: false })));
    } catch (e: any) {
      const issue = resultIssue(e);
      setStationChecks((checks) => ({ ...checks, [station.id]: { issue, checkedAt: new Date().toISOString() } }));
    } finally {
      setRetestingIds((ids) => ({ ...ids, [station.id]: false }));
    }
  };

  const onArchive = async () => {
    if (!archiveTarget) return;
    setArchiving(true);
    try {
      const result = await api(`/api/stations/${archiveTarget.id}`, { method: "DELETE" });
      if (result.ok) message.success(COPY.archiveDone(stationDisplayName(archiveTarget)));
      else message.warning(COPY.archiveGone);
      setArchiveTarget(null);
      await reload();
    } catch (e) {
      message.error(failureText(COPY.archiveFailed, e));
    } finally {
      setArchiving(false);
    }
  };

  const onPurge = async () => {
    if (!purgeTarget || !purgeMatches) return;
    setPurging(true);
    try {
      // 界面上输入的是上游的名字；接口的确认词不变
      const result = await api(`/api/stations/${purgeTarget.id}?purge=true`, { method: "DELETE", body: { confirm: "DELETE" } });
      if (result.ok) message.success(COPY.deleteDone(stationDisplayName(purgeTarget)));
      else message.warning(COPY.deleteGone);
      setPurgeTarget(null);
      setPurgeConfirm("");
      await reload();
    } catch (e) {
      message.error(failureText(COPY.deleteFailed, e));
    } finally {
      setPurging(false);
    }
  };

  const onToggleNoRenewal = async (s: any) => {
    const next = !s.noRenewal;
    setTogglingRenewalIds((m) => ({ ...m, [s.id]: true }));
    try {
      await api(`/api/stations/${s.id}`, { method: "PUT", body: { noRenewal: next } });
      setStations((list) => list.map((x) => (x.id === s.id ? { ...x, noRenewal: next } : x)));
      message.success(next ? COPY.markedNoRenewal(stationDisplayName(s)) : COPY.resumedRenewal(stationDisplayName(s)));
    } catch (e) {
      message.error(failureText(COPY.updateNoRenewalFailed, e));
    } finally {
      setTogglingRenewalIds((m) => ({ ...m, [s.id]: false }));
    }
  };

  const onBatchArchiveZombies = async (targets: StationView[]) => {
    if (!targets.length) return;
    setBatchArchiving(true);
    let doneCount = 0;
    try {
      for (const v of targets) {
        await api(`/api/stations/${v.s.id}`, { method: "DELETE" });
        doneCount += 1;
      }
      setBatchArchiveOpen(false);
      setKpiFilter("");
      message.success(COPY.batchArchiveDone(doneCount));
      await reload();
    } catch (e) {
      message.error(failureText(COPY.batchArchiveFailed, e));
      if (doneCount > 0) await reload().catch(() => {});
    } finally {
      setBatchArchiving(false);
    }
  };

  // 恢复：PUT archived=false，服务端恢复后会重新开始刷新
  const onRestore = async (s: any) => {
    setRestoringIds((m) => ({ ...m, [s.id]: true }));
    try {
      await api(`/api/stations/${s.id}`, { method: "PUT", body: { archived: false } });
      message.success(COPY.restoreDone(stationDisplayName(s)));
      setTimeout(() => reload().catch(() => {}), 800);
      await reload();
    } catch (e: any) {
      const detail = formatOwnStationError(e);
      const text = failureText(COPY.restoreFailed, e);
      message.error(detail ? `${text}（${detail}）` : text);
      if (s.isOwn && ["OWN_TOKEN_REJECTED", "OWN_USER_ID_MISMATCH", "OWN_CHANNEL_READ_DENIED", "OWN_ACCOUNT_MISMATCH", "OWN_IDENTITY_UNVERIFIED", "ACCESS_TOKEN_REQUIRED"].includes(String(e?.code || ""))) {
        openEditor(s, null, { own: true, restore: true, focus: "accessToken" });
      }
    } finally {
      setRestoringIds((m) => ({ ...m, [s.id]: false }));
    }
  };

  // 删除上游要输入这个上游的名字（§3.5），前后空格不算
  const purgeName = purgeTarget ? stationDisplayName(purgeTarget) : "";
  const purgeMatches = !!purgeTarget && purgeConfirm.trim() === purgeName;
  const openPurge = (s: any) => {
    setPurgeTarget(s);
    setPurgeConfirm("");
  };

  // 新增后后台正在首查，稍后再拉一次拿到余额（同旧版）
  const onSaved = async () => {
    setTimeout(() => reload().catch(() => {}), 800);
    await reload();
  };

  // “需处理”直接复用总览的待办规则：同一批在用资源、同一份规则和阈值，账号与账单待办也算在内
  // 列表只放在监控的资源（归档的照常放在「已归档」里）；暂停监控的资源在「上游账单」标签中查看与重新启用
  const listed = useMemo(() => stations.filter((s) => s.monitorEnabled !== false || s.archivedAt), [stations]);
  const paused = stations.filter((s) => s.monitorEnabled === false && !s.archivedAt);
  // 账号待办由上游账单读到后发布，这里只补读账单待办
  const { actions: workflowActions, channelNames } = useWorkflowActions(true, ["bills"]);

  const { todosById, unowned } = useMemo(() => {
    const live = listed.filter((s) => !s.archivedAt);
    const all = buildOverviewActions(live, { tz, rules, settings, workflowActions }).all;
    const ids = new Set(live.map(actionKey));
    // 按账号或核算关联归类、不落在单个资源上的待办只在运营总览处理，这里交代条数
    return { todosById: actionsByStation(all), unowned: all.filter((a: any) => !a.stationId || !ids.has(String(a.stationId))).length };
  }, [listed, tz, rules, settings, workflowActions]);

  // 「还没确认这把 Key 属于哪个上游账号」：同一个上游下几条绑定都没确认时，总览按种类去重只留一条，渠道要从原始事项里合起来（ui-copy-spec §5.2）
  // 这类动作只由 COST_OWNER_UNVERIFIED、LEGACY_IDENTITY_UNVERIFIED 引出，标题都是「还没确认这把 Key 属于哪个上游账号」
  const isOwnerTodo = (a: any) => a.kind === "verify_identity";
  const ownerChannels = useMemo(() => {
    const byStation = new Map<string, Map<string, { own: unknown; id: number }>>();
    for (const a of workflowActions as any[]) {
      if (!isOwnerTodo(a) || a.stationId == null) continue;
      const key = String(a.stationId);
      const list = byStation.get(key) || new Map();
      for (const id of a.channelIds || []) list.set(channelNameKey(a.ownStationId, id), { own: a.ownStationId, id: Number(id) });
      byStation.set(key, list);
    }
    return byStation;
  }, [workflowActions]);

  // 这个上游身上要处理的事（利润类、账号类），先后同运营总览
  const todosOf = (v: StationView) => (v.archived ? [] : (todosById.get(actionKey(v.s)) || []).filter((a: any) => a.workflow));

  const critDays = etaWindowDays(rules);
  const views = useMemo(() => {
    const now = Date.now();
    return listed.map((s) => buildStationView(s, {
      settings,
      rules,
      tz,
      check: stationChecks[s.id],
      attention: !s.archivedAt && todosById.has(actionKey(s)),
      now,
    }));
  }, [listed, settings, rules, tz, stationChecks, todosById]);

  const live = views.filter((v) => !v.archived);
  const archived = views.filter((v) => v.archived);
  const { channelsByUpstream, pendingRotationByUpstream, totalPendingRotations, unboundEnabledCount } = useMemo(() => {
    const byUpstream = new Map<string, ChannelOption[]>();
    const pendingByUpstream = new Map<string, number>();
    let totalPending = 0;
    let unboundEnabled = 0;
    if (channelOptions.options?.ok) {
      for (const ch of channelOptions.options.channels) {
        if (ch.upstreamStationId) {
          const id = String(ch.upstreamStationId);
          const list = byUpstream.get(id) || [];
          list.push(ch);
          byUpstream.set(id, list);
          if (ch.rotation) {
            pendingByUpstream.set(id, (pendingByUpstream.get(id) || 0) + 1);
            totalPending += 1;
          }
        } else if (ch.enabled) {
          unboundEnabled += 1;
        }
      }
    }
    return {
      channelsByUpstream: byUpstream,
      pendingRotationByUpstream: pendingByUpstream,
      totalPendingRotations: totalPending,
      unboundEnabledCount: unboundEnabled,
    };
  }, [channelOptions.options]);
  // 「需处理」与「无需处理」互补，两者相加等于「全部」
  const needsWork = (v: StationView) => v.attention || v.level === "crit" || v.level === "warn" || (pendingRotationByUpstream.get(v.id) || 0) > 0;
  const counts: Record<Filter, number> = {
    all: live.length,
    attention: live.filter(needsWork).length,
    ok: live.filter((v) => !needsWork(v)).length,
    archived: archived.length,
  };
  const isUnreadableUpstream = (v: StationView) => !v.s.isOwn && (!!v.issue || (!v.fixed && !!v.s.balance && !v.s.balance.ok));
  const isLowRunwayUpstream = (v: StationView) => !v.s.isOwn && !isUnreadableUpstream(v) && !v.fixed && !v.s.noRenewal && (v.level === "crit" || (v.s.balance?.ok && Number(v.s.balance.remaining) <= 0));
  const boundInfoOf = (v: StationView) => {
    const bound = channelsByUpstream.get(v.id) || [];
    const enabledCount = bound.filter((ch) => ch.enabled !== false).length;
    return { boundCount: bound.length, enabledCount };
  };
  // 渠道全禁用且今日无花费、或零消耗空站、或无今日花费的 ≤$1 残余零头站：默认排序降权沉底，避免压过跑量主力
  const isDemotedUpstream = (v: StationView) => {
    if (v.s.isOwn || v.s.noRenewal || v.fixed || v.archived || pinnedSet.has(v.id)) return false;
    const { boundCount, enabledCount } = boundInfoOf(v);
    const todayUsed = Number(v.s.todayUsed) || 0;
    const burnPerDay = Number(v.s.prediction?.burnPerDay) || 0;
    const ok = !!v.s.balance?.ok;
    const rem = ok ? Number(v.s.balance.remaining) : null;
    if (boundCount > 0 && enabledCount === 0 && todayUsed <= 0) return true;
    if (ok && rem != null && rem <= 0 && burnPerDay <= 0 && todayUsed <= 0) return true;
    if (ok && rem != null && rem > 0 && rem <= 1 && todayUsed <= 0) return true;
    return false;
  };
  const isActiveRunning = (v: StationView) => {
    if (v.archived) return true;
    if (v.s.isOwn || pinnedSet.has(v.id) || (pendingRotationByUpstream.get(v.id) || 0) > 0) return true;
    if (Number(v.s.todayUsed) > 0) return true;
    if (isDemotedUpstream(v) || v.s.noRenewal) return false;
    const { enabledCount } = boundInfoOf(v);
    return enabledCount > 0 || Number(v.s.prediction?.burnPerDay) > 0 || v.fixed || isUnreadableUpstream(v);
  };
  const isZombieUpstream = (v: StationView) => {
    if (v.s.isOwn || v.fixed || v.archived || pinnedSet.has(v.id)) return false;
    const { enabledCount } = boundInfoOf(v);
    const todayUsed = Number(v.s.todayUsed) || 0;
    const burnPerDay = Number(v.s.prediction?.burnPerDay) || 0;
    return !!v.s.balance?.ok && Number(v.s.balance.remaining) <= 0 && todayUsed <= 0 && burnPerDay <= 0 && enabledCount === 0;
  };
  const zombieUpstreams = useMemo(() => live.filter(isZombieUpstream), [live, channelsByUpstream, pinnedSet]); // eslint-disable-line react-hooks/exhaustive-deps
  const pinnedLiveCount = useMemo(() => live.filter((v) => !v.s.isOwn && pinnedSet.has(v.id)).length, [live, pinnedSet]);
  const summaryStats = useMemo(() => {
    const upstreams = live.filter((v) => !v.s.isOwn);
    let lowRunway = 0, unreadable = 0, ratedCny = 0, ratedCount = 0, unratedCount = 0;
    for (const v of upstreams) {
      if (isUnreadableUpstream(v)) unreadable += 1;
      else if (isLowRunwayUpstream(v)) lowRunway += 1;
      if (!v.fixed && v.s.balance?.ok) {
        const isExplicitRate = v.rateSource !== "default" || v.s.balance.currency === "CNY";
        if (isExplicitRate && v.rate != null) {
          ratedCny += Number(v.s.balance.remaining) * v.rate;
          ratedCount += 1;
        } else {
          unratedCount += 1;
        }
      }
    }
    return { activeUpstreams: upstreams.length, lowRunway, unreadable, ratedCny, ratedCount, unratedCount };
  }, [live]);

  // 默认排序按需要关注的程度：档位和那几件事里最严重的那个（ui-design-spec §5.2）
  const rankOf = (v: StationView) => Math.min(LEVEL_ORDER[v.level], ...todosOf(v).map((a: any) => LEVEL_ORDER[a.level as keyof typeof LEVEL_ORDER] ?? Infinity));
  const q = query.trim().toLowerCase();
  const byStatus = filter === "archived" ? archived : filter === "attention" ? live.filter(needsWork) : filter === "ok" ? live.filter((v) => !needsWork(v)) : live;
  const byKpi = kpiFilter === "pinned" ? live.filter((v) => !v.s.isOwn && pinnedSet.has(v.id))
    : kpiFilter === "low" ? byStatus.filter(isLowRunwayUpstream)
    : kpiFilter === "unreadable" ? byStatus.filter(isUnreadableUpstream)
    : kpiFilter === "rotation" ? byStatus.filter((v) => (pendingRotationByUpstream.get(v.id) || 0) > 0)
    : kpiFilter === "zombie" ? live.filter(isZombieUpstream)
    : byStatus;
  const matched = byKpi
    .filter((v) => !activeOnly || filter === "archived" || kpiFilter === "zombie" || isActiveRunning(v))
    .filter((v) => !typeFilter || v.s.type === typeFilter)
    .filter((v) => {
      if (!q) return true;
      const aliases = Array.isArray(v.s.aliases) ? v.s.aliases : [];
      if ([v.s.name, v.s.baseUrl, v.host, v.s.balance?.account, ...aliases].some((x) => String(x || "").toLowerCase().includes(q))) return true;
      const boundChannels = channelsByUpstream.get(v.id);
      if (boundChannels?.some((ch) => [ch.name, String(ch.channelId), ch.tokenName, ch.address].some((x) => String(x || "").toLowerCase().includes(q)))) return true;
      return false;
    });
  // 默认排法（lib/upstream-order.js）：置顶关注 → 高危主力 → 正在跑量的主力 → 停用降权/闲置 → 自营站点和不再续费的；点表头排序和已归档标签页照旧
  const byDays = (dir: 1 | -1) => (a: StationView, b: StationView) => compareNumbers(a.sortDays, b.sortDays, dir) || String(a.s.name).localeCompare(String(b.s.name), "zh-CN");
  const sortKey = sort.replace(/^-/, "");
  const sortDirection = sort.startsWith("-") ? "desc" : "asc";
  const fallbackUsdRate = rates.exchangeRate?.rate && Number(rates.exchangeRate.rate) > 0 ? Number(rates.exchangeRate.rate) : null;
  const sortRateOf = (v: StationView) => {
    if (v.rate == null) return null;
    if (v.rateSource === "default" && v.s.balance?.currency !== "CNY" && fallbackUsdRate != null) return fallbackUsdRate;
    return v.rate;
  };
  const sortValue = (v: StationView) => {
    if (sortKey === "days") return v.sortDays;
    const rate = sortRateOf(v);
    if (sortKey === "today") {
      if (v.archived) return null;
      return !v.fixed && rate != null && v.s.balance?.ok && v.s.todayUsed != null ? Number(v.s.todayUsed) * rate : null;
    }
    if (sortKey === "balance") return !v.fixed && rate != null && v.s.balance?.ok ? Number(v.s.balance.remaining) * rate : null;
    if (v.archived) return null;
    return v.fixed ? v.fx?.daily ?? null : rate != null && v.s.prediction?.burnPerDay != null ? v.s.prediction.burnPerDay * rate : null;
  };
  const orderedViews = (() => {
    if (sort) {
      return [...matched].sort((a, b) => {
        const pa = !a.archived && !a.s.isOwn && pinnedSet.has(a.id) ? 0 : 1;
        const pb = !b.archived && !b.s.isOwn && pinnedSet.has(b.id) ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return compareNumbers(sortValue(a), sortValue(b), sortDirection === "asc" ? 1 : -1) || String(a.s.name).localeCompare(String(b.s.name), "zh-CN");
      });
    }
    if (filter === "archived") return [...matched].sort((a, b) => rankOf(a) - rankOf(b) || byDays(1)(a, b));
    const byId = new Map(matched.map((v) => [v.id, v]));
    return orderUpstreams(matched.map((v) => {
      const b = v.s.balance, ok = !!b?.ok;
      const rate = sortRateOf(v);
      const burnCny = ok && rate != null && v.s.prediction?.burnPerDay != null ? Number(v.s.prediction.burnPerDay) * rate : 0;
      const todayCny = ok && rate != null && v.s.todayUsed != null ? Number(v.s.todayUsed) * rate : 0;
      // 仅授权失效、连接故障等运行类高危待办进最高危组；对账/渠道绑定类待办（review_source 等）不压过 3 天内断流主力
      const hasOperationalRed = todosOf(v).some((a: any) => a.level === "crit" && ["update_authorization", "check_connection", "fix_agent_url", "fix_agent_token", "recheck_consume_log"].includes(String(a.kind || "")));
      return {
        id: v.id, name: String(v.s.name ?? ""),
        pinned: !v.s.isOwn && pinnedSet.has(v.id),
        demoted: isDemotedUpstream(v),
        bottom: !!v.s.isOwn || !!v.s.noRenewal,
        red: hasOperationalRed,
        empty: ok && !v.fixed && Number(b.remaining) <= 0, unreadable: !v.fixed && (!!v.issue || (!!b && !ok)),
        remaining: ok ? Number(b.remaining) : null, burnPerDay: v.s.prediction?.burnPerDay,
        cny: ok && rate != null ? Number(b.remaining) * rate : null,
        todayCny,
        burnCny,
        endAt: v.fixed && v.fx?.active && v.fx.nextEnd != null ? v.fx.nextEnd : null,
      };
    }), Date.now()).map((item) => byId.get(item.id)!);
  })();
  const holdOrder = editorOpen || menuOpen || issueOpenId != null || !!channelsOf || binding || !!unbinding || !!swapping || !!trendStation || !!archiveTarget || !!purgeTarget || batchArchiveOpen;
  const rowIds = keepOrder(lastOrder.current, orderedViews.map((v) => v.id), holdOrder);
  lastOrder.current = rowIds;
  const viewById = new Map(orderedViews.map((v) => [v.id, v]));
  const rows = rowIds.map((id) => viewById.get(id)!);
  const filtered = !!q || !!typeFilter || filter !== "all" || !!kpiFilter || activeOnly;
  const clearFilters = () => {
    setQuery("");
    setKpiFilter("");
    onToggleActiveOnly(false);
    // 同搜索框：记下写进去的空值，回声到达时不清掉这期间新打的字
    lastWrittenQuery.current = "";
    setParams({ filter: null, type: null, q: null });
  };
  const onSort = (key: "balance" | "days" | "burn") => onChangeSort(sortKey === key ? (sortDirection === "asc" ? `-${key}` : key) : key === "burn" ? "-burn" : key);

  // 弹窗内 KPI 用列表里的最新站点数据（轮询会更新）
  const trendCur = trendStation ? stations.find((x) => x.id === trendStation.id) || trendStation : null;
  const canAdd = !!types.length && !loadingMeta;

  // 上游列表里的操作改到的东西（身份、授权、核算）都在服务端，重读列表即可
  const reloadAfterAccountChange = useCallback(async () => { await reload(); }, [reload]);

  const accounts = useAccountCenter({
    stations,
    types,
    loadingMeta,
    compact,
    loaded,
    loadingList,
    loadError,
    reload: reloadAfterAccountChange,
    reloadToken: accountsToken,
    openEditor: (station, options) => openEditor(station, null, options),
    openTrend: setTrendStation,
    openSwapKey,
  });

  // 行内的账号待办：本页能处理的直接打开对应抽屉或区块，不整页刷新
  const router = useRouter();
  const openTodo = (href: string) => {
    // 「去上游资源」：打开这个上游的渠道抽屉，在那里解绑再绑
    const search = href.startsWith("/stations") ? new URL(href, "https://workflow.invalid").searchParams : null;
    if (search?.get("action") === "channels") { openChannelsOf(search.get("stationId")); return; }
    if (search?.get("action") === "swap-key") { openSwapKey(search.toString()); return; }
    // 自营授权、连接检查与读取服务修复等 ?edit= 链接复用现有 editParam 打开抽屉
    if (search?.get("edit")) {
      setParams({
        edit: search.get("edit"),
        focus: search.get("focus"),
        restore: search.get("restore"),
      });
      return;
    }
    if (!href.startsWith("/stations")) {
      router.push(href);
      return;
    }
    accounts.openWorkflow(href);
  };

  // 这个上游的数据比服务端此刻旧「2 × 刷新间隔 + 30 秒」以上：返回「数据截至 14:20」，否则 null（ui-design-spec §5.2）。
  // 30 秒是单次读取超时的余量。两边都是服务端的时刻，不拿浏览器的时钟比；所有上游都旧了、只有一个上游时也照样标。
  // 接口没给此刻（旧版服务端）时退回到在用上游里最新的读取时刻。读不到余额的上游下面另有一行说原因，不再标
  const readAt = (v: StationView) => (v.fixed || v.archived || v.issue || !v.checkedAt ? NaN : new Date(v.checkedAt).getTime());
  const staleRef = listAt ?? Math.max(0, ...live.map(readAt).filter(Number.isFinite));
  const staleAt = (v: StationView) => {
    if (testedIds[v.s.id]) return null;
    const at = readAt(v);
    // 自营站点后台只每 5 分钟读一次（lib/own-load.js），阈值按它的间隔算，不然它永远「数据截至」
    const everySec = v.s.isOwn ? Math.max(refreshSec, OWN_LOAD.STATION_POLL_MS / 1000) : refreshSec;
    return Number.isFinite(at) && staleRef - at > (2 * everySec + 30) * 1000 ? formatAsOf(v.checkedAt, tz) : null;
  };
  const retryAll = () => {
    reload().catch(() => {});
    if (metaError || !types.length) loadMeta().catch(() => {});
  };

  // ---- 单元格 --------------------------------------------------------------
  // 读不到余额的问题收进名字后面的红色感叹号：悬停一句，点开小气泡（第一句是原因或测试读取的结果、数据截至、详细原因、测试读取；
  // 登录信息、权限、人机验证这三类多一个「更新登录信息」，打开编辑抽屉、停在登录那一栏）。行高不变
  const loginFieldOf = (type: string) => (type === "sub2api-password" ? "password" : type === "newapi-key" ? "apiKey" : "accessToken") as "password" | "apiKey" | "accessToken";
  const renewalNotice = (v: StationView) => {
    if (v.archived || !v.s.type?.startsWith("sub2api") || !["auth", "captcha"].includes(String(v.issue?.category))) return null;
    const baseUrl = onboardingBaseUrl(v.s.baseUrl);
    if (!baseUrl) return null;
    return <div className="jy-stations-renewal" role="note" aria-label={`${stationDisplayName(v.s)} 登录授权提醒`}>
      <span>{COPY.renewal}</span>
      <Button type="link" size="small" href={`${baseUrl}/login`} target="_blank" rel="noopener noreferrer" icon={<Icon name="external" />}>{COPY.loginUpstream}</Button>
    </div>;
  };
  const issueBang = (v: StationView, mobile = false) => {
    const popKey = `${mobile ? "m" : "t"}:${v.id}`; // 表格和手机卡片各一个，只开被点的那个
    const issue = v.issue;
    if (!issue || v.archived) return null;
    const first = testReadText({ ok: false, reason: issue.text });
    const asOf = v.checkedAt ? (v.s.balance?.lastSuccessfulAt ? `最近尝试 ${formatAsOfTime(v.checkedAt, tz)}` : formatAsOf(v.checkedAt, tz)) : null;
    const tip = [first, asOf].filter(Boolean).join(" · ");
    const needsLogin = ["auth", "permission", "captcha"].includes(String(issue.category));
    return (
      <IssueBang tip={tip} label={`${stationDisplayName(v.s)}：${tip}`} open={issueOpenId === popKey} onOpenChange={(open) => setIssueOpenId(open ? popKey : null)}>
        <IssuePop title={first} note={asOf}>
          <ErrorDetail raw={issue.raw} />
          <div className="jy-issue-pop-actions">
            <Button size="small" loading={!!retestingIds[v.s.id]} onClick={() => onRetest(v.s)}>{TEST_READ}</Button>
            {needsLogin ? <Button size="small" type="primary" onClick={(e) => { setIssueOpenId(null); openEditor(v.s, e.currentTarget, { focus: loginFieldOf(v.s.type) }); }}>{UPDATE_LOGIN}</Button> : null}
          </div>
        </IssuePop>
      </IssueBang>
    );
  };

  const pinButton = (v: StationView) => {
    if (v.archived || v.s.isOwn) return null;
    const pinned = pinnedSet.has(v.id);
    return (
      <button
        type="button"
        className={`jy-stations-pin-btn${pinned ? " is-pinned" : ""}`}
        aria-pressed={pinned}
        title={pinned ? COPY.unpin : COPY.pin}
        aria-label={COPY.pinAria(stationDisplayName(v.s), pinned)}
        onClick={() => togglePin(v.id)}
      >
        {pinned ? "★" : "☆"}
      </button>
    );
  };

  const resourceCell = (v: StationView) => {
    const s = v.s;
    const b = s.balance;
    const account = !v.fixed && b?.ok ? b.account : null;
    return (
      <div className="jy-res-name">
        <div className="jy-stations-name-line">
          {pinButton(v)}
          <button type="button" className="link" title={stationDisplayName(s)} aria-describedby={EDIT_HINT_ID} onClick={(e) => openEditor(s, e.currentTarget)}>{stationDisplayName(s)}</button>
          {s.isOwn ? <em className="jy-tag jy-tag--type jy-stations-flag">{COPY.own}</em> : null}
          {/* 自营站点本来就不算进利润（countsInProfit），编辑页也不给这个开关，不挂这个标签 */}
          {!s.isOwn && s.includeInProfit === false ? <em className="jy-tag jy-tag--type jy-stations-flag">{COPY.notInProfit}</em> : null}
          {s.noRenewal ? <em className="jy-tag jy-tag--type jy-stations-flag">{COPY.noRenewal}</em> : null}
          {s.demo ? <em className="jy-tag jy-tag--type jy-stations-flag">{COPY.demo}</em> : null}
          {issueBang(v)}
        </div>
        <ProcurementTags station={s} />
        {/* 下面一行写地址 · 账号名，放不下的省略、悬停看全；类型名在编辑页和「按类型筛选」里看 */}
        <span title={[s.baseUrl, account].filter(Boolean).join(" · ") || undefined}>
          {[v.fixed ? FIXED_TYPE : v.host || COPY.noAddress, account].filter(Boolean).join(" · ")}
        </span>
      </div>
    );
  };

  // 一件事在这一行里的标题：「还没确认这把 Key 属于哪个上游账号」要说清是这个上游下哪些渠道的 Key（ui-copy-spec §5.2）
  const todoTitle = (a: any) => {
    if (!isOwnerTodo(a)) return workflowProblem(a);
    const merged = a.stationId != null ? ownerChannels.get(String(a.stationId)) : undefined;
    const channels = merged?.size ? [...merged.values()] : (a.channelIds || []).map((id: number) => ({ own: a.ownStationId, id: Number(id) }));
    if (!channels.length) return COPY.ownerNone;
    const names = channels.map((c: { own: unknown; id: number }) => channelNameOf(channelNames, c.own, c.id)).filter(Boolean) as string[];
    if (names.length < channels.length) return COPY.ownerCount(channels.length);
    return names.length <= 2 ? COPY.ownerNames(names) : COPY.ownerMany(names[0], names.length);
  };

  // 状态格只放状态（ui-design-spec §5.2）：上一行档位，或者只有要处理的事时写「需处理」，几件事时加「· 还有 N 个问题」；
  // 有档位又有事时写「余额偏低 · 还有 N 个问题」，N 是事的件数（档位本身不算）。
  // 下一行按先后只放一样：正在刷新、数据旧了；有档位时是这一档的说明（事的标题不写在这里，免得读起来像在解释档位，标题在行末按钮的悬停和读屏里）；
  // 没有档位时是那件事的标题；再不然是状态自己的说明。读不到余额的行原因在下面那一行，这里不写。要处理的事的按钮在行末，不在这里
  const statusOf = (v: StationView) => {
    const todos = todosOf(v);
    const todo = todos[0];
    const tier = v.statusLabel;
    const label = tier ? (todos.length ? COPY.moreTodos(tier, todos.length) : tier) : todo ? (todos.length > 1 ? COPY.moreTodos(ATTENTION, todos.length - 1) : ATTENTION) : "";
    const level = tier ? v.level : todo?.level;
    const stale = staleAt(v);
    const title = todo ? todoTitle(todo) : null;
    const refreshing = !!refreshingIds[v.s.id];
    // 档位自己没有说明时（「还没读取」、部分固定成本状态）退回写事的标题，状态格总说得出为什么
    const note = refreshing ? COPY.refreshing : stale || (v.issue ? null : tier ? v.statusNote || title : title || v.statusNote);
    // 小钟和「后面几次刷新都没读到」那句只跟「数据截至」走，正在刷新时不挂；
    // titleInCell：下一行写的就是这件事的标题，行末按钮上不再挂一遍提示
    return { label, level, note, stale: refreshing ? null : stale, title, titleInCell: !!title && note === title };
  };
  // 下一行那一格：放不下的省略，悬停看全；数据旧时前面一个小钟，后面那句说明只给悬停和读屏
  const subLine = (note: string, stale: string | null) => (
    <span className="jy-stations-sub" title={stale ? `${note}。${COPY.staleTip}` : note}>
      {stale ? <Icon name="clock" /> : null}
      <span>{note}</span>
      {stale ? <span className="sr-only">。{COPY.staleTip}</span> : null}
    </span>
  );
  const statusCell = (v: StationView) => {
    const { label, level, note, stale } = statusOf(v);
    return (
      <>
        {label ? <StatusText level={level}>{label}</StatusText> : null}
        {renewalNotice(v) || (note ? subLine(note, stale) : null)}
      </>
    );
  };

  // 沿用余额的现有单位；有换算金额时补一行，默认 1:1 不重复提示。
  // 「渠道」一列：这个上游下挂了几个渠道、几个待换 Key；不能挂渠道的上游类型写「—」。都能点开右边的抽屉
  const channelCell = (v: StationView) => {
    if (v.archived || v.s.isOwn || !BINDABLE_UPSTREAM_TYPES.includes(v.s.type) || !channelOptions.options?.ok) return <span className="jy-muted">{CHANNEL_BINDING.cell.unsupported}</span>;
    const bound = channelsByUpstream.get(v.id) || [];
    const pendingCount = pendingRotationByUpstream.get(v.id) || 0;
    const name = stationDisplayName(v.s);
    return <button type="button" className="jy-link-btn jy-stations-channels" aria-label={CHANNEL_BINDING.drawerTitle(name)} onClick={() => setChannelsOf({ id: v.id, name, address: hostOf(v.s.baseUrl) })}>
      <span>{bound.length ? CHANNEL_BINDING.cell.count(bound.length) : CHANNEL_BINDING.cell.none}</span>
      {pendingCount > 0 ? <span className="jy-stations-ch-warn">{CHANNEL_BINDING.cell.pendingRotation(pendingCount)}</span> : null}
    </button>;
  };
  const balanceCell = (v: StationView) => {
    const m = reportedBalanceOf(v.s, tz);
    if (!m) return <span className="jy-muted">{EMPTY}</span>;
    // 小图在左、余额在右，没有小图的行保留同样的金额位置。
    return (
      <>
        <span className="jy-stations-money">
          <span className="jy-stations-spark">{sparkButton(v)}</span>
          <strong className="jy-stations-balance">{m.text}</strong>
        </span>
        {m.staleLabel && <span className="jy-sub-money" title={m.staleLabel}>{m.staleLabel}</span>}
        {(m.cny || v.s.quote) && <span className="jy-sub-money" title={m.note}>{m.cny || m.note}</span>}
      </>
    );
  };

  // 近 48 小时的小图本身就是余额趋势的入口；数据不够两个点时只能从「更多操作」打开
  const sparkButton = (v: StationView) => {
    const pts = v.s.spark;
    if (v.fixed || v.archived || !v.s.balance?.ok || !Array.isArray(pts) || pts.length < 2) return null;
    return (
      <button
        type="button"
        className="jy-spark-btn"
        title={COPY.trendTip}
        aria-label={COPY.trendOf(stationDisplayName(v.s))}
        onClick={() => setTrendStation(v.s)}
      >
        <Spark pts={pts} width={88} />
      </button>
    );
  };

  const burnCell = (v: StationView) => {
    const s = v.s;
    const b = s.balance;
    if (v.archived) return <span className="jy-muted">{EMPTY}</span>;
    if (v.fixed && v.fx) {
      // 固定成本按天平摊；笔数句和运营总览、成本估算同一处（fixedCostNowOf）
      return (
        <>
          {formatMoney(v.fx.daily)}
          {v.fx.note ? <span className="jy-sub-money">{v.fx.note}</span> : null}
        </>
      );
    }
    const p = s.prediction;
    // Token 数放到悬停提示里，单元格只留金额，避免把表格撑出横向滚动
    const today = b?.ok && v.rate != null && s.todayUsed != null ? COPY.today(formatMoney(s.todayUsed * v.rate, { approx: !!s.todayIsEstimate })) : null;
    const todayTokens = today && s.todayTokens != null ? COPY.todayTokens(formatCompact(s.todayTokens)) : undefined;
    // 日均花费的写法和推送、日报同一个（burnText）
    const burn = burnText(s, p);
    let main;
    if (p?.burnPerDay === 0) main = <span className="jy-muted">{NO_SPEND_TEXT}</span>;
    else if (burn) {
      // 按哪段花费估的放进悬停，格子里两行：日均花费、今天花费
      main = (
        <span title={basisText(p.basis) || undefined}>
          {burn}
          {basisText(p.basis) ? <span className="sr-only">，{basisText(p.basis)}</span> : null}
        </span>
      );
    } else main = <span className="jy-muted">{EMPTY}</span>;
    return (
      <>
        {main}
        {today ? <span className="jy-sub-money" title={todayTokens}>{today}</span> : null}
      </>
    );
  };

  const runwayCell = (v: StationView) => (v.runway ? (
    <div className="jy-cell-runway">
      <RunwayTrack
        mini
        days={v.runway.days}
        level={v.runway.level}
        failed={v.runway.failed}
        critDays={critDays}
      />
      <span className="v">{v.runway.text}</span>
    </div>
  ) : <span className="jy-muted">{EMPTY}</span>);

  // 「⋯」：有要处理的事时，行末放第一件，其余几件放最上面，「编辑」也挪进来；手机上小图和刷新也在这里
  const moreItems = (v: StationView, mobile = false): MenuProps["items"] => {
    const s = v.s;
    const [lead, ...rest] = todosOf(v);
    const head = [
      ...rest.map((a: any) => ({ key: `todo:${a.id}`, label: COPY.todoItem(a.label, todoTitle(a)) })),
      ...(lead || mobile ? [{ key: "edit", label: COPY.edit, icon: <Icon name="edit" /> }] : []),
    ];
    if (v.archived) {
      return [
        { key: "edit", label: COPY.edit, icon: <Icon name="edit" /> },
        ...(!v.fixed ? [{ key: "trend", label: COPY.trend, icon: <Icon name="chart" /> }] : []),
        { type: "divider" as const },
        { key: "purge", label: `${DELETE.label}…`, danger: true, icon: <Icon name="trash" /> },
      ];
    }
    return [
      ...head,
      ...(head.length ? [{ type: "divider" as const }] : []),
      ...(!v.fixed
        ? [
            { key: "refresh", label: REFRESH, icon: <Icon name="refresh" />, disabled: !!refreshingIds[s.id] },
            { key: "trend", label: COPY.trend, icon: <Icon name="chart" /> },
            { type: "divider" as const },
          ]
        : []),
      ...(!s.isOwn
        ? [{ key: "toggleNoRenewal", label: s.noRenewal ? COPY.resumeRenewal : COPY.markNoRenewal, icon: <Icon name={s.noRenewal ? "restore" : "archive"} />, disabled: !!togglingRenewalIds[s.id] }]
        : []),
      { key: "archive", label: `${COPY.archive}…`, icon: <Icon name="archive" /> },
      { key: "purge", label: `${DELETE.label}…`, danger: true, icon: <Icon name="trash" /> },
    ];
  };

  const onMore = (v: StationView, key: string) => {
    const s = v.s;
    const todo = key.startsWith("todo:") ? todosOf(v).find((a: any) => `todo:${a.id}` === key) : null;
    if (todo) openTodo(todo.href);
    else if (key === "refresh") onRefreshOne(s);
    else if (key === "trend") setTrendStation(s);
    else if (key === "edit") openEditor(s, moreTriggerRef.current);
    else if (key === "toggleNoRenewal") void onToggleNoRenewal(s);
    else if (key === "archive") setArchiveTarget(s);
    else if (key === "purge") openPurge(s);
  };

  const moreButton = (v: StationView, mobile = false) => (
    <Dropdown trigger={["click"]} onOpenChange={setMenuOpen} menu={{ items: moreItems(v, mobile), onClick: ({ key }) => onMore(v, key) }}>
      <button
        type="button"
        className="jy-icon-btn jy-icon-btn--sm"
        title={COPY.more}
        aria-label={COPY.moreOf(stationDisplayName(v.s))}
        onClick={(e: MouseEvent<HTMLButtonElement>) => { moreTriggerRef.current = e.currentTarget; }}
      >
        <Icon name="more" />
      </button>
    </Dropdown>
  );

  // 行末：有要处理的事时就是那件事的按钮（例如「测试读取」），没有时是「编辑」（ui-design-spec §5.2）
  // 有档位时，状态格的下一行解释档位，这件事的「为什么」放在按钮上：悬停、键盘聚焦都显示（antd Tooltip），读屏由 aria-describedby 念标题。
  // 没有档位的行，标题已经写在状态格里，按钮上不再说一遍。平板触屏看不到悬停：状态格写着「还有 N 个问题」，点按钮打开的抽屉里有原因
  // mobile：手机卡片上标题已经写在按钮旁边那一行，按钮就是按钮本身（不挂提示：触屏一点提示和抽屉会一起出来；也不和表格那份重复 id）
  const todoAction = (v: StationView, mobile = false) => {
    const todo = todosOf(v)[0];
    if (!todo) return null;
    const label = todo.label === "去上游资源" ? COPY.viewChannels : todo.label;
    const why = !mobile && !statusOf(v).titleInCell ? COPY.todoItem(label, todoTitle(todo)) : null;
    const whyId = why ? `${uid}-why-${v.s.id}` : undefined;
    const button = (
      <Button type="text" size="small" aria-label={`${label}（${stationDisplayName(v.s)}）`} aria-describedby={whyId} onClick={() => openTodo(todo.href)}>
        {label}
      </Button>
    );
    return why ? (
      <>
        {/* 包一层：Tooltip 关着时会去掉子元素上的 aria-describedby；默认只认悬停，这里加上键盘聚焦（焦点事件从按钮冒到这一层） */}
        <Tooltip title={why} trigger={["hover", "focus"]}>
          <span className="jy-tip-wrap">{button}</span>
        </Tooltip>
        <span id={whyId} className="sr-only">{why}</span>
      </>
    ) : button;
  };
  const primaryAction = (v: StationView) => todoAction(v) || (v.archived ? (
    <Button
      type="text"
      size="small"
      icon={<Icon name="restore" />}
      loading={!!restoringIds[v.s.id]}
      aria-label={COPY.restoreOne(stationDisplayName(v.s))}
      onClick={() => onRestore(v.s)}
    >
      {COPY.restore}
    </Button>
  ) : (
    <Button
      type="text"
      size="small"
      icon={<Icon name="edit" />}
      aria-label={COPY.editOne(stationDisplayName(v.s))}
      onClick={(e) => openEditor(v.s, e.currentTarget)}
    >
      {COPY.edit}
    </Button>
  ));

  // ---- 列表主体 -------------------------------------------------------------
  const addButton = (
    <Button type="primary" icon={<Icon name="plus" />} disabled={!canAdd} onClick={(e) => openEditor(null, e.currentTarget)}>
      {UPSTREAM_FORM_TEXT.create}
    </Button>
  );

  let body;
  if (!loaded && !loadError) {
    body = (
      <div className="jy-stations-skeleton" aria-busy="true">
        <span className="sr-only">{LOADING_TEXT}</span>
        {[0, 1, 2, 3].map((i) => <Skeleton key={i} height={40} />)}
      </div>
    );
  } else if (!loaded) {
    body = <ErrorState what={COPY.readFailed} error={loadError} onRetry={retryAll} />;
  } else if (!stations.length) {
    body = (
      <EmptyState
        title={NO_UPSTREAM_TEXT}
        desc={COPY.emptyDesc}
        action={addButton}
      />
    );
  } else if (!live.length && filter !== "archived" && paused.length) {
    body = (
      <EmptyState
        title={COPY.pausedTitle}
        desc={COPY.pausedDesc(paused.length)}
        action={addButton}
      />
    );
  } else if (!live.length && filter !== "archived") {
    body = (
      <EmptyState
        title={COPY.archivedOnlyTitle}
        desc={COPY.archivedOnlyDesc(archived.length)}
        action={addButton}
      />
    );
  } else {
    body = (
      <>
        <span id={EDIT_HINT_ID} className="sr-only">{COPY.editHint}</span>
        <div className="jy-table-wrap has-mobile">
          <table className="jy-data jy-stations-table">
            <caption className="sr-only">{STATION_TABS.list}</caption>
            <colgroup><col className="jy-stations-col-name" /><col className="jy-stations-col-status" /><col className="jy-stations-col-ch" /><col className="jy-stations-col-balance" /><col className="jy-stations-col-burn" /><col className="jy-stations-col-days" /><col className="jy-stations-col-actions" /></colgroup>
            <thead>
              <tr>
                <th scope="col" className="jy-stations-pin-l">{COPY.col.name}</th>
                <th scope="col">{COPY.col.status}</th>
                <th scope="col" className="r jy-stations-ch">{CHANNEL_BINDING.column}</th>
                <th scope="col" className="r" aria-sort={sortKey === "balance" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><SortHeader label={COPY.col.balance} direction={sortKey === "balance" ? sortDirection : undefined} onClick={() => onSort("balance")} /></th>
                <th scope="col" className="r" aria-sort={sortKey === "burn" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><SortHeader label={COPY.col.burn} direction={sortKey === "burn" ? sortDirection : undefined} onClick={() => onSort("burn")} /></th>
                <th scope="col" className="r" aria-sort={sortKey === "days" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><SortHeader label={COPY.col.days} direction={sortKey === "days" ? sortDirection : undefined} onClick={() => onSort("days")} /></th>
                <th scope="col" className="r jy-stations-pin-r">{COPY.col.actions}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((v) => {
                return (
                  <Fragment key={v.id}>
                    <tr>
                      <td className="jy-stations-pin-l">{resourceCell(v)}</td>
                      <td>{statusCell(v)}</td>
                      <td className="r jy-stations-ch">{channelCell(v)}</td>
                      <td className="r">{balanceCell(v)}</td>
                      <td className="r">{burnCell(v)}</td>
                      <td className="r">{runwayCell(v)}</td>
                      <td className="r jy-stations-pin-r">
                        <div className="jy-row-actions">
                          {primaryAction(v)}
                          {moreButton(v)}
                        </div>
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
              {!rows.length ? (
                <tr>
                  <td colSpan={COLS} className="jy-empty-row">
                    {COPY.noMatch}
                    {filtered ? <Button type="link" onClick={clearFilters}>{COPY.clearFilters}</Button> : null}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <ul className="jy-m-list jy-stations-m" aria-label={STATION_TABS.list}>
          {rows.map((v) => {
            const name = stationDisplayName(v.s);
            const money = reportedBalanceOf(v.s, tz);
            const { label, level, note, stale, title } = statusOf(v);
            const todo = todoAction(v, true);
            const refreshing = !!refreshingIds[v.s.id];
            const renewal = renewalNotice(v);
            // 手机上一张卡片两行（ui-design-spec §4.7、§5.2）：名称、状态、「⋯」；余额 · 可用天数，后面带正在刷新或数据截至。
            // 有要处理的事时多一行标题和按钮。余额只写金额；小图、刷新、编辑、余额趋势都在「⋯」里。
            return (
              <li key={v.id}>
                <span className="m-name">
                  {pinButton(v)}
                  <button type="button" className="m-top link" title={name} aria-describedby={EDIT_HINT_ID} onClick={(e) => openEditor(v.s, e.currentTarget)}>{name}</button>
                  {issueBang(v, true)}
                </span>
                <span className="m-end">
                  {label ? <StatusText level={level}>{label}</StatusText> : null}
                  {v.archived ? null : moreButton(v, true)}
                </span>
                <ProcurementTags station={v.s} />
                <div className="m-sub">
                  {v.fixed ? (
                    <span className="m-metric"><small>{COPY.col.burn}</small><b>{v.fx ? formatMoney(v.fx.daily) : EMPTY}</b></span>
                  ) : (
                    <span className="m-metric" title={money?.cny ? `${money.full}，${money.note}` : undefined}><small>{COPY.col.balance}</small><b>{money ? money.text : EMPTY}</b>{v.s.quote && money && <small>{money.cny || money.note}</small>}{money?.staleLabel && <small>{money.staleLabel}</small>}</span>
                  )}
                  <span className="m-metric"><small>{COPY.col.days}</small><b>{v.runway?.text || EMPTY}</b></span>
                  {!v.fixed && !v.archived ? <span className="m-metric m-metric--wide"><small>{COPY.col.burn}</small><span className="m-value">{burnCell(v)}</span></span> : null}
                </div>
                <div className="m-links">
                  {!v.archived && !v.s.isOwn && BINDABLE_UPSTREAM_TYPES.includes(v.s.type) && channelOptions.options?.ok ? <span>{CHANNEL_BINDING.column} {channelCell(v)}</span> : null}
                  {refreshing || stale ? subLine(note!, stale) : null}
                </div>
                {renewal ? <div className="m-todo-line">{renewal}</div> : null}
                {todo ? (
                  <div className="m-todo-line">
                    {title ? <span className="m-title" title={title}>{title}</span> : null}
                    <span className="m-todo">{todo}</span>
                  </div>
                ) : null}
                {v.archived ? (
                  <div className="m-actions">
                    {primaryAction(v)}
                    {moreButton(v, true)}
                  </div>
                ) : null}
              </li>
            );
          })}
          {!rows.length ? (
            <li>
              <span className="jy-muted">{COPY.noMatch}</span>
              {filtered ? <Button type="link" size="small" onClick={clearFilters}>{COPY.clearFilters}</Button> : null}
            </li>
          ) : null}
        </ul>
      </>
    );
  }

  return (
    <div className="jy-page jy-stations">
      {/* 刷新失败但有上次读到的数据（§8.1）：「刷新失败，数据截至 14:30。」+ 原因，原文只进「查看详细原因」 */}
      {loadError && loaded ? (
        <RefreshFailedBanner asOf={refreshedAt} tz={tz} error={loadError} retrying={loadingList} onRetry={() => { reload().catch(() => {}); }} />
      ) : null}
      {metaError ? (
        <div className="jy-banner" role="alert">
          <Sym kind="warn" />
          <div className="jy-banner__body">
            <b>{types.length ? COPY.metaStale : COPY.metaFailed}</b>
            <p className="jy-caption">{noteOf(metaError).text}</p>
            <ErrorDetail raw={noteOf(metaError).raw} />
          </div>
          <Button size="small" loading={loadingMeta} onClick={() => { loadMeta().catch(() => {}); }}>{REFRESH}</Button>
        </div>
      ) : null}
      <StationRateBar {...rates} />
      {loaded && summaryStats.activeUpstreams > 0 ? (
        <section className="jy-stations-summary" aria-label={COPY.summaryAria}>
          <button type="button" className={`jy-stations-kpi${filter === "all" && !kpiFilter ? " is-active" : ""}`} onClick={() => { setKpiFilter(""); setFilter("all"); }}>
            <span>{COPY.summaryActive}</span>
            <strong>{summaryStats.activeUpstreams}</strong>
          </button>
          <button type="button" className={`jy-stations-kpi${counts.attention > 0 ? " is-warn" : ""}${filter === "attention" && !kpiFilter ? " is-active" : ""}`} onClick={() => { setKpiFilter(""); setFilter("attention"); }}>
            <span>{COPY.summaryAttention}</span>
            <strong>{counts.attention}</strong>
          </button>
          <button type="button" className={`jy-stations-kpi${summaryStats.lowRunway > 0 ? " is-crit" : ""}${kpiFilter === "low" ? " is-active" : ""}`} onClick={() => { if (kpiFilter === "low") { setKpiFilter(""); } else { setFilter("attention"); setSort("days"); setKpiFilter("low"); } }}>
            <span>{COPY.summaryLowRunway}</span>
            <strong>{summaryStats.lowRunway}</strong>
          </button>
          {summaryStats.unreadable > 0 ? (
            <button type="button" className={`jy-stations-kpi is-crit${kpiFilter === "unreadable" ? " is-active" : ""}`} onClick={() => { if (kpiFilter === "unreadable") { setKpiFilter(""); } else { setFilter("attention"); setKpiFilter("unreadable"); } }}>
              <span>{COPY.summaryUnreadable}</span>
              <strong>{summaryStats.unreadable}</strong>
            </button>
          ) : null}
          {pinnedLiveCount > 0 ? (
            <button type="button" className={`jy-stations-kpi${kpiFilter === "pinned" ? " is-active" : ""}`} onClick={() => { if (kpiFilter === "pinned") { setKpiFilter(""); } else { setFilter("all"); setKpiFilter("pinned"); } }}>
              <span>{COPY.summaryPinned}</span>
              <strong>{pinnedLiveCount}</strong>
            </button>
          ) : null}
          {totalPendingRotations > 0 ? (
            <button type="button" className={`jy-stations-kpi is-warn${kpiFilter === "rotation" ? " is-active" : ""}`} onClick={() => { if (kpiFilter === "rotation") { setKpiFilter(""); } else { setFilter("attention"); setKpiFilter("rotation"); } }}>
              <span>{COPY.summaryPendingRotation}</span>
              <strong>{totalPendingRotations}</strong>
            </button>
          ) : null}
          {zombieUpstreams.length > 0 ? (
            <button type="button" className={`jy-stations-kpi${kpiFilter === "zombie" ? " is-active" : ""}`} onClick={() => { if (kpiFilter === "zombie") { setKpiFilter(""); } else { setFilter("all"); setKpiFilter("zombie"); } }}>
              <span>{COPY.summaryZombie}</span>
              <strong>{zombieUpstreams.length}</strong>
            </button>
          ) : null}
          {channelOptions.options?.ok && unboundEnabledCount > 0 ? (
            <div className="jy-stations-kpi is-static">
              <span>{COPY.summaryUnbound}</span>
              <strong>{unboundEnabledCount}</strong>
            </div>
          ) : null}
          {summaryStats.ratedCount > 0 ? (
            <div className="jy-stations-kpi is-static" title={summaryStats.unratedCount > 0 ? COPY.summaryUnratedHint(summaryStats.unratedCount) : undefined}>
              <span>{COPY.summaryRatedBalance}</span>
              <strong>{formatMoney(summaryStats.ratedCny)}</strong>
              {summaryStats.unratedCount > 0 ? <small>{COPY.summaryUnratedHint(summaryStats.unratedCount)}</small> : null}
            </div>
          ) : null}
        </section>
      ) : null}
      {accounts.top}

      <div>
        <div>
          {ownConflictIds.length > 1 ? (
            <div className="jy-banner jy-banner--warn" role="alert" style={{ marginBottom: 12 }}>
              <Sym kind="warn" />
              <div className="jy-banner__body">
                <b>{COPY.ownConflictTitle}</b>
                <p className="jy-caption">
                  {COPY.ownConflictDesc(
                    ownConflictIds
                      .map((id) => {
                        const hit = stations.find((s) => s.id === id);
                        return hit ? stationDisplayName(hit) : id;
                      })
                      .join("、"),
                  )}
                </p>
              </div>
            </div>
          ) : null}
          <MergeNotice counts={mergeCounts} onOpen={merge.open} />
          <Panel body={false} title={STATION_TABS.list} label={STATION_TABS.list} className="jy-stations-panel">
          <div className="jy-toolbar jy-stations-toolbar">
            <Input
              prefix={<Icon name="search" />}
              allowClear
              placeholder={COPY.search}
              aria-label={COPY.searchAria}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <Seg<Filter>
              label={COPY.byStatus}
              value={filter}
              onChange={(value) => { setKpiFilter(""); setFilter(value); }}
              options={FILTERS.map((value) => ({ value, label: COPY.filter[value], count: counts[value] }))}
            />
            <Select
              className="jy-stations-type"
              aria-label={COPY.byType}
              value={typeFilter}
              onChange={(value: string) => setTypeFilter(value)}
              options={[{ value: "", label: COPY.allTypes }, ...types.map((t) => ({ value: t.value, label: t.label }))]}
            />
            <label className="jy-stations-order"><span>{COPY.sortLabel}</span><Select aria-label={COPY.sortAria} value={sort} options={COPY.sortOptions} onChange={onChangeSort} /></label>
            {filter !== "archived" ? (
              <Checkbox className="jy-stations-active-toggle" checked={activeOnly} onChange={(e) => onToggleActiveOnly(e.target.checked)}>
                {COPY.activeOnly}
              </Checkbox>
            ) : null}
            <span className="spacer" />
            {/* 与顶栏共用：向正在监控的上游重新读取余额。 */}
            <Button icon={<Icon name="refresh" />} loading={refreshingAll} onClick={onRefreshAll}>{REFRESH}</Button>
            {/* 合过以后留一项「合并记录」，打开同一个抽屉（只剩记录那一块） */}
            {(mergeCounts?.records ?? 0) > 0 ? (
              <Dropdown trigger={["click"]} menu={{ items: [{ key: "records", label: MERGE_TEXT.recordsMenu }], onClick: () => merge.open() }}>
                <Button aria-label={COPY.more} icon={<Icon name="more" />} />
              </Dropdown>
            ) : null}
            {addButton}
          </div>
          {kpiFilter === "zombie" && zombieUpstreams.length > 0 ? (
            <div className="jy-stations-batch-bar">
              <span className="jy-caption">{COPY.zombieBarText(zombieUpstreams.length)}</span>
              <Button size="small" onClick={() => setBatchArchiveOpen(true)}>{COPY.batchArchiveBtn}</Button>
            </div>
          ) : null}

          {body}
          </Panel>
          {/* 「另有 N 件」放在列表下面，当小字，不挤在列表上面 */}
          {filter === "attention" && unowned > 0 ? (
            <p className="jy-caption jy-stations-unowned">
              {COPY.unownedBefore(unowned)}<Link className="jy-link" href="/">{NAV_LABELS.home}</Link>{COPY.unownedAfter}
            </p>
          ) : null}
        </div>
      </div>

      <Modal
        title={archiveTarget ? COPY.archiveTitle(stationDisplayName(archiveTarget)) : COPY.archive}
        open={!!archiveTarget}
        onCancel={() => setArchiveTarget(null)}
        onOk={onArchive}
        okText={archiveTarget?.isOwn ? COPY.archiveOwnConfirm : COPY.archive}
        cancelText={COPY.cancel}
        confirmLoading={archiving}
        width={480}
        footer={
          archiveTarget?.isOwn ? (
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <Button onClick={() => setArchiveTarget(null)} disabled={archiving}>{COPY.cancel}</Button>
              <Button danger loading={archiving} onClick={onArchive}>{COPY.archiveOwnConfirm}</Button>
              <Button
                type="primary"
                disabled={archiving}
                onClick={() => {
                  const target = archiveTarget;
                  setArchiveTarget(null);
                  openEditor(target, null, { own: true, focus: "accessToken" });
                }}
              >
                {COPY.updateOwnTokenBtn}
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className={archiveTarget?.isOwn ? "jy-banner jy-banner--warn" : "jy-banner jy-banner--info"}>
          <Sym kind={archiveTarget?.isOwn ? "warn" : "info"} />
          <div className="jy-banner__body">
            <b>{archiveTarget?.isOwn ? COPY.archiveOwnWhat : COPY.archiveWhat}</b>
            <p className="jy-caption">{archiveTarget?.isOwn ? COPY.archiveOwnWhere : COPY.archiveWhere}</p>
          </div>
        </div>
        <Button
          type="link"
          danger
          className="jy-stations-purge-link"
          onClick={() => {
            setPurgeTarget(archiveTarget);
            setPurgeConfirm("");
            setArchiveTarget(null);
          }}
        >
          {COPY.toDelete}
        </Button>
      </Modal>

      <Modal
        title={COPY.batchArchiveTitle(zombieUpstreams.length)}
        open={batchArchiveOpen}
        onCancel={() => setBatchArchiveOpen(false)}
        onOk={() => void onBatchArchiveZombies(zombieUpstreams)}
        okText={COPY.archive}
        cancelText={COPY.cancel}
        confirmLoading={batchArchiving}
        width={480}
      >
        <div className="jy-banner jy-banner--info" style={{ marginBottom: 12 }}>
          <Sym kind="info" />
          <div className="jy-banner__body">
            <b>{COPY.archiveWhat}</b>
            <p className="jy-caption">{COPY.batchArchiveDesc}</p>
          </div>
        </div>
        <ul className="jy-stations-batch-list">
          {zombieUpstreams.map((v) => <li key={v.id}>{stationDisplayName(v.s)}</li>)}
        </ul>
      </Modal>

      <Modal
        title={purgeTarget ? COPY.deleteTitle(purgeName) : DELETE.label}
        open={!!purgeTarget}
        onCancel={() => { setPurgeTarget(null); setPurgeConfirm(""); }}
        onOk={onPurge}
        okText={DELETE.label}
        cancelText={COPY.cancel}
        confirmLoading={purging}
        okButtonProps={{ danger: true, disabled: !purgeMatches }}
        width={480}
      >
        <div className="jy-banner jy-banner--crit">
          <Sym kind="crit" />
          <div className="jy-banner__body">
            <b>{COPY.deleteWhat}</b>
            <p className="jy-caption">{COPY.deleteDesc}</p>
          </div>
        </div>
        <div className="jy-stations-confirm">
          <label className="jy-caption" htmlFor="jy-stations-purge-input">{COPY.deleteConfirm}<b>{purgeName}</b></label>
          <Input
            id="jy-stations-purge-input"
            autoFocus
            aria-label={COPY.deleteConfirmAria(purgeName)}
            value={purgeConfirm}
            onChange={(event) => setPurgeConfirm(event.target.value)}
            onPressEnter={() => { if (purgeMatches && !purging) onPurge(); }}
            placeholder={purgeName}
            autoComplete="off"
          />
        </div>
      </Modal>

      {accounts.overlays}

      <TrendModal station={trendCur} onClose={() => setTrendStation(null)} settings={settings} rules={rules} tz={tz} />

      <StationDrawer ref={drawerRef} types={types} tz={tz} latest={rates.exchangeRate} channels={channelOptions.options?.ok ? channelOptions.options.channels : []} onSaved={onSaved} onOpenChange={setEditorOpen} />
      <ChannelsDrawer upstream={channelsOf} channels={channelOptions.options?.ok ? channelOptions.options.channels : []} purchaseRate={rateSnapshotOf(stations.find((station) => station.id === channelsOf?.id)).cnyPerUsd} tz={tz} onClose={() => { setChannelsOf(null); setBinding(false); setUnbinding(null); setSwapping(null); }}
        onBind={() => setBinding(true)} onUnbind={setUnbinding} onSwap={setSwapping} />
      {ownStation ? <>
        <BindChannelModal upstream={binding ? channelsOf : null} ownStationId={ownStation.id} options={channelOptions.options} onClose={() => setBinding(false)} onDone={afterChannelChange} />
        <SwapKeyModal key={swapping ? `${swapping.channelId}-${swapping.ruleId}` : "closed"} channel={swapping} upstream={channelsOf} ownStationId={ownStation.id} options={channelOptions.options} tz={tz} onClose={() => setSwapping(null)} onDone={afterChannelChange} />
        <UnbindModal channel={unbinding} upstreamName={channelsOf?.name ?? ""} ownStationId={ownStation.id} onClose={() => setUnbinding(null)} onDone={afterChannelChange} />
      </> : null}
      {merge.overlay}
    </div>
  );
}
