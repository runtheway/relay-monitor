import { createHash } from "node:crypto";
import { CHANNEL_HEALTH_DAY_MS, CHANNEL_HEALTH_MAX_MODELS, CHANNEL_HEALTH_MODEL_MAX, CHANNEL_HEALTH_TRIGGER, channelHealthModelState } from "../lib/channel-health.js";

export function channelHealthSourceId(ownStationId, namespace) {
  return createHash("sha256").update(JSON.stringify([ownStationId, namespace])).digest();
}

export const CHANNEL_HEALTH_RECORD_LIMIT = 32;
export const CHANNEL_HEALTH_RETENTION_MS = 14 * CHANNEL_HEALTH_DAY_MS;
const EXPIRY_BATCH_SIZE = 2000;
const EXPIRY_BATCHES = 5;

const asJson = (value) => (typeof value === "string" ? JSON.parse(value) : value) ?? null;
const stateOf = (row) => ({
  monitored: row.monitored === 1,
  autoEnabled: row.auto_enabled !== 0,
  testModels: asJson(row.test_models),
  state: asJson(row.state_json) ?? {},
  ...(row.balance_grant || row.balance_action_id ? {
    grant: asJson(row.balance_grant), balanceVersion: String(row.version_text ?? row.balance_version), actionId: row.balance_action_id,
  } : {}),
});

const attemptOf = (row) => ({
  channelId: row.channel_id,
  triggerKind: row.trigger_kind,
  slotMs: Number(row.slot_ms),
  attemptNo: row.attempt_no,
  observedAtMs: Number(row.observed_at_ms),
  model: row.model,
  outcome: row.outcome,
  latencyMs: row.latency_ms,
  reasonCode: row.reason_code,
  reasonDetail: row.reason_detail ?? null,
});

const actionOf = (row) => ({
  id: row.id, sourceId: row.source_id, stationId: row.station_id, ownNamespaceKey: row.own_namespace_key,
  action: row.action, actor: row.actor, sourceActionId: row.source_action_id, status: row.status,
  items: asJson(row.items_json), createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
});

export function balanceError(code, status = 409) {
  return Object.assign(new Error(code), { code, status });
}

export function approved(grant) {
  return grant?.baseline === "eligible" && !grant.invalidated && grant.approvalRef && grant.writeProof
    && grant.windowStartMs <= Date.now() && Date.now() < grant.windowEndMs;
}

const digest = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const label = (v) => typeof v === "string" && v === v.trim() && v.length > 0 && v.length <= 128 && !/\*\*|…|\.\.\.|\[REDACTED\]/i.test(v);
const sameIds = (rows, ids) => Array.isArray(ids) && new Set(ids).size === rows.length && ids.length === rows.length
  && rows.every(({ channelId }) => ids.includes(channelId));

export function signedGrants(raw, approval) {
  const { stationId, namespace, channels } = JSON.parse(raw);
  const snapshot = createHash("sha256").update(raw).digest("hex");
  const reject = () => { throw balanceError("BALANCE_APPROVAL_REQUIRED", 403); };
  if (!approval || !label(stationId) || !digest(namespace) || approval.stationId !== stationId || approval.namespace !== namespace
      || approval.snapshot !== snapshot || !Array.isArray(channels) || channels.length !== 87
      || new Set(channels.map((row) => row.channelId)).size !== channels.length
      || !label(approval.reference) || !label(approval.approver) || !label(approval.writeProof) || !digest(approval.adminIdentity)
      || !Number.isSafeInteger(approval.windowStartMs) || !Number.isSafeInteger(approval.windowEndMs)
      || approval.windowStartMs >= approval.windowEndMs || !Array.isArray(approval.dutyOperators)
      || !approval.dutyOperators.length || !approval.dutyOperators.every(label) || approval.changesFrozen !== true) reject();
  const enabled = channels.filter((row) => row.status === 1);
  const ruled = enabled.filter((row) => label(row.ruleId));
  const stopped = channels.filter((row) => row.status === 2);
  if (enabled.length !== 47 || ruled.length !== 43 || stopped.length !== 40 || !sameIds(enabled, approval.enabledIds)
      || !sameIds(ruled, approval.ruledIds) || !sameIds(stopped, approval.stoppedIds)
      || !sameIds(enabled.filter((row) => row.ruleId === null), [45, 52, 56, 87])
      || !Array.isArray(approval.channels) || !approval.channels.length
      || new Set(approval.channels.map((row) => row.channelId)).size !== approval.channels.length) reject();
  const sourceId = channelHealthSourceId(stationId, namespace);
  const entries = new Map(channels.map((row) => {
    const { channelId, pool, upstreamStationId, bindingHash, configHash } = row;
    if (!Number.isInteger(channelId) || channelId < 1 || channelId > 2147483647 || !digest(bindingHash) || !digest(configHash)
        || ruled.includes(row) && (!digest(pool) || !label(upstreamStationId))) reject();
    const baseline = row.status === 2 ? "stopped" : row.ruleId === null ? "unbound" : "eligible";
    return [channelId, { snapshot, stationId, namespace, channelId, baseline, pool, upstreamStationId, bindingHash, configHash,
      enabled: false, allowLastRoute: false, approvalRef: approval.reference, approver: approval.approver,
      dutyOperators: approval.dutyOperators, windowStartMs: approval.windowStartMs, windowEndMs: approval.windowEndMs,
      adminIdentity: approval.adminIdentity, writeProof: approval.writeProof }];
  }));
  for (const item of approval.channels) {
    const grant = entries.get(item.channelId);
    const { models, combinations, bindingHash, configHash, pool, upstreamStationId } = item;
    if (grant?.baseline !== "eligible" || !Array.isArray(models) || !models.length || models.length > CHANNEL_HEALTH_MAX_MODELS
        || !models.every((model) => label(model) && model.length <= CHANNEL_HEALTH_MODEL_MAX)
        || !Array.isArray(combinations) || !combinations.every((pair) => label(pair.group) && label(pair.model))
        || !digest(bindingHash) || !digest(configHash) || !digest(pool) || !label(upstreamStationId)
        || typeof item.expectedVersion !== "string" || !/^(0|[1-9]\d{0,19})$/.test(item.expectedVersion)) reject();
    Object.assign(grant, { models, combinations: combinations.map(({ group, model }) => ({ group, model })),
      bindingHash, configHash, pool, upstreamStationId, meProof: label(item.meProof) ? item.meProof : null });
  }
  return { sourceId, entries, originals: new Map(channels.map((row) => [row.channelId, row])) };
}

async function lockedState(conn, sourceId, channelId) {
  await conn.query(`INSERT INTO channel_health_state (source_id, channel_id) VALUES (?, ?)
    ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id)`, [sourceId, channelId]);
  const [[row]] = await conn.query("SELECT *, CAST(balance_version AS CHAR) AS version_text FROM channel_health_state WHERE source_id = ? AND channel_id = ? FOR UPDATE", [sourceId, channelId]);
  const saved = { ...stateOf(row), balanceVersion: row.version_text, actionId: row.balance_action_id };
  if (saved.actionId) {
    const [[current]] = await conn.query("SELECT * FROM channel_health_actions WHERE source_id = ? AND id = ? FOR UPDATE", [sourceId, saved.actionId]);
    if (!current) throw balanceError("CHANNEL_ACTION_BUSY");
    saved.action = actionOf(current);
    saved.item = saved.action.items.find((item) => item.channelId === channelId);
    if (!saved.item) throw balanceError("CHANNEL_ACTION_BUSY");
  }
  return saved;
}

const occupied = (saved) => ["sending", "unconfirmed"].includes(saved.item?.state);
async function changeGrant(conn, sourceId, channelId, saved, grant) {
  await conn.query(`UPDATE channel_health_state SET balance_grant = ?, balance_version = balance_version + 1,
    balance_action_id = ? WHERE source_id = ? AND channel_id = ?`,
    [JSON.stringify(grant), occupied(saved) ? saved.actionId : null, sourceId, channelId]);
  return { balanceEnabled: grant.enabled, allowLastRoute: grant.allowLastRoute, balanceVersion: String(BigInt(saved.balanceVersion) + 1n) };
}

async function writeAction(conn, id, { status, items, updatedAtMs }, expected) {
  const [result] = await conn.query(`UPDATE channel_health_actions SET status = ?, items_json = ?, updated_at_ms = ?
    WHERE id = ? AND status = ?`, [status, JSON.stringify(items), updatedAtMs, id, expected]);
  return result.affectedRows === 1;
}

export class ChannelHealthStore {
  constructor(pool) {
    this.pool = pool;
  }

  async executor() {
    if (!this.lease) {
      const connection = await this.pool.getConnection();
      try {
        const [[{ acquired }]] = await connection.query("SELECT GET_LOCK(SHA2(CONCAT(DATABASE(), ':balance'),256),0) acquired");
        if (!acquired) throw balanceError("CHANNEL_ACTION_BUSY");
        this.lease = connection;
        connection.on("error", () => { this.lease = null; });
      } catch (error) {
        connection.release();
        throw error;
      }
    }
    const [[{ owner }]] = await this.lease.query("SELECT IS_USED_LOCK(SHA2(CONCAT(DATABASE(), ':balance'),256)) = CONNECTION_ID() owner");
    if (!owner) throw balanceError("CHANNEL_ACTION_BUSY");
  }

  async transaction(run) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await run(conn);
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async importGrants(raw, approval) {
    const { sourceId, entries, originals } = signedGrants(raw, approval);
    return this.transaction(async (conn) => {
      const requested = new Map(approval.channels.map((row) => [row.channelId, row]));
      for (const [id, grant] of [...entries].sort(([a], [b]) => a - b)) {
        const saved = await lockedState(conn, sourceId, id);
        if (saved.grant && (saved.grant.snapshot !== grant.snapshot || saved.grant.baseline !== grant.baseline)) {
          throw balanceError("BALANCE_APPROVAL_REQUIRED");
        }
        if (!requested.has(id) && saved.grant) continue;
        if (saved.grant?.models && saved.grant.approvalRef === approval.reference) throw balanceError("BALANCE_APPROVAL_REQUIRED");
        if (!saved.grant && requested.has(id)) {
          const original = originals.get(id);
          if (original.pool !== grant.pool || original.upstreamStationId !== grant.upstreamStationId
              || original.bindingHash !== grant.bindingHash || original.configHash !== grant.configHash) throw balanceError("BALANCE_APPROVAL_REQUIRED");
        }
        if (occupied(saved)) throw balanceError("CHANNEL_ACTION_BUSY");
        if (requested.has(id) && saved.balanceVersion !== requested.get(id).expectedVersion) throw balanceError("BALANCE_VERSION_CONFLICT");
        await changeGrant(conn, sourceId, id, saved, grant);
      }
    });
  }

  async invalidate(sourceId, id, approvalRef) {
    return this.transaction(async (conn) => {
      const saved = await lockedState(conn, sourceId, id);
      const grant = saved.grant;
      if (!grant || grant.approvalRef !== approvalRef || grant.invalidated) return;
      return changeGrant(conn, sourceId, id, saved, { ...grant, enabled: false, allowLastRoute: false,
        invalidated: true, actor: "system", updatedAtMs: Date.now() });
    });
  }

  async configure(sourceId, id, version, enabled, allowLastRoute, actor, catalogueHash) {
    return this.transaction(async (conn) => {
      const saved = await lockedState(conn, sourceId, id);
      if (saved.balanceVersion !== version) throw balanceError("BALANCE_VERSION_CONFLICT");
      const grant = saved.grant;
      if (enabled && occupied(saved)) throw balanceError("CHANNEL_ACTION_BUSY");
      if (!grant || enabled && (!approved(grant) || !grant.models
          || allowLastRoute && !grant.combinations.length)) throw balanceError("BALANCE_APPROVAL_REQUIRED", 403);
      return changeGrant(conn, sourceId, id, saved, { ...grant, enabled, allowLastRoute,
        invalidated: !!grant.invalidated, catalogueHash: catalogueHash ?? grant.catalogueHash, actor, updatedAtMs: Date.now() });
    });
  }

  async originalSource(stationId, id) {
    const [rows] = await this.pool.query(`SELECT source_id FROM channel_health_state
      WHERE channel_id = ? AND balance_grant->>'$.stationId' = ? LIMIT 2`, [id, stationId]);
    if (rows.length !== 1) throw balanceError("CATALOGUE_UNVERIFIED");
    return rows[0].source_id;
  }

  async actionSource(stationId, actionId) {
    const [[row]] = await this.pool.query("SELECT source_id FROM channel_health_actions WHERE station_id = ? AND id = ?", [stationId, actionId]);
    if (!row) throw balanceError("NOT_FOUND", 404);
    return row.source_id;
  }

  async retest(sourceId, channelId, actionId, version, change) {
    return this.transition(sourceId, channelId, (saved) => {
      if (saved.actionId !== actionId || saved.action?.status === "pending" || saved.action?.action !== "drain" || saved.item?.state !== "confirmed"
          || !saved.grant.enabled || !approved(saved.grant) || saved.balanceVersion !== version) throw balanceError("RESTORE_NOT_OWNED");
      change(saved.item);
      saved.action.updatedAtMs = Date.now();
      return { row: saved.action, reference: actionId };
    });
  }

  async transition(sourceId, channelId, run) {
    return this.transaction(async (conn) => {
      const saved = await lockedState(conn, sourceId, channelId);
      const previous = saved.action?.status;
      const { row, reference, revoke } = await run(saved, conn);
      const expected = saved.actionId === row.id ? previous : "pending";
      if (!await writeAction(conn, row.id, row, expected)) throw balanceError("CHANNEL_ACTION_BUSY");
      if (revoke && saved.grant) {
        await changeGrant(conn, sourceId, channelId, saved, { ...saved.grant, enabled: false, allowLastRoute: false, invalidated: true });
      } else if (saved.actionId !== reference) {
        await conn.query("UPDATE channel_health_state SET balance_action_id = ? WHERE source_id = ? AND channel_id = ?",
          [reference, sourceId, channelId]);
      }
      return row;
    });
  }

  async activeGrants(sourceId, pool) {
    const [rows] = await this.pool.query(`SELECT channel_id, balance_grant, CAST(balance_version AS CHAR) AS version_text, balance_action_id
      FROM channel_health_state WHERE source_id = ? AND balance_grant->>'$.pool' = ? AND balance_grant->>'$.enabled' = 'true'`, [sourceId, pool]);
    return rows.map((row) => [row.channel_id, stateOf(row)]).filter(([, saved]) => approved(saved.grant));
  }

  async assertDrained(stationId) {
    const [rows] = await this.pool.query(`SELECT 1 FROM channel_health_state s LEFT JOIN channel_health_actions a ON a.id = s.balance_action_id
      WHERE (s.balance_grant->>'$.stationId' = ? OR s.balance_grant->>'$.upstreamStationId' = ? OR a.station_id = ?)
      AND (s.balance_grant->>'$.enabled' = 'true' OR a.status = 'pending'
        OR JSON_SEARCH(a.items_json, 'one', 'unconfirmed', NULL, '$[*].state') IS NOT NULL) LIMIT 1`,
      [stationId, stationId, stationId]);
    if (rows.length) throw balanceError("CHANNEL_ACTION_BUSY");
  }

  async purgeActions(stationId, conn = this.pool) {
    await conn.query(`DELETE FROM channel_health_actions WHERE station_id = ?
      AND NOT EXISTS (SELECT 1 FROM channel_health_state WHERE balance_action_id = channel_health_actions.id)
      AND status NOT IN ('pending','unconfirmed') AND JSON_SEARCH(items_json, 'one', 'unconfirmed', NULL, '$[*].state') IS NULL
      AND (updated_at_ms < UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 - ${CHANNEL_HEALTH_RETENTION_MS}
        OR JSON_SEARCH(items_json, 'one', 'balance', NULL, '$[*].source') IS NULL)`, [stationId]);
  }

  async createAction(row) {
    await this.pool.query(
      `INSERT INTO channel_health_actions
       (id, source_id, station_id, own_namespace_key, action, actor, source_action_id, status, items_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.sourceId, row.stationId, row.ownNamespaceKey, row.action, row.actor, row.sourceActionId,
        row.status, JSON.stringify(row.items), row.createdAtMs, row.updatedAtMs],
    );
  }

  async updateAction(id, update) {
    if (update.claim) {
      const { row, item } = update.claim;
      return this.transition(row.sourceId, item.channelId, (saved) => {
        if (item.state === "sending") {
          if (saved.grant?.enabled || occupied(saved) || saved.actionId && saved.actionId !== row.sourceActionId) {
            throw balanceError("CHANNEL_ACTION_BUSY");
          }
          return { row, reference: id };
        }
        if (saved.actionId !== id || saved.item.state !== "sending") throw balanceError("CHANNEL_ACTION_BUSY");
        Object.assign(saved.item, item);
        saved.action.status = row.status;
        saved.action.updatedAtMs = row.updatedAtMs;
        const reference = item.state === "failed" ? row.sourceActionId
          : item.state === "confirmed" && row.action === "restore" ? null : id;
        return { row: saved.action, reference };
      });
    }
    return writeAction(this.pool, id, update, "pending");
  }

  async getAction(sourceId, id) {
    const [[row]] = await this.pool.query("SELECT * FROM channel_health_actions WHERE source_id = ? AND id = ?", [sourceId, id]);
    return row ? actionOf(row) : null;
  }

  async listActions(sourceId, { limit = CHANNEL_HEALTH_RECORD_LIMIT, cursor = null } = {}) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_actions WHERE source_id = ?
       ${cursor ? "AND (created_at_ms, id) < (?, ?)" : ""} ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
      [sourceId, ...(cursor ? [cursor.createdAtMs, cursor.id] : []), limit],
    );
    return rows.map(actionOf);
  }

  async currentActions(sourceId) {
    const [rows] = await this.pool.query(`SELECT a.* FROM channel_health_actions a
      WHERE a.source_id = ? AND a.id IN (SELECT balance_action_id FROM channel_health_state WHERE source_id = ?)`, [sourceId, sourceId]);
    return rows.map(actionOf);
  }

  async listPendingActions(sourceId) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_actions WHERE source_id = ? AND status = 'pending'
       ORDER BY created_at_ms DESC, id DESC`, [sourceId],
    );
    return rows.map(actionOf);
  }

  // shortcut: 按单实例中低频处置量全量读取非失败动作以保老摘流归属不丢，积累到数千条且查询变慢时再拆渠道最新状态表
  async listRecentActionsForOwnership(sourceId) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_actions WHERE source_id = ? AND status <> 'failed'
       ORDER BY created_at_ms DESC, id DESC`, [sourceId],
    );
    return rows.map(actionOf);
  }

  async deleteActionsByStation(stationId, conn = this.pool) {
    await conn.query("DELETE FROM channel_health_actions WHERE station_id = ?", [stationId]);
  }

  async states(sourceId, channelId) {
    const [rows] = channelId == null
      ? await this.pool.query("SELECT *, CAST(balance_version AS CHAR) AS version_text FROM channel_health_state WHERE source_id = ?", [sourceId])
      : await this.pool.query("SELECT *, CAST(balance_version AS CHAR) AS version_text FROM channel_health_state WHERE source_id = ? AND channel_id = ?", [sourceId, channelId]);
    return new Map(rows.map((row) => [row.channel_id, stateOf(row)]));
  }

  async updateConfig(sourceId, channelId, { autoEnabled, testModels, monitored }) {
    return this.transaction(async (conn) => {
      const previous = await lockedState(conn, sourceId, channelId);
      if (previous.grant && testModels !== undefined && JSON.stringify(testModels) !== JSON.stringify(previous.testModels)) {
        if (previous.item?.state === "sending") throw balanceError("CHANNEL_ACTION_BUSY");
        await changeGrant(conn, sourceId, channelId, previous, { ...previous.grant, enabled: false, allowLastRoute: false, invalidated: true });
      }
      await conn.query(
        `UPDATE channel_health_state SET auto_enabled = COALESCE(?, auto_enabled),
         test_models = IF(?, ?, test_models), monitored = COALESCE(?, monitored)
         WHERE source_id = ? AND channel_id = ?`,
        [autoEnabled ?? null, testModels !== undefined, testModels == null ? null : JSON.stringify(testModels),
          monitored ?? null, sourceId, channelId]
      );
      const [[row]] = await conn.query(
        "SELECT auto_enabled, test_models, monitored FROM channel_health_state WHERE source_id = ? AND channel_id = ?",
        [sourceId, channelId]
      );
      const { state, ...config } = stateOf(row);
      return { ...config, wasMonitored: previous.monitored };
    });
  }

  async setMonitored(sourceId, channelIds) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query(
        "SELECT channel_id, monitored FROM channel_health_state WHERE source_id = ? ORDER BY channel_id FOR UPDATE",
        [sourceId]
      );
      const selected = new Set(channelIds);
      const previous = new Set(rows.filter(({ monitored }) => monitored === 1).map(({ channel_id }) => channel_id));
      const removed = [...previous].filter((id) => !selected.has(id));
      const added = channelIds.filter((id) => !previous.has(id)).sort((a, b) => a - b);
      if (removed.length) {
        await conn.query(
          "UPDATE channel_health_state SET monitored = 0 WHERE source_id = ? AND channel_id IN (?)",
          [sourceId, removed]
        );
      }
      if (added.length) {
        await conn.query(
          "INSERT INTO channel_health_state (source_id, channel_id, monitored) VALUES ? ON DUPLICATE KEY UPDATE monitored = 1",
          [added.map((id) => [sourceId, id, 1])]
        );
      }
      await conn.commit();
      return { monitoredIds: channelIds, removed };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  // 状态行是同渠道写入的锁。只在读最新状态、插入本次尝试和更新状态期间持有。
  async record(sourceId, attempt, transition) {
    const { channelId, triggerKind, slotMs, attemptNo, observedAtMs, model, outcome, latencyMs, reasonCode, reasonDetail = null } = attempt;
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO channel_health_state (source_id, channel_id) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id)`, [sourceId, channelId]
      );
      const [rows] = await conn.query(
        "SELECT state_json FROM channel_health_state WHERE source_id = ? AND channel_id = ? FOR UPDATE", [sourceId, channelId]
      );
      const prior = asJson(rows[0].state_json) ?? {};
      const [existing] = await conn.query(
        "SELECT attempt_no FROM channel_health_attempts WHERE source_id = ? AND channel_id = ? AND trigger_kind = ? AND slot_ms = ? AND model = ? AND attempt_no = ?",
        [sourceId, channelId, triggerKind, slotMs, model, attemptNo]
      );
      if (existing.length) {
        await conn.commit();
        return prior;
      }
      await conn.query(
        `INSERT INTO channel_health_attempts
         (source_id, channel_id, trigger_kind, slot_ms, attempt_no, observed_at_ms, model, outcome, latency_ms, reason_code, reason_detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sourceId, channelId, triggerKind, slotMs, attemptNo, observedAtMs, model, outcome, latencyMs, reasonCode, reasonDetail]
      );
      const next = { models: { ...prior.models, [model]: transition(channelHealthModelState(prior, model) ?? {}) } };
      await conn.query("UPDATE channel_health_state SET state_json = ? WHERE source_id = ? AND channel_id = ?",
        [JSON.stringify(next), sourceId, channelId]);
      await conn.commit();
      return next;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async observations(sourceId, channelIds, startMs, endMs) {
    if (!channelIds.length) return [];
    const [rows] = await this.pool.query(
      `SELECT channel_id, trigger_kind, slot_ms, attempt_no, observed_at_ms, model, outcome, latency_ms, reason_code, reason_detail
       FROM channel_health_attempts WHERE source_id = ? AND channel_id IN (?) AND trigger_kind IN (0, 1) AND slot_ms >= ? AND slot_ms < ?`,
      [sourceId, channelIds, startMs, endMs]
    );
    return rows.map(attemptOf);
  }

  async jobAttempts(sourceId, channelId, triggerKind, slotMs) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_attempts WHERE source_id = ? AND channel_id = ? AND trigger_kind = ? AND slot_ms = ?
       ORDER BY model, attempt_no`,
      [sourceId, channelId, triggerKind, slotMs]
    );
    return rows.map(attemptOf);
  }

  async records(sourceId, channelId, fromMs, cursor, model = null) {
    const limit = CHANNEL_HEALTH_RECORD_LIMIT;
    const lists = await Promise.all(Object.values(CHANNEL_HEALTH_TRIGGER).map(async (kind) => {
      const values = [sourceId, channelId, kind, fromMs];
      const filters = [];
      if (model != null) {
        filters.push("AND model = ?");
        values.push(model);
      }
      if (cursor) {
        filters.push(kind > cursor.triggerKind ? "AND slot_ms < ?" : "AND slot_ms <= ?");
        values.push(cursor.slotMs);
        if (kind === cursor.triggerKind) {
          filters.push("AND (slot_ms < ? OR (model, attempt_no) < (?, ?))");
          values.push(cursor.slotMs, cursor.model, cursor.attemptNo);
        }
      }
      const [rows] = await this.pool.query(
        `SELECT * FROM channel_health_attempts WHERE source_id = ? AND channel_id = ? AND trigger_kind = ? AND slot_ms >= ?
         ${filters.join(" ")} ORDER BY slot_ms DESC, model DESC, attempt_no DESC LIMIT ${limit + 1}`, values
      );
      return rows.map(attemptOf);
    }));
    return lists.flat().sort((a, b) => b.slotMs - a.slotMs || b.triggerKind - a.triggerKind)
      .slice(0, limit + 1);
  }

  async cleanup(now) {
    let count = 0;
    for (let i = 0; i < EXPIRY_BATCHES; i++) {
      const [result] = await this.pool.query(
        `DELETE FROM channel_health_attempts WHERE slot_ms < ? ORDER BY slot_ms LIMIT ${EXPIRY_BATCH_SIZE}`, [now - CHANNEL_HEALTH_RETENTION_MS]
      );
      count += result.affectedRows;
      if (result.affectedRows < EXPIRY_BATCH_SIZE) break;
    }
    return count;
  }
}