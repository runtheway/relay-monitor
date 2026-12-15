"use client";
// 新增 / 编辑上游的右侧抽屉。
// 请求地址与载荷和旧版弹窗逐字段一致；改的是交互：字段分三组、登录信息用密码框、
// 编辑时登录信息没动就不要求重新测试读取、关闭前确认没保存的修改。
import { useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import dayjs from "dayjs";
import { App, Button, Collapse, DatePicker, Drawer, Form, Grid, Input, Select, Switch } from "antd";
import { api } from "../../../lib/client";
import { KEY_AGENT_URL_INVALID_TEXT, isKeyAgentUrl } from "../../../lib/key-agent-client.js";
import { testReadText, workflowActionMeta } from "../../../lib/workflow-actions";
import { describeError, failureText, requiredText } from "../../../lib/error-copy";
import { formatRate, formatSellPrice, RATE_UNSET_PARITY, SELL_PRICE_UNSET } from "../../../lib/format";
import { stationDisplayName } from "../../../lib/overview-actions";
import { CREDENTIAL_FIELDS, credentialFieldOf, onboardingBaseUrl, SECRET_FIELD_TEXT, UPSTREAM_FORM_TEXT, UPSTREAM_SECRET_FIELDS } from "../../../lib/channel-onboarding.js";
import { Dirty } from "../../components/data-state";
import { useDrawerEscape } from "../../components/drawer-escape";
import { ErrorDetail } from "../../components/error-detail";
import { Icon, Sym } from "../../components/icons";
import { ProcurementFields } from "./procurement-fields";
import type { DailyRate } from "../../../lib/client";
import type { ChannelOption } from "./channel-binding";
import { StatusText } from "../../components/status";
import type { Level } from "../../components/status";
import {
  CONNECTION_FIELDS,
  CONNECTION_INPUT_FIELDS,
  connectionFingerprint,
  resultIssue,
  testBalanceText,
  TYPES_MISSING_TEXT,
} from "./model";
import type { ConnectionTestResult } from "./model";
import { formatOwnStationError, ownStationRestoreLabel } from "./own-station-state";
import type { ArchivedOwnStationSummary } from "./own-station-state";

export type StationDrawerHandle = {
  // trigger：关闭后把焦点还给它（名称链接、编辑按钮、更多菜单按钮）
  // own：设置自营站点；restore：恢复已归档的自营站点并更新令牌；focus：打开后停在指定输入栏
  open: (station: any | null, trigger?: HTMLElement | null, options?: { own?: boolean; restore?: boolean; focus?: "keyAgentUrl" | "keyAgentSecret" | "accessToken" | "apiKey" | "password" }) => void;
};

// 参与“有未保存的修改”判断的字段；密钥框初始为空，输入即算修改
const FORM_KEYS = [
  "name", "type", "baseUrl", "accessToken", "refreshToken", "userId", "apiKey", "email", "password",
  "lowBalanceUsd", "cnyPerUsd", "includeInProfit", "noRenewal", "token",
  "keyAgentUrl", "keyAgentSecret",
];
const TEST_READ = workflowActionMeta("verify_identity").label;

// 只在上游编辑页出现的说法（design/ui-copy-spec.md §3、§11）；输入框名和说明用 CREDENTIAL_FIELDS
const COPY = Object.freeze({
  discardTitle: "放弃没保存的修改？",
  discardDesc: "关闭后，这次填的内容不会保存。",
  discard: "放弃修改",
  keepEditing: "接着改",
  cancel: "取消",
  save: "保存",
  saved: "已保存",
  created: (name: string) => `已新增「${name}」`,
  createdReading: (name: string) => `已新增「${name}」，正在读取余额`,
  saveFailed: "保存失败",
  noChange: "还没有修改",
  testFirst: `请先${TEST_READ}`,
  testFirstToSave: `请先${TEST_READ}，读到了再保存`,
  purchaseBad: "每笔固定成本记录的金额和天数都要大于 0",
  // 测试读取那一行的状态
  testing: "正在读取",
  testOk: "能读到",
  testBad: "读不到",
  testSkip: "登录信息没改，不用重新测试",
  testNone: "还没测试读取",
  account: (name: string) => `上游账号 ${name}`,
  notSavedYet: (button: string) => `这次填的还没保存，点「${button}」才会用上。`,
  changed: "登录信息改过了",
  changedDesc: `保存前请重新${TEST_READ}，确认新的登录信息能读到余额。`,
  hintUnchanged: `只有改了登录信息才要重新${TEST_READ}`,
  hintCreate: `先${TEST_READ}，读到了才能新增`,
  // 加上游只填地址和令牌（上游监控简化第 3 条）：类型、名字系统自己认
  address: "站点地址",
  addressHint: "上游网站的地址，例如 https://api.example.com",
  token: "访问令牌",
  tokenHint: "在上游后台「个人设置」里生成；只有 Key 的也可以填 Key",
  detectedLine: (type: string, name: string, balance: string | null) => [type, name, balance ? `余额 ${balance}` : ""].filter(Boolean).join(" · "),
  readFirst: "读到了才能新增",
  needUserId: "这是 New API 站点，还要填你在这个站点上的用户 ID。",
  more: "更多设置",
  typeAuto: "自动识别",
  detecting: "正在认这个上游",
  ownTitle: "设置自营站点",
  ownRestoreTitle: (name: string) => `恢复自营站点「${name}」`,
  ownRestoreSave: "恢复并保存",
  ownRestoreDone: (name: string) => `已恢复自营站点「${name}」`,
  ownRestoreBannerTitle: "正在恢复已归档的自营站点",
  ownRestoreBannerDesc: "保存后会沿用这个自营站点原有的渠道绑定、渠道健康监测、定价历史与日志记录；如果令牌已过期，请在下方填入新令牌并先测试读取。",
  ownBaseUrlLockedHint: "已保存的自营站点不能直接修改地址；要切换其他自营站点，请先在「上游资源」归档当前自营站点。",
  ownArchivedExistsTitle: "这个地址已有已归档的自营站点",
  ownArchivedExistsDesc: "直接新建会丢失原自营站点的渠道绑定、监测配置和历史记录；请改为恢复原自营站点并更新令牌。",
  ownArchiveConflictTitle: "已有已归档的自营站点",
  ownArchiveConflictDesc: "如果只是换令牌或误归档，请恢复原自营站点；继续新建会作为独立的自营站点记录，旧历史仍留在原自营站点。",
  switchToRestoreBtn: (name: string) => `改为恢复「${name}」并更新令牌`,
  confirmNewOwnBtn: "仍要新增独立自营站点",
  loadArchivedFailed: "读不到已归档的自营站点信息，请稍后再试",
  // 分区
  basics: "基本信息",
  login: "登录信息",
  loginDesc: "登录信息存在控制台的服务器上，只用来读取这个上游的余额和用量记录。",
  cost: "成本与提醒线",
  costDesc: "不填就是不设置，不会当成 0。",
  namePlaceholder: "例如：主力上游",
  // 开关和填写项
  inProfit: "算进利润",
  inProfitFixed: "固定成本按天平摊，从净利里扣。关掉后，从当前业务日起停止计入这笔固定成本。",
  inProfitDesc: "关掉后只看余额。从当前业务日起，这个上游绑定渠道的收入和对应成本都不算进利润。",
  fixedTitle: `固定成本不用${TEST_READ}`,
  fixedDesc: "只按固定成本记录按天平摊，不读取上游，也没有余额提醒。",
  rate: "采购系数",
  ratePlaceholder: "默认 1，例如 0.5",
  rateExample: `例如填 2 就是「${formatRate(2)}」；不填就是「${RATE_UNSET_PARITY}」。`,
  rateNow: (text: string) => `${text}。`,
  rateBalance: "与对账共用此系数，只换算一次；上游分组和模型倍率不填在这里。余额提醒照上游自己的余额算。",
  // 自营站点那一格叫「售价」（§3.2、§7）：存的也是 cnyPerUsd，说的是给用户充 1 美元额度收多少元
  sellPrice: "售价",
  sellPlaceholder: "例如 7.5",
  sellExample: `例如填 7.5 就是「${formatSellPrice(7.5)}」；不填就是「${SELL_PRICE_UNSET}」。`,
  lowBalance: "余额提醒线",
  lowBalancePlaceholder: "不填就用告警中心里的",
  lowBalanceDesc: "按这个上游自己的余额算，低于它就提醒。",
  aliases: "渠道里用的其他地址",
  aliasesDesc: "自营站点的渠道里填的不是这个上游的公开地址时（比如内网地址、代理地址），每行填一个，才对得上这个上游。",
  noRenewal: "不再续费",
  noRenewalDesc: "余额第一次低于提醒线时提醒一次，之后不再提醒余额偏低、余额用完和快用完。读不到余额照常提醒。",
  purchases: "固定成本记录",
  purchasesLabel: "固定成本记录（可以记多笔）",
  purchaseGroup: (n: number) => `第 ${n} 笔固定成本记录`,
  amount: "金额（¥）",
  amountOf: (n: number) => `第 ${n} 笔金额（¥）`,
  days: "天数",
  daysOf: (n: number) => `第 ${n} 笔天数`,
  startDate: "开始日期",
  removeOne: "删掉这笔",
  removeOf: (n: number) => `删掉第 ${n} 笔固定成本记录`,
  addOne: "再记一笔",
  purchasesDesc: "每笔按「金额 ÷ 天数」按天平摊，从开始日期算起，到期就不再算；几笔重叠时加在一起（在原来的套餐上加购或续费，就再记一笔）。",
  // 渠道 Key 读取服务（K2a，design/ui-copy-spec.md §3.7、附录「怎么装」收起区）
  keyAgentUrl: "读取服务地址",
  keyAgentUrlHint: "读取服务装好以后的 HTTPS 地址，必须填；不填就不读渠道 Key，换 Key 也追不到。",
  keyAgentUrlPlaceholder: "https://api.example.com/relay-monitor-agent",
  keyAgentSecret: "读取服务令牌",
  keyAgentSecretHint: "装渠道 Key 读取服务时设的那个令牌，至少 32 个字符。",
  keyAgentNotConfigured: "还没装读取服务",
  howToInstall: "怎么装（在你站的 docker compose 里加几行）",
  howToInstallSteps: [
    "生成一个令牌：在你站的服务器上运行 openssl rand -base64 32，得到的一串就是令牌，下面两处都用它。",
    "在你站的 docker compose 里加一个 relay-key-agent 服务（镜像、环境变量和示例片段见仓库 deploy/README.md「装渠道 Key 读取服务」第 3 步），令牌填进它的 RELAY_KEY_AGENT_SECRET，然后重启。",
    "把读取服务的 HTTPS 地址填进上面「读取服务地址」。",
    "想更稳妥：按 deploy/README.md 第 2 步给数据库建一个只能查渠道表的专用账号。",
    "装好以后，把令牌填进上面「读取服务令牌」那一栏，点「测试读取」。",
  ],
  keyAgentOk: (n: number) => `能读到：${n} 个渠道的 Key`,
});

// 读取服务那一栏的状态（design/ui-copy-spec.md §5.2「自营站点读到了」）：没配置不算错，太弱说清是哪一种，其余归到和别处一样的「其他」
function keyAgentIssueText(code: string | undefined) {
  if (code === "SECRET_TOO_SHORT") return "令牌至少 32 个字符，用「怎么装」里的命令生成一串";
  if (code === "SECRET_TOO_WEAK") return "令牌太弱，用「怎么装」里的命令生成一串";
  if (code === "ENDPOINT_CHANGED_SECRET_REQUIRED") return "读取服务换了地址，请重新填读取令牌";
  if (code === "KEY_AGENT_URL_NOT_HTTPS") return KEY_AGENT_URL_INVALID_TEXT;
  if (code === "KEY_AGENT_URL_INVALID") return "找不到读取服务：地址写错了，或者那个地址上没有它";
  if (code === "KEY_AGENT_UNAUTHORIZED") return "读取服务说令牌不对：要和装读取服务时设的那个一样";
  return describeError({ code }).text;
}

function snapshotOf(values: any, purchases: any[]) {
  const v: Record<string, unknown> = {};
  for (const k of FORM_KEYS) v[k] = typeof values?.[k] === "boolean" ? values[k] : String(values?.[k] ?? "");
  return JSON.stringify([v, values.procurement, purchases.map((p) => [String(p.amount ?? ""), String(p.days ?? ""), p.startDate || ""])]);
}

// Form.Item 会给直接子元素注入 checked / onChange / id；外包 label 让整行文字都可点击
function SwitchRow({ checked, onChange, id, label }: { checked?: boolean; onChange?: (v: boolean) => void; id?: string; label: ReactNode }) {
  return (
    <label className="jy-stations-switch">
      <Switch id={id} checked={!!checked} onChange={(v) => onChange?.(v)} />
      <span>{label}</span>
    </label>
  );
}

export function StationDrawer({
  ref,
  types,
  tz, latest, channels,
  onSaved,
  onOpenChange,
}: {
  ref?: Ref<StationDrawerHandle>;
  tz?: string; latest?: DailyRate | null; channels?: ChannelOption[];
  types: any[];
  // 抽屉开着时列表先不重排（页面用）
  onOpenChange?: (open: boolean) => void;
  // 保存成功后由页面重新拉列表；抛错时按保存失败提示（与旧版一致）
  onSaved: () => Promise<unknown>;
}) {
  const { message, modal } = App.useApp();
  const screens = Grid.useBreakpoint();
  const [form] = Form.useForm();

  const [open, setOpen] = useState(false);
  useEffect(() => { onOpenChange?.(open); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const [editing, setEditing] = useState<any>(null); // null = 新增
  const [ownMode, setOwnMode] = useState(false); // 设置自营站点（自营业务页打开）
  const [restoreMode, setRestoreMode] = useState(false); // 恢复已归档的自营站点
  const [ownConflict, setOwnConflict] = useState<{ code: "OWN_STATION_ARCHIVED_EXISTS" | "OWN_STATION_ARCHIVE_CONFLICT"; stations: ArchivedOwnStationSummary[] } | null>(null);
  const [needUserId, setNeedUserId] = useState(false); // 认出是 New API 站点、还缺用户 ID
  // 加上游：离开令牌栏就试读一次，读到了才能新增（detectedKey 是读的时候的地址 + 令牌 + 用户 ID，改了就作废）
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<any>(null);
  const [detectedKey, setDetectedKey] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [purchases, setPurchases] = useState<any[]>([]); // 固定成本付费记录行
  const [testing, setTesting] = useState(false);
  const [connectionTest, setConnectionTest] = useState<ConnectionTestResult | null>(null);
  const [testedSessionId, setTestedSessionId] = useState<string | null>(null);
  const [formFingerprint, setFormFingerprint] = useState("");
  const [testedFingerprint, setTestedFingerprint] = useState<string | null>(null);
  // 打开编辑时的连接指纹：当前指纹与它相同，说明连接字段没改，沿用已保存的连接即可
  const [initialFingerprint, setInitialFingerprint] = useState("");
  const [dirty, setDirty] = useState(false);
  const initialSnapshot = useRef("");
  const triggerRef = useRef<HTMLElement | null>(null);
  const switchSeqRef = useRef(0);
  // forceRender 让表单在首次打开前就挂好（setFieldsValue 才有对象），但服务端渲染不出 Portal；
  // 挂载后再渲染抽屉，避免 hydration 不一致
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    return () => { switchSeqRef.current += 1; };
  }, []);

  const formType = Form.useWatch("type", form);
  const typedAccessToken = Form.useWatch("accessToken", form);
  const typedRefreshToken = Form.useWatch("refreshToken", form);
  const typedApiKey = Form.useWatch("apiKey", form);
  const typedPassword = Form.useWatch("password", form);
  const typed: Record<string, unknown> = { accessToken: typedAccessToken, refreshToken: typedRefreshToken, apiKey: typedApiKey, password: typedPassword };
  const procurement = Form.useWatch("procurement", form);
  const typedRate = Form.useWatch("cnyPerUsd", form);
  const typedBaseUrl = Form.useWatch("baseUrl", form);
  const typedToken = Form.useWatch("token", form);
  const typedKeyAgentSecret = Form.useWatch("keyAgentSecret", form);

  const needsFor = (type: string): string[] => types.find((item) => item.value === type)?.needs || [];
  const fieldsFor = (type: string): string[] => (type === "sub2api" ? [...needsFor(type), "refreshToken"] : needsFor(type));

  const openDrawer = (station: any | null, trigger?: HTMLElement | null, options?: { own?: boolean; restore?: boolean; focus?: "keyAgentUrl" | "keyAgentSecret" | "accessToken" | "apiKey" | "password" }) => {
    if (!types.length) {
      message.warning(TYPES_MISSING_TEXT);
      return;
    }
    switchSeqRef.current += 1;
    triggerRef.current = trigger || null;
    setEditing(station || null);
    const own = !!station?.isOwn || !!options?.own;
    const restoring = !!station && own && (!!options?.restore || !!station.archivedAt);
    setOwnMode(own);
    setRestoreMode(restoring);
    setOwnConflict(null);
    setNeedUserId(false);
    setDetected(null);
    setDetectedKey(null);
    setMoreOpen(!!station && !own);
    const values = {
      name: station?.name || "",
      // 新增上游时类型留空 = 自动识别；自营站点一定是 New API
      type: station?.type || (own ? "newapi" : ""),
      token: "",
      baseUrl: station?.baseUrl || "",
      accessToken: "",
      refreshToken: "",
      userId: station?.userId || "",
      apiKey: "",
      email: station?.email || "",
      password: "",
      lowBalanceUsd: station?.lowBalanceUsd ?? "",
      cnyPerUsd: station?.cnyPerUsd ?? "",
      procurement: station ? station.procurement ?? null : own ? null : { currency: "CNY", ratio: 1, mode: "fixed", fixedRate: 1, recharges: [] },
      includeInProfit: station?.includeInProfit !== false,
      noRenewal: !!station?.noRenewal,
      keyAgentUrl: station?.keyAgentUrl || "",
      keyAgentSecret: "",
    };
    form.setFieldValue("procurement", null);
    form.setFieldsValue(values);
    const fingerprint = connectionFingerprint(values, station?.id, fieldsFor(values.type));
    setFormFingerprint(fingerprint);
    setInitialFingerprint(fingerprint);
    setConnectionTest(null);
    setTestedSessionId(null);
    setTestedFingerprint(null);
    // 付费记录：无记录时默认给一行、起始日期今天（同旧版）
    const list = station?.fixedPurchases;
    const rows = list && list.length ? list.map((p: any) => ({ ...p })) : [{ startDate: dayjs().format("YYYY-MM-DD") }];
    setPurchases(rows);
    initialSnapshot.current = snapshotOf(values, rows);
    setDirty(false);
    setOpen(true);
    // 从需处理的「改地址」「改令牌」进来：抽屉开着以后停在对应的那一栏
    if (options?.focus) setTimeout(() => form.scrollToField(options.focus!, { focus: true, block: "center" }), 350);
  };

  useImperativeHandle(ref, () => ({ open: openDrawer }));

  // 付费记录不在 Form 里，变化后单独重算“是否有修改”
  useEffect(() => {
    if (!open) return;
    setDirty(snapshotOf(form.getFieldsValue(true), purchases) !== initialSnapshot.current);
  }, [purchases]); // eslint-disable-line react-hooks/exhaustive-deps

  const onValuesChange = (changed: any) => {
    const all = form.getFieldsValue(true);
    if (Object.keys(changed).some((field) => CONNECTION_FIELDS.has(field))) {
      const fingerprint = connectionFingerprint(all, editing?.id, fieldsFor(all.type));
      setFormFingerprint(fingerprint);
      if (testedFingerprint !== fingerprint) {
        setConnectionTest(null);
        setTestedSessionId(null);
        setTestedFingerprint(null);
      }
      setOwnConflict(null);
    }
    // 读取服务地址/令牌不影响上游本身的连接指纹，改了以后只清掉它自己那条结果，不动主结果
    if (("keyAgentUrl" in changed || "keyAgentSecret" in changed) && connectionTest?.keyAgent) {
      setConnectionTest((prev) => (prev ? { ...prev, keyAgent: undefined } : prev));
    }
    setDirty(snapshotOf(all, purchases) !== initialSnapshot.current);
  };

  const close = () => {
    switchSeqRef.current += 1;
    setOpen(false);
  };
  const requestClose = () => {
    if (saving) return;
    if (!dirty) return close();
    modal.confirm({
      title: COPY.discardTitle,
      content: COPY.discardDesc,
      okText: COPY.discard,
      cancelText: COPY.keepEditing,
      okButtonProps: { danger: true },
      onOk: close,
    });
  };
  // 有日期选择器（固定采购到期日），Esc 先收起日期面板再关抽屉（#413）
  useDrawerEscape(open && !saving, requestClose);

  const isFixed = formType === "fixed";
  // 新增上游、类型没选：只填地址和令牌，保存时系统自己认类型和名字
  const isAuto = !editing && !ownMode && !formType;
  // 自营站点：「算进利润」「渠道里用的其他地址」只对上游有用，藏起来但照旧提交原来的值（Form.Item hidden 仍收集值）；「汇率」改叫「售价」
  const isOwnStation = ownMode && formType === "newapi";
  const needs = isAuto ? [] : needsFor(formType);
  const unchangedEdit = !!editing && formFingerprint === initialFingerprint;
  const testPassed = !!connectionTest?.ok && testedFingerprint === formFingerprint;
  const typedUserId = Form.useWatch("userId", form);
  const autoKey = `${String(typedBaseUrl || "").trim()}\n${String(typedToken || "").trim()}\n${String(typedUserId || "").trim()}`;
  const autoReady = !!detected?.ok && detectedKey === autoKey;

  // 离开令牌（或用户 ID）栏：认类型和名字、顺带读一次
  const runDetect = async () => {
    const baseUrl = String(typedBaseUrl || "").trim(), token = String(typedToken || "").trim();
    if (!isAuto || !baseUrl || !token || detecting || (detected && detectedKey === autoKey)) return;
    const key = autoKey;
    setDetecting(true);
    try {
      const result = await api("/api/stations/detect", { body: { baseUrl, token, userId: String(typedUserId || "").trim() } });
      if (result.needsUserId) { setNeedUserId(true); setDetected({ ok: false, needsUserId: true }); }
      else setDetected(result.ok ? result : { ok: false, issue: { text: result.message, raw: result.diagnostic } });
    } catch (e: any) {
      setDetected({ ok: false, issue: resultIssue(e) });
    } finally {
      setDetectedKey(key);
      setDetecting(false);
    }
  };
  const typedKeyAgentUrl = Form.useWatch("keyAgentUrl", form);
  const keyAgentUrlBad = isOwnStation && !!String(typedKeyAgentUrl || "").trim() && !isKeyAgentUrl(typedKeyAgentUrl);
  const canSave = (isFixed || unchangedEdit || testPassed || (isAuto && autoReady)) && !keyAgentUrlBad;

  const onTestConnection = async () => {
    const values = form.getFieldsValue();
    const type = String(values.type || "").trim();
    const fields = fieldsFor(type);
    const fingerprint = connectionFingerprint(values, editing?.id, fields);
    setTesting(true);
    setConnectionTest(null);
    setTestedSessionId(null);
    setTestedFingerprint(null);
    try {
      const payload: Record<string, unknown> = { stationId: editing?.id, type };
      if (type !== "fixed") payload.baseUrl = String(values.baseUrl || "").trim();
      for (const field of fields) payload[field] = values[field] ?? "";
      // 渠道 Key 读取服务（K2a）：自营站点顺带测一下，不影响上游本身的测试结果
      if (type === "newapi" && ownMode) {
        payload.isOwn = true;
        payload.keyAgentUrl = String(values.keyAgentUrl || "").trim();
        payload.keyAgentSecret = String(values.keyAgentSecret || "").trim();
      }
      const result = await api("/api/stations/test", { body: payload });
      if (result.ok) {
        setConnectionTest(result);
      } else {
        const issue = resultIssue(result);
        const detail = formatOwnStationError(result);
        setConnectionTest({ ok: false, issue: detail ? { ...issue, text: `${issue.text}（${detail}）` } : issue });
      }
      setTestedSessionId(result.ok && result.testedSessionId ? String(result.testedSessionId) : null);
      setTestedFingerprint(fingerprint);
    } catch (e: any) {
      const issue = resultIssue(e);
      const detail = formatOwnStationError(e);
      setConnectionTest({ ok: false, issue: detail ? { ...issue, text: `${issue.text}（${detail}）` } : issue });
      setTestedFingerprint(fingerprint);
    } finally {
      setTesting(false);
    }
  };

  const switchToRestoreArchived = async (archivedId: string) => {
    const seq = ++switchSeqRef.current;
    const currentBaseUrl = onboardingBaseUrl(form.getFieldValue("baseUrl"));
    const typedTokenNow = String(form.getFieldValue("accessToken") || "").trim();
    const typedUserIdNow = String(form.getFieldValue("userId") || "").trim();
    try {
      const res = await api("/api/stations?includeArchived=true&includeUnmonitored=true");
      if (seq !== switchSeqRef.current) return;
      const full = (res?.stations || []).find((s: any) => s.id === archivedId);
      if (!full) {
        message.error(COPY.loadArchivedFailed);
        return;
      }
      const sameSite = Boolean(currentBaseUrl && currentBaseUrl === onboardingBaseUrl(full.baseUrl));
      openDrawer(full, triggerRef.current, { own: true, restore: true, focus: "accessToken" });
      // 只在规范化地址完全相同时沿用刚才输入的令牌与用户 ID，避免把别的站点令牌发给归档站点
      if (sameSite && (typedTokenNow || typedUserIdNow)) {
        const nextValues = {
          ...form.getFieldsValue(true),
          ...(typedTokenNow ? { accessToken: typedTokenNow } : {}),
          ...(typedUserIdNow ? { userId: typedUserIdNow } : {}),
        };
        form.setFieldsValue(nextValues);
        const fp = connectionFingerprint(nextValues, full.id, fieldsFor(nextValues.type));
        setFormFingerprint(fp);
        setDirty(true);
      }
    } catch {
      if (seq === switchSeqRef.current) message.error(COPY.loadArchivedFailed);
    }
  };

  const onSave = async (confirmNewOwnStation = false) => {
    const v = form.getFieldsValue();
    // 只填了地址和令牌：类型和名字用离开令牌栏时读到的
    if (isAuto && !autoReady) return message.warning(COPY.readFirst);
    const type = isAuto ? String(detected.type) : String(v.type || "").trim();
    const connectionFields = fieldsFor(type);
    const payload: any = {
      name: String(v.name || "").trim() || (isAuto ? String(detected.name || "") : ""),
      type,
      lowBalanceUsd: String(v.lowBalanceUsd ?? "").trim(),
      ...(!ownMode && type !== "fixed" && v.procurement ? { procurement: v.procurement } : { cnyPerUsd: String(v.cnyPerUsd ?? "").trim() }),
      includeInProfit: ownMode ? editing?.includeInProfit !== false : !!v.includeInProfit,
      // 金额/天数保持字符串提交，全空行剔除（同旧版）
      fixedPurchases: purchases
        .map((p) => ({
          amount: String(p.amount ?? "").trim(),
          days: String(p.days ?? "").trim(),
          startDate: p.startDate || "",
        }))
        .filter((p) => p.amount !== "" || p.days !== ""),
      isOwn: ownMode && type === "newapi",
      // 固定成本的上游一律不「不再续费」：它会关掉到期提醒，而固定成本的表单里没有这个开关（汇率等三项照原值带上）
      noRenewal: v.type !== "fixed" && !!v.noRenewal,
    };
    if (type !== "fixed") {
      payload.baseUrl = String(v.baseUrl || "").trim();
      for (const field of connectionFields) {
        const raw = isAuto && (field === "accessToken" || field === "apiKey") ? v.token : v[field];
        const value = field === "password" ? String(raw || "") : String(raw ?? "").trim();
        // 编辑时敏感凭证留空表示保持已保存的值；其他当前类型字段按表单值提交
        if (UPSTREAM_SECRET_FIELDS.includes(field) || field === "refreshToken") {
          if (value) payload[field] = value;
        } else {
          payload[field] = value;
        }
      }
      if (type === "sub2api" && testedSessionId && testedFingerprint === formFingerprint) {
        payload.testedSessionId = testedSessionId;
      }
    }
    // 渠道 Key 读取服务（K2a）：只对自营站点有意义，留空表示不装 / 保持已保存的令牌
    if (type === "newapi" && ownMode) {
      payload.keyAgentUrl = String(v.keyAgentUrl || "").trim();
      const keyAgentSecret = String(v.keyAgentSecret || "").trim();
      if (keyAgentSecret) payload.keyAgentSecret = keyAgentSecret;
    }
    // 切换接入类型时，清掉不再适用的旧凭证和地址；同类型编辑仍允许敏感字段留空以保持原值
    const applicableConnectionFields = new Set(type === "fixed" ? [] : ["baseUrl", ...connectionFields]);
    for (const field of CONNECTION_INPUT_FIELDS) {
      if (!applicableConnectionFields.has(field)) payload[field] = "";
    }
    if (payload.type === "fixed") {
      const bad = payload.fixedPurchases.find((p: any) => !(Number(p.amount) > 0) || !(Number(p.days) > 0));
      if (bad) return message.error(COPY.purchaseBad);
      if (!payload.fixedPurchases.length) return message.error(requiredText(COPY.purchases));
    } else if (!payload.baseUrl) {
      return message.error(requiredText(CREDENTIAL_FIELDS.baseUrl.label));
    }
    // 保存时按当前表单重算指纹，不依赖可能滞后一拍的状态
    const fingerprintNow = connectionFingerprint(form.getFieldsValue(true), editing?.id, connectionFields);
    const connectionOk = isAuto || (!!editing && fingerprintNow === initialFingerprint)
      || (!!connectionTest?.ok && testedFingerprint === fingerprintNow);
    if (payload.type !== "fixed" && !connectionOk) {
      return message.warning(COPY.testFirstToSave);
    }
    setSaving(true);
    setOwnConflict(null);
    try {
      if (editing) {
        if (restoreMode) payload.archived = false;
        if (confirmNewOwnStation) payload.confirmNewOwnStation = true;
        await api(`/api/stations/${editing.id}`, { method: "PUT", body: payload });
        message.success(restoreMode ? COPY.ownRestoreDone(ownStationRestoreLabel(editing)) : COPY.saved);
      } else {
        if (confirmNewOwnStation) payload.confirmNewOwnStation = true;
        await api("/api/stations", { method: "POST", body: payload });
        const name = stationDisplayName(payload);
        message.success(payload.type === "fixed" ? COPY.created(name) : COPY.createdReading(name));
      }
      setOpen(false);
      await onSaved();
    } catch (e: any) {
      if ((e?.code === "OWN_STATION_ARCHIVED_EXISTS" || e?.code === "OWN_STATION_ARCHIVE_CONFLICT") && Array.isArray(e?.payload?.archivedStations)) {
        setOwnConflict({ code: e.code, stations: e.payload.archivedStations });
        return;
      }
      if (e?.code === "INVALID_PROCUREMENT") return message.error(e.message);
      const detail = formatOwnStationError(e);
      const text = failureText(COPY.saveFailed, e);
      message.error(detail ? `${text}（${detail}）` : text);
    } finally {
      setSaving(false);
    }
  };

  const saveLabel = restoreMode ? COPY.ownRestoreSave : editing || ownMode ? COPY.save : UPSTREAM_FORM_TEXT.create;

  // 测试读取那一行的状态：形状 + 文字，不只靠颜色
  const testState: { level: Level; label: string } = testing
    ? { level: "info", label: COPY.testing }
    : testPassed
      ? { level: "good", label: COPY.testOk }
      : connectionTest
        ? { level: "crit", label: COPY.testBad }
        : unchangedEdit
          ? { level: "muted", label: COPY.testSkip }
          : { level: "muted", label: COPY.testNone };

  // 测试读取的结果和需处理里同一句（testReadText）；上游返回的说明和耗时不上界面
  let testResult: ReactNode = null;
  if (connectionTest?.ok) {
    testResult = (
      <div className="jy-test-result">
        <Sym kind="good" />
        <b>{testReadText({ ok: true, balance: testBalanceText(connectionTest) || "", bill: false })}</b>
        {connectionTest.account ? <span>{COPY.account(connectionTest.account)}</span> : null}
        <span>{COPY.notSavedYet(saveLabel)}</span>
      </div>
    );
  } else if (connectionTest) {
    testResult = (
      <div className="jy-test-result jy-test-result--bad">
        <Sym kind="crit" />
        <b>{testReadText({ ok: false, reason: connectionTest.issue?.text })}</b>
        {connectionTest.issue?.raw ? <div><ErrorDetail raw={connectionTest.issue.raw} /></div> : null}
      </div>
    );
  } else if (editing && !unchangedEdit) {
    testResult = (
      <div className="jy-test-result jy-test-result--stale">
        <Sym kind="warn" />
        <b>{COPY.changed}</b>
        <span>{COPY.changedDesc}</span>
      </div>
    );
  }
  const testHint = testPassed
    ? null
    : unchangedEdit
      ? COPY.hintUnchanged
      : editing
        ? null
        : COPY.hintCreate;

  // 登录信息的输入框：名字和说明来自 CREDENTIAL_FIELDS（§3.7）；编辑时占位「已保存」，说明随是否输入而变（审计 V1）
  const secretItem = (name: "accessToken" | "refreshToken" | "apiKey" | "password", placeholder: string | undefined, has: boolean) => {
    const field = credentialFieldOf(formType, name) || { label: "续期令牌", hint: "可选。填入后会在令牌到期前自动续期，不用每天重新登录" };
    const saved = !!editing && has;
    const replacing = !!String(typed[name] || "");
    return (
      <Form.Item
        key={name}
        label={field.label}
        name={name}
        extra={saved ? (replacing ? SECRET_FIELD_TEXT.replace(field.label) : SECRET_FIELD_TEXT.keep(field.label)) : field.hint}
      >
        <Input.Password autoComplete="new-password" placeholder={saved ? SECRET_FIELD_TEXT.saved : placeholder} />
      </Form.Item>
    );
  };

  const credentialItems: ReactNode[] = [];
  if (needs.includes("accessToken")) credentialItems.push(secretItem("accessToken", undefined, !!editing?.hasAccessToken));
  if (formType === "sub2api") credentialItems.push(secretItem("refreshToken", undefined, !!editing?.hasRefreshToken));
  if (needs.includes("userId")) {
    credentialItems.push(
      <Form.Item key="userId" label={CREDENTIAL_FIELDS.userId.label} name="userId" extra={CREDENTIAL_FIELDS.userId.hint}>
        <Input placeholder="例如 1" autoComplete="off" />
      </Form.Item>,
    );
  }
  if (needs.includes("apiKey")) credentialItems.push(secretItem("apiKey", "sk-…", !!editing?.hasApiKey));
  if (needs.includes("email")) {
    credentialItems.push(
      <Form.Item key="email" label={CREDENTIAL_FIELDS.email.label} name="email">
        <Input placeholder="you@example.com" autoComplete="off" inputMode="email" />
      </Form.Item>,
    );
  }
  if (needs.includes("password")) credentialItems.push(secretItem("password", undefined, !!editing?.hasPassword));

  // 渠道 Key 读取服务（K2a）：和主连接测试同一次「测试读取」里带出来，和主结果分开展示，不影响主结果的通过/失败
  const keyAgentResult = testPassed && connectionTest ? connectionTest.keyAgent || null : null;

  const typeHint = types.find((t) => t.value === formType)?.hint;
  const rateText = isOwnStation ? formatSellPrice(typedRate) : formatRate(typedRate);
  const updatePurchase = (i: number, patch: Record<string, unknown>) =>
    setPurchases((l) => l.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const costBody = (
        <>
          {/* 固定成本的上游用不到下面几项，只藏起来不拿掉：汇率、余额提醒线、其他地址保存时照原值带上，改回按用量算时还在；不再续费保存时写 false（见 onSave） */}
          <Form.Item
            label={isOwnStation ? COPY.sellPrice : COPY.rate}
            name="cnyPerUsd"
            hidden={isFixed || (!isOwnStation && !!procurement)}
            extra={isOwnStation ? (rateText ? COPY.rateNow(rateText) : COPY.sellExample) : `${rateText ? COPY.rateNow(rateText) : COPY.rateExample}${COPY.rateBalance}`}
          >
            <Input placeholder={isOwnStation ? COPY.sellPlaceholder : COPY.ratePlaceholder} inputMode="decimal" autoComplete="off" />
          </Form.Item>
          <Form.Item label={COPY.lowBalance} name="lowBalanceUsd" hidden={isFixed} extra={procurement && !isOwnStation ? `按上游原始余额（${procurement.currency === "USD" ? "美元" : "人民币"}）提醒，留空使用全局提醒线。` : COPY.lowBalanceDesc}>
            <Input placeholder={COPY.lowBalancePlaceholder} inputMode="decimal" autoComplete="off" />
          </Form.Item>
          <Form.Item name="noRenewal" valuePropName="checked" hidden={isFixed} extra={COPY.noRenewalDesc}>
            <SwitchRow label={COPY.noRenewal} />
          </Form.Item>
          {isFixed && (
            <Form.Item label={COPY.purchasesLabel}>
              {purchases.map((p, i) => (
                <div key={i} className="jy-stations-purchase" role="group" aria-label={COPY.purchaseGroup(i + 1)}>
                  <Input
                    placeholder={COPY.amount}
                    aria-label={COPY.amountOf(i + 1)}
                    inputMode="decimal"
                    value={p.amount ?? ""}
                    onChange={(e) => updatePurchase(i, { amount: e.target.value })}
                  />
                  <Input
                    placeholder={COPY.days}
                    aria-label={COPY.daysOf(i + 1)}
                    inputMode="numeric"
                    value={p.days ?? ""}
                    onChange={(e) => updatePurchase(i, { days: e.target.value })}
                  />
                  <DatePicker
                    placeholder={COPY.startDate}
                    value={p.startDate ? dayjs(p.startDate) : null}
                    onChange={(d) => updatePurchase(i, { startDate: d ? d.format("YYYY-MM-DD") : "" })}
                  />
                  <button
                    type="button"
                    className="jy-icon-btn"
                    title={COPY.removeOne}
                    aria-label={COPY.removeOf(i + 1)}
                    onClick={() => setPurchases((l) => l.filter((_, j) => j !== i))}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              ))}
              <Button
                type="dashed"
                icon={<Icon name="plus" />}
                onClick={() => setPurchases((l) => [...l, { startDate: dayjs().format("YYYY-MM-DD") }])}
              >
                {COPY.addOne}
              </Button>
              <p className="jy-caption jy-stations-hint">{COPY.purchasesDesc}</p>
            </Form.Item>
          )}
        </>
  );

  // 自营站点：售价、余额提醒线单独一组；上游：都收在「更多设置」里，不分小标题
  const costFields = ownMode ? (
    <fieldset className="jy-fs">
      <legend>{COPY.cost}</legend>
      {costBody}
    </fieldset>
  ) : costBody;

  if (!mounted) return null;
  return (
    <Drawer
      className="jy-drawer"
      placement="right"
      size={screens.md === false ? "100%" : 520}
      open={open}
      onClose={requestClose}
      keyboard={false}
      forceRender
      focusable={{ focusTriggerAfterClose: false }}
      afterOpenChange={(o) => {
        if (o) return;
        const t = triggerRef.current;
        if (t && t.isConnected) t.focus();
      }}
      title={restoreMode && editing ? COPY.ownRestoreTitle(ownStationRestoreLabel(editing)) : editing ? UPSTREAM_FORM_TEXT.editTitle(ownMode ? ownStationRestoreLabel(editing) : stationDisplayName(editing)) : ownMode ? COPY.ownTitle : UPSTREAM_FORM_TEXT.create}
      footer={
        <div className="jy-drawer-foot">
          <Dirty show={dirty} />
          <span className="spacer" />
          <Button onClick={requestClose} disabled={saving}>{COPY.cancel}</Button>
          <Button
            type="primary"
            loading={saving}
            disabled={!canSave || (!!editing && !dirty && !restoreMode)}
            title={keyAgentUrlBad ? KEY_AGENT_URL_INVALID_TEXT : !canSave ? COPY.testFirst : editing && !dirty && !restoreMode ? COPY.noChange : undefined}
            onClick={() => void onSave(false)}
          >
            {saveLabel}
          </Button>
        </div>
      }
    >
      {/* 抽屉常驻挂载：表单要有 name，字段 id 才不会和页面上其他表单（账号授权、渠道接入）撞车，标签才能指到自己的输入框 */}
      {restoreMode && editing ? (
        <div className="jy-banner jy-banner--info" style={{ marginBottom: 14 }}>
          <Sym kind="info" />
          <div className="jy-banner__body">
            <b>{COPY.ownRestoreBannerTitle}</b>
            <p className="jy-caption">{COPY.ownRestoreBannerDesc}</p>
          </div>
        </div>
      ) : null}
      {ownConflict ? (
        <div className="jy-banner jy-banner--warn" role="alert" style={{ marginBottom: 14 }}>
          <Sym kind="warn" />
          <div className="jy-banner__body">
            <b>{ownConflict.code === "OWN_STATION_ARCHIVED_EXISTS" ? COPY.ownArchivedExistsTitle : COPY.ownArchiveConflictTitle}</b>
            <p className="jy-caption">
              {ownConflict.code === "OWN_STATION_ARCHIVED_EXISTS" ? COPY.ownArchivedExistsDesc : COPY.ownArchiveConflictDesc}
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
              {ownConflict.stations.map((item) => (
                <Button key={item.id} size="small" type="primary" onClick={() => void switchToRestoreArchived(item.id)}>
                  {COPY.switchToRestoreBtn(ownStationRestoreLabel(item, ownConflict.stations.length > 1))}
                </Button>
              ))}
              {ownConflict.code === "OWN_STATION_ARCHIVE_CONFLICT" ? (
                <Button size="small" danger loading={saving} onClick={() => void onSave(true)}>
                  {COPY.confirmNewOwnBtn}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      <Form name="station" form={form} layout="vertical" requiredMark={false} onValuesChange={onValuesChange}>
        <fieldset className="jy-fs">
          {!isAuto && <legend>{COPY.basics}</legend>}
          {ownMode && (
            <Form.Item label={CREDENTIAL_FIELDS.name.label} name="name">
              <Input placeholder={COPY.namePlaceholder} autoComplete="off" />
            </Form.Item>
          )}
          {!isFixed && (
            <Form.Item
              label={isAuto ? COPY.address : CREDENTIAL_FIELDS.baseUrl.label}
              name="baseUrl"
              extra={isOwnStation && editing ? COPY.ownBaseUrlLockedHint : isAuto ? COPY.addressHint : CREDENTIAL_FIELDS.baseUrl.hint}
            >
              <Input placeholder="https://api.example.com" autoComplete="off" inputMode="url" disabled={isOwnStation && !!editing} onBlur={() => void runDetect()} />
            </Form.Item>
          )}
          {isAuto && (
            <>
              <Form.Item label={COPY.token} name="token" extra={COPY.tokenHint}>
                <Input.Password autoComplete="new-password" onBlur={() => void runDetect()} />
              </Form.Item>
              {needUserId && (
                <Form.Item label={CREDENTIAL_FIELDS.userId.label} name="userId" extra={COPY.needUserId}>
                  <Input placeholder="例如 1" autoComplete="off" onBlur={() => void runDetect()} />
                </Form.Item>
              )}
              <div aria-live="polite">
                {detecting ? <p className="jy-caption">{COPY.detecting}</p> : null}
                {!detecting && detected?.ok && detectedKey === autoKey ? (
                  <>
                    <div className="jy-test-result">
                      <Sym kind="good" />
                      <b>{COPY.detectedLine(types.find((t) => t.value === detected.type)?.label || detected.type, detected.name, testBalanceText(detected))}</b>
                    </div>
                    {detected.type === "sub2api" ? (
                      <Form.Item
                        label={(CREDENTIAL_FIELDS as any).refreshToken?.label || "续期令牌"}
                        name="refreshToken"
                        extra={(CREDENTIAL_FIELDS as any).refreshToken?.hint || "可选。填入后会在令牌到期前自动续期，不用每天重新登录"}
                      >
                        <Input.Password autoComplete="new-password" />
                      </Form.Item>
                    ) : null}
                  </>
                ) : null}
                {!detecting && detected && !detected.ok && !detected.needsUserId && detectedKey === autoKey ? (
                  <div className="jy-test-result jy-test-result--bad">
                    <Sym kind="crit" />
                    <b>{testReadText({ ok: false, reason: detected.issue?.text })}</b>
                    {detected.issue?.raw ? <div><ErrorDetail raw={detected.issue.raw} /></div> : null}
                  </div>
                ) : null}
              </div>
            </>
          )}
        </fieldset>

        {!isAuto && <fieldset className="jy-fs">
          <legend>{COPY.login}</legend>
          {!isFixed ? <p className="fs-desc">{COPY.loginDesc}</p> : null}
          {credentialItems.length > 1 ? <div className="jy-two">{credentialItems}</div> : credentialItems}
          {isOwnStation && (
            <>
              <Form.Item label={COPY.keyAgentUrl} name="keyAgentUrl" extra={COPY.keyAgentUrlHint} validateStatus={keyAgentUrlBad ? "error" : undefined} help={keyAgentUrlBad ? KEY_AGENT_URL_INVALID_TEXT : undefined}>
                <Input placeholder={COPY.keyAgentUrlPlaceholder} autoComplete="off" inputMode="url" />
              </Form.Item>
              <Form.Item
                label={COPY.keyAgentSecret}
                name="keyAgentSecret"
                extra={
                  editing?.hasKeyAgentSecret && !String(typedKeyAgentSecret || "")
                    ? SECRET_FIELD_TEXT.keep(COPY.keyAgentSecret)
                    : editing?.hasKeyAgentSecret
                      ? SECRET_FIELD_TEXT.replace(COPY.keyAgentSecret)
                      : COPY.keyAgentSecretHint
                }
              >
                <Input.Password autoComplete="new-password" placeholder={editing?.hasKeyAgentSecret ? SECRET_FIELD_TEXT.saved : undefined} />
              </Form.Item>
              <Collapse
                className="jy-stations-howto"
                ghost
                items={[{
                  key: "how",
                  label: COPY.howToInstall,
                  children: (
                    <ol>
                      {COPY.howToInstallSteps.map((step, i) => <li key={i}>{step}</li>)}
                    </ol>
                  ),
                }]}
              />
            </>
          )}
          {isFixed ? (
            <div className="jy-banner jy-banner--info">
              <Sym kind="info" />
              <div className="jy-banner__body">
                <b>{COPY.fixedTitle}</b>
                <p className="jy-caption">{COPY.fixedDesc}</p>
              </div>
            </div>
          ) : (
            <>
              <div className="jy-test-row">
                <Button icon={<Icon name="test" />} loading={testing} onClick={onTestConnection}>
                  {TEST_READ}
                </Button>
                <StatusText level={testState.level}>{testState.label}</StatusText>
              </div>
              <div aria-live="polite">{testResult}</div>
              {testHint ? <p className="jy-caption jy-stations-hint">{testHint}</p> : null}
              {isOwnStation && keyAgentResult && (
                <div className={keyAgentResult.ok ? "jy-test-result" : "jy-test-result jy-test-result--bad"}>
                  <Sym kind={keyAgentResult.ok ? "good" : keyAgentResult.code === "KEY_AGENT_NOT_CONFIGURED" ? "info" : "crit"} />
                  <b>{keyAgentResult.ok ? COPY.keyAgentOk(keyAgentResult.channelCount) : keyAgentResult.code === "KEY_AGENT_NOT_CONFIGURED" ? COPY.keyAgentNotConfigured : keyAgentIssueText(keyAgentResult.code)}</b>
                </div>
              )}
            </>
          )}
        </fieldset>}

        {ownMode && (
          <Form.Item name="type" hidden>
            <Input />
          </Form.Item>
        )}
        {!ownMode && <Form.Item name="procurement" hidden={isFixed}>
          <ProcurementFields latest={latest} tz={tz || "Asia/Shanghai"} ratios={[...new Set((channels || []).flatMap((c) =>
            c.upstreamStationId === editing?.id && c.tokenRatio != null ? [c.tokenRatio] : []))]} />
        </Form.Item>}
        {ownMode ? costFields : (
          <Collapse
            className="jy-stations-more"
            ghost
            activeKey={moreOpen ? ["more"] : []}
            onChange={(keys) => setMoreOpen((Array.isArray(keys) ? keys : [keys]).includes("more"))}
            items={[{
              key: "more",
              forceRender: true,
              label: COPY.more,
              children: (
                <>
                  <Form.Item label={CREDENTIAL_FIELDS.name.label} name="name">
                    <Input placeholder={COPY.namePlaceholder} autoComplete="off" />
                  </Form.Item>
                  <Form.Item label={CREDENTIAL_FIELDS.type.label} name="type" extra={typeHint}>
                    <Select options={[...(editing ? [] : [{ value: "", label: COPY.typeAuto }]), ...types.map((t) => ({ value: t.value, label: t.label }))]} />
                  </Form.Item>
                  {costFields}
                  <Form.Item name="includeInProfit" valuePropName="checked" extra={isFixed ? COPY.inProfitFixed : COPY.inProfitDesc}>
                    <SwitchRow label={COPY.inProfit} />
                  </Form.Item>
                </>
              ),
            }]}
          />
        )}
      </Form>
    </Drawer>
  );
}
