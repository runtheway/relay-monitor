// MySQL 持久化的 Store：公开 API 与 v1（JSON 文件版 lib/store.js）逐字一致。
// 设计：内存缓存 this.data 保持 v1 数据形状，所有读走内存（同步 getter 不变），
// 所有写通过 save() 串行化写透 MySQL——消费方（26 个端点/告警/日报）零改动。
import { applyPurchaseQuote, readProcurement } from "../lib/procurement.js";
import { businessTimeZone, dayKeyInTz } from "../lib/business-time.js";
import { hashPassword, INITIAL_PASSWORD, verifyPassword } from "../lib/auth.js";
import { normalizeOffPeriods } from "../lib/consume-log.js";
import { resoldAdminKeyBasis } from "../lib/own-log-bucket.js";
import { ALERT_RULE_KEYS, CHANNEL_EVENT_KEYS, CHANNEL_HEALTH_ALERT_RULES, DEFAULT_RULES, UNNAMED_CHANNEL, resetNoRenewalAlertState } from "../lib/alert-rules.js";
import { createHash, randomBytes } from "node:crypto";
import { onboardingBaseUrl, UPSTREAM_SECRET_FIELDS } from "../lib/channel-onboarding.js";
import { endpointChangedError, endpointKey, sameEndpoint, staleSecrets } from "../lib/endpoint.js";
import { sub2SessionWithRefreshToken } from "../lib/sub2-session.js";
import { knownChannelConfig, resolveChannelConfig } from "../lib/notify.js";
import { CHANNEL_HEALTH_DEFAULTS } from "../lib/channel-health.js";
import { assertKeyAgentSecretStrength, assertKeyAgentUrl, CHANNEL_HEALTH_PROBE_SECRET, secretError } from "./secrets.js";
import { canOpen, hasSecretValue, isCiphertext, META_SECRETS, metaAad, openText, sealText, secretSlots, secretText, secretValue } from "./secrets.js";
import { mergeError, MERGE_UNDO_DEPENDENCY } from "./upstream-merge-repository.js";

export const ACCOUNT_USE_VALUES = Object.freeze(["only_mine", "elsewhere", "unsure"]);
// 不认识的值当没回答（null），不抛错：旧数据、手改库都不会让整个站点读不出来
export const normalizeAccountUse = (value) => ACCOUNT_USE_VALUES.includes(value) ? value : null;

export function stationBusinessVersion(station) {
  if (!station) return null;
  return createHash("sha256").update(JSON.stringify([
    station.id, station.authVersion || 1, station.type, onboardingBaseUrl(station.baseUrl),
    station.monitorEnabled !== false, !!station.isOwn, station.archivedAt || null, station.verifiedIdentity || null,
  ])).digest("hex");
}

export const isActiveOwnStation = (station) => station?.isOwn === true && !station.archivedAt && station.monitorEnabled !== false;

export function assertOwnStationEdit(station, patch) {
  if (station?.archivedAt && !station.isOwn && patch.isOwn && patch.archived !== false) {
    throw Object.assign(new Error("请恢复自营站点并更新登录信息"), { code: "OWN_STATION_RESTORE_REQUIRED" });
  }
  if (station?.isOwn !== true) return;
  if (patch.monitorEnabled === false || ("isOwn" in patch && !patch.isOwn)) {
    throw Object.assign(new Error("请归档自营站点"), { code: "OWN_STATION_ARCHIVE_REQUIRED" });
  }
  if ("type" in patch && patch.type !== station.type) {
    throw Object.assign(new Error("不能更改自营站点的类型"), { code: "OWN_STATION_TYPE_INVALID" });
  }
  if ("baseUrl" in patch && onboardingBaseUrl(patch.baseUrl) !== onboardingBaseUrl(station.baseUrl)) {
    throw Object.assign(new Error("自营站点的地址不能直接更改"), { code: "OWN_STATION_BASE_URL_LOCKED" });
  }
  if (station.archivedAt && patch.archived !== false && ["accessToken", "userId"].some((field) =>
    field in patch && String(patch[field] ?? "").trim() !== (station[field] || ""))) {
    throw Object.assign(new Error("请恢复自营站点并更新登录信息"), { code: "OWN_STATION_RESTORE_REQUIRED" });
  }
}

function clearHiddenCredentials(station) {
  const applicable = { newapi: ["accessToken", "userId"], "newapi-key": ["apiKey"],
    sub2api: ["accessToken"], "sub2api-password": ["email", "password"], fixed: [] }[station.type];
  if (applicable) for (const field of ["accessToken", "userId", "apiKey", "email", "password"]) {
    if (!applicable.includes(field)) station[field] = "";
  }
}

// 人工登录后的授权一次导入；续期令牌与自动登录缓存一起加密保存。
function importedSub2Session(input) {
  const refreshToken = typeof input.refreshToken === "string" ? input.refreshToken.trim() : "";
  const session = "session" in input ? input.session ?? null : input.type === "sub2api" && refreshToken
    ? sub2SessionWithRefreshToken(input.baseUrl, String(input.accessToken ?? "").trim(), refreshToken) : undefined;
  if (session == null) return session;
  if (!["sub2api", "sub2api-password"].includes(input.type) || typeof session.accessToken !== "string" || !session.accessToken.trim()
      || typeof session.refreshToken !== "string" || !session.refreshToken.trim()
      || !Number.isFinite(session.expiresAt) || session.expiresAt <= 0) {
    throw Object.assign(new Error("登录授权不完整，请重新登录后导入授权"), { code: "INVALID_SUB2_SESSION" });
  }
  return { site: endpointKey(input.baseUrl), accessToken: session.accessToken.trim(),
    refreshToken: session.refreshToken.trim(), expiresAt: session.expiresAt };
}

function originMarker(value) {
  if (!value) return null;
  return { requestId: String(value.requestId), selectionId: String(value.selectionId),
    accountKey: value.accountKey == null ? null : String(value.accountKey), type: String(value.type), purpose: value.purpose };
}

function authorizationMarker(value, authVersion, type) {
  if (!value) return null;
  return { requestId: String(value.requestId), accountKey: String(value.accountKey), authVersion, authorizationType: type };
}

const DEFAULT_SETTINGS = {
  ...CHANNEL_HEALTH_DEFAULTS,
  refreshIntervalSec: 60, // 后台自动刷新间隔
  lowBalanceUsd: 5, // 全局低余额告警阈值（美元）
  // null 表示永久保留；有限期限只影响原始监测快照，不影响日汇总。
  historyRetentionDays: null,
  // 每日日报：默认按北京时间定时汇总昨日「我的站点」经营情况并推送
  dailyReport: { enabled: false, time: "09:00", channelIds: [], lastSent: null },
  // 「算应付成本」开关（用语规范 §8.3，应付成本 V1）：开着时定时读自营站点的收费记录（server/own-log-ingest.js）、结账时算应付成本（V1-b）；关掉以后一个整站读请求都不发。
  // 默认开（V1-b 带上了设置页的开关界面；V1-a 单独上线时是关的）
  expectedCost: true,
  // 内部标记，不进设置页：轮询时记「上一次看到这个开关是关着的」，只在关→开这一下才跳过整站日志的缺口（总指挥 10-26 定第三轮，
  // server/reconciliation.js、server/own-log-ingest.js）
  expectedCostWasOff: false,
  // 「用户运营数据采集」总开关（server/user-ops.js）：关了就一个请求都不发给自营站点。默认开
  userOpsEnabled: true,
  // 「读取错误日志」总开关（模型供需，默认开，只有明确关才关）和「上一次看到开关是关着的」内部标记（关→开时进度挪到昨天 0 点，同「算应付成本」）
  ownErrorLog: true,
  ownErrorLogWasOff: false,
  // 「定价管理切换用户分组」高危总开关（默认关，系统设置里开启需二次输密码）
  groupPricingUserAssignEnabled: false,
};

function uid(prefix = "st") {
  return prefix + "_" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
}

// 阈值等可选数值：空/非数字一律归 null（NaN 会让告警判断永远为 false）
function numOrNull(v) {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function normalizeHistoryRetentionDays(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// 成本渠道匹配别名：用于渠道配置采用容器域名/IP、与监控地址不一致的场景。
function sanitizeCostAliases(input) {
  const rows = Array.isArray(input) ? input : String(input || "").split(/[\n,]/);
  return [...new Set(rows.map((v) => String(v || "").trim()).filter(Boolean))];
}

// 固定成本付费记录：[{amount(¥), days, startDate|null}]，无效行直接丢弃
function sanitizePurchases(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const p of input) {
    const amount = numOrNull(p?.amount);
    const days = numOrNull(p?.days);
    if (amount == null || amount <= 0 || days == null || days <= 0) continue;
    out.push({
      amount, days,
      startDate: /^\d{4}-\d{2}-\d{2}$/.test(p?.startDate || "") ? p.startDate : null,
    });
  }
  return out;
}

// 转售的管理员/root API Key：(用户名, Key 名) 二元组唯一定位（Key 名跨用户重名）。
// 这些 Key 的消费从「管理员消耗（成本）」重归为「下游收入」。
function sanitizeResoldKeys(input) {
  if (!Array.isArray(input)) return null;
  const out = [], seen = new Set();
  for (const k of input) {
    const username = String(k?.username || "").trim();
    const tokenName = String(k?.tokenName ?? k?.token_name ?? "").trim();
    if (!username || !tokenName) continue;
    const dedup = `${username} ${tokenName}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({ username, tokenName });
  }
  return out;
}

// mysql2 的 JSON 列可能返回已解析对象或字符串，统一成对象
function asDoc(v) {
  return typeof v === "string" ? JSON.parse(v) : v;
}

// JSON 列里的字符串标量（会话密钥）：mysql2 多半已经解析成不带引号的字符串，拿到原始 JSON 文本（带引号）时才再 parse
function asScalar(v) {
  return typeof v === "string" && v.startsWith('"') ? JSON.parse(v) : v;
}

// 读 stations 全部行和 meta 里 Store 管的几行，Store.load() 和 db/reset-secrets.js 共用
const META_SECRET_KEYS = new Set(META_SECRETS.map((item) => item.key));
export async function readStoreRows(pool) {
  const [stationRows] = await pool.query("SELECT id, doc FROM stations ORDER BY pos, created_at");
  const [metaRows] = await pool.query("SELECT k, v FROM meta WHERE k IN (?)", [["settings", "auth", "notifications", ...META_SECRET_KEYS]]);
  return {
    stations: stationRows.map((r) => asDoc(r.doc)),
    meta: Object.fromEntries(metaRows.map((r) => [r.k, META_SECRET_KEYS.has(r.k) ? asScalar(r.v) : asDoc(r.v)])),
  };
}

// This value comes from server-side verification, never from station input.
function verifiedAccount(identity) {
  if (!identity) return null;
  if (!["newapi", "sub2api"].includes(identity.provider) || !String(identity.accountId || "").trim()) {
    throw new Error("上游账号身份无效");
  }
  const panel = new URL(identity.baseUrl);
  if (!["http:", "https:"].includes(panel.protocol) || panel.username || panel.password) {
    throw new Error("上游面板地址无效");
  }
  panel.search = "";
  panel.hash = "";
  return {
    provider: identity.provider,
    baseUrl: panel.toString().replace(/\/+$/, ""),
    accountId: String(identity.accountId).trim(),
    verifiedAt: Date.now(),
  };
}

// 每类告警的渠道绑定：归一化为 7 个事件键（上游五条 + 用户两条）齐全的新对象（渠道 id 去重、字符串化）。
// 始终返回新对象，避免共享/回写 DEFAULT_RULES.channelsFor。
function sanitizeChannelsFor(input, base) {
  const out = {};
  for (const k of CHANNEL_EVENT_KEYS) {
    const src = input && k in input ? input[k] : base?.[k];
    out[k] = Array.isArray(src) ? [...new Set(src.map(String).filter(Boolean))] : [];
  }
  return out;
}

export class Store {
  // secretKey：db/secrets.js 的 loadSecretKey() 解析出的主密钥；不给就明文读写（单测默认如此，不读环境变量）
  constructor(pool, { secretKey = null } = {}) {
    this.pool = pool;
    this.exchangeRates = [];
    this._secretKey = secretKey;
    // 密文复用：每一处上次写库时的 { text, sealed }。内容没变就沿用那份密文，免得每次刷新都把所有站点改写一遍；
    // 写库失败也不用回滚，那份密文本身是有效的
    this._sealed = new Map();
    // meta 里整行加密的那几项（db/secrets.js 的 META_SECRETS），例如会话密钥
    this._metaSecrets = {};
    // 这次启动加密了几处原来明文的登录信息、换了哪几项 meta 密钥（lib/runtime.js 写启动日志）
    this.secretReport = { encrypted: !!secretKey, keyId: secretKey?.id || null, converted: 0, rotated: [] };
    // The runtime has one Store instance.  Source edits and reconciliation
    // observation commits use this short-lived, per-station boundary; network
    // requests deliberately happen before it is acquired.
    this._stationLocks = new Map();
    this.data = {
      stations: [],
      settings: { ...DEFAULT_SETTINGS },
      auth: null, // { username, hash, salt }
      notifications: { channels: [], rules: { ...DEFAULT_RULES } },
    };
  }

  setExchangeRates(rates) {
    this.exchangeRates = rates;
    const day = dayKeyInTz(Date.now(), businessTimeZone());
    for (const station of this.data.stations) applyPurchaseQuote(station, day, rates);
  }

  async load() {
    // DB 读取失败（连接/权限/损坏）→ 直接抛错中止启动，绝不带着空状态运行
    //（那会在首次 save() 时覆盖掉现有站点凭证——与 v1.15.1 的保护语义一致）
    // pos 保持 v1 的数组插入顺序（created_at 在批量迁移时同秒，排序不稳定）
    const { stations, meta } = await readStoreRows(this.pool);
    const channels = Array.isArray(meta.notifications?.channels) ? meta.notifications.channels : [];
    // 先解开加密的登录信息：缺密钥、密钥不对、数据被改过都直接抛错中止启动，这时还什么都没写
    //（绝不把解不开的字段置空了接着跑，后面的 save() 会把登录信息永久覆盖）
    this._openSecrets({ stations, notifications: { channels } });
    const metaSecrets = this._openMetaSecrets(meta);
    // 通知方式的配置只留字段表里的键（S1 起新填的也只收这些）：字段表以外的旧键发送时用不到，留着就一直明文存着
    for (const channel of channels) {
      if (channel?.config) channel.config = knownChannelConfig(channel.type, channel.config);
      // #42 给补发记的「投递版本」，补发改成按 id 认以后没用了；读库时去掉，下次保存就不再存
      if (channel && "deliveryVersion" in channel) delete channel.deliveryVersion;
    }
    this.data = {
      stations,
      settings: { ...DEFAULT_SETTINGS, ...(meta.settings || {}) },
      channelHealthProbeToken: metaSecrets[CHANNEL_HEALTH_PROBE_SECRET] ?? null,
      auth: meta.auth || null,
      notifications: {
        channels,
        rules: { ...DEFAULT_RULES, ...(meta.notifications?.rules || {}) },
      },
    };
    delete metaSecrets[CHANNEL_HEALTH_PROBE_SECRET];
    this._metaSecrets = metaSecrets;
    // 一次性迁移（决定 1，总指挥 10-26 定）：V1-a 没有「算应付成本」的界面开关，库里存着的 false 不可能是用户自己选的——
    // 任何一次保存设置都会把整份 settings 写回去，V1-a 上线期间保存过设置的站，库里就留着这个 false。没有迁移标记、
    // 而且值正好是 false 的，当成「没人动过」改成开，写上标记；以后用户自己在 V1-b 界面上关掉的带着标记，这里不会再碰它
    if (meta.settings?.expectedCostMigratedV1b !== true) {
      if (meta.settings?.expectedCost === false) this.data.settings.expectedCost = true;
      this.data.settings.expectedCostMigratedV1b = true;
    }
    // 一次性迁移（用户 11-01 定：重点用户快用完的提醒线默认从 3 天改成半天）：规则整份存库，#195 上线以后保存过规则的站，库里留着旧默认值 3 天 / 天。
    // 没有迁移标记、而且值正好是旧默认（3 天、单位天）的，当成「没人动过」改成 12 小时，写上标记；以后站长自己改的带着标记，这里不会再碰
    if (meta.notifications?.rules?.userEtaHalfDayV1 !== true) {
      const saved = meta.notifications?.rules;
      if (saved && saved.userEtaDays === 3 && (saved.userEtaUnit ?? "days") === "days") { this.data.notifications.rules.userEtaDays = 0.5; this.data.notifications.rules.userEtaUnit = "hours"; }
      this.data.notifications.rules.userEtaHalfDayV1 = true;
    }
    this.data.settings.historyRetentionDays =
      normalizeHistoryRetentionDays(this.data.settings.historyRetentionDays);
    // v2.2：旧规则没有渠道绑定字段；归一化成 5 个事件键齐全的独立对象
    this.data.notifications.rules.channelsFor =
      sanitizeChannelsFor(this.data.notifications.rules.channelsFor, null);
    // 迁移：历代固定成本字段（fixedMonthlyCny / fixedCostCny+fixedDays+fixedStartDate）
    // 统一为付费记录数组 fixedPurchases（v1 老数据经 db/migrate.js 导入时同样适用）
    for (const s of this.data.stations) {
      // v2.1：旧站点没有续费计划字段，默认保持原有的正常重复提醒策略。
      s.noRenewal = !!s.noRenewal;
      // 归档资源保留在存储层及长期分析中，但不再出现在默认实时列表。
      s.archivedAt = typeof s.archivedAt === "string" && s.archivedAt ? s.archivedAt : null;
      s.costAliases = sanitizeCostAliases(s.costAliases);
      s.monitorEnabled = s.monitorEnabled !== false;
      s.authVersion = Number.isSafeInteger(s.authVersion) && s.authVersion > 0 ? s.authVersion : 1;
      // 所有监控上游默认计入利润成本；仅显式关闭的观察/重复汇总节点排除。
      s.includeInProfit = s.includeInProfit !== false;
      if (!s.profitInclusionChanges?.length) s.profitInclusionChanges = [{ effectiveAtMs: Date.now(), included: s.includeInProfit }];
      if (!s.monitorEnabled) s.isOwn = false;
      delete s.costGateway;
      if (!Array.isArray(s.fixedPurchases)) {
        s.fixedPurchases = [];
        const amount = s.fixedCostCny ?? s.fixedMonthlyCny;
        if (amount > 0) {
          s.fixedPurchases.push({
            amount,
            days: s.fixedDays > 0 ? s.fixedDays : 30,
            startDate: /^\d{4}-\d{2}-\d{2}$/.test(s.fixedStartDate || "") ? s.fixedStartDate : null,
          });
        }
      }
      delete s.fixedMonthlyCny; delete s.fixedPeriod;
      delete s.fixedCostCny; delete s.fixedDays; delete s.fixedStartDate;
    }
    // 初始化面板账号（默认 admin / admin123，登录后请在设置里修改）
    if (!this.data.auth) {
      const { salt, hash } = await hashPassword(INITIAL_PASSWORD);
      this.data.auth = { username: "admin", salt, hash, isDefault: true };
      console.log("  已创建默认面板账号：admin / admin123（请登录后在「设置」中修改密码）");
    } else if (!this.data.auth.isDefault && await verifyPassword(INITIAL_PASSWORD, this.data.auth.salt, this.data.auth.hash)) {
      const credentials = await hashPassword(INITIAL_PASSWORD);
      this.data.auth = { ...this.data.auth, ...credentials, isDefault: true };
    }
    await this.save();
    return this;
  }

  // 串行化写透（并行刷新会同时触发 save）；事务保证 stations+meta 原子落库
  save(stationId = null) {
    return this._saveChange(() => stationId == null ? { data: this.data } : { station: this.get(stationId) });
  }

  _saveChange(prepare) {
    const pending = (this._saveChain || Promise.resolve()).then(async () => {
      const change = prepare();
      if (!change) return null;
      if (change.data || change.station) {
        try {
          if (change.station) {
            const station = this._secretKey ? structuredClone(change.station) : change.station;
            if (this._secretKey) this._sealSlots({ stations: [station] });
            await this.pool.query("UPDATE stations SET doc = ? WHERE id = ?", [JSON.stringify(station), station.id]);
          } else await this._writeNow(change.data, change.guard, change.within);
        } catch (err) {
          if (change.guard && ["AUTHORIZATION_CHANGED", "RESOURCE_CHANGED", "PREVIEW_BASIS_CHANGED"].includes(err?.code)) throw err;
          // 合并上游在同一个事务里改绑定、关联时发现和计划不一样：原样报给调用方，不说成「保存失败」
          if (change.within && String(err?.code || "").startsWith("UPSTREAM_MERGE_")) throw err;
          // API 只返回操作失败，不回显可能包含凭证的数据库错误；界面按 SAVE_FAILED 说「没存上」（lib/error-copy.js）
          throw Object.assign(new Error("保存失败，请稍后重试", { cause: err }), { code: "SAVE_FAILED" });
        }
      }
      change.publish?.();
      return change.value;
    });
    // 队列恢复与本次操作的返回值分开：调用方仍能收到失败。
    // 只记真的没写进库的（SAVE_FAILED）；提交前就被拒绝的（换了地址没重填、配置已变化）不是保存失败
    this._saveChain = pending.catch((err) => { if (err?.code === "SAVE_FAILED") console.error("保存失败:", err?.cause?.code || err?.message); });
    return pending;
  }

  // ---- 登录信息加解密（db/secrets.js）：只在这里，内存里始终是明文 ----------------------
  get secretsEncrypted() {
    return !!this._secretKey;
  }

  // 签登录 cookie 用的会话密钥，和站点、通知方式一起加密存在 meta 表
  get sessionSecret() {
    return this._metaSecrets.session_secret ?? null;
  }

  // 账单身份密钥：Sub2API 账单能力存进库时由能力存储（lib/billing-capability-storage.js）用它包一层 HMAC，同样加密存在 meta 表
  get billingIdentityKey() {
    return this._metaSecrets.billing_identity_key ?? null;
  }

  _openSecrets(data) {
    for (const slot of secretSlots(data)) {
      const value = slot.owner[slot.key];
      if (!isCiphertext(value)) {
        if (this._secretKey && hasSecretValue(value)) this.secretReport.converted += 1;
        continue;
      }
      // 从上游读回来的（余额里的账号名）解不开就清空：它可能只是上游给的、长得像密文的字符串，下次刷新会重写
      if (slot.derived && !canOpen(this._secretKey, value, slot.aad)) { slot.owner[slot.key] = slot.empty; continue; }
      const text = openText(this._secretKey, value, slot.aad, slot.where);
      slot.owner[slot.key] = secretValue(text);
      this._sealed.set(slot.aad, { text, sealed: value });
    }
  }

  _openMetaSecrets(meta) {
    const values = {};
    for (const { key, label, rotate, optional } of META_SECRETS) {
      const value = meta[key];
      if (isCiphertext(value)) {
        const text = openText(this._secretKey, value, metaAad(key), label);
        this._sealed.set(metaAad(key), { text, sealed: value });
        values[key] = secretValue(text);
      } else if (optional) {
        values[key] = null;
      } else if (value && !(this._secretKey && rotate)) {
        values[key] = String(value);
      } else {
        if (value) this.secretReport.rotated.push(key);
        values[key] = randomBytes(32).toString("hex");
      }
    }
    return values;
  }

  _sealOne(aad, text) {
    const cached = this._sealed.get(aad);
    if (cached?.text === text) return cached.sealed;
    const sealed = sealText(this._secretKey, text, aad);
    this._sealed.set(aad, { text, sealed });
    return sealed;
  }

  _sealSlots(data) {
    const used = new Set();
    for (const slot of secretSlots(data)) {
      const value = slot.owner[slot.key];
      if (!hasSecretValue(value)) continue;
      slot.owner[slot.key] = this._sealOne(slot.aad, secretText(value));
      used.add(slot.aad);
    }
    return used;
  }

  // 要写库的那份：配了密钥就对副本加密，内存里的对象不动；没配就原样写
  _seal(data) {
    if (!this._secretKey) return { stations: data.stations, notifications: data.notifications, meta: this._metaSecrets };
    const copy = structuredClone({ stations: data.stations, notifications: data.notifications });
    const used = this._sealSlots(copy);
    const meta = {};
    for (const { key } of META_SECRETS) {
      const value = key === CHANNEL_HEALTH_PROBE_SECRET ? data.channelHealthProbeToken : this._metaSecrets[key];
      if (!hasSecretValue(value)) continue;
      meta[key] = this._sealOne(metaAad(key), secretText(value));
      used.add(metaAad(key));
    }
    for (const aad of this._sealed.keys()) if (!used.has(aad)) this._sealed.delete(aad);
    return { ...copy, meta };
  }

  // within(conn)：和上游、meta 一起写的别的表，用同一个连接、同一个事务，commit 之前执行（合并上游用，见 mergeUpstreams）
  async _writeNow(data = this.data, guard, within) {
    const sealed = this._seal(data);
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const ids = sealed.stations.map((s) => s.id);
      if (ids.length) {
        await conn.query("DELETE FROM stations WHERE id NOT IN (?)", [ids]);
        const values = sealed.stations.map((s, i) => [s.id, i, JSON.stringify(s)]);
        await conn.query(
          "INSERT INTO stations (id, pos, doc) VALUES ? ON DUPLICATE KEY UPDATE pos = VALUES(pos), doc = VALUES(doc)",
          [values]
        );
      } else {
        await conn.query("DELETE FROM stations");
      }
      if (this.data.channelHealthProbeToken && !data.channelHealthProbeToken) {
        await conn.query("DELETE FROM meta WHERE k = ?", [CHANNEL_HEALTH_PROBE_SECRET]);
      }
      const metas = [
        ["settings", JSON.stringify(data.settings)],
        ["auth", JSON.stringify(data.auth)],
        ["notifications", JSON.stringify(sealed.notifications)],
        ...META_SECRETS.filter(({ key }) => hasSecretValue(sealed.meta[key])).map(({ key }) => [key, JSON.stringify(sealed.meta[key])]),
      ];
      await conn.query(
        "INSERT INTO meta (k, v) VALUES ? ON DUPLICATE KEY UPDATE v = VALUES(v)",
        [metas]
      );
      if (within) await within(conn);
      guard?.();
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  // ---- 设置 ------------------------------------------------------------------
  get settings() {
    return this.data.settings;
  }

  get channelHealthProbeToken() {
    return this.data.channelHealthProbeToken ?? null;
  }

  async updateSettings({ channelHealthProbeToken, ...patch }) {
    if (channelHealthProbeToken && !this._secretKey) {
      throw secretError("SECRET_KEY_MISSING", "保存渠道测活令牌需要配置加密密钥");
    }
    return this._saveChange(() => {
      const nextToken = channelHealthProbeToken === undefined ? this.channelHealthProbeToken : channelHealthProbeToken;
      // dailyReport 做字段级合并与校验，保留 lastSent
      if (patch.dailyReport && typeof patch.dailyReport === "object") {
        const cur = this.data.settings.dailyReport || DEFAULT_SETTINGS.dailyReport;
        const p = patch.dailyReport;
        patch = {
          ...patch,
          dailyReport: {
            ...cur,
            enabled: "enabled" in p ? !!p.enabled : cur.enabled,
            time: /^\d{2}:\d{2}$/.test(p.time || "") ? p.time : cur.time,
            channelIds: Array.isArray(p.channelIds) ? p.channelIds.map(String) : cur.channelIds,
            lastSent: cur.lastSent ?? null,
          },
        };
      }
      if ("userOpsEnabled" in patch) patch = { ...patch, userOpsEnabled: patch.userOpsEnabled !== false }; // 只有明确关（false）才关，别的值当开
      if ("ownErrorLog" in patch) patch = { ...patch, ownErrorLog: patch.ownErrorLog !== false }; // 同上
      if ("expectedCost" in patch) patch = { ...patch, expectedCost: patch.expectedCost === true }; // 只认真正的 true / false，别的值一律当关（审核 #123 第三轮 低-1）
      if ("groupPricingUserAssignEnabled" in patch) patch = { ...patch, groupPricingUserAssignEnabled: patch.groupPricingUserAssignEnabled === true }; // 默认关，只认明确 true 才开
      if ("historyRetentionDays" in patch) {
        patch = {
          ...patch,
          historyRetentionDays: normalizeHistoryRetentionDays(patch.historyRetentionDays),
        };
      }
      const settings = { ...this.data.settings, ...patch };
      return {
        data: { ...this.data, settings, channelHealthProbeToken: nextToken },
        publish: () => { Object.assign(this.data, { settings, channelHealthProbeToken: nextToken }); },
        value: settings,
      };
    });
  }

  async saveReportDelivery(delivery, lastSent = null) {
    return this._saveChange(() => {
      const dailyReport = {
        ...this.settings.dailyReport, delivery,
        ...(lastSent == null ? {} : { lastSent }),
      };
      const settings = { ...this.settings, dailyReport };
      return {
        data: { ...this.data, settings },
        publish: () => { this.data.settings = settings; },
        value: dailyReport,
      };
    });
  }

  // ---- 面板账号 --------------------------------------------------------------
  get auth() {
    return this.data.auth;
  }

  async setPassword(username, password) {
    const { salt, hash } = await hashPassword(password);
    return this._saveChange(() => {
      const auth = { username: username || this.data.auth.username, salt, hash, isDefault: false };
      return { data: { ...this.data, auth }, publish: () => { this.data.auth = auth; } };
    });
  }

  // ---- 通知 ------------------------------------------------------------------
  get channels() {
    return this.data.notifications.channels;
  }

  get rules() {
    return this.data.notifications.rules;
  }

  _changeNotifications(apply) {
    return this._saveChange(() => {
      const notifications = structuredClone(this.data.notifications);
      const settings = structuredClone(this.settings);
      const value = apply(notifications, settings);
      if (value == null) return null;
      return {
        data: { ...this.data, notifications, settings },
        publish: () => { Object.assign(this.data, { notifications, settings }); },
        value,
      };
    });
  }

  async addChannel(input) {
    const ch = {
      id: uid("ch"),
      type: String(input.type || ""),
      name: String(input.name || "").trim() || UNNAMED_CHANNEL,
      enabled: input.enabled !== false,
      // 只留这种类型的字段（lib/notify.js CHANNEL_TYPES）
      config: resolveChannelConfig(String(input.type || ""), typeof input.config === "object" && input.config ? input.config : {}, {}),
      createdAt: new Date().toISOString(),
    };
    return this._changeNotifications((notifications) => {
      notifications.channels.push(ch);
      return ch;
    });
  }

  async updateChannel(id, patch) {
    return this._changeNotifications((notifications) => {
      const ch = notifications.channels.find((c) => c.id === id);
      if (!ch) return null;
      if ("name" in patch) ch.name = String(patch.name ?? "").trim() || UNNAMED_CHANNEL;
      if ("enabled" in patch) ch.enabled = !!patch.enabled;
      if ("config" in patch && typeof patch.config === "object" && patch.config) {
        // 只有密钥留空表示保留原值（前端编辑时不回显密钥），其他字段留空就是清空；
        // 换了站点又没重新填密钥，抛 ENDPOINT_CHANGED_SECRET_REQUIRED（lib/notify.js resolveChannelConfig）
        ch.config = resolveChannelConfig(ch.type, patch.config, ch.config);
      }
      return ch;
    });
  }

  async removeChannel(id) {
    return this._changeNotifications((notifications, settings) => {
      const n = notifications.channels.length;
      notifications.channels = notifications.channels.filter((c) => c.id !== id);
      // 同步清理各处的渠道绑定，避免留下永远匹配不到的死 id
      // （绑定清空后自动回落到「所有启用渠道」的默认语义）
      const cf = notifications.rules.channelsFor;
      if (cf) {
        for (const k of CHANNEL_EVENT_KEYS) {
          if (Array.isArray(cf[k])) cf[k] = cf[k].filter((x) => x !== id);
        }
      }
      const dr = settings.dailyReport;
      if (Array.isArray(dr?.channelIds)) dr.channelIds = dr.channelIds.filter((x) => x !== id);
      return notifications.channels.length < n;
    });
  }

  async updateRules(patch) {
    return this._changeNotifications((notifications) => {
      const r = notifications.rules;
      for (const k of ALERT_RULE_KEYS) {
        if (k in patch) r[k] = !!patch[k];
      }
      // 用户余额提醒（server/user-ops.js，告警中心「用户」一组）：两个开关，只有明确给 true 才开
      if ("onUserExhaust" in patch) r.onUserExhaust = patch.onUserExhaust === true;
      if ("onUserEta" in patch) r.onUserEta = patch.onUserEta === true;
      for (const { key } of CHANNEL_HEALTH_ALERT_RULES) if (key in patch) r[key] = patch[key] === true;
      if ("etaDays" in patch) {
        const v = Number(patch.etaDays);
        // 非法输入保留原值；下限 1 小时（阈值支持按小时配置）
        if (Number.isFinite(v) && v > 0) r.etaDays = Math.max(1 / 24, Math.round(v * 10000) / 10000);
      }
      if ("etaUnit" in patch) r.etaUnit = patch.etaUnit === "hours" ? "hours" : "days";
      // 重点用户快用完的提醒天数：规则同上游的（非法保留原值，下限 1 小时），各存各的
      if ("userEtaDays" in patch) {
        const v = Number(patch.userEtaDays);
        if (Number.isFinite(v) && v > 0) r.userEtaDays = Math.max(1 / 24, Math.round(v * 10000) / 10000);
      }
      if ("userEtaUnit" in patch) r.userEtaUnit = patch.userEtaUnit === "hours" ? "hours" : "days";
      if ("renotifyHours" in patch) r.renotifyHours = Math.max(0, Number(patch.renotifyHours) || 0);
      if ("errorThreshold" in patch) r.errorThreshold = Math.max(1, Math.floor(Number(patch.errorThreshold) || 1));
      if ("errorRetrySec" in patch) r.errorRetrySec = Math.max(0, Math.floor(Number(patch.errorRetrySec) || 0));
      if ("channelsFor" in patch && typeof patch.channelsFor === "object" && patch.channelsFor) {
        // 字段级合并：只更新载荷里出现的事件键；仅接受当前存在的渠道 id
        const valid = new Set(notifications.channels.map((c) => c.id));
        const cleaned = {};
        for (const k of CHANNEL_EVENT_KEYS) {
          if (!(k in patch.channelsFor)) continue;
          const v = patch.channelsFor[k];
          cleaned[k] = Array.isArray(v) ? v.filter((x) => valid.has(String(x))) : [];
        }
        r.channelsFor = sanitizeChannelsFor(cleaned, r.channelsFor);
      }
      return r;
    });
  }

  // ---- 中转站 ----------------------------------------------------------------
  // 被合并掉的上游（mergedInto）从所有列表里消失：不轮询、不进成本、不进上游列表；只有 get(id) 和 includeMerged 还看得到
  list({ includeArchived = false, includeUnmonitored = false, includeMerged = false } = {}) {
    return this.data.stations.filter((s) =>
      (includeArchived || !s.archivedAt) && (includeUnmonitored || s.monitorEnabled !== false) && (includeMerged || !s.mergedInto)
    );
  }

  // 被合并掉的上游当「找不到」：合并以后没刷新的页面再拿它的 id 来建绑定、改设置，一律落空（合并记录、退回要看它用 getWithMerged）
  get(id) {
    const station = this.getWithMerged(id);
    return station && !station.mergedInto ? station : undefined;
  }

  getWithMerged(id) {
    return this.data.stations.find((s) => s.id === id);
  }

  assertOwnStationAvailable(station, { creating = false, confirmNewOwnStation = false } = {}) {
    if (!isActiveOwnStation(station)) return;
    if (station.type !== "newapi") {
      throw Object.assign(new Error("请使用 New API 类型设置自营站点"), { code: "OWN_STATION_TYPE_INVALID" });
    }
    if (this.data.stations.some((other) => other.id !== station.id && isActiveOwnStation(other))) {
      throw Object.assign(new Error("已有在用的自营站点"), { code: "OWN_STATION_ALREADY_EXISTS" });
    }
    if (!creating) return;
    const archived = this.data.stations.filter((other) => other.isOwn === true && other.archivedAt);
    const address = onboardingBaseUrl(station.baseUrl);
    const sameAddress = address ? archived.filter((other) => onboardingBaseUrl(other.baseUrl) === address) : [];
    if (sameAddress.length || archived.length && !confirmNewOwnStation) {
      const archivedStations = (sameAddress.length ? sameAddress : archived).map(({ id, name, baseUrl, archivedAt }) => ({
        id, name, baseUrl: onboardingBaseUrl(baseUrl), archivedAt,
      }));
      throw Object.assign(new Error("已有归档的自营站点"), {
        code: sameAddress.length ? "OWN_STATION_ARCHIVED_EXISTS" : "OWN_STATION_ARCHIVE_CONFLICT", archivedStations,
      });
    }
  }

  async add(input, { verifiedIdentity = null, onboardingOrigin, guard, within, onPublished } = {}) {
    const session = importedSub2Session(input) ?? null;
    const included = input.monitorEnabled !== false && input.includeInProfit !== false;
    const station = {
      id: uid("st"),
      name: input.isOwn ? String(input.name || "").trim() || "自营站点" : String(input.name || "未命名上游").trim(),
      type: input.type,
      baseUrl: String(input.baseUrl || "").trim(),
      monitorEnabled: input.monitorEnabled !== false,
      authVersion: 1,
      verifiedIdentity: verifiedAccount(verifiedIdentity),
      accessToken: session?.accessToken || (input.accessToken ? String(input.accessToken).trim() : ""),
      userId: input.userId ? String(input.userId).trim() : "",
      apiKey: input.apiKey ? String(input.apiKey).trim() : "",
      email: input.email ? String(input.email).trim() : "",
      password: input.password ? String(input.password) : "",
      lowBalanceUsd: numOrNull(input.lowBalanceUsd),
      // 充值折算汇率：站点 $1 折合人民币（¥）；null 按 1:1 展示
      cnyPerUsd: numOrNull(input.cnyPerUsd),
      // 自有站渠道可能使用容器域名、内网 IP 等地址；别名参与利润成本归属匹配。
      costAliases: sanitizeCostAliases(input.costAliases),
      // 即使不出现在 New API 渠道列表，也按本站用量/余额下降计入利润成本。
      includeInProfit: included,
      profitInclusionChanges: [{ effectiveAtMs: Date.now(), included }],
      // 我自己的中转站：启用「我的站点」下游用量分析（需管理员令牌）
      isOwn: input.monitorEnabled !== false && !!input.isOwn,
      // 不再续费：余额低于阈值时仅提醒一次，不再发送耗尽/ETA/持续余额提醒
      noRenewal: input.type !== "fixed" && !!input.noRenewal,
      // 固定成本付费记录（可多笔叠加）：每笔按 金额÷天数 在生效区间内摊销
      fixedPurchases: sanitizePurchases(input.fixedPurchases) || [],
      // 转售给下游的管理员/root API Key（其消费计入收入而非成本）
      resoldAdminKeys: sanitizeResoldKeys(input.resoldAdminKeys) || [],
      // 渠道 Key 读取服务（K2a）：装在这个自营站点旁边的只读小服务，url 要 https://，secret 整串加密存、派生出请求令牌和指纹密钥
      keyAgentUrl: assertKeyAgentUrl(input.keyAgentUrl),
      keyAgentSecret: (() => { const v = String(input.keyAgentSecret || "").trim(); if (v) assertKeyAgentSecretStrength(v); return v; })(),
      // 这个上游账号是不是只给自营站点的渠道用（k-plan 第七节）：「only_mine」只给我的渠道用 / 「elsewhere」别处也在用 / 「unsure」不确定；
      // null 是还没回答（升级前已有的上游都是，K-3：照现在每把 Key 的回答算，不进需处理）。只有「only_mine」才让新渠道自动开始
      accountUse: normalizeAccountUse(input.accountUse),
      // 自营站点关着收费记录的时间段 [{ fromMs, toMs | null }]，只在开、关变化时写，留最近 31 天（lib/consume-log.js，own-revenue-plan 第二节）
      consumeLogOffPeriods: normalizeOffPeriods(input.consumeLogOffPeriods),
      demo: !!input.demo,
      createdAt: new Date().toISOString(),
      archivedAt: null,
      s2Tokens: session, // Sub2API 自动登录或人工授权的续期缓存
      alertState: null, // 告警去重状态（含不再续费站点的一次性低余额提醒时间）
      balance: null, // 最近一次查询结果
      // 渠道 Key 读取服务上一次读成功的时刻（毫秒，K2b）：重启后找不到更精确的「上一次确认是哪把 Key」时，
      // 兜底当成换 Key 窗口的起点——只要不晚于真正换的那一刻就不会漏钱（见 key-agent-identify.js）
      keyAgentLastSuccessAtMs: null,
    };
    if (input.procurement && !station.isOwn && station.type !== "fixed") {
      const day = dayKeyInTz(Date.now(), businessTimeZone());
      station.procurement = readProcurement(input.procurement, day, this.exchangeRates);
      applyPurchaseQuote(station, day, this.exchangeRates);
    }
    clearHiddenCredentials(station);
    if (onboardingOrigin !== undefined) station.onboardingOrigin = originMarker(onboardingOrigin);
    return this._saveChange(() => {
      guard?.(null);
      this.assertOwnStationAvailable(station, { creating: true, confirmNewOwnStation: input.confirmNewOwnStation === true });
      const stations = [...this.data.stations, station];
      return { data: { ...this.data, stations }, guard: guard && (() => guard(null)),
        within: within && ((conn) => within(conn, station)),
        publish: () => { this.data.stations = stations; onPublished?.(station); }, value: station };
    });
  }

  async update(id, patch, options = {}) {
    return this.withStationLocks([id], () => this.updateLocked(id, patch, options));
  }

  async updateLocked(id, patch, { verifiedIdentity, expectedAuthVersion, expectedResourceVersion,
    onboardingOrigin, authorizationUpdateRef, guard, within, onPublished } = {}) {
    const identity = verifiedIdentity === undefined ? undefined : verifiedAccount(verifiedIdentity);
    return this._changeStationLocked(id, (s) => {
      guard?.(this.get(id));
      if (expectedAuthVersion != null && Number(expectedAuthVersion) !== (s.authVersion || 1)) {
        throw Object.assign(new Error("授权配置已变化，请重新验证"), { code: "AUTHORIZATION_CHANGED" });
      }
      if (expectedResourceVersion != null && expectedResourceVersion !== stationBusinessVersion(s)) {
        throw Object.assign(new Error("资源配置已变化，请重新预览"), { code: "RESOURCE_CHANGED" });
      }
      assertOwnStationEdit(s, patch);
      const before = {
        type: s.type, baseUrl: s.baseUrl, email: s.email,
        accessToken: s.accessToken, password: s.password, userId: s.userId, apiKey: s.apiKey,
      };
      const type = patch.type || s.type, baseUrl = patch.baseUrl ?? s.baseUrl;
      const keepAccessToken = type === "sub2api" && type === s.type && sameEndpoint(baseUrl, s.baseUrl);
      const accessToken = String(patch.accessToken ?? "").trim() || (keepAccessToken ? s.accessToken : "");
      const session = s.isOwn ? undefined : importedSub2Session({ ...patch, type, baseUrl, accessToken });
      const fields = s.isOwn ? ["name", "accessToken", "userId"] : ["name", "type", "baseUrl", "accessToken", "userId", "apiKey", "email"];
      for (const f of fields) if (f in patch) s[f] = String(patch[f] ?? "").trim();
      if (s.isOwn && identity && "baseUrl" in patch && s.baseUrl.replace(/\/+$/, "") !== patch.baseUrl) s.baseUrl = patch.baseUrl;
      if (!s.isOwn && "password" in patch) s.password = String(patch.password ?? "");
      if (session || keepAccessToken) s.accessToken = session?.accessToken ?? accessToken;
      if (s.type !== before.type) clearHiddenCredentials(s);
      // 换了站点（协议、主机、端口；原来没填地址也算）：已保存的令牌、密码、Key 不沿用，这次没重新填就不让保存，免得下次刷新发到新地址
      if (!sameEndpoint(before.baseUrl, s.baseUrl) && staleSecrets(UPSTREAM_SECRET_FIELDS, s,
        session ? { ...patch, accessToken: session.accessToken } : patch).length) throw endpointChangedError();
      if ("lowBalanceUsd" in patch) s.lowBalanceUsd = numOrNull(patch.lowBalanceUsd);
      if ("cnyPerUsd" in patch) s.cnyPerUsd = numOrNull(patch.cnyPerUsd);
      if ("costAliases" in patch) s.costAliases = sanitizeCostAliases(patch.costAliases);
      if ("includeInProfit" in patch && (patch.includeInProfit !== false) !== (s.includeInProfit !== false)) {
        const changes = s.profitInclusionChanges || [];
        const included = patch.includeInProfit !== false;
        s.profitInclusionChanges = [...changes, { effectiveAtMs: Date.now(), included,
          ...(changes.length ? {} : { previousIncluded: s.includeInProfit !== false }) }];
        s.includeInProfit = included;
      }
      const promotingOwn = !s.isOwn && !!patch.isOwn;
      if ("isOwn" in patch) s.isOwn = !!patch.isOwn;
      if (s.isOwn || s.type === "fixed") {
        if (s.quote) {
          s.quote = null;
          s.cnyPerUsd = numOrNull(patch.cnyPerUsd);
        }
      } else if (s.procurement || patch.procurement) {
        const day = dayKeyInTz(Date.now(), businessTimeZone());
        if (patch.procurement) s.procurement = readProcurement({ recharges: s.procurement?.recharges, ...patch.procurement }, day, this.exchangeRates);
        applyPurchaseQuote(s, day, this.exchangeRates);
      }
      if ("monitorEnabled" in patch) s.monitorEnabled = patch.monitorEnabled !== false;
      if (patch.archived === false) s.archivedAt = null;
      if (s.monitorEnabled === false) s.isOwn = false;
      this.assertOwnStationAvailable(s, { creating: promotingOwn, confirmNewOwnStation: patch.confirmNewOwnStation === true });
      if ("noRenewal" in patch || s.type === "fixed") {
        const noRenewal = s.type !== "fixed" && !!patch.noRenewal;
        if (noRenewal !== !!s.noRenewal && s.alertState) {
          // 每次重新标记都开启一轮新的单次提醒；其他告警去重状态保持不变。
          s.alertState = resetNoRenewalAlertState(s.alertState);
        }
        s.noRenewal = noRenewal;
      }
      if ("fixedPurchases" in patch) s.fixedPurchases = sanitizePurchases(patch.fixedPurchases) || [];
      if ("resoldAdminKeys" in patch) {
        const keys = sanitizeResoldKeys(patch.resoldAdminKeys) || [];
        if (JSON.stringify(resoldAdminKeyBasis(keys)) !== JSON.stringify(resoldAdminKeyBasis(s.resoldAdminKeys ?? []))) {
          s.resoldAdminKeysChangedAtMs = Date.now();
        }
        s.resoldAdminKeys = keys;
      }
      if ("keyAgentUrl" in patch) {
        const url = assertKeyAgentUrl(patch.keyAgentUrl);
        if (url && s.keyAgentSecret && !sameEndpoint(s.keyAgentUrl, url) && !String(patch.keyAgentSecret ?? "").trim()) throw endpointChangedError();
        s.keyAgentUrl = url;
      }
      if ("accountUse" in patch) s.accountUse = normalizeAccountUse(patch.accountUse);
      // 留空代表沿用已保存的令牌（和上游访问令牌、Key 一个规矩）；换了填的要先过强度检查，太弱不让存
      if ("keyAgentSecret" in patch) {
        const v = String(patch.keyAgentSecret ?? "").trim();
        if (v) { assertKeyAgentSecretStrength(v); s.keyAgentSecret = v; }
      }
      if ("consumeLogOffPeriods" in patch) s.consumeLogOffPeriods = normalizeOffPeriods(patch.consumeLogOffPeriods);
      // 凭证或站点实际变化才作废令牌缓存（前端编辑总会带上 type/email 原值，
      // 无脑作废会导致每次改名都触发一次完整重登录）
      const credsChanged =
        before.type !== s.type || before.baseUrl !== s.baseUrl || before.email !== s.email ||
        ("accessToken" in patch && s.accessToken !== before.accessToken) ||
        ("password" in patch && s.password !== before.password) ||
        before.userId !== s.userId || before.apiKey !== s.apiKey || session !== undefined;
      if (credsChanged) {
        s.s2Tokens = session || null;
        s.authVersion = (s.authVersion || 1) + 1;
        s.verifiedIdentity = null;
      }
      if (identity !== undefined) s.verifiedIdentity = identity;
      if (onboardingOrigin !== undefined) s.onboardingOrigin = originMarker(onboardingOrigin);
      else if (credsChanged && s.onboardingOrigin) s.onboardingOrigin = null;
      if (authorizationUpdateRef !== undefined) {
        s.authorizationUpdateRef = authorizationMarker(authorizationUpdateRef, s.authVersion || 1, s.type);
      } else if (credsChanged) {
        s.authorizationUpdateRef = null;
      }
      // 即使原缓存为空，也须覆盖提交期间后台取得的旧凭证令牌。
      if (credsChanged) return { s2Tokens: session || null };
    }, { guard: guard && (() => guard(this.get(id))), within, onPublished });
  }

  _changeStation(id, apply, options) {
    return this.withStationLocks([id], () => this._changeStationLocked(id, apply, options));
  }

  _changeStationLocked(id, apply, { guard, within, onPublished } = {}) {
    return this._saveChange(() => {
      const current = this.get(id);
      if (!current) return null;
      const next = { ...current };
      const forcedFields = apply(next);
      const fields = Object.fromEntries(Object.entries(next).filter(([key, value]) => !Object.is(current[key], value)));
      Object.assign(fields, forcedFields);
      if (!Object.keys(fields).length) return { value: current };
      const stations = this.data.stations.map((s) => s.id === id ? next : s);
      return {
        data: { ...this.data, stations },
        guard,
        within: within && ((conn) => within(conn, next)),
        // 保留刷新持有的对象及提交期间更新的余额、令牌等未编辑字段。
        publish: () => {
          if ("noRenewal" in fields) {
            // 只重置单次提醒，保留提交期间后台更新的其他告警字段。
            fields.alertState = resetNoRenewalAlertState(current.alertState);
          }
          Object.assign(current, fields);
          onPublished?.(current);
        },
        value: current,
      };
    });
  }

  async remove(id, { within } = {}) {
    return this.withStationLocks([id], () => this._saveChange(() => {
      const n = this.data.stations.length;
      const stations = this.data.stations.filter((s) => s.id !== id);
      if (stations.length === n) return { value: false };
      return {
        data: { ...this.data, stations },
        within,
        publish: () => { this.data.stations = stations; },
        value: true,
      };
    }));
  }

  // 合并重复的上游：留下的只改成本匹配别名，被合掉的记上 mergedInto；within(conn) 在同一个事务里改绑定、关联、写日志。
  // 三样一起提交或一起回滚，内存里的上游文档在提交以后才换（publish）
  // patchesFor(retained, merged)：拿到锁以后按内存里这一刻的上游文档重新算改动，算不出（挡着的事又出现了、成员变了）就抛 UPSTREAM_MERGE_STALE，
  // 算计划和拿锁之间有人给被合掉的上游加了固定成本、暂停了监控，不会被绕过去
  async mergeUpstreams({ retainedId, mergedIds, patchesFor, within }) {
    const stale = () => Object.assign(new Error("上游在这期间变了，请重新看一遍清单"), { code: "UPSTREAM_MERGE_STALE" });
    return this.withStationLocks([retainedId, ...mergedIds], () => this._saveChange(() => {
      const retained = this.getWithMerged(retainedId), merged = mergedIds.map((id) => this.getWithMerged(id));
      if (!retained || merged.some((s) => !s) || retained.mergedInto || merged.some((s) => s.mergedInto)
        || retained.archivedAt || merged.some((s) => s.archivedAt)) throw stale();
      const patches = patchesFor(retained, merged);
      const next = new Map([[retainedId, { ...retained, ...patches.retained }], ...mergedIds.map((id, i) => [id, { ...merged[i], ...patches.merged[id] }])]);
      return {
        data: { ...this.data, stations: this.data.stations.map((s) => next.get(s.id) || s) },
        within,
        publish: () => {
          Object.assign(retained, patches.retained);
          mergedIds.forEach((id, i) => Object.assign(merged[i], patches.merged[id]));
        },
        value: { retained, merged },
      };
    }));
  }

  // 退回一次合并（服务在跑时用）：被合掉的去掉 mergedInto、重新出现，留下的别名改回；within(conn) 同一个事务里把绑定、关联指回去、标日志已退回
  async unmergeUpstreams({ retainedId, mergedIds, costAliasesOf, within }) {
    const stale = () => Object.assign(new Error("上游在这期间变了，请刷新后再看"), { code: "UPSTREAM_MERGE_STALE" });
    return this.withStationLocks([retainedId, ...mergedIds], () => this._saveChange(() => {
      const retained = this.getWithMerged(retainedId), merged = mergedIds.map((id) => this.getWithMerged(id));
      if (retained?.mergedInto != null) throw mergeError("UPSTREAM_MERGE_BLOCKED", MERGE_UNDO_DEPENDENCY);
      if (!retained || merged.some((s) => !s || s.mergedInto !== retainedId)) throw stale();
      const without = (s) => { const { mergedInto, mergedAt, ...rest } = s; return rest; };
      const costAliases = costAliasesOf(retained.costAliases || []);
      const next = new Map([[retainedId, { ...retained, costAliases }], ...merged.map((s) => [s.id, without(s)])]);
      return {
        data: { ...this.data, stations: this.data.stations.map((s) => next.get(s.id) || s) },
        within,
        publish: () => {
          retained.costAliases = costAliases;
          for (const s of merged) { delete s.mergedInto; delete s.mergedAt; }
        },
        value: { retained, merged },
      };
    }));
  }

  async archive(id) {
    return this._changeStation(id, (s) => { s.archivedAt ||= new Date().toISOString(); });
  }

  async restore(id, options) {
    return this._changeStation(id, (s) => {
      if (s.archivedAt) s.archivedAt = null;
      this.assertOwnStationAvailable(s);
    }, options);
  }

  async withStationLocks(ids, action) {
    const releases = [];
    for (const id of [...new Set(ids.filter(Boolean))].sort()) {
      const previous = this._stationLocks.get(id) || Promise.resolve();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const tail = previous.then(() => gate);
      this._stationLocks.set(id, tail);
      await previous;
      releases.push(() => {
        release();
        if (this._stationLocks.get(id) === tail) this._stationLocks.delete(id);
      });
    }
    try {
      return await action();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  async setBalance(id, balance) {
    await this._changeStation(id, (s) => { s.balance = balance; });
  }

  // K2b：读取服务这一轮真的读成功了（不是命中缓存、不是 304 沿用、不带 X-Agent-Stale）就记一次；
  // 只往前挪，不回退——上一次记的时刻比这次晚就不覆盖（理论上不会发生，稳妥起见还是判一下）
  async setKeyAgentLastSuccessAt(id, atMs) {
    await this._changeStation(id, (s) => {
      if (!isActiveOwnStation(s) || s.type !== "newapi") return;
      if (s.keyAgentLastSuccessAtMs == null || atMs > s.keyAgentLastSuccessAtMs) s.keyAgentLastSuccessAtMs = atMs;
    });
  }
}
