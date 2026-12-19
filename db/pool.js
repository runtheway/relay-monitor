// MySQL 连接池（mysql2/promise）。连接参数来自环境变量，见 .env.example
import mysql from "mysql2/promise";
import { RECONCILIATION_LEDGER_COLUMNS, ledgerInsertValues, migratedLedgerEntries } from "../lib/reconciliation-ledger.js";
import { SEGMENT_KEYS_TABLE_SQL, refreshSegmentKeysSql } from "./segment-keys.js";
import { BILLING_CAPABILITY_IDENTITY_SCHEME, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME, wrapLegacyBillingIdentity } from "../lib/billing-capability-storage.js";
import { UPSTREAM_KEY_LOG_TABLE_SQL } from "./upstream-key-log-store.js";

let _pool = null;

async function hasColumn(db, table, column) {
  const [rows] = await db.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [table, column]
  );
  return rows.length > 0;
}

async function hasIndex(db, table, index) {
  const [rows] = await db.query(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [table, index]
  );
  return rows.length > 0;
}

async function addColumnIfMissing(db, table, column, definition) {
  if (await hasColumn(db, table, column)) return;
  try {
    await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    if (err?.code !== "ER_DUP_FIELDNAME" || !(await hasColumn(db, table, column))) throw err;
  }
}

async function addIndexIfMissing(db, table, index, definition, { unique = false } = {}) {
  if (await hasIndex(db, table, index)) return;
  try {
    await db.query(`ALTER TABLE ${table} ADD ${unique ? "UNIQUE " : ""}INDEX ${index} ${definition}`);
  } catch (err) {
    if (err?.code !== "ER_DUP_KEYNAME" || !(await hasIndex(db, table, index))) throw err;
  }
}

export function getPool() {
  if (_pool) return _pool;
  _pool = mysql.createPool({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "relay",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "relay_monitor",
    waitForConnections: true,
    connectionLimit: 10,
    charset: "utf8mb4_unicode_ci",
    // JSON 列自动解析；BIGINT 时间戳按 Number 返回（2^53 内安全）
    supportBigNumbers: true,
  });
  return _pool;
}

// 建表（幂等）。JSON 文档列保持与 v1 数据形状 1:1，回归风险最低；
// history_points 落成关系行，供经营分析 SQL 聚合。
export async function ensureSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS stations (
    id VARCHAR(32) PRIMARY KEY,
    pos INT NOT NULL DEFAULT 0,
    doc JSON NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS meta (
    k VARCHAR(64) PRIMARY KEY,
    v JSON NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS usd_cny_rates (
    rate_day DATE PRIMARY KEY,
    cny_per_usd DECIMAL(10,6) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS channel_monitor_links (
    own_station_id VARCHAR(32) NOT NULL,
    channel_id BIGINT NOT NULL,
    station_id VARCHAR(32) NOT NULL,
    channel_revision VARCHAR(128) NOT NULL,
    confirmed_at_ms BIGINT NOT NULL,
    PRIMARY KEY (own_station_id, channel_id, station_id),
    INDEX idx_channel_monitor_station (station_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 合并重复上游（K1a）：一次合并改了什么、旧值是什么，一行一件事；回滚（db/k-unmerge.js）照这张表改回
  await pool.query(`CREATE TABLE IF NOT EXISTS upstream_merge_log (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    merge_id VARCHAR(32) NOT NULL,
    merged_at_ms BIGINT NOT NULL,
    retained_id VARCHAR(32) NOT NULL,
    merged_id VARCHAR(32) NULL,
    kind VARCHAR(24) NOT NULL,
    detail JSON NOT NULL,
    undone_at_ms BIGINT NULL,
    INDEX idx_upstream_merge_log_merge (merge_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS history_points (
    station_id VARCHAR(32) NOT NULL,
    t BIGINT NOT NULL,
    remaining DOUBLE NOT NULL,
    used DOUBLE NOT NULL DEFAULT 0,
    PRIMARY KEY (station_id, t),
    INDEX idx_t (t)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 原始快照是长期事实来源；日汇总只用于成本分析查询加速。
  // 保留 DATE 类型，查询时统一 DATE_FORMAT 为 YYYY-MM-DD，避免时区隐式转换。
  await pool.query(`CREATE TABLE IF NOT EXISTS station_daily_usage (
    station_id VARCHAR(32) NOT NULL,
    date DATE NOT NULL,
    used_usd DOUBLE NOT NULL DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (station_id, date),
    INDEX idx_date (date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 上游自己那边读到的每天花费（日均花费、可用天数的主要依据，lib/upstream-spend.js）。
  // upstream_daily_spend：一个上游一个业务时区的整天一行，留 40 天；spend_day 是 YYYY-MM-DD（业务时区），spent_usd 和余额同一个单位（美元）。
  // upstream_spend_state：每个上游一行，读到哪天了（read_through）、对方给不给读（status：ok / denied）、上次试的时刻
  await pool.query(`CREATE TABLE IF NOT EXISTS upstream_daily_spend (
    station_id VARCHAR(32) NOT NULL,
    spend_day VARCHAR(10) NOT NULL,
    spent_usd DOUBLE NOT NULL DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (station_id, spend_day),
    INDEX idx_upstream_spend_day (spend_day)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS upstream_spend_state (
    station_id VARCHAR(32) PRIMARY KEY,
    status VARCHAR(12) NOT NULL,
    source VARCHAR(16) NULL,
    read_through VARCHAR(10) NULL,
    denied_code VARCHAR(48) NULL,
    checked_at BIGINT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 上游渠道对账：规则、规则下的本站渠道、聚合快照与独立告警状态。
  // 凭据继续只保存在既有 stations.doc；此处不复制 PAT 或 API Key。
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_rules (
    id VARCHAR(32) PRIMARY KEY,
    upstream_station_id VARCHAR(32) NOT NULL,
    own_station_id VARCHAR(32) NOT NULL,
    token_id BIGINT NOT NULL,
    token_name VARCHAR(160) NOT NULL,
    fixed_group VARCHAR(160) NOT NULL,
    timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
    enabled TINYINT NOT NULL DEFAULT 1,
    active_token_key VARCHAR(255) NULL,
    archived_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_reconciliation_upstream (upstream_station_id, token_id),
    INDEX idx_reconciliation_enabled (enabled, archived_at),
    UNIQUE KEY uq_reconciliation_active_token (active_token_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_rule_channels (
    rule_id VARCHAR(32) NOT NULL,
    channel_id BIGINT NOT NULL,
    channel_name VARCHAR(160) NOT NULL,
    active_channel_key VARCHAR(96) NULL,
    channel_status VARCHAR(24) NULL,
    status_observed_at_ms BIGINT NULL,
    status_changed_at_ms BIGINT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (rule_id, channel_id),
    INDEX idx_reconciliation_channel (channel_id),
    UNIQUE KEY uq_reconciliation_active_channel (active_channel_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_rule_segments (
    id VARCHAR(32) PRIMARY KEY,
    rule_id VARCHAR(32) NOT NULL,
    group_name VARCHAR(160) NOT NULL,
    group_ratio DOUBLE NULL,
    ratio_observed_at_ms BIGINT NULL,
    ratio_source VARCHAR(24) NULL,
    effective_from_ms BIGINT NOT NULL,
    effective_to_ms BIGINT NULL,
    detected_at_ms BIGINT NOT NULL,
    timing_source VARCHAR(24) NOT NULL DEFAULT 'detected',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_reconciliation_segment_rule (rule_id, effective_from_ms),
    INDEX idx_reconciliation_segment_open (rule_id, effective_to_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_snapshots (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    rule_id VARCHAR(32) NOT NULL,
    snapshot_key VARCHAR(128) NOT NULL,
    window_kind VARCHAR(24) NOT NULL,
    window_start_ms BIGINT NOT NULL,
    window_end_ms BIGINT NOT NULL,
    local_date DATE NULL,
    upstream_quota DOUBLE NULL,
    upstream_quota_per_unit DOUBLE NULL,
    upstream_usd DOUBLE NULL,
    downstream_quota DOUBLE NULL,
    downstream_quota_per_unit DOUBLE NULL,
    downstream_usd DOUBLE NULL,
    difference_usd DOUBLE NULL,
    margin_rate DOUBLE NULL,
    coverage DOUBLE NULL,
    health_code VARCHAR(64) NOT NULL,
    health_detail VARCHAR(300) NULL,
    source JSON NULL,
    segment_id VARCHAR(32) NULL,
    generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_reconciliation_snapshot (rule_id, snapshot_key),
    INDEX idx_reconciliation_snapshot_window (window_start_ms, window_end_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // MySQL 8 has no ALTER TABLE ... ADD ... IF NOT EXISTS. Probe schema facts
  // first, then use ordinary ALTER syntax so repeated startup is safe.
  await addColumnIfMissing(pool, "reconciliation_rule_channels", "channel_status", "VARCHAR(24) NULL");
  await addColumnIfMissing(pool, "reconciliation_rule_channels", "status_observed_at_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_rule_channels", "status_changed_at_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_snapshots", "segment_id", "VARCHAR(32) NULL");
  await addColumnIfMissing(pool, "reconciliation_rule_segments", "ratio_observed_at_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_rule_segments", "ratio_source", "VARCHAR(24) NULL");
  // Existing rules retain their original billing policy until a real scope edit.
  await addColumnIfMissing(pool, "reconciliation_rules", "billing_policy", "VARCHAR(32) NOT NULL DEFAULT 'legacy-v3'");
  await addColumnIfMissing(pool, "reconciliation_rules", "scope_version", "BIGINT NOT NULL DEFAULT 1");
  await addColumnIfMissing(pool, "reconciliation_rules", "billing_effective_from_ms", "BIGINT NULL");
  // 用户在每日利润页选择历史范围后，允许补算到这一天；不改绑定创建/修改时刻。
  await addColumnIfMissing(pool, "reconciliation_rules", "history_from_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "rotation_start_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "rotation_end_ms", "BIGINT NULL");
  // 解除时刻（毫秒，由进程写）。archived_at 是 NOW() 写的 DATETIME，进程和 MySQL 时区不同时会偏（计划 C3 4.2）；旧行按 archived_at 回填一次
  await addColumnIfMissing(pool, "reconciliation_rules", "archived_at_ms", "BIGINT NULL");
  // 核算起点的下限（毫秒）：同一天里更早解除了一条占着同一个渠道（或同一把 Key）的 New API 绑定时，新绑定从那一刻起算，不从 0 点，免得重叠算两遍（C3）
  await addColumnIfMissing(pool, "reconciliation_rules", "accounting_floor_ms", "BIGINT NULL");
  // 这条绑定「最后一次绑上」的时刻（建绑定时记下，重新打开不改）：一个渠道一天的收入只记在当天最后绑上的那条上。老绑定是空的，按 created_at 算
  await addColumnIfMissing(pool, "reconciliation_rules", "bound_at_ms", "BIGINT NULL");
  await pool.query("UPDATE reconciliation_rules SET archived_at_ms = UNIX_TIMESTAMP(archived_at) * 1000 WHERE archived_at IS NOT NULL AND archived_at_ms IS NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "cost_coverage", "VARCHAR(24) NOT NULL DEFAULT 'unknown'");
  await addColumnIfMissing(pool, "reconciliation_rules", "provider", "VARCHAR(24) NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "canonical_key", "VARCHAR(255) NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "source_binding", "JSON NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "key_name_history", "JSON NULL");
  await pool.query(UPSTREAM_KEY_LOG_TABLE_SQL);
  // K2b：这条绑定的 Key 现在有没处理的事——渠道换成了不在已加上游里的 Key
  // （CHANNEL_KEY_UNMATCHED）、打码撞了又没有读完整 Key 的权限（KEY_REVEAL_DENIED）——第一次认出来的时刻（毫秒），
  // 跨轮记下来，重启不丢。早退只挡从这一刻起的窗口，这一刻以前已经结过（或者还没结到）的日子不受影响；
  // 事情解开（比如又换回来）清成 NULL
  await addColumnIfMissing(pool, "reconciliation_rules", "key_issue_code", "VARCHAR(40) NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "key_issue_since_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "key_issue_detail", "JSON NULL");
  // 「今天有收入、绑的 Key 一直没用量」（CHANNEL_KEY_IDLE_TODAY）连着满 1 小时才提示：这个计时存库，重启（每次合并都会自动部署重启）不清零。
  // 记哪一天、哪一把 Key、从什么时候起（毫秒）；跨天、换了 Key 重新计时；只在开始和清除时写
  await addColumnIfMissing(pool, "reconciliation_rules", "key_idle_since_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "key_idle_day", "VARCHAR(10) NULL");
  await addColumnIfMissing(pool, "reconciliation_rules", "key_idle_token_id", "BIGINT NULL");
  await addIndexIfMissing(pool, "reconciliation_snapshots", "idx_reconciliation_snapshot_segment", "(segment_id)");
  // 写快照前「先读出同一把 Key 的那一组绑定」（计划 P1c）走这个索引；解除的绑定也留着，表会越来越大
  await addIndexIfMissing(pool, "reconciliation_rules", "idx_reconciliation_rule_token", "(token_id, archived_at)");
  await addIndexIfMissing(pool, "reconciliation_rules", "idx_reconciliation_owner", "(own_station_id, id)");
  // Legacy rules get exactly one open segment. The deterministic 32-byte ID
  // fits this table even if a historic rule ID used its full column width.
  // We deliberately do not invent old transitions or ratios that facts cannot prove.
  await pool.query(`INSERT INTO reconciliation_rule_segments
    (id, rule_id, group_name, group_ratio, effective_from_ms, effective_to_ms, detected_at_ms, timing_source)
    SELECT CONCAT('ls_', LEFT(MD5(r.id), 29)), r.id, r.fixed_group, NULL, 0, NULL,
      UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000, 'legacy'
    FROM reconciliation_rules r
    WHERE NOT EXISTS (SELECT 1 FROM reconciliation_rule_segments s WHERE s.rule_id = r.id)`);
  // 分段记 Key（K1c）：每段一把 Key，已有的绑定每一段补一行（填 rules 上现在的那把）；重复跑只补缺的，不改账本、不触发重结
  await pool.query(SEGMENT_KEYS_TABLE_SQL);
  // K2c：用户点「停止算利润」的渠道（自营站点 + 渠道编号 + 时刻）。以后系统认出这个渠道用了上游的 Key 也不自动开始；
  // 用户在「渠道」页签点「开始算利润」就删掉这一行（k-plan 第七节）
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_channel_optout (
    own_station_id VARCHAR(32) NOT NULL,
    channel_id BIGINT NOT NULL,
    created_at_ms BIGINT NOT NULL,
    PRIMARY KEY (own_station_id, channel_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 每个渠道（绑定）每天用过的 Key：平时一把，换 Key 那天两把；上游成本 = 这几把 Key 当天整天用量之和
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_rule_day_keys (
    rule_id VARCHAR(32) NOT NULL,
    bill_date DATE NOT NULL,
    upstream_station_id VARCHAR(32) NOT NULL,
    token_id BIGINT NOT NULL,
    token_name VARCHAR(160) NULL,
    PRIMARY KEY (rule_id, bill_date, upstream_station_id, token_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // yielded：这一天这把 Key 在别的绑定那边已经固定、算在那边（控制台滞后挪 Key 的几天），这条绑定这天这把 Key 的成本记 0、收入照算；不按绑定时刻判
  await addColumnIfMissing(pool, "reconciliation_rule_day_keys", "yielded", "TINYINT NOT NULL DEFAULT 0");
  for (const { sql, params } of refreshSegmentKeysSql()) await pool.query(sql, params);
  await pool.query(`UPDATE reconciliation_snapshots s
    JOIN reconciliation_rule_segments g ON g.rule_id = s.rule_id
    SET s.segment_id = g.id
    WHERE s.segment_id IS NULL AND g.timing_source = 'legacy'`);
  await pool.query(`CREATE TABLE IF NOT EXISTS channel_health_state (
    source_id BINARY(32) NOT NULL, channel_id INT NOT NULL,
    monitored TINYINT NOT NULL DEFAULT 0,
    auto_enabled TINYINT NOT NULL DEFAULT 1, test_models JSON NULL, state_json JSON NULL,
    balance_grant JSON NULL, balance_version BIGINT UNSIGNED NOT NULL DEFAULT 0, balance_action_id CHAR(36) NULL,
    PRIMARY KEY (source_id, channel_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await addColumnIfMissing(pool, "channel_health_state", "monitored", "TINYINT NOT NULL DEFAULT 0");
  const [governance] = await pool.query(`SELECT TABLE_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'channel_health_state'
    GROUP BY TABLE_NAME HAVING SUM(COLUMN_NAME IN ('balance_grant', 'balance_version', 'balance_action_id')) < 3`);
  if (governance.length) {
    await addColumnIfMissing(pool, "channel_health_state", "balance_grant", "JSON NULL");
    await addColumnIfMissing(pool, "channel_health_state", "balance_version", "BIGINT UNSIGNED NOT NULL DEFAULT 0");
    await addColumnIfMissing(pool, "channel_health_state", "balance_action_id", "CHAR(36) NULL");
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS channel_health_attempts (
    source_id BINARY(32) NOT NULL, channel_id INT NOT NULL, trigger_kind TINYINT NOT NULL,
    slot_ms BIGINT NOT NULL, attempt_no TINYINT NOT NULL, observed_at_ms BIGINT NOT NULL,
    model VARCHAR(128) COLLATE utf8mb4_0900_bin NOT NULL, outcome TINYINT NOT NULL, latency_ms INT UNSIGNED NULL, reason_code VARCHAR(40) NULL,
    PRIMARY KEY (source_id, channel_id, trigger_kind, slot_ms, model, attempt_no),
    KEY idx_channel_health_expiry (slot_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await addColumnIfMissing(pool, "channel_health_attempts", "reason_detail", "VARCHAR(200) NULL");
  await pool.query(`CREATE TABLE IF NOT EXISTS channel_health_actions (
    id CHAR(36) PRIMARY KEY,
    source_id BINARY(32) NOT NULL,
    station_id VARCHAR(64) NOT NULL,
    own_namespace_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    action VARCHAR(8) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    source_action_id CHAR(36) NULL,
    status VARCHAR(16) NOT NULL,
    items_json JSON NOT NULL,
    created_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    KEY idx_cha_source (source_id, created_at_ms, id),
    KEY idx_cha_station (station_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS group_pricing_revisions (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    station_id VARCHAR(64) NOT NULL,
    own_namespace_key VARCHAR(255) NOT NULL,
    channel_group VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
    actor VARCHAR(128) NOT NULL,
    kind VARCHAR(24) NOT NULL,
    source_revision_id BIGINT NULL,
    sell_rate DECIMAL(12, 6) NOT NULL,
    sell_rate_configured TINYINT NOT NULL DEFAULT 0,
    floor_cny DECIMAL(12, 6) NULL,
    summary VARCHAR(255) NOT NULL,
    before_json JSON NOT NULL,
    target_json JSON NOT NULL,
    after_json JSON NULL,
    changes_json JSON NOT NULL,
    status VARCHAR(24) NOT NULL,
    error_message VARCHAR(255) NULL,
    created_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    KEY idx_pricing_rev_source (station_id, own_namespace_key, created_at_ms, id),
    KEY idx_pricing_rev_station (station_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [[pricingChannelGroup]] = await pool.query(
    `SELECT IS_NULLABLE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    ["group_pricing_revisions", "channel_group"],
  );
  if (pricingChannelGroup?.IS_NULLABLE === "NO") {
    await pool.query(`ALTER TABLE group_pricing_revisions
      MODIFY COLUMN channel_group VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL`);
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS group_pricing_channel_groups (
    station_id VARCHAR(64) NOT NULL,
    own_namespace_key VARCHAR(255) NOT NULL,
    group_name VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
    saved_description TEXT NULL,
    created_by_console TINYINT NOT NULL DEFAULT 0,
    created_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (station_id, own_namespace_key, group_name),
    KEY idx_gpcg_station (station_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [[savedDescription]] = await pool.query(
    `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    ["group_pricing_channel_groups", "saved_description"],
  );
  if (savedDescription?.COLUMN_TYPE === "varchar(255)") {
    await pool.query("ALTER TABLE group_pricing_channel_groups MODIFY COLUMN saved_description TEXT NULL");
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS group_pricing_user_assignments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    station_id VARCHAR(64) NOT NULL,
    own_namespace_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_id BIGINT NOT NULL,
    username VARCHAR(128) NOT NULL,
    actor VARCHAR(128) NOT NULL,
    from_group VARCHAR(64) NOT NULL,
    to_group VARCHAR(64) NOT NULL,
    observed_group VARCHAR(64) NULL,
    pricing_revision_id BIGINT NULL,
    preview_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    note VARCHAR(128) NULL,
    status VARCHAR(24) NOT NULL,
    result_code VARCHAR(48) NULL,
    created_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    KEY idx_gpua_history (station_id, own_namespace_key, id),
    KEY idx_gpua_pending (station_id, own_namespace_key, user_id, status, observed_group, id),
    UNIQUE KEY uk_gpua_preview (station_id, own_namespace_key, preview_hash)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`);
  await addColumnIfMissing(pool, "group_pricing_user_assignments", "preview_hash", "CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL");
  await addIndexIfMissing(pool, "group_pricing_user_assignments", "uk_gpua_preview", "(station_id, own_namespace_key, preview_hash)", { unique: true });
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_alert_state (
    rule_id VARCHAR(32) NOT NULL,
    event_code VARCHAR(64) NOT NULL,
    active TINYINT NOT NULL DEFAULT 1,
    first_seen_at BIGINT NOT NULL,
    last_seen_at BIGINT NOT NULL,
    last_notified_at BIGINT NULL,
    recovered_at BIGINT NULL,
    PRIMARY KEY (rule_id, event_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 默认 legacy 兼容旧二进制的 INSERT；每次启动包装新增的旧格式行，不能靠全局完成标记跳过。
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_billing_capabilities (
    identity CHAR(64) NOT NULL PRIMARY KEY,
    capability JSON NOT NULL,
    verified_at BIGINT NOT NULL,
    identity_scheme VARCHAR(24) NOT NULL DEFAULT '${LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME}'
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await addColumnIfMissing(pool, "reconciliation_billing_capabilities", "identity_scheme",
    `VARCHAR(24) NOT NULL DEFAULT '${LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME}'`);
  // 结账账本：每条核算关联、每个已结束的自然日一行，只插入不更新；重新结账写 revision + 1。
  // 金额是系统原值（美元）；汇率和成本计法为空表示结账时没有记录，读取时按当前配置。version_id 留给第 6 阶段的关联版本。
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_ledger (
    rule_id VARCHAR(32) NOT NULL,
    bill_date DATE NOT NULL,
    revision INT NOT NULL,
    version_id VARCHAR(32) NULL,
    timezone VARCHAR(64) NOT NULL,
    window_start_ms BIGINT NOT NULL,
    window_end_ms BIGINT NOT NULL,
    revenue_usd DECIMAL(20,8) NOT NULL,
    cost_usd DECIMAL(20,8) NULL,
    revenue_rate DECIMAL(12,6) NULL,
    cost_rate DECIMAL(12,6) NULL,
    cost_basis VARCHAR(16) NULL,
    source VARCHAR(24) NOT NULL,
    detail JSON NULL,
    settled_at DATETIME(3) NOT NULL,
    expected_cost_usd DECIMAL(20,8) NULL,
    gap_reason VARCHAR(40) NULL,
    tokens BIGINT NULL,
    PRIMARY KEY (rule_id, bill_date, revision)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 每把 Key 分开记账：每个账本版本、每把 Key 一行，和账本行同一个事务写；不存分到的收入（读的时候按原价用量比例算）。不加外键，只插入不改
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_ledger_keys (
    rule_id VARCHAR(32) NOT NULL,
    bill_date DATE NOT NULL,
    revision INT NOT NULL,
    token_id BIGINT NOT NULL,
    cost_usd DECIMAL(20,8) NULL,
    ratio DECIMAL(12,6) NULL,
    raw_usd DECIMAL(20,8) NULL,
    PRIMARY KEY (rule_id, bill_date, revision, token_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 应付成本（V1-b）：账本多三列，旧账是 null
  await addColumnIfMissing(pool, "reconciliation_ledger", "expected_cost_usd", "DECIMAL(20,8) NULL");
  await addColumnIfMissing(pool, "reconciliation_ledger", "gap_reason", "VARCHAR(40) NULL");
  await addColumnIfMissing(pool, "reconciliation_ledger", "tokens", "BIGINT NULL");
  // 固定成本按天固定（G）：每个上游、每个已结束的自然日一行（完整的：这天没有这一行才算还没固定），basis 记那天的计法：
  // fixed 记摊到的人民币金额和当时的汇率（没设汇率是空），usage（按用量）、excluded（不算进利润）记 0；只插入不改，有没有绑定都写，彻底删除上游也不删。note 是那天购买记录的笔数句（「2 笔在用，1 笔已到期」）。不加外键；页面按（上游, 日期范围）读，走主键。
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_fixed_cost_days (
    station_id VARCHAR(32) NOT NULL,
    bill_date DATE NOT NULL,
    basis VARCHAR(16) NOT NULL DEFAULT 'fixed',
    cost_cny DECIMAL(20,8) NOT NULL,
    cost_rate DECIMAL(12,6) NULL,
    note VARCHAR(64) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (station_id, bill_date),
    INDEX idx_fixed_cost_days_date (bill_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await addColumnIfMissing(pool, "reconciliation_fixed_cost_days", "basis", "VARCHAR(16) NOT NULL DEFAULT 'fixed'");
  await addIndexIfMissing(pool, "reconciliation_fixed_cost_days", "idx_fixed_cost_days_date", "(bill_date)");
  // 结账状态（计划 C2a）：每条绑定每个还没固定的日子一行，固定成了就在同一个事务里删掉。只放没办完的日子，正常时接近空。
  // retry_reason 会自己好的原因（按退避表再试）；manual_reason 要人处理的原因；source_version 记下时的配置代次（变了马上重判）。
  // resettle_* 是重结请求（C2b 才写）。不加外键；清理按 bill_date 每小时删一批 31 天前、没有请求的行。
  await pool.query(`CREATE TABLE IF NOT EXISTS reconciliation_settlement_state (
    rule_id VARCHAR(32) NOT NULL,
    bill_date DATE NOT NULL,
    retry_reason VARCHAR(64) NULL,
    manual_reason VARCHAR(64) NULL,
    manual_since_ms BIGINT NULL,
    attempts INT NOT NULL DEFAULT 0,
    next_attempt_at_ms BIGINT NULL,
    first_failed_at_ms BIGINT NULL,
    last_attempt_at_ms BIGINT NULL,
    resettle_requested_at_ms BIGINT NULL,
    resettle_reason VARCHAR(24) NULL,
    source_version VARCHAR(64) NULL,
    last_detail JSON NULL,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (rule_id, bill_date),
    INDEX idx_settlement_state_bill_date (bill_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 自营站点整站消费日志的读取进度和小时桶（应付成本 V1-a）：cursor 每个自营站点一行；buckets 按（站点、小时、渠道、模型、上游模型、分组、缓存口径）加起来的数，
  // 不加外键，每小时清一批 35 天前的桶（按 slot_ms 索引）
  await pool.query(`CREATE TABLE IF NOT EXISTS own_log_cursor (
    station_id VARCHAR(32) NOT NULL PRIMARY KEY,
    covered_from_ms BIGINT NOT NULL,
    covered_to_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 「算应付成本」关→开跳过的那段缺口（总指挥 10-26 定第三轮）：covered_to_ms 直接挪到昨天 0 点，中间跳过的这段记在这两列，
  // 结账时这段范围里的日子给 EXPECTED_COST_DISABLED（不是 NOT_STARTED/EXPECTED_COST_NOT_RECORDED，那两个留给「还没开始统计」）
  await addColumnIfMissing(pool, "own_log_cursor", "disabled_from_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "own_log_cursor", "disabled_to_ms", "BIGINT NULL");
  // 读不完的密集窗口跨轮续采。独立新表，不修改已有账本、桶或已完成的覆盖进度。
  await pool.query(`CREATE TABLE IF NOT EXISTS own_log_pending (
    station_id VARCHAR(32) NOT NULL PRIMARY KEY,
    from_ms BIGINT NOT NULL,
    to_ms BIGINT NOT NULL,
    next_page INT NOT NULL,
    revision VARCHAR(36) NOT NULL,
    state_json JSON NOT NULL,
    updated_at_ms BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS own_log_buckets (
    station_id VARCHAR(32) NOT NULL,
    slot_ms BIGINT NOT NULL,
    channel_id INT NOT NULL,
    model VARCHAR(128) NOT NULL,
    upstream_model VARCHAR(128) NOT NULL,
    grp VARCHAR(64) NOT NULL,
    semantic VARCHAR(12) NOT NULL,
    requests INT NOT NULL DEFAULT 0,
    prompt_tokens BIGINT NOT NULL DEFAULT 0,
    completion_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_1h_tokens BIGINT NOT NULL DEFAULT 0,
    quota BIGINT NOT NULL DEFAULT 0,
    admin_quota BIGINT NOT NULL DEFAULT 0,
    test_quota BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (station_id, slot_ms, channel_id, model, upstream_model, grp, semantic),
    INDEX idx_own_log_buckets_slot (slot_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 自营站点错误日志（/api/log/?type=5）的读取进度和小时计数（模型供需第 1 步，server/own-log-ingest.js 的第二条流水线）：
  // cursor、pending 和消费日志那两张同一个形状（同一个存取类），buckets 只存次数：（站点、小时、渠道、模型、分组、原因、状态码、第几次尝试）一行一个计数；
  // 不存错误原文、用户名、令牌名；不加外键，每小时清一批 35 天前的（按 slot_ms 索引）
  await pool.query(`CREATE TABLE IF NOT EXISTS own_error_cursor (
    station_id VARCHAR(32) NOT NULL PRIMARY KEY,
    covered_from_ms BIGINT NOT NULL,
    covered_to_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    disabled_from_ms BIGINT NULL,
    disabled_to_ms BIGINT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS own_error_pending (
    station_id VARCHAR(32) NOT NULL PRIMARY KEY,
    from_ms BIGINT NOT NULL,
    to_ms BIGINT NOT NULL,
    next_page INT NOT NULL,
    revision VARCHAR(36) NOT NULL,
    state_json JSON NOT NULL,
    updated_at_ms BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // sampled：这个桶的数里有几个窗口是按样本估的（错误太多的窗口只读 300 条，按窗口总条数摊上去；0 = 都是实数）
  // attempt 是确切的第几次尝试 1–10；retryable 是这次失败「站点会不会再试」（0 / 1，照站点的自动重试状态码范围；不能重试的失败就是这个请求最后一次失败）
  await pool.query(`CREATE TABLE IF NOT EXISTS own_error_buckets (
    station_id VARCHAR(32) NOT NULL,
    slot_ms BIGINT NOT NULL,
    channel_id INT NOT NULL,
    model VARCHAR(128) NOT NULL,
    grp VARCHAR(64) NOT NULL,
    reason VARCHAR(12) NOT NULL,
    status_code INT NOT NULL,
    attempt TINYINT NOT NULL,
    retryable TINYINT NOT NULL DEFAULT 1,
    count INT NOT NULL DEFAULT 0,
    sampled INT NOT NULL DEFAULT 0,
    PRIMARY KEY (station_id, slot_ms, channel_id, model, grp, reason, status_code, attempt, retryable),
    INDEX idx_own_error_buckets_slot (slot_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 用户桶：小时 × 用户 ID × 模型 × 原因 → 次数，first_count 只数第 1 次尝试（被拒过的请求数）；只存日志里的 user_id，不存用户名
  await pool.query(`CREATE TABLE IF NOT EXISTS own_error_user_buckets (
    station_id VARCHAR(32) NOT NULL,
    slot_ms BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    model VARCHAR(128) NOT NULL,
    reason VARCHAR(12) NOT NULL,
    count INT NOT NULL DEFAULT 0,
    first_count INT NOT NULL DEFAULT 0,
    sampled INT NOT NULL DEFAULT 0,
    PRIMARY KEY (station_id, slot_ms, user_id, model, reason),
    INDEX idx_own_error_user_buckets_slot (slot_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 用户运营（第一步：数据和后台，server/user-ops-store.js）：用户余额快照、按小时的用量、回补进度、提醒状态；都按站点分开，不加外键。
  // 余额快照留 14 天、用量留 35 天（server/user-ops.js 每天清一批）
  await pool.query(`CREATE TABLE IF NOT EXISTS user_balance_points (
    station_id VARCHAR(32) NOT NULL,
    user_id BIGINT NOT NULL,
    t BIGINT NOT NULL,
    balance_usd DOUBLE NOT NULL,
    PRIMARY KEY (station_id, user_id, t),
    INDEX idx_user_balance_points_t (station_id, t)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_usage_hours (
    station_id VARCHAR(32) NOT NULL,
    username VARCHAR(128) NOT NULL,
    hour_ms BIGINT NOT NULL,
    quota BIGINT NOT NULL DEFAULT 0,
    requests INT NOT NULL DEFAULT 0,
    PRIMARY KEY (station_id, username, hour_ms),
    INDEX idx_user_usage_hours_hour (station_id, hour_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_ops_progress (
    station_id VARCHAR(32) NOT NULL PRIMARY KEY,
    backfill_cursor_ms BIGINT NULL,
    backfill_target_ms BIGINT NULL,
    backfill_started_ms BIGINT NULL,
    usage_synced_ms BIGINT NULL,
    balance_synced_ms BIGINT NULL,
    updated_at_ms BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_ops_directory (
    station_id VARCHAR(32) NOT NULL PRIMARY KEY,
    synced_ms BIGINT NOT NULL,
    users JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_ops_alert (
    station_id VARCHAR(32) NOT NULL,
    user_id BIGINT NOT NULL,
    level TINYINT NOT NULL DEFAULT 0,
    notified_at_ms BIGINT NULL,
    last_balance_usd DOUBLE NULL,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (station_id, user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS user_ops_key_selection (
    station_id VARCHAR(64) NOT NULL PRIMARY KEY,
    mode VARCHAR(16) NOT NULL DEFAULT 'auto',
    user_ids JSON NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // 用户提醒防刷屏（用户运营）：快用完要持续 30 分钟才推，所以每个用户记「第一次判成快用完的时刻」；
  // 30 分钟内新触发的合成一条，所以每个站点记「上一条用户提醒推出去的时刻」
  await addColumnIfMissing(pool, "user_ops_alert", "soon_since_ms", "BIGINT NULL");
  await addColumnIfMissing(pool, "user_ops_progress", "alert_pushed_ms", "BIGINT NULL");
  // 标记和回填同时提交，重启不会把用户后来移出的渠道加回来。
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [marker] = await conn.query("INSERT IGNORE INTO meta (k, v) VALUES (?, 'true')", ["channel_health_monitored_v1"]);
    if (marker.affectedRows) {
      await conn.query("UPDATE channel_health_state SET monitored = 1 WHERE test_models IS NOT NULL");
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
  // 搬旧账失败不挡启动：记日志、不写完成标记，下次启动重试。
  try { await backfillReconciliationLedger(pool); } catch (err) { console.error("  结账账本迁移旧账失败，下次启动重试:", err?.message); }
}

const LEDGER_BACKFILL_META_KEY = "reconciliation_ledger_backfill_v1";

// 只在首次升级时把旧的单日结账记录搬进账本一次（revision 1、source=migrated）；
// 有行没搬成就不写标记，下次启动重跑，INSERT IGNORE 跳过已搬的行。单行失败不挡其余行。
async function backfillReconciliationLedger(pool) {
  const [markers] = await pool.query("SELECT k FROM meta WHERE k = ?", [LEDGER_BACKFILL_META_KEY]);
  if (markers.length) return;
  const [rows] = await pool.query(
    "SELECT rule_id, health_code, source FROM reconciliation_snapshots WHERE snapshot_key LIKE 'r3:c:%' AND window_kind NOT IN ('today', '7d', 'month')"
  );
  const entries = migratedLedgerEntries(rows);
  let failed = 0;
  for (const entry of entries) {
    try {
      await pool.query(
        `INSERT IGNORE INTO reconciliation_ledger (${RECONCILIATION_LEDGER_COLUMNS.join(", ")}) VALUES (${RECONCILIATION_LEDGER_COLUMNS.map(() => "?").join(", ")})`,
        ledgerInsertValues(entry)
      );
    } catch (err) {
      failed += 1;
      console.error(`  结账账本迁移旧账失败（关联 ${entry.ruleId} · ${entry.billDate}），下次启动重试:`, err?.message);
    }
  }
  if (failed) return;
  await pool.query(
    "INSERT INTO meta (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)",
    [LEDGER_BACKFILL_META_KEY, JSON.stringify({ completedAt: new Date().toISOString(), migrated: entries.length })]
  );
}

const BILLING_IDENTITY_META_KEY = "billing_identity_hmac_v1";

// 库里的能力：驱动把 JSON 列读成对象；有的库（或手改过的行）读出来是字符串，解得开、是对象才算数
function capabilityObject(value) {
  let parsed = value;
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch { return null; } }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

// SHA / 旧 S3 HMAC 都无法仅靠摘要区分：把每个 legacy 身份包成 W(x)，显式标为 wrapped-v2。
// 全局旧标记仅作为旧 S3 程序的迁移栅栏；新程序每次都扫描 legacy，处理回滚期间旧程序新写的行。
// 能力、核验时间和栅栏同一事务提交；失败整体回滚并挡住启动，不触碰账本或快照。
// key 是账单身份密钥，包装用 lib/billing-capability-storage.js 的 wrapLegacyBillingIdentity。身份或能力格式不对的行
// 留在原处、计进 invalid，不挡启动（它本来就对不上任何上游）；密钥没就绪照旧中止。返回 { migrated, skipped, invalid }
export async function rehashBillingCapabilities(pool, key) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [markers] = await conn.query("SELECT k FROM meta WHERE k = ? FOR UPDATE", [BILLING_IDENTITY_META_KEY]);
    const [rows] = await conn.query(
      "SELECT identity, capability, verified_at FROM reconciliation_billing_capabilities WHERE identity_scheme = ? FOR UPDATE",
      [LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME]
    );
    let migrated = 0, invalid = 0;
    for (const { identity, capability, verified_at: verifiedAt } of rows) {
      const wrapped = wrapLegacyBillingIdentity(key, identity), value = capabilityObject(capability);
      if (!wrapped || !value) { invalid += 1; continue; }
      await conn.query(
        `INSERT INTO reconciliation_billing_capabilities (identity, capability, verified_at, identity_scheme) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           capability = IF(identity_scheme <> ? OR VALUES(verified_at) > verified_at, VALUES(capability), capability),
           verified_at = IF(identity_scheme <> ? OR VALUES(verified_at) > verified_at, VALUES(verified_at), verified_at),
           identity_scheme = VALUES(identity_scheme)`,
        [wrapped, JSON.stringify(value), verifiedAt, BILLING_CAPABILITY_IDENTITY_SCHEME,
          BILLING_CAPABILITY_IDENTITY_SCHEME, BILLING_CAPABILITY_IDENTITY_SCHEME]
      );
      migrated += 1;
      await conn.query("DELETE FROM reconciliation_billing_capabilities WHERE identity = ? AND identity_scheme = ?",
        [identity, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME]);
    }
    if (!markers.length) await conn.query("INSERT INTO meta (k, v) VALUES (?, ?)",
      [BILLING_IDENTITY_META_KEY, JSON.stringify({ completedAt: new Date().toISOString(), migrated })]);
    await conn.commit();
    return { migrated, skipped: migrated === 0 && markers.length > 0, invalid };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}
