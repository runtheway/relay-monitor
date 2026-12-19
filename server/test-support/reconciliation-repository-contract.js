// 对账持久化层的行为契约：同一组用例分别跑在 MySQL 版 ReconciliationRepository 与
// MemoryReconciliationRepository 上，两边不一致时以 MySQL 为准修正内存实现。
// 用例只调用公开方法；每个用例使用随机的站点、Key 与渠道编号，可以在已有数据的库里重复运行。
// 运行方提供：
//   create()                                        每个用例新建（或复用连接池）一个仓库实例
//   cleanup({ repository, ruleIds, capabilityIdentities })  删除本用例写入的全部规则及其渠道、分段、快照、告警、账本，以及账单能力记录
//   inspectSnapshot({ repository, ruleId, snapshotKey })  读取快照行的物理列（segment_id 等没有公开读取方法）
//   failRequestWrites({ repository })                让之后写重结请求的那一步抛错，返回恢复的函数（改切换时间的事务里，请求写不进去要连分段一起回滚）
//   backdateRule({ repository, ruleId, createdAtMs })  把一条绑定的建立时刻改到过去（改时间要写重结请求的日子得在建绑定之后，用例里只能这样造）
//   insertSegmentKeyRow({ repository, segmentId, upstreamStationId, tokenId, tokenName })  给一段多插一行 Key（K1c 这版公开方法造不出一段多把 Key，这是唯一的造法，K2b 开始写才会真的发生）
//   teardown()                                       全部用例结束后释放资源
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { BILLING_CAPABILITY_IDENTITY_SCHEME, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME } from "../../lib/billing-capability-storage.js";
import { RECONCILIATION_BILLING_SOURCE, RECONCILIATION_CALCULATION_VERSION } from "../../lib/reconciliation-contract.js";
import { ledgerEntryForSettlement } from "../../lib/reconciliation-ledger.js";
import { reconciliationRuleEvidence, reconciliationScopeFingerprint, reconciliationSnapshotRecordIdentity } from "../../lib/reconciliation-snapshot.js";
import { detachRuleChannels, reconciliationOwnerRuleState, reconciliationOwnerScope } from "../reconciliation-repository.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const EFFECTIVE_FROM = 1_700_000_000_000;
const UPSTREAM_IDENTITY = { provider: "newapi", baseUrl: "https://upstream.contract.invalid", accountId: "42" };

// 两个仓库抛同一个码和同一句话（server/reconciliation-repository.js 的 repositoryError）
const notFound = { code: "RULE_NOT_FOUND", message: "这条绑定已解除" };
const noPrevious = { code: "RESOURCE_CHANGED", message: "这一段前面没有倍率变化，不能改时间" };
const outOfRange = { code: "TRANSITION_TIME_OUT_OF_RANGE", message: "改的时间要在前后两次倍率变化之间" };
const randomInt = (min, span) => min + Math.floor(Math.random() * span);
const sortConflicts = (list) => [...list].sort((a, b) => a.channelId - b.channelId || a.ruleId.localeCompare(b.ruleId));
const alertColumns = (row) => row && Object.fromEntries(["rule_id", "event_code", "active", "first_seen_at", "last_seen_at", "last_notified_at", "recovered_at"]
  .map((column) => [column, row[column]]));

class Fixture {
  constructor(repository) {
    this.repository = repository;
    this.tag = randomBytes(4).toString("hex");
    this.ruleIds = new Set();
    this.tokenBase = randomInt(10_000_000, 900_000_000);
    this.channelBase = randomInt(10_000_000, 900_000_000);
    this.capabilityIdentities = new Set();
  }

  // 账单能力按 64 位十六进制身份保存；以本用例的 tag 开头，清理时按集合删除。
  capabilityIdentity(name) {
    const identity = `${this.tag}${Buffer.from(String(name)).toString("hex")}`.padEnd(64, "0").slice(0, 64);
    this.capabilityIdentities.add(identity);
    return identity;
  }

  station(name) {
    return `ct${this.tag}-${name}`;
  }

  token(offset = 0) {
    return this.tokenBase + offset;
  }

  channel(offset) {
    return this.channelBase + offset;
  }

  ownSource(namespace = "a") {
    return { stationId: this.station("own"), provider: "newapi", baseUrl: "https://own.contract.invalid", accountId: 7001, namespaceKey: `ns-${this.tag}-${namespace}` };
  }

  ruleInput(overrides = {}) {
    return {
      upstreamStationId: this.station("up"), ownStationId: this.station("own"), tokenId: this.token(),
      tokenName: `Contract ${this.tag}`, fixedGroup: "default", timezone: "UTC",
      channels: [{ channelId: this.channel(1), name: "Primary" }], initialEffectiveFromMs: EFFECTIVE_FROM,
      ...overrides,
    };
  }

  async createRule(overrides = {}) {
    const rule = await this.repository.createRule(this.ruleInput(overrides));
    this.ruleIds.add(rule.id);
    return rule;
  }

  // 失败用例里可能意外建出规则：清理前按本用例的站点前缀再收集一次。
  async collectRuleIds() {
    const rules = await this.repository.listRules({ includeArchived: true });
    for (const rule of rules) {
      if ([rule.upstreamStationId, rule.ownStationId].some((id) => id.toLowerCase().startsWith(`ct${this.tag}`))) this.ruleIds.add(rule.id);
    }
    return [...this.ruleIds];
  }

  async mine({ includeArchived = false } = {}) {
    const rules = await this.repository.listRules({ includeArchived });
    return rules.filter((rule) => this.ruleIds.has(rule.id));
  }

  async fingerprint(ruleId, { includeArchived = false } = {}) {
    const rule = await this.repository.getRule(ruleId, { includeArchived });
    return reconciliationScopeFingerprint(rule, await this.repository.listSegments(ruleId));
  }

  async ownerState(tokenId) {
    return reconciliationOwnerScope(await this.repository.listRules(), tokenId);
  }
}

// 与 server/reconciliation.js 的 persistResult 写出的快照结构一致。
function billingSnapshot({ rule, segment, segmentId = segment.id, fingerprint, window, rowWindow = window, recordType = "confirmed",
  generatedAt, profitUsd = 1.25, healthCode = "READY", healthDetail = null, evidence = null, calculationVersion = RECONCILIATION_CALCULATION_VERSION }) {
  const confirmed = recordType === "confirmed";
  const upstream = { state: "complete", group: segment.group, ratio: segment.ratio, status: "enabled",
    quotaUnits: 500000, quotaPerUnit: 500000, amountUsd: 1, observedAt: window.endMs };
  const channels = rule.channels.map((channel) => ({ channelId: channel.channelId, name: channel.name, billingState: "complete", quotaUnits: 1125000, amountUsd: 2.25 }));
  const downstream = { state: "complete", quotaUnits: 1125000, quotaPerUnit: 500000, amountUsd: 2.25, coverage: 1, billingCoverage: 1, channels, observedAt: window.endMs };
  const calculation = { differenceUsd: profitUsd, profitUsd: confirmed ? profitUsd : null, riskDifferenceUsd: confirmed ? null : profitUsd, marginRate: 0.5 };
  const health = { code: healthCode, detail: healthDetail, issues: [] };
  return {
    ruleId: rule.id,
    segmentId,
    snapshotKey: reconciliationSnapshotRecordIdentity(window, fingerprint, recordType, segmentId),
    windowKind: window.preset,
    startMs: rowWindow.startMs,
    endMs: rowWindow.endMs,
    localDate: window.preset === "today" ? new Date(window.startMs).toISOString().slice(0, 10) : null,
    upstreamQuota: upstream.quotaUnits, upstreamQuotaPerUnit: upstream.quotaPerUnit, upstreamUsd: upstream.amountUsd,
    downstreamQuota: downstream.quotaUnits, downstreamQuotaPerUnit: downstream.quotaPerUnit, downstreamUsd: downstream.amountUsd,
    differenceUsd: calculation.differenceUsd, marginRate: calculation.marginRate, coverage: downstream.coverage,
    healthCode, healthDetail,
    source: {
      calculationVersion,
      billingSource: RECONCILIATION_BILLING_SOURCE,
      upstream: { group: upstream.group, ratio: upstream.ratio, status: upstream.status },
      downstream: { calculationVersion, billingSource: RECONCILIATION_BILLING_SOURCE, billingCoverage: 1, coverage: 1,
        channels: channels.map(({ channelId, quotaUnits, amountUsd }) => ({ channelId, quotaUnits, amountUsd })) },
      ruleEvidence: evidence || reconciliationRuleEvidence(rule, UPSTREAM_IDENTITY),
      scopePolicy: { billingPolicy: rule.billingPolicy, scopeVersion: rule.scopeVersion, billingEffectiveFrom: rule.billingEffectiveFrom,
        costCoverage: rule.costCoverage, sourceBinding: rule.sourceBinding, ownSource: rule.ownSource, coverageDeclaration: rule.coverageDeclaration,
        canonicalKey: rule.canonicalKey, sourceState: "verified" },
      recordType,
      scopeFingerprint: fingerprint,
      segment: { group: segment.group, ratio: segment.ratio, ratioObservedAt: segment.ratioObservedAt, ratioSource: segment.ratioSource, timingSource: segment.timingSource },
      origin: "contract",
      window,
      resultGeneratedAt: generatedAt,
      result: { window, requestedWindow: window, lastSuccessfulWindow: confirmed ? window : null, currentSegment: segment,
        upstream, downstream, calculation, health, generatedAt },
    },
  };
}

// 与 persistResult 结账时传给 saveSnapshotsForScope 的 ledger 选项一致：明细取整窗口的快照来源。
function settlement(snapshot, { resettle = false, ...rates } = {}) {
  return { entry: ledgerEntryForSettlement(snapshot.ruleId, snapshot.source.result, snapshot.source, rates), resettle };
}

const CASES = [];
const contract = (title, run) => CASES.push([title, run]);

export function defineReconciliationRepositoryContract({ name, create, cleanup = async () => {}, inspectSnapshot = null, backdateRule = null, failRequestWrites = null, insertSegmentKeyRow = null, teardown = null }) {
  test(`reconciliation repository contract: ${name}`, { timeout: 120000 }, async (t) => {
    if (teardown) t.after(teardown);
    for (const [title, run] of CASES) {
      await t.test(title, async () => {
        const repository = await create();
        const fixture = new Fixture(repository);
        const inspect = inspectSnapshot && ((ruleId, snapshotKey) => inspectSnapshot({ repository, ruleId, snapshotKey }));
        try {
          const backdate = backdateRule && ((ruleId, createdAtMs) => backdateRule({ repository, ruleId, createdAtMs }));
          const failRequests = failRequestWrites && (() => failRequestWrites({ repository }));
          const insertKey = insertSegmentKeyRow && ((args) => insertSegmentKeyRow({ repository, ...args }));
          await run({ repository, fixture, inspect, backdate, failRequests, insertKey });
        } finally {
          await cleanup({ repository, ruleIds: await fixture.collectRuleIds(), capabilityIdentities: [...fixture.capabilityIdentities] });
        }
      });
    }
  });
}

contract("regroup merges current Key scopes atomically and preserves archived source relations", async ({ repository, fixture }) => {
  const first = await fixture.createRule({ billingPolicy: "immediate", tokenId: fixture.token(1), canonicalKey: `key-${fixture.tag}-1`, channels: [{ channelId: fixture.channel(1), name: "A" }] });
  const second = await fixture.createRule({ billingPolicy: "immediate", tokenId: fixture.token(2), canonicalKey: `key-${fixture.tag}-2`, channels: [{ channelId: fixture.channel(2), name: "B" }] });
  const historyFromMs = Date.now() - 5 * DAY;
  const proof = { source: "own_channel_keys", channelIds: [fixture.channel(1), fixture.channel(2)] };
  const [merged] = await repository.regroupRules([first, second], [{ ...second, channels: [...first.channels, ...second.channels], keyVerification: proof, sourceBinding: {} }], { historyFromMs });
  assert.equal(merged.tokenId, second.tokenId);
  assert.deepEqual(merged.channels.map(c => c.channelId).sort((a,b)=>a-b), proof.channelIds);
  assert.equal(merged.historyFromMs, historyFromMs);
  assert.deepEqual(merged.keyVerification, proof);
  assert.equal((await repository.getRule(first.id, { includeArchived: true })).enabled, false);
  assert.equal((await repository.getRule(second.id, { includeArchived: true })).enabled, false);
});

contract("regroup failure rolls back all source archives and partial destination writes", async ({ repository, fixture }) => {
  const first = await fixture.createRule({ tokenId: fixture.token(1), canonicalKey: `key-${fixture.tag}-1`, channels: [{ channelId: fixture.channel(1), name: "A" }] });
  const second = await fixture.createRule({ tokenId: fixture.token(2), canonicalKey: `key-${fixture.tag}-2`, channels: [{ channelId: fixture.channel(2), name: "B" }] });
  for (const options of [{}, { rotationAtMs: Date.now() }]) {
    await assert.rejects(repository.regroupRules([first, second], [{ ...first }, { ...second, channels: first.channels }], options), error => error.code === "ER_DUP_ENTRY");
    assert.deepEqual(await repository.getRule(first.id), first);
    assert.deepEqual(await repository.getRule(second.id), second);
  }
  assert.equal((await repository.findChannelConflicts([fixture.channel(1)], { ownStationId: first.ownStationId }))[0].ruleId, first.id);
  assert.equal((await repository.findChannelConflicts([fixture.channel(2)], { ownStationId: second.ownStationId }))[0].ruleId, second.id);
});

contract("解绑共用 Key 的单条渠道，保留历史账单、其余渠道和原倍率，写入失败整体回滚", async ({ repository, fixture }) => {
  const keep = fixture.channel(59), remove = fixture.channel(90);
  const channel = await fixture.createRule({ billingPolicy: "immediate", canonicalKey: `shared-${fixture.tag}`, ownSource: fixture.ownSource(),
    sourceBinding: { [keep]: "rev-59", [remove]: "rev-90" }, keyVerification: { source: "own_channel_keys", etag: "old" },
    channels: [{ channelId: keep, name: "鳗鱼" }, { channelId: remove, name: "碎" }], initialRatio: 0.33 });
  const window = { preset: "yesterday", timezone: "UTC", startMs: Date.UTC(2026, 0, 10), endMs: Date.UTC(2026, 0, 11) };
  const [segment] = await repository.listSegments(channel.id), fingerprint = await fixture.fingerprint(channel.id);
  const snapshot = billingSnapshot({ rule: channel, segment, fingerprint, window, generatedAt: "2026-01-11T01:00:00Z" });
  assert.equal(await repository.saveSnapshotsForScope(channel.id, fingerprint, [], { ledger: settlement(snapshot) }), true);
  const ledger = await repository.latestLedgerEntry(channel.id, window);
  const cut = window.endMs + DAY, sinceMs = cut - HOUR;
  await repository.markKeyIssue(channel.id, { code: "KEY_ROTATION_TIME_REQUIRED", channelId: remove, sinceMs });
  const original = await repository.getRule(channel.id);
  const detach = (tx) => detachRuleChannels(tx, original, [remove], cut);
  await assert.rejects(repository.bindingTransaction(async (tx) => {
    await detach(tx);
    throw new Error("rollback");
  }), /rollback/);
  assert.deepEqual(await repository.getRule(channel.id), original);
  assert.deepEqual(await repository.listChannelOptouts(channel.ownStationId), []);
  const next = await repository.getRule(await repository.bindingTransaction(detach));
  const archived = await repository.getRule(channel.id, { includeArchived: true });
  assert.deepEqual(archived.channels, original.channels);
  assert.deepEqual([archived.rotationEndMs, archived.keyIssue.code, archived.keyIssue.sinceMs], [cut, "KEY_ROTATION_UNRESOLVED", sinceMs]);
  assert.deepEqual(await repository.latestLedgerEntry(channel.id, window), ledger);
  assert.deepEqual([next.rotationStartMs, next.upstreamStationId, next.tokenId, next.canonicalKey], [cut, original.upstreamStationId, original.tokenId, original.canonicalKey]);
  assert.deepEqual(next.channels.map((item) => item.channelId), [keep]);
  assert.deepEqual(next.sourceBinding, { [keep]: "rev-59" });
  assert.ok(!next.keyVerification);
  assert.equal(next.keyIssue.code, "SOURCE_BINDING_UNCONFIRMED");
  assert.equal((await repository.listSegments(next.id))[0].ratio, 0.33);
  assert.deepEqual((await repository.listChannelOptouts(channel.ownStationId)).map((row) => row.channelId), [remove]);
  await repository.removeChannelOptouts(channel.ownStationId, [remove]);
});

contract("rotation keeps old ledger and source, starts a fresh rule at the cut, and preserves both ends across another rotation", async ({ repository, fixture }) => {
  const firstCut = Date.UTC(2026, 0, 12, 3, 40), nextCut = firstCut + DAY;
  const input = fixture.ruleInput({ billingPolicy: "immediate", canonicalKey: `initial-${fixture.tag}`, ownSource: fixture.ownSource(),
    sourceBinding: { [fixture.channel(1)]: "rev-1" }, keyVerification: { source: "own_channel_keys", etag: "old" }, initialRatio: 0.5 });
  const original = await fixture.createRule(input);
  const window = { preset: "yesterday", timezone: "UTC", startMs: Date.UTC(2026, 0, 10), endMs: Date.UTC(2026, 0, 11) };
  const segments = await repository.listSegments(original.id), fingerprint = await fixture.fingerprint(original.id);
  const snapshot = billingSnapshot({ rule: original, segment: segments[0], fingerprint, window, generatedAt: "2026-01-11T01:00:00Z" });
  assert.equal(await repository.saveSnapshotsForScope(original.id, fingerprint, [], { ledger: settlement(snapshot) }), true);
  const ledger = await repository.latestLedgerEntry(original.id, window);
  const change = { ...input, canonicalKey: `next-${fixture.tag}`, tokenId: fixture.token(2), tokenName: "New", keyVerification: { source: "own_channel_keys", etag: "new" } };
  await repository.markKeyIssue(original.id, { code: "KEY_GROUP_CHANGED", sinceMs: firstCut, tokenId: change.tokenId });
  const operationStart = Date.now();
  const [middle] = await repository.regroupRules([original], [change], { rotationAtMs: firstCut, historyFromMs: window.startMs });
  const archived = await repository.getRule(original.id, { includeArchived: true });
  assert.notEqual(middle.id, original.id);
  assert.deepEqual(archived, { ...original, enabled: false, rotationEndMs: firstCut, archivedAt: archived.archivedAt, archivedAtMs: archived.archivedAtMs, updatedAt: archived.updatedAt });
  assert.ok(archived.archivedAtMs >= operationStart && archived.archivedAtMs <= Date.now());
  assert.deepEqual([middle.rotationStartMs, middle.historyFromMs, (await repository.listSegments(middle.id))[0].effectiveFrom], [firstCut, firstCut, firstCut]);
  assert.deepEqual((await repository.extendHistory(middle.id, window.startMs)).historyFromMs, firstCut);
  await repository.markKeyIssue(middle.id, { code: "KEY_ROTATION_TIME_REQUIRED", sinceMs: firstCut, observedByMs: nextCut });
  const [corrected] = await repository.regroupRules([middle], [{ ...change, tokenName: "Corrected" }], { historyFromMs: window.startMs });
  assert.deepEqual([corrected.id, corrected.rotationStartMs, corrected.historyFromMs, corrected.keyIssue], [middle.id, firstCut, firstCut, null]);
  const [latest] = await repository.regroupRules([corrected], [input], { rotationAtMs: nextCut });
  const closed = await repository.getRule(middle.id, { includeArchived: true });
  assert.deepEqual([closed.rotationStartMs, closed.rotationEndMs, latest.rotationStartMs], [firstCut, nextCut, nextCut]);
  assert.equal(new Set([original.id, middle.id, latest.id]).size, 3);
  assert.deepEqual(await repository.latestLedgerEntry(original.id, window), ledger);
  assert.deepEqual(await repository.latestLedgerEntry(latest.id, window), null);
  assert.deepEqual(await repository.getRule(original.id, { includeArchived: true }), archived);
});

contract("rotation and all days queued for settlement commit together; a failed queue write can be retried", async ({ repository, fixture }) => {
  const cut = Date.UTC(2026, 0, 10, 9), day = "2026-01-10";
  const original = await fixture.createRule();
  await repository.markKeyIssue(original.id, { code: "KEY_ROTATION_TIME_REQUIRED", sinceMs: cut, observedByMs: cut + HOUR });
  const reviewed = await repository.getRule(original.id);
  const group = { ...reviewed, tokenId: fixture.token(1) };
  let targetId, count = 0;
  const rotate = (reason) => repository.regroupRules([reviewed], [group], { rotationAtMs: cut,
    enqueueRotation: async (tx, { boundary, previous, saved }) => {
      assert.equal(boundary, cut);
      targetId = saved[0].id;
      const oldCount = await tx.requestResettle(previous[0].id, [day], { reason: "current_binding" });
      count = oldCount + await tx.requestResettle(targetId, [day], { reason });
    } });
  await assert.rejects(rotate("x".repeat(25)), { code: "ER_DATA_TOO_LONG" });
  assert.deepEqual(await repository.getRule(original.id), reviewed);
  assert.equal(await repository.getRule(targetId, { includeArchived: true }), null);
  assert.deepEqual(await repository.listSettlementStates([reviewed.id, targetId], { billDates: [day] }), []);
  const [saved] = await rotate("current_binding");
  assert.equal(count, 2);
  assert.equal(saved.id, targetId);
  assert.deepEqual((await repository.listSettlementStates([reviewed.id, saved.id], { billDates: [day] }))
    .map((state) => [state.ruleId, state.resettleReason]).sort(), [[reviewed.id, "current_binding"], [saved.id, "current_binding"]].sort());
  assert.equal((await repository.getRule(reviewed.id, { includeArchived: true })).keyIssue, null);
});

contract("rebinding a stopped rotation preserves its close day and the gap before the new start atomically", async ({ repository, fixture }) => {
  const start = Date.UTC(2026, 0, 10, 9), stop = Date.UTC(2026, 0, 11, 12);
  const endMs = Date.UTC(2026, 0, 12), restart = Date.UTC(2026, 0, 14, 9);
  const a = await fixture.createRule();
  const [b] = await repository.regroupRules([a], [{ ...a, tokenId: fixture.token(1) }], { rotationAtMs: start });
  await repository.archiveRule(b.id, { now: stop, optout: true });
  const stored = () => repository.getRule(b.id, { includeArchived: true });
  const before = await stored();
  const stoppedPredecessors = [{ id: b.id, endMs }];
  let targetId;
  const resume = (reason, guard) => repository.regroupRules([], [b], { rotationAtMs: restart, stoppedPredecessors, clearOptouts: true, guard,
    enqueueRotation: async (tx, { boundary, previous, saved, stoppedPredecessors: closed }) => {
      assert.deepEqual([boundary, previous, closed], [restart, [], stoppedPredecessors]);
      targetId = saved[0].id;
      await tx.requestResettle(b.id, ["2026-01-11"], { reason: "current_binding" });
      await tx.requestResettle(targetId, ["2026-01-14"], { reason });
    } });
  await assert.rejects(resume("current_binding", () => { throw new Error("stale preview"); }), /stale preview/);
  assert.equal(targetId, undefined);
  assert.deepEqual(await stored(), before);
  await assert.rejects(resume("x".repeat(25)), { code: "ER_DATA_TOO_LONG" });
  assert.deepEqual(await stored(), before);
  assert.equal(await repository.getRule(targetId, { includeArchived: true }), null);
  assert.equal((await repository.listChannelOptouts(b.ownStationId)).length, 1);
  const [current] = await resume("current_binding");
  assert.deepEqual([(await stored()).archivedAtMs, (await stored()).rotationEndMs,
    current.rotationStartMs, current.historyFromMs], [stop, endMs, restart, restart]);
  assert.equal((await repository.listChannelOptouts(b.ownStationId)).length, 0);
  assert.equal((await repository.getRule(a.id, { includeArchived: true })).rotationEndMs, start);
  const states = await repository.listSettlementStates([a.id, b.id, current.id]);
  assert.deepEqual(states.map(({ ruleId, billDate }) => [ruleId, billDate]).sort(), [[b.id, "2026-01-11"], [current.id, "2026-01-14"]].sort());
  await assert.rejects(resume("current_binding"), { code: "STALE_SCOPE" });
});

contract("rotation splits every source scope at one cut; correction merges the new scopes without reaching into the original period", async ({ repository, fixture }) => {
  const cut = Date.UTC(2026, 0, 10, 13);
  const a = await fixture.createRule({ channels: [{ channelId: fixture.channel(1), name: "A" }, { channelId: fixture.channel(2), name: "B" }] });
  const b = await fixture.createRule({ tokenId: fixture.token(2), channels: [{ channelId: fixture.channel(3), name: "C" }] });
  const rotated = await repository.regroupRules([a, b], [{ ...a, channels: a.channels.slice(0, 1) }, { ...b, channels: [a.channels[1], ...b.channels] }], { rotationAtMs: cut });
  for (const old of [a, b]) assert.equal((await repository.getRule(old.id, { includeArchived: true })).rotationEndMs, cut);
  for (const rule of rotated) assert.deepEqual([rule.rotationStartMs, rule.historyFromMs], [cut, cut]);
  const [merged] = await repository.regroupRules(rotated, [{ ...b, channels: [...a.channels, ...b.channels] }], { historyFromMs: cut - DAY });
  assert.deepEqual([merged.rotationStartMs, merged.historyFromMs], [cut, cut]);
  for (const old of [a, b]) assert.equal((await repository.getRule(old.id, { includeArchived: true })).rotationEndMs, cut);
});

contract("correction swaps two occupied Keys at their latest shared start and keeps the earlier interval and the empty interval's ledger", async ({ repository, fixture }) => {
  const firstCut = Date.UTC(2026, 0, 10, 11), commonCut = firstCut + 3 * DAY;
  const oldA = await fixture.createRule();
  const oldB = await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(2), name: "B" }] });
  const [a] = await repository.regroupRules([oldA], [oldA], { rotationAtMs: firstCut });
  const [b] = await repository.regroupRules([oldB], [oldB], { rotationAtMs: commonCut });
  const day = Date.UTC(2026, 0, 14), window = { preset: "yesterday", timezone: "UTC", startMs: day, endMs: day + DAY };
  const [segment] = await repository.listSegments(b.id), fingerprint = await fixture.fingerprint(b.id);
  const snapshot = billingSnapshot({ rule: b, segment, fingerprint, window, generatedAt: "2026-01-15T01:00:00Z" });
  assert.equal(await repository.saveSnapshotsForScope(b.id, fingerprint, [], { ledger: settlement(snapshot) }), true);
  const before = await repository.latestLedgerEntry(b.id, window);
  const [forA, forB] = await repository.regroupRules([a, b], [{ ...b, channels: a.channels }, { ...a, channels: b.channels }], { historyFromMs: firstCut });
  for (const rule of [forA, forB]) assert.deepEqual([rule.rotationStartMs, rule.historyFromMs], [commonCut, commonCut]);
  const read = (rule) => repository.getRule(rule.id, { includeArchived: true });
  assert.deepEqual([(await read(a)).rotationStartMs, (await read(a)).rotationEndMs], [firstCut, commonCut]);
  assert.deepEqual([(await read(b)).rotationStartMs, (await read(b)).rotationEndMs], [commonCut, commonCut]);
  assert.deepEqual(await repository.latestLedgerEntry(b.id, window), before);
  assert.equal(await repository.saveSnapshotsForScope(b.id, await fixture.fingerprint(b.id, { includeArchived: true }), [], { archived: true, ledger: settlement(snapshot) }), false);
  assert.deepEqual([(await repository.findTokenConflict(a.upstreamStationId, a.tokenId)).ruleId,
    (await repository.findTokenConflict(b.upstreamStationId, b.tokenId)).ruleId], [forB.id, forA.id]);
});

contract("verified single-group correction keeps its rule and historical rows, with no operation segments", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ billingPolicy: "immediate", canonicalKey: `key-${fixture.tag}-single`, channels: [{ channelId: fixture.channel(1), name: "A" }] });
  const count = (await repository.listSegments(rule.id)).length;
  const proof = { source: "own_channel_keys", channelIds: [fixture.channel(1)] };
  const [changed] = await repository.regroupRules([rule], [{ ...rule, tokenId: fixture.token(2), canonicalKey: `key-${fixture.tag}-new`, keyVerification: proof, sourceBinding: {} }]);
  assert.equal(changed.id, rule.id); assert.equal(changed.tokenId, fixture.token(2));
  assert.equal((await repository.listSegments(rule.id)).length, count);
  assert.deepEqual(changed.keyVerification, proof);
  await repository.recordKeyVerification(changed, { ...proof, etag: "fresh-source" });
  const saved = await repository.getRule(rule.id);
  assert.equal(saved.keyVerification.etag, "fresh-source"); assert.equal(saved.scopeVersion, changed.scopeVersion);
});

// ---- 规则：创建、读取、列表 ----

contract("extendHistory preserves creation and financial scope, and only moves the requested history earlier", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ billingPolicy: "immediate", costCoverage: "complete" });
  const first = Date.now() - 5 * DAY, earlier = first - DAY;
  const extended = await repository.extendHistory(rule.id, first);
  assert.equal(extended.historyFromMs, first);
  assert.equal(extended.createdAt, rule.createdAt);
  assert.equal(extended.billingEffectiveFrom, rule.billingEffectiveFrom);
  assert.equal(extended.scopeVersion, rule.scopeVersion);
  assert.equal((await repository.extendHistory(rule.id, first + DAY)).historyFromMs, first);
  assert.equal((await repository.extendHistory(rule.id, earlier)).historyFromMs, earlier);
  assert.deepEqual((await repository.getRule(rule.id)).channels, rule.channels);
});

contract("createRule stores the rule, name-ordered channels and one operator-confirmed segment", async ({ repository, fixture }) => {
  const before = Date.now();
  // 排序规则不区分大小写和重音：alpha 与 Alpha 并列时按渠道编号，Ångström 排在 alpha 与 beta 之间。
  const rule = await fixture.createRule({
    initialRatio: 1.5,
    channels: [
      { channelId: fixture.channel(2), name: "beta" },
      { channelId: fixture.channel(3), name: "Alpha" },
      { channelId: fixture.channel(1), name: "alpha" },
      { channelId: fixture.channel(4), name: "Ångström" },
    ],
  });
  const after = Date.now();
  assert.match(rule.id, /^rr_/);
  assert.ok(rule.boundAtMs >= before && rule.boundAtMs <= after, "建绑定时记下绑定时刻（一个渠道一天的收入记在最后绑上的那条上）");
  assert.deepEqual({ ...rule, id: null, createdAt: null, updatedAt: null, boundAtMs: null }, {
    id: null, upstreamStationId: fixture.station("up"), ownStationId: fixture.station("own"), tokenId: fixture.token(),
    tokenName: `Contract ${fixture.tag}`, fixedGroup: "default", timezone: "UTC", enabled: true,
    billingPolicy: "legacy-v3", scopeVersion: 1, billingEffectiveFrom: null, costCoverage: "unknown", provider: null, canonicalKey: null,
    keyIssue: null, keyIdle: null,
    sourceBinding: null, ownSource: null, coverageDeclaration: { answer: "unknown", otherUse: null, uncoveredOwnChannelIds: [] },
    archivedAt: null, archivedAtMs: null, accountingFloorMs: null, boundAtMs: null, createdAt: null, updatedAt: null,
    channels: [
      { channelId: fixture.channel(1), name: "alpha", state: null, stateObservedAt: null, stateChangedAt: null },
      { channelId: fixture.channel(3), name: "Alpha", state: null, stateObservedAt: null, stateChangedAt: null },
      { channelId: fixture.channel(4), name: "Ångström", state: null, stateObservedAt: null, stateChangedAt: null },
      { channelId: fixture.channel(2), name: "beta", state: null, stateObservedAt: null, stateChangedAt: null },
    ],
  });
  assert.equal(typeof rule.createdAt, "string");
  assert.equal(typeof rule.updatedAt, "string");
  assert.deepEqual(await repository.getRule(rule.id), rule);
  assert.equal(await repository.getRule(`rr_missing${fixture.tag}`), null);

  const segments = await repository.listSegments(rule.id);
  assert.equal(segments.length, 1);
  const [segment] = segments;
  assert.match(segment.id, /^rs_/);
  assert.deepEqual({ ...segment, id: null, ratioObservedAt: null, detectedAt: null }, {
    id: null, ruleId: rule.id, group: "default", ratio: 1.5, ratioObservedAt: null, ratioSource: "group_catalog",
    effectiveFrom: EFFECTIVE_FROM, effectiveTo: null, detectedAt: null, timingSource: "operator_confirmed",
  });
  assert.ok(segment.ratioObservedAt >= before && segment.ratioObservedAt <= after);
  assert.ok(segment.detectedAt >= before && segment.detectedAt <= after);
});

contract("createRule applies the immediate policy and leaves a ratio-less segment unobserved", async ({ repository, fixture }) => {
  const before = Date.now();
  const rule = await fixture.createRule({ billingPolicy: "immediate", initialEffectiveFromMs: undefined });
  assert.equal(rule.billingPolicy, "immediate");
  assert.equal(rule.scopeVersion, 1);
  // 确认即生效：生效时刻就是创建时刻。
  assert.ok(rule.billingEffectiveFrom >= before && rule.billingEffectiveFrom <= Date.now());
  const [segment] = await repository.listSegments(rule.id);
  assert.equal(segment.effectiveFrom, 0);
  assert.equal(segment.ratio, null);
  assert.equal(segment.ratioObservedAt, null);
  assert.equal(segment.ratioSource, null);
});

contract("listRules hides archived rules, lists enabled rules first, and disabled rules reserve no keys", async ({ repository, fixture }) => {
  const enabled = await fixture.createRule({ channels: [{ channelId: fixture.channel(2), name: "zeta" }, { channelId: fixture.channel(1), name: "Eta" }] });
  // 与 enabled 同一 Key、同一本站渠道：停用规则不占用唯一键，所以可以建出来。
  const disabled = await fixture.createRule({ enabled: false, channels: [{ channelId: fixture.channel(2), name: "zeta" }] });
  const archived = await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(3), name: "archived" }] });
  assert.equal(disabled.enabled, false);
  assert.equal(await repository.archiveRule(archived.id), true);

  assert.deepEqual((await fixture.mine()).map((rule) => rule.id), [enabled.id, disabled.id]);
  const listed = (await fixture.mine()).find((rule) => rule.id === enabled.id);
  assert.deepEqual(listed.channels.map((channel) => channel.name), ["Eta", "zeta"]);
  assert.deepEqual(listed, await repository.getRule(enabled.id));

  const withArchived = await fixture.mine({ includeArchived: true });
  assert.equal(withArchived[0].id, enabled.id);
  assert.deepEqual(withArchived.slice(1).map((rule) => rule.id).sort(), [disabled.id, archived.id].sort());
  assert.equal(await repository.getRule(archived.id), null);
  const stored = await repository.getRule(archived.id, { includeArchived: true });
  assert.equal(stored.enabled, false);
  assert.equal(typeof stored.archivedAt, "string");
  assert.deepEqual(stored.channels.map((channel) => channel.channelId), [fixture.channel(3)]);
});

contract("createRule rejects duplicate active keys and invalid columns without leaving rows", async ({ repository, fixture }) => {
  await fixture.createRule({ tokenId: fixture.token(0), channels: [{ channelId: fixture.channel(1), name: "one" }] });
  const otherOwn = fixture.station("own2");
  await assert.rejects(fixture.createRule({ tokenId: fixture.token(0), ownStationId: otherOwn, channels: [{ channelId: fixture.channel(2), name: "two" }] }),
    { code: "ER_DUP_ENTRY", errno: 1062 });
  // 唯一键按 utf8mb4_0900_ai_ci 比较，只差大小写的站点编号视为同一个 Key。
  await assert.rejects(fixture.createRule({ upstreamStationId: fixture.station("up").toUpperCase(), tokenId: fixture.token(0), ownStationId: otherOwn,
    channels: [{ channelId: fixture.channel(2), name: "two" }] }), { code: "ER_DUP_ENTRY", errno: 1062 });
  await assert.rejects(fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(1), name: "one again" }] }),
    { code: "ER_DUP_ENTRY", errno: 1062 });
  await assert.rejects(fixture.createRule({ tokenId: fixture.token(2), tokenName: undefined }), { code: "ER_BAD_NULL_ERROR", errno: 1048 });
  await assert.rejects(fixture.createRule({ tokenId: fixture.token(3), fixedGroup: "g".repeat(161) }), { code: "ER_DATA_TOO_LONG", errno: 1406 });
  // 不同本站可以复用同一渠道编号。
  const sameChannelOtherOwn = await fixture.createRule({ tokenId: fixture.token(4), ownStationId: otherOwn, channels: [{ channelId: fixture.channel(1), name: "one" }] });
  assert.equal(sameChannelOtherOwn.ownStationId, otherOwn);

  const tokens = (await repository.listRules({ includeArchived: true }))
    .filter((rule) => rule.upstreamStationId.toLowerCase() === fixture.station("up")).map((rule) => rule.tokenId).sort();
  assert.deepEqual(tokens, [fixture.token(0), fixture.token(4)].sort());
});

// ---- 冲突查询 ----

contract("findChannelConflicts matches enabled rules within the same own station and honours exclusion", async ({ repository, fixture }) => {
  const c1 = fixture.channel(1), c2 = fixture.channel(2);
  const main = await fixture.createRule({ tokenId: fixture.token(0), tokenName: "Main", fixedGroup: "vip",
    channels: [{ channelId: c1, name: "one" }, { channelId: c2, name: "two" }] });
  await fixture.createRule({ tokenId: fixture.token(1), enabled: false, channels: [{ channelId: c1, name: "one" }] });
  const elsewhere = await fixture.createRule({ tokenId: fixture.token(2), tokenName: "Elsewhere", ownStationId: fixture.station("own2"),
    channels: [{ channelId: c1, name: "one" }] });
  const archived = await fixture.createRule({ tokenId: fixture.token(3), ownStationId: fixture.station("own3"), channels: [{ channelId: c2, name: "two" }] });
  await repository.archiveRule(archived.id);

  const scope = { ownStationId: main.ownStationId };
  assert.deepEqual(await repository.findChannelConflicts([], scope), []);
  assert.deepEqual(sortConflicts(await repository.findChannelConflicts([c1, c2], scope)), sortConflicts([
    { ruleId: main.id, tokenName: "Main", fixedGroup: "vip", channelId: c1 },
    { ruleId: main.id, tokenName: "Main", fixedGroup: "vip", channelId: c2 },
  ]));
  assert.deepEqual(await repository.findChannelConflicts([c1, c2], { ...scope, excludeRuleId: main.id }), []);
  assert.deepEqual(await repository.findChannelConflicts([c1, c2], { ownStationId: elsewhere.ownStationId }),
    [{ ruleId: elsewhere.id, tokenName: "Elsewhere", fixedGroup: "default", channelId: c1 }]);
  assert.deepEqual(await repository.findChannelConflicts([c1, c2], { ownStationId: archived.ownStationId }), []);
  assert.deepEqual(await repository.findChannelConflicts([fixture.channel(9)], scope), []);
});

contract("findTokenConflict ignores disabled, archived and excluded rules", async ({ repository, fixture }) => {
  const upstream = fixture.station("up");
  const active = await fixture.createRule({ tokenName: "Active", fixedGroup: "vip" });
  await fixture.createRule({ enabled: false, ownStationId: fixture.station("own2") });
  assert.deepEqual(await repository.findTokenConflict(upstream, fixture.token()), { ruleId: active.id, tokenName: "Active", fixedGroup: "vip" });
  // 站点编号按不区分大小写的排序规则比较。
  assert.deepEqual(await repository.findTokenConflict(upstream.toUpperCase(), fixture.token()), { ruleId: active.id, tokenName: "Active", fixedGroup: "vip" });
  assert.equal(await repository.findTokenConflict(upstream, fixture.token(), { excludeRuleId: active.id }), null);
  assert.equal(await repository.findTokenConflict(upstream, fixture.token(1)), null);
  assert.equal(await repository.archiveRule(active.id), true);
  assert.equal(await repository.findTokenConflict(upstream, fixture.token()), null);
});

// ---- 规则修改 ----

contract("updateRule keeps surviving channel rows with their status, replaces the rest and bumps the scope version", async ({ repository, fixture }) => {
  const c1 = fixture.channel(1), c2 = fixture.channel(2), c3 = fixture.channel(3);
  const rule = await fixture.createRule({ channels: [{ channelId: c1, name: "One" }, { channelId: c2, name: "Two" }] });
  await repository.updateChannelStates(rule.id, [{ channelId: c1, state: "enabled" }, { channelId: c2, state: "disabled" }], EFFECTIVE_FROM + HOUR);
  assert.equal((await repository.getRule(rule.id)).channels[0].state, "enabled");

  const before = Date.now();
  const updated = await repository.updateRule(rule.id, { channels: [{ channelId: c1, name: "One renamed" }, { channelId: c3, name: "Three" }] });
  assert.deepEqual(updated.channels, [
    { channelId: c1, name: "One renamed", state: "enabled", stateObservedAt: EFFECTIVE_FROM + HOUR, stateChangedAt: EFFECTIVE_FROM + HOUR },
    { channelId: c3, name: "Three", state: null, stateObservedAt: null, stateChangedAt: null },
  ]);
  assert.equal(updated.billingPolicy, "immediate");
  assert.equal(updated.scopeVersion, 2);
  assert.ok(updated.billingEffectiveFrom >= before && updated.billingEffectiveFrom <= Date.now());
  // 移除的渠道连同状态一起删掉，重新加回来时从空状态开始。
  const readded = await repository.updateRule(rule.id, { channels: [{ channelId: c1, name: "One renamed" }, { channelId: c2, name: "Two" }, { channelId: c3, name: "Three" }] });
  assert.deepEqual(readded.channels.find((channel) => channel.channelId === c2), { channelId: c2, name: "Two", state: null, stateObservedAt: null, stateChangedAt: null });
  assert.equal(readded.scopeVersion, 3);
  assert.equal(updated.tokenName, rule.tokenName);

  // 只改名称不改范围：策略和版本保持不变。
  const renamed = await repository.updateRule(rule.id, { tokenName: "Renamed" });
  assert.equal(renamed.tokenName, "Renamed");
  assert.equal(renamed.scopeVersion, 3);
  assert.equal(renamed.billingEffectiveFrom, readded.billingEffectiveFrom);

  await assert.rejects(repository.updateRule(`rr_missing${fixture.tag}`, { tokenName: "x" }), notFound);
  const archived = await fixture.createRule({ tokenId: fixture.token(5), channels: [{ channelId: fixture.channel(5), name: "Five" }] });
  await repository.archiveRule(archived.id);
  await assert.rejects(repository.updateRule(archived.id, { tokenName: "x" }), notFound);
});

contract("updateRule rolls back the rule and the deleted channel set on a duplicate channel key", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ channels: [{ channelId: fixture.channel(1), name: "One" }] });
  await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(9), name: "Taken" }] });
  await assert.rejects(repository.updateRule(rule.id, { tokenName: "Changed", channels: [{ channelId: fixture.channel(1), name: "One" }, { channelId: fixture.channel(9), name: "Taken" }] }),
    { code: "ER_DUP_ENTRY", errno: 1062 });
  const after = await repository.getRule(rule.id);
  assert.equal(after.tokenName, rule.tokenName);
  assert.equal(after.scopeVersion, 1);
  assert.equal(after.billingPolicy, "legacy-v3");
  assert.deepEqual(after.channels, rule.channels);
});

contract("appendChannels keeps existing members with their status, and a failing guard rolls everything back", async ({ repository, fixture }) => {
  const c1 = fixture.channel(1), c2 = fixture.channel(2), c3 = fixture.channel(3);
  const rule = await fixture.createRule({ channels: [{ channelId: c1, name: "One" }] });
  await repository.updateChannelStates(rule.id, [{ channelId: c1, state: "enabled" }], EFFECTIVE_FROM + HOUR);
  const appended = await repository.appendChannels(rule.id, [{ channelId: c2, name: "Two" }]);
  assert.deepEqual(appended.channels, [
    { channelId: c1, name: "One", state: "enabled", stateObservedAt: EFFECTIVE_FROM + HOUR, stateChangedAt: EFFECTIVE_FROM + HOUR },
    { channelId: c2, name: "Two", state: null, stateObservedAt: null, stateChangedAt: null },
  ]);
  assert.equal(appended.scopeVersion, 2);

  let calls = 0;
  const guard = () => {
    calls += 1;
    if (calls === 2) throw new Error("contract guard");
  };
  await assert.rejects(repository.appendChannels(rule.id, [{ channelId: c3, name: "Three" }], {}, { guard }), /contract guard/);
  assert.equal(calls, 2);
  const after = await repository.getRule(rule.id);
  assert.deepEqual(after.channels.map((channel) => channel.channelId), [c1, c2]);
  assert.equal(after.scopeVersion, 2);
});

// ---- 身份锚定 ----

contract("anchorRuleIdentity returns null for a missing rule, an archived rule or a stale fingerprint", async ({ repository, fixture }) => {
  const identity = { provider: "newapi", canonicalKey: `ck-${fixture.tag}`, ownSource: fixture.ownSource() };
  const rule = await fixture.createRule();
  const fingerprint = await fixture.fingerprint(rule.id);
  assert.equal(await repository.anchorRuleIdentity(`rr_missing${fixture.tag}`, identity, { expectedScopeFingerprint: fingerprint, allowInitialAnchoring: true }), null);
  assert.equal(await repository.anchorRuleIdentity(rule.id, identity, { expectedScopeFingerprint: "stale", allowInitialAnchoring: true }), null);
  assert.deepEqual(await repository.getRule(rule.id), rule);
  await repository.archiveRule(rule.id);
  assert.equal(await repository.anchorRuleIdentity(rule.id, identity, { expectedScopeFingerprint: fingerprint, allowInitialAnchoring: true }), null);
});

contract("anchorRuleIdentity anchors an unobserved legacy rule only with initial anchoring allowed", async ({ repository, fixture }) => {
  const identity = { provider: "newapi", canonicalKey: `ck-${fixture.tag}`, ownSource: fixture.ownSource() };
  const rule = await fixture.createRule();
  const fingerprint = await fixture.fingerprint(rule.id);
  await assert.rejects(repository.anchorRuleIdentity(rule.id, identity, { expectedScopeFingerprint: fingerprint }), { code: "LEGACY_IDENTITY_UNVERIFIED" });
  assert.deepEqual(await repository.getRule(rule.id), rule);

  const anchored = await repository.anchorRuleIdentity(rule.id, identity, { expectedScopeFingerprint: fingerprint, allowInitialAnchoring: true });
  assert.equal(anchored.provider, "newapi");
  assert.equal(anchored.canonicalKey, identity.canonicalKey);
  assert.deepEqual(anchored.ownSource, { ...identity.ownSource, accountId: String(identity.ownSource.accountId) });
  assert.deepEqual(anchored.sourceBinding, {});
  assert.deepEqual(anchored.channels, rule.channels);
  assert.equal(anchored.scopeVersion, rule.scopeVersion);
  assert.deepEqual(await repository.getRule(rule.id), anchored);
  // 锚定只补身份，不改变核算口径。
  assert.equal(await fixture.fingerprint(rule.id), fingerprint);

  // 已有身份时同样的身份直接通过，换了本站来源或原始 Key 需要明确确认。
  assert.deepEqual(await repository.anchorRuleIdentity(rule.id, identity, { expectedScopeFingerprint: fingerprint }), anchored);
  await assert.rejects(repository.anchorRuleIdentity(rule.id, { ...identity, ownSource: fixture.ownSource("b") }, { expectedScopeFingerprint: fingerprint }),
    { code: "SOURCE_BINDING_UNCONFIRMED" });
  await assert.rejects(repository.anchorRuleIdentity(rule.id, { ...identity, canonicalKey: `ck-${fixture.tag}-other` }, { expectedScopeFingerprint: fingerprint }),
    { code: "SOURCE_BINDING_UNCONFIRMED" });
  assert.deepEqual(await repository.getRule(rule.id), anchored);
});

contract("anchorRuleIdentity rejects a changed canonical key on a keyed rule", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ canonicalKey: `ck-${fixture.tag}-a` });
  const fingerprint = await fixture.fingerprint(rule.id);
  await assert.rejects(repository.anchorRuleIdentity(rule.id, { provider: "newapi", canonicalKey: `ck-${fixture.tag}-b`, ownSource: fixture.ownSource() },
    { expectedScopeFingerprint: fingerprint, allowInitialAnchoring: true }), { code: "SOURCE_BINDING_UNCONFIRMED" });
  assert.deepEqual(await repository.getRule(rule.id), rule);
});

contract("anchorRuleIdentity trusts saved original evidence and refuses observed or contradicted legacy rules", async ({ repository, fixture }) => {
  const identity = { provider: "newapi", canonicalKey: `ck-${fixture.tag}`, ownSource: fixture.ownSource() };
  const window = { preset: "custom", startMs: EFFECTIVE_FROM, endMs: EFFECTIVE_FROM + DAY, timezone: "UTC" };
  const saveEvidence = async (rule, evidence) => {
    const [segment] = await repository.listSegments(rule.id);
    await repository.saveSnapshot(billingSnapshot({ rule, segment, fingerprint: await fixture.fingerprint(rule.id), window,
      generatedAt: "2023-11-15T22:13:20.000Z", evidence: { ...reconciliationRuleEvidence(rule, UPSTREAM_IDENTITY), ...evidence } }));
  };

  // 状态已被观察过：即使允许初次锚定也拒绝。
  const observed = await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(1), name: "one" }] });
  await repository.updateChannelStates(observed.id, [{ channelId: fixture.channel(1), state: "enabled" }], EFFECTIVE_FROM + HOUR);
  await assert.rejects(repository.anchorRuleIdentity(observed.id, identity, { expectedScopeFingerprint: await fixture.fingerprint(observed.id), allowInitialAnchoring: true }),
    { code: "LEGACY_IDENTITY_UNVERIFIED" });

  // 已有账单记录但原始身份对不上：拒绝。
  const contradicted = await fixture.createRule({ tokenId: fixture.token(2), channels: [{ channelId: fixture.channel(2), name: "two" }] });
  await saveEvidence(contradicted, { canonicalKey: `ck-${fixture.tag}-other`, ownSource: identity.ownSource });
  await assert.rejects(repository.anchorRuleIdentity(contradicted.id, identity, { expectedScopeFingerprint: await fixture.fingerprint(contradicted.id), allowInitialAnchoring: true }),
    { code: "LEGACY_IDENTITY_UNVERIFIED" });
  assert.equal((await repository.getRule(contradicted.id)).canonicalKey, null);

  // 账单记录里的原始身份一致：不需要初次锚定许可。
  const proven = await fixture.createRule({ tokenId: fixture.token(3), channels: [{ channelId: fixture.channel(3), name: "three" }] });
  await saveEvidence(proven, { canonicalKey: identity.canonicalKey, ownSource: { ...identity.ownSource, accountId: String(identity.ownSource.accountId) } });
  const anchored = await repository.anchorRuleIdentity(proven.id, identity, { expectedScopeFingerprint: await fixture.fingerprint(proven.id) });
  assert.equal(anchored.canonicalKey, identity.canonicalKey);
  assert.equal(anchored.ownSource.namespaceKey, identity.ownSource.namespaceKey);
});

// ---- 分段 ----


contract("observeKeyName only updates the verified Key name and remembers ID billing without changing accounting segments", async ({ repository, fixture }) => {
  const canonicalKey = `rename-${fixture.tag}`;
  const rule = await fixture.createRule({ canonicalKey });
  const segments = await repository.listSegments(rule.id);
  const observation = { canonicalKey, tokenId: rule.tokenId, previousName: rule.tokenName, tokenName: "renamed",
    keyNameHistory: { [canonicalKey]: { names: [rule.tokenName, "renamed"], currentName: "renamed", observedAt: 123 } } };
  assert.equal(await repository.observeKeyName(rule.id, { ...observation, canonicalKey: "other-account" }), false);
  assert.equal(await repository.observeKeyName(rule.id, { ...observation, tokenId: rule.tokenId + 1 }), false);
  assert.equal(await repository.observeKeyName(rule.id, { ...observation, previousName: "stale" }), false);
  assert.deepEqual(await repository.getRule(rule.id), rule);
  assert.equal(await repository.observeKeyName(rule.id, observation), true);
  const renamed = await repository.getRule(rule.id);
  assert.deepEqual([renamed.tokenId, renamed.tokenName, renamed.keyNameHistory], [rule.tokenId, "renamed", observation.keyNameHistory]);
  for (const field of ["canonicalKey", "billingPolicy", "scopeVersion", "billingEffectiveFrom", "boundAtMs", "accountingFloorMs", "fixedGroup"]) assert.deepEqual(renamed[field], rule[field]);
  assert.deepEqual(await repository.listSegments(rule.id), segments);
  assert.equal(await repository.observeKeyName(rule.id, observation), false, "旧的并发观察不能覆盖新名字");
  await repository.archiveRule(rule.id);
  assert.equal(await repository.observeKeyName(rule.id, { ...observation, previousName: "renamed" }), false);
});


// ---- 渠道状态与归档 ----

contract("updateChannelStates records status, observation time and the time the status last changed", async ({ repository, fixture }) => {
  const c1 = fixture.channel(1), c2 = fixture.channel(2);
  const rule = await fixture.createRule({ channels: [{ channelId: c1, name: "A" }, { channelId: c2, name: "B" }] });
  const t1 = EFFECTIVE_FROM + HOUR, t2 = EFFECTIVE_FROM + 2 * HOUR, t3 = EFFECTIVE_FROM + 3 * HOUR;
  await repository.updateChannelStates(rule.id, [{ channelId: c1, state: "enabled" }, { channelId: c2, state: "disabled" }, { channelId: fixture.channel(9), state: "enabled" }], t1);
  assert.deepEqual((await repository.getRule(rule.id)).channels, [
    { channelId: c1, name: "A", state: "enabled", stateObservedAt: t1, stateChangedAt: t1 },
    { channelId: c2, name: "B", state: "disabled", stateObservedAt: t1, stateChangedAt: t1 },
  ]);
  await repository.updateChannelStates(rule.id, [{ channelId: c1, state: "disabled" }], t2);
  // 状态不变只刷新观测时间，变化时刻保持上一次变化的时间。
  await repository.updateChannelStates(rule.id, [{ channelId: c1, state: "disabled" }, { channelId: c2, state: "disabled" }], t3);
  assert.deepEqual((await repository.getRule(rule.id)).channels, [
    { channelId: c1, name: "A", state: "disabled", stateObservedAt: t3, stateChangedAt: t2 },
    { channelId: c2, name: "B", state: "disabled", stateObservedAt: t3, stateChangedAt: t1 },
  ]);
  const listed = (await fixture.mine()).find((item) => item.id === rule.id);
  assert.deepEqual(listed.channels, (await repository.getRule(rule.id)).channels);

  await assert.rejects(repository.updateChannelStates(`rr_missing${fixture.tag}`, [{ channelId: c1, state: "enabled" }], t3), notFound);
  await repository.archiveRule(rule.id);
  await assert.rejects(repository.updateChannelStates(rule.id, [{ channelId: c1, state: "enabled" }], t3), notFound);
});

contract("archiveRule archives once and releases the token and channel keys", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  assert.equal(await repository.archiveRule(`rr_missing${fixture.tag}`), false);
  assert.equal(await repository.archiveRule(rule.id), true);
  assert.equal(await repository.archiveRule(rule.id), false);
  assert.equal(await repository.getRule(rule.id), null);
  const archived = await repository.getRule(rule.id, { includeArchived: true });
  assert.equal(archived.enabled, false);
  assert.equal(typeof archived.archivedAt, "string");
  assert.deepEqual(archived.channels, rule.channels);
  const reused = await fixture.createRule();
  assert.notEqual(reused.id, rule.id);
  assert.equal(reused.tokenId, rule.tokenId);
  assert.deepEqual(reused.channels.map((channel) => channel.channelId), rule.channels.map((channel) => channel.channelId));
  assert.deepEqual((await fixture.mine()).map((item) => item.id), [reused.id]);
});

// ---- 快照 ----

contract("saveSnapshot upserts values but keeps the first segment, window kind and window start", async ({ repository, fixture, inspect }) => {
  const rule = await fixture.createRule();
  const snapshotKey = `contract-legacy-${fixture.tag}`;
  const legacySource = (profitUsd) => ({ recordType: "confirmed", billingSource: RECONCILIATION_BILLING_SOURCE,
    calculationVersion: RECONCILIATION_CALCULATION_VERSION, result: { calculation: { profitUsd } } });

  assert.equal(await repository.saveSnapshot({ ruleId: rule.id, segmentId: "seg-first", snapshotKey, windowKind: "yesterday", startMs: 1000, endMs: 2000,
    localDate: null, upstreamUsd: 1, healthCode: "READY", healthDetail: null, source: legacySource(1) }), true);
  if (inspect) {
    assert.deepEqual(await inspect(rule.id, snapshotKey), { segmentId: "seg-first", windowKind: "yesterday", windowStartMs: 1000, windowEndMs: 2000,
      upstreamUsd: 1, healthCode: "READY", healthDetail: null });
  }

  assert.equal(await repository.saveSnapshot({ ruleId: rule.id, segmentId: "seg-second", snapshotKey, windowKind: "custom", startMs: 1500, endMs: 2500,
    localDate: "2026-01-01", upstreamUsd: 2, healthCode: "PARTIAL", healthDetail: "second write", source: legacySource(2) }), true);
  if (inspect) {
    assert.deepEqual(await inspect(rule.id, snapshotKey), { segmentId: "seg-first", windowKind: "yesterday", windowStartMs: 1000, windowEndMs: 2500,
      upstreamUsd: 2, healthCode: "PARTIAL", healthDetail: "second write" });
  }

  // VARCHAR(300) 按字符计：300 个汉字可以保存，301 个字符报错且不改动已有行。
  const cjk = "账".repeat(300);
  await repository.saveSnapshot({ ruleId: rule.id, segmentId: "seg-third", snapshotKey, windowKind: "custom", startMs: 1500, endMs: 2500,
    upstreamUsd: 3, healthCode: "PARTIAL", healthDetail: cjk, source: legacySource(3) });
  await assert.rejects(repository.saveSnapshot({ ruleId: rule.id, snapshotKey, windowKind: "custom", startMs: 1500, endMs: 2600,
    upstreamUsd: 4, healthCode: "PARTIAL", healthDetail: "x".repeat(301), source: legacySource(4) }), { code: "ER_DATA_TOO_LONG", errno: 1406 });
  await assert.rejects(repository.saveSnapshot({ ruleId: rule.id, snapshotKey: `${snapshotKey}-long`, windowKind: "custom", startMs: 1500, endMs: 2600,
    healthCode: "PARTIAL", healthDetail: "x".repeat(301), source: legacySource(4) }), { code: "ER_DATA_TOO_LONG", errno: 1406 });
  await assert.rejects(repository.saveSnapshot({ ruleId: rule.id, snapshotKey: `${snapshotKey}-null`, windowKind: "custom", startMs: 1500, endMs: 2600,
    healthCode: null, source: legacySource(4) }), { code: "ER_BAD_NULL_ERROR", errno: 1048 });
  if (inspect) {
    assert.deepEqual(await inspect(rule.id, snapshotKey), { segmentId: "seg-first", windowKind: "yesterday", windowStartMs: 1000, windowEndMs: 2500,
      upstreamUsd: 3, healthCode: "PARTIAL", healthDetail: cjk });
    assert.equal(await inspect(rule.id, `${snapshotKey}-long`), null);
    assert.equal(await inspect(rule.id, `${snapshotKey}-null`), null);
  }
});


contract("saveSnapshotsForScope skips records older than the saved one of the same type", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 0, 10);
  const save = (endHours, generatedAt, profitUsd) => repository.saveSnapshotsForScope(rule.id, fingerprint, [billingSnapshot({ rule, segment, fingerprint,
    window: { preset: "today", startMs: day, endMs: day + endHours * HOUR, timezone: "UTC" }, recordType: "observation", generatedAt, profitUsd })]);
  const latest = async () => {
    const found = await repository.latestObservation(rule.id, { preset: "today", startMs: day, endMs: day + DAY, timezone: "UTC" }, fingerprint);
    return [found.generatedAt, found.result.calculation.differenceUsd, found.result.window.endMs];
  };

  assert.equal(await save(6, "2026-01-10T06:00:00.000Z", 6), true);
  assert.deepEqual(await latest(), ["2026-01-10T06:00:00.000Z", 6, day + 6 * HOUR]);
  // 窗口更早的记录即使生成时间更新也跳过；同一窗口按生成时间取新。
  assert.equal(await save(4, "2026-01-10T07:00:00.000Z", 4), true);
  assert.deepEqual(await latest(), ["2026-01-10T06:00:00.000Z", 6, day + 6 * HOUR]);
  assert.equal(await save(6, "2026-01-10T05:00:00.000Z", 5), true);
  assert.deepEqual(await latest(), ["2026-01-10T06:00:00.000Z", 6, day + 6 * HOUR]);
  assert.equal(await save(6, "2026-01-10T06:30:00.000Z", 7), true);
  assert.deepEqual(await latest(), ["2026-01-10T06:30:00.000Z", 7, day + 6 * HOUR]);
  assert.equal(await save(8, "2026-01-10T08:00:00.000Z", 8), true);
  assert.deepEqual(await latest(), ["2026-01-10T08:00:00.000Z", 8, day + 8 * HOUR]);
});

contract("latestObservation picks the newest matching observation; latestSuccessfulResult only returns settled whole days", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 0, 12);
  const window = { preset: "today", startMs: day, endMs: day + 6 * HOUR, timezone: "UTC" };
  const query = (endMs, scope = fingerprint) => ({ preset: "today", startMs: day, endMs, timezone: "UTC", scope });
  const confirmed = (q) => repository.latestSuccessfulResult(rule.id, { preset: q.preset, startMs: q.startMs, endMs: q.endMs, timezone: q.timezone }, q.scope);
  const observed = (q) => repository.latestObservation(rule.id, { preset: q.preset, startMs: q.startMs, endMs: q.endMs, timezone: q.timezone }, q.scope);

  await assert.rejects(repository.latestSuccessfulResult(rule.id, window, ""), /成功账单查询必须指定核算口径/);
  await assert.rejects(repository.latestObservation(rule.id, window, null), /成功账单查询必须指定核算口径/);
  assert.equal(await confirmed(query(day + DAY)), null);

  // 旧版本把今天的半天也写成过 confirmed：不是已结束的自然日，不算结账记录。
  await repository.saveSnapshot(billingSnapshot({ rule, segment, fingerprint, window, generatedAt: "2026-01-12T06:00:00.000Z", profitUsd: 2 }));
  await repository.saveSnapshot(billingSnapshot({ rule, segment, fingerprint, window, recordType: "observation", generatedAt: "2026-01-12T06:00:01.000Z", profitUsd: 3 }));
  assert.equal(await confirmed(query(day + 8 * HOUR)), null);

  const observation = await observed(query(day + 8 * HOUR));
  assert.equal(observation.generatedAt, "2026-01-12T06:00:01.000Z");
  assert.deepEqual(observation.result.window, window);
  assert.equal(observation.result.lastSuccessfulWindow, null);
  assert.deepEqual(observation.result.calculation, { differenceUsd: 3, profitUsd: null, riskDifferenceUsd: 3, marginRate: 0.5 });

  // 行上的窗口结束晚于查询窗口、口径不同、时区不同都查不到；today 取不晚于查询结束的最新一条。
  assert.equal(await observed(query(day + 5 * HOUR)), null);
  assert.equal(await observed(query(day + 8 * HOUR, "other-fingerprint")), null);
  assert.equal(await repository.latestObservation(rule.id, { ...window, endMs: day + 8 * HOUR, timezone: "Asia/Shanghai" }, fingerprint), null);
  await repository.saveSnapshot(billingSnapshot({ rule, segment, segmentId: `seg-later-${fixture.tag}`, fingerprint, window: { ...window, endMs: day + 7 * HOUR },
    recordType: "observation", generatedAt: "2026-01-12T07:00:00.000Z", profitUsd: 5 }));
  assert.equal((await observed(query(day + 8 * HOUR))).result.calculation.differenceUsd, 5);
  assert.equal((await observed(query(day + 6.5 * HOUR))).result.calculation.differenceUsd, 3);

  // 已结束的自然日：结束时间必须完全一致；另一分段的更新记录胜出；利润未知的确认记录不算成功账单。
  const yesterday = { preset: "yesterday", startMs: day - DAY, endMs: day, timezone: "UTC" };
  await repository.saveSnapshot(billingSnapshot({ rule, segment, fingerprint, window: yesterday, generatedAt: "2026-01-12T00:15:00.000Z", profitUsd: 11 }));
  const success = await repository.latestSuccessfulResult(rule.id, yesterday, fingerprint);
  assert.equal(success.generatedAt, "2026-01-12T00:15:00.000Z");
  assert.deepEqual(success.result.window, yesterday);
  assert.deepEqual(success.result.requestedWindow, yesterday);
  assert.deepEqual(success.result.lastSuccessfulWindow, yesterday);
  assert.deepEqual(success.result.calculation, { differenceUsd: 11, profitUsd: 11, riskDifferenceUsd: null, marginRate: 0.5 });
  assert.equal(success.result.health.code, "READY");
  await repository.saveSnapshot(billingSnapshot({ rule, segment, segmentId: `seg-settle-${fixture.tag}`, fingerprint, window: yesterday, generatedAt: "2026-01-12T01:00:00.000Z", profitUsd: 12 }));
  await repository.saveSnapshot(billingSnapshot({ rule, segment, segmentId: `seg-null-${fixture.tag}`, fingerprint, window: yesterday, generatedAt: "2026-01-12T02:00:00.000Z", profitUsd: null }));
  assert.equal((await repository.latestSuccessfulResult(rule.id, yesterday, fingerprint)).result.calculation.profitUsd, 12);
  assert.equal(await repository.latestSuccessfulResult(rule.id, { ...yesterday, endMs: day + HOUR }, fingerprint), null);

  // 整天窗口但生成时还没结束（当天写下的）也不算。
  const fullToday = { preset: "custom", startMs: day, endMs: day + DAY, timezone: "UTC" };
  await repository.saveSnapshot(billingSnapshot({ rule, segment, fingerprint, window: fullToday, generatedAt: "2026-01-12T20:00:00.000Z", profitUsd: 9 }));
  assert.equal(await repository.latestSuccessfulResult(rule.id, fullToday, fingerprint), null);
});

contract("latestSettlement returns the newest settled confirmed record of the exact window, whatever its scope or preset", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const other = await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(2), name: "Other" }] });
  const [segment] = await repository.listSegments(rule.id);
  const [otherSegment] = await repository.listSegments(other.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 0, 12);
  const yesterday = { preset: "yesterday", startMs: day - DAY, endMs: day, timezone: "UTC" };
  const custom = { ...yesterday, preset: "custom" };
  const save = (overrides) => repository.saveSnapshot(billingSnapshot({ rule, segment, fingerprint, window: yesterday, ...overrides }));
  assert.equal(await repository.latestSettlement(rule.id, yesterday), null);

  // 观测记录、利润未知的确认记录、窗口结束前写下的确认记录、起止不同的窗口、别的规则都不算。
  await save({ recordType: "observation", generatedAt: "2026-01-12T03:00:00.000Z", profitUsd: 1 });
  await save({ segmentId: `seg-null-${fixture.tag}`, generatedAt: "2026-01-12T03:00:00.000Z", profitUsd: null });
  await save({ segmentId: `seg-early-${fixture.tag}`, generatedAt: "2026-01-11T23:00:00.000Z", profitUsd: 2 });
  await save({ segmentId: `seg-later-${fixture.tag}`, window: { ...custom, startMs: day - DAY + HOUR }, generatedAt: "2026-01-12T03:00:00.000Z", profitUsd: 3 });
  await repository.saveSnapshot(billingSnapshot({ rule: other, segment: otherSegment, fingerprint: await fixture.fingerprint(other.id), window: yesterday,
    generatedAt: "2026-01-12T03:00:00.000Z", profitUsd: 4 }));
  assert.equal(await repository.latestSettlement(rule.id, yesterday), null);
  // B-S1：窗口结束后、不满等待期（15 分钟）写下的也不算，和读侧、迁移同一个判断（原来仓库这里只要求窗口结束）
  await save({ segmentId: `seg-soon-${fixture.tag}`, generatedAt: "2026-01-12T00:14:59.999Z", profitUsd: 5 });
  assert.equal(await repository.latestSettlement(rule.id, yesterday), null);

  await save({ generatedAt: "2026-01-12T00:15:00.000Z", profitUsd: 11 });
  assert.equal((await repository.latestSettlement(rule.id, yesterday)).result.calculation.profitUsd, 11);
  // 结账后改了关联口径、按「自定义」查询写下的更新记录同样算数。
  await save({ segmentId: `seg-rebound-${fixture.tag}`, fingerprint: "other-fingerprint", window: custom, generatedAt: "2026-01-12T01:00:00.000Z", profitUsd: 12 });
  for (const window of [yesterday, custom]) {
    const settlement = await repository.latestSettlement(rule.id, window);
    assert.equal(settlement.generatedAt, "2026-01-12T01:00:00.000Z");
    assert.equal(settlement.result.calculation.profitUsd, 12);
    assert.deepEqual(settlement.result.window, custom);
  }
  assert.equal(await repository.latestSettlement(rule.id, { ...yesterday, timezone: "Asia/Shanghai" }), null);
  assert.equal(await repository.latestSettlement(rule.id, { ...yesterday, endMs: day + HOUR }), null);
  assert.equal((await repository.latestSettlement(other.id, yesterday)).result.calculation.profitUsd, 4);
});

// ---- 告警 ----

contract("alert state upserts per rule and event, and clearActiveAlerts recovers only active rows of one rule", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const other = await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(2), name: "Other" }] });
  assert.equal(await repository.getAlertState(rule.id, "KEY_INVALID_OR_DENIED"), null);

  await repository.setAlertState(rule.id, "KEY_INVALID_OR_DENIED", { active: true, firstSeenAt: 100, lastSeenAt: 200, lastNotifiedAt: 150, recoveredAt: null });
  assert.deepEqual(alertColumns(await repository.getAlertState(rule.id, "KEY_INVALID_OR_DENIED")), {
    rule_id: rule.id, event_code: "KEY_INVALID_OR_DENIED", active: 1, first_seen_at: 100, last_seen_at: 200, last_notified_at: 150, recovered_at: null,
  });
  await repository.setAlertState(rule.id, "KEY_INVALID_OR_DENIED", { active: true, firstSeenAt: 100, lastSeenAt: 300, lastNotifiedAt: null, recoveredAt: null });
  await repository.setAlertState(rule.id, "UPSTREAM_DATA_UNAVAILABLE", { active: false, firstSeenAt: 50, lastSeenAt: 60, lastNotifiedAt: null, recoveredAt: 70 });
  await repository.setAlertState(other.id, "KEY_INVALID_OR_DENIED", { active: true, firstSeenAt: 10, lastSeenAt: 20, lastNotifiedAt: null, recoveredAt: null });
  assert.deepEqual(alertColumns(await repository.getAlertState(rule.id, "KEY_INVALID_OR_DENIED")), {
    rule_id: rule.id, event_code: "KEY_INVALID_OR_DENIED", active: 1, first_seen_at: 100, last_seen_at: 300, last_notified_at: null, recovered_at: null,
  });

  await repository.clearActiveAlerts(rule.id, 500);
  assert.deepEqual(alertColumns(await repository.getAlertState(rule.id, "KEY_INVALID_OR_DENIED")), {
    rule_id: rule.id, event_code: "KEY_INVALID_OR_DENIED", active: 0, first_seen_at: 100, last_seen_at: 500, last_notified_at: null, recovered_at: 500,
  });
  assert.deepEqual(alertColumns(await repository.getAlertState(rule.id, "UPSTREAM_DATA_UNAVAILABLE")), {
    rule_id: rule.id, event_code: "UPSTREAM_DATA_UNAVAILABLE", active: 0, first_seen_at: 50, last_seen_at: 60, last_notified_at: null, recovered_at: 70,
  });
  assert.deepEqual(alertColumns(await repository.getAlertState(other.id, "KEY_INVALID_OR_DENIED")), {
    rule_id: other.id, event_code: "KEY_INVALID_OR_DENIED", active: 1, first_seen_at: 10, last_seen_at: 20, last_notified_at: null, recovered_at: null,
  });
  // 已恢复的告警再次清理不会改写恢复时间。
  await repository.clearActiveAlerts(rule.id, 900);
  assert.equal((await repository.getAlertState(rule.id, "KEY_INVALID_OR_DENIED")).recovered_at, 500);
});

// ---- 确认账单历史 ----

// ---- 结账账本 ----

contract("the ledger keeps one row per settled day: the same window is not booked twice, a resettle or another window adds a revision", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const other = await fixture.createRule({ tokenId: fixture.token(1), channels: [{ channelId: fixture.channel(2), name: "Other" }] });
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 0, 10);
  const window = { preset: "yesterday", startMs: day, endMs: day + DAY, timezone: "UTC" };
  const snapshot = (overrides) => billingSnapshot({ rule, segment, fingerprint, window, ...overrides });
  // 单日结账只写账本，不必带快照。
  const settle = (overrides, options) => repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(snapshot(overrides), options) });
  const latest = (query = window) => repository.latestLedgerEntry(rule.id, query);
  assert.equal(await latest(), null);

  assert.equal(await settle({ generatedAt: "2026-01-11T00:20:00.000Z", profitUsd: 2 }, { revenueRate: 7.1, costRate: null, costBasis: "usage" }), true);
  const first = await latest();
  assert.deepEqual({ ...first, detail: undefined }, { ruleId: rule.id, billDate: "2026-01-10", revision: 1, versionId: null, timezone: "UTC",
    startMs: day, endMs: day + DAY, revenueUsd: 2.25, costUsd: 1, revenueRate: 7.1, costRate: null, costBasis: "usage", source: "settle",
    detail: undefined, settledAt: "2026-01-11T00:20:00.000Z", expectedCostUsd: null, gapReason: null, tokens: null });
  assert.equal(first.detail.result.calculation.profitUsd, 2);
  assert.equal(first.detail.scopeFingerprint, fingerprint);

  // 同一窗口再次结账（轮询重算、按「自定义」查询）不再记账；重新结账写下一版。
  assert.equal(await settle({ generatedAt: "2026-01-11T01:00:00.000Z", profitUsd: 3 }), true);
  assert.equal(await settle({ window: { ...window, preset: "custom" }, generatedAt: "2026-01-11T01:05:00.000Z", profitUsd: 3 }), true);
  assert.deepEqual([(await latest()).revision, (await latest()).detail.result.calculation.profitUsd], [1, 2]);
  assert.equal(await settle({ generatedAt: "2026-01-11T02:00:00.000Z", profitUsd: 4 }, { resettle: true, costBasis: "usage" }), true);
  const second = await latest();
  assert.deepEqual([second.revision, second.source, second.settledAt, second.revenueRate, second.detail.result.calculation.profitUsd],
    [2, "resettle", "2026-01-11T02:00:00.000Z", null, 4]);

  // 起止一样、只是时区名不同（UTC 和 Etc/UTC）也算换了窗口：写下一版，按原来的时区就查不到了
  const etc = { ...window, timezone: "Etc/UTC" };
  assert.equal(await settle({ window: etc, generatedAt: "2026-01-11T02:10:00.000Z", profitUsd: 4 }), true);
  assert.equal(await latest(), null);
  assert.deepEqual([(await latest(etc)).revision, (await latest(etc)).source, (await latest(etc)).timezone], [3, "resettle", "Etc/UTC"]);

  // 同一天换了时区（窗口不同）也写下一版；之后按旧窗口查不到，成本取不到时记空。
  const shanghai = { preset: "yesterday", startMs: day - 8 * HOUR, endMs: day + 16 * HOUR, timezone: "Asia/Shanghai" };
  const moved = snapshot({ window: shanghai, generatedAt: "2026-01-10T16:30:00.000Z", profitUsd: 5 });
  moved.source.result.upstream.amountUsd = null;
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(moved, { costRate: 7.3, costBasis: "fixed" }) }), true);
  assert.equal(await latest(), null);
  const third = await latest(shanghai);
  assert.deepEqual([third.billDate, third.revision, third.source, third.costUsd, third.costRate, third.costBasis], ["2026-01-10", 4, "resettle", null, 7.3, "fixed"]);

  // 不是单个自然日的窗口、别的规则都查不到。
  assert.equal(await latest({ ...shanghai, endMs: shanghai.endMs + DAY }), null);
  assert.equal(await latest({ ...shanghai, startMs: shanghai.startMs + HOUR }), null);
  assert.equal(await repository.latestLedgerEntry(other.id, shanghai), null);
});

// 每把 Key 分开记账：和账本行同一个事务、同一个 revision 写；只读每天最新一版的 Key 行；内容没变不写新版就不动 Key 行
contract("ledger provenance: repeated reads keep the revision; a changed binding basis adds one with the same money", async ({ repository, fixture }) => {
  const rule = await fixture.createRule(), [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id), day = Date.UTC(2026, 0, 10);
  const window = { preset: "yesterday", startMs: day, endMs: day + DAY, timezone: "UTC" };
  const write = async (basis, generatedAt, purchaseStationId = null, correctedPurchaseRevision = null, resettle = true) => {
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt });
    snapshot.source.ruleEvidence = { canonicalKey: basis, tokenId: 9 };
    snapshot.source.result.accounting = { policy: "current-binding-v2", basis, includedInProfit: false,
      cost: { stationId: "upstream" }, ...(purchaseStationId ? { purchaseStationId } : {}),
      ...(correctedPurchaseRevision == null ? {} : { correctedPurchaseRevision }) };
    snapshot.source.result.downstream.adminUsageAmountUsd = 0.75;
    return repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(snapshot, { resettle, costBasis: "usage", expectedCostUsd: 0.8, tokens: 9 }) });
  };
  assert.equal(await write("key-9", "2026-01-11T00:20:00.000Z"), true);
  assert.equal(await write("key-9", "2026-01-11T00:30:00.000Z"), true);
  assert.equal((await repository.latestLedgerEntry(rule.id, window)).revision, 1);
  assert.equal(await write("key-20", "2026-01-11T00:40:00.000Z"), true);
  const latest = await repository.latestLedgerEntry(rule.id, window);
  assert.deepEqual([latest.revision, latest.accountingBasis, latest.revenueUsd, latest.costUsd], [2, "key-20", 2.25, 1]);
  assert.equal((await repository.listLedgerDayFacts([rule.id], "2026-01-10", "2026-01-10"))[0].accountingBasis, "key-20");
  const [dayFact] = await repository.listLedgerDayFacts([rule.id], "2026-01-10", "2026-01-10");
  assert.equal(dayFact.adminUsageUsd, 0.75);
  assert.equal(dayFact.includedInProfit, false);
  assert.equal((await repository.listLedgerDays([rule.id], "2026-01-10"))[0].accountingBasis, "key-20", "后台结账计划同样只看最新依据");
  await write("key-20", "2026-01-11T00:40:00.000Z", "upstream", 2, false);
  await write("key-20", "2026-01-11T00:41:00.000Z", "upstream", 1);
  assert.equal((await repository.latestLedgerEntry(rule.id, window)).revision, 2, "普通读取及指向过期版本的标记都不写新版");
  await write("key-20", "2026-01-11T00:42:00.000Z", "upstream", 2);
  await write("key-20", "2026-01-11T00:43:00.000Z", "upstream", 2);
  assert.equal((await repository.latestLedgerEntry(rule.id, window)).revision, 3, "同价采购来源更正只追加一次");
  const evidence = await repository.listDayPurchaseEvidence([rule.id], window);
  assert.deepEqual(evidence.map((item) => [item.revision, item.stationId, item.purchaseStationId, item.canonicalKey, item.tokenId, item.included, item.basis]),
    [[3, "upstream", "upstream", "key-20", 9, false, "usage"], [1, "upstream", null, "key-9", 9, false, "usage"]]);
  assert.deepEqual(await repository.listDayPurchaseEvidence([rule.id], { ...window, startMs: day - DAY, endMs: day }), []);
});

contract("ledger keys: written with the ledger row in the same revision; listLedgerKeys gives only each day's latest revision; a resettle with the same content adds no revision and keeps the rows; scoped to the rules and the date range", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const other = await fixture.createRule({ tokenId: fixture.token(2), canonicalKey: `up:${fixture.tag}:lk`, billingPolicy: "immediate", channels: [{ channelId: fixture.channel(2), name: "B" }] });
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 2, 3);
  const window = { preset: "yesterday", startMs: day, endMs: day + DAY, timezone: "UTC" };
  let minutes = 20;
  const settle = async ({ revenueUsd = 3, costUsd = 1, keys = null } = {}, options = {}) => {
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: new Date(day + DAY + (minutes += 10) * 60000).toISOString(), profitUsd: revenueUsd - costUsd });
    snapshot.source.result.downstream.amountUsd = revenueUsd;
    snapshot.source.result.upstream.amountUsd = costUsd;
    return repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(snapshot, { costBasis: "usage", keys, ...options }) });
  };
  const keysOf = async (ruleIds = [rule.id], from = "2026-03-03", to = "2026-03-03") => (await repository.listLedgerKeys(ruleIds, from, to)).map((key) => [key.ruleId === rule.id ? "r" : "o", key.billDate, key.tokenId, key.costUsd, key.ratio, key.rawUsd]);
  assert.deepEqual(await repository.listLedgerKeys([], "2026-03-03", "2026-03-03"), []);
  const two = [{ tokenId: 9, costUsd: 0.4, ratio: 1.5, rawUsd: 0.266667 }, { tokenId: 20, costUsd: 0.6, ratio: null, rawUsd: null }];
  assert.equal(await settle({ keys: two }), true);
  assert.deepEqual(await keysOf(), [["r", "2026-03-03", 9, 0.4, 1.5, 0.266667], ["r", "2026-03-03", 20, 0.6, null, null]], "和账本行一起写，null 还是 null");
  assert.deepEqual(await keysOf([other.id]), [], "别的绑定没有");
  assert.deepEqual(await keysOf([rule.id], "2026-03-04", "2026-03-10"), [], "日期范围外没有");
  // 重结、内容没变：不写新版，Key 行不动
  assert.equal(await settle({ keys: [{ tokenId: 9, costUsd: 9, ratio: 1, rawUsd: 9 }] }, { resettle: true }), true);
  assert.equal((await repository.latestLedgerEntry(rule.id, window)).revision, 1);
  assert.deepEqual((await keysOf()).map((row) => row[2]), [9, 20]);
  // 重结、金额变了：写第 2 版和它自己的 Key 行；只读最新一版的
  assert.equal(await settle({ costUsd: 2, revenueUsd: 3, keys: [{ tokenId: 20, costUsd: 2, ratio: 2, rawUsd: 1 }] }, { resettle: true }), true);
  assert.equal((await repository.latestLedgerEntry(rule.id, window)).revision, 2);
  assert.deepEqual(await keysOf(), [["r", "2026-03-03", 20, 2, 2, 1]], "最新一版只有 Key 20，旧版的行不读");
  // 没带 Key 的账本行：这天没有 Key 行（老日子的样子）
  assert.equal(await settle({ costUsd: 3, revenueUsd: 3 }, { resettle: true }), true);
  assert.deepEqual(await keysOf(), []);
});

// B-L1：重结出来的账和最新一版内容相同就不写新版。内容只比窗口、成本计法，金额按 DECIMAL(20,8)、汇率按 DECIMAL(12,6) 存进去以后比；
// 不比明细和结账时刻
contract("a resettle with the same ledger content adds no revision; a change in amounts, rates or cost basis does", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 2, 3);
  const window = { preset: "yesterday", startMs: day, endMs: day + DAY, timezone: "UTC" };
  let minutes = 20;
  const settle = ({ revenueUsd = 2.25, costUsd = 1, profitUsd = 1.25 } = {}, options = {}) => {
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: new Date(day + DAY + (minutes += 10) * 60000).toISOString(), profitUsd });
    snapshot.source.result.downstream.amountUsd = revenueUsd;
    snapshot.source.result.upstream.amountUsd = costUsd;
    return repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(snapshot, { costBasis: "usage", ...options }) });
  };
  const latest = async () => {
    const entry = await repository.latestLedgerEntry(rule.id, window);
    return [entry.revision, entry.source, entry.revenueUsd, entry.costUsd, entry.revenueRate, entry.costBasis, entry.detail.result.calculation.profitUsd];
  };

  // 当天没有账时重结：写第 1 版，source 是 settle
  assert.equal(await settle({}, { resettle: true }), true);
  assert.deepEqual(await latest(), [1, "settle", 2.25, 1, null, "usage", 1.25]);
  // 重结、内容相同（明细里的毛利、结账时刻变了）：不写
  assert.equal(await settle({ profitUsd: 9 }, { resettle: true }), true);
  assert.deepEqual(await latest(), [1, "settle", 2.25, 1, null, "usage", 1.25]);
  // 金额舍入以后相同：不写
  assert.equal(await settle({ revenueUsd: 2.250000004, costUsd: 0.999999996 }, { resettle: true }), true);
  assert.deepEqual(await latest(), [1, "settle", 2.25, 1, null, "usage", 1.25]);
  // 重结、只有金额变：写
  assert.equal(await settle({ revenueUsd: 2.26, profitUsd: 1.26 }, { resettle: true }), true);
  assert.deepEqual(await latest(), [2, "resettle", 2.26, 1, null, "usage", 1.26]);
  // 重结、只有汇率从无到有：写；汇率舍入以后相同：不写
  assert.equal(await settle({ revenueUsd: 2.26 }, { resettle: true, revenueRate: 7.2 }), true);
  assert.deepEqual(await latest(), [3, "resettle", 2.26, 1, 7.2, "usage", 1.25]);
  assert.equal(await settle({ revenueUsd: 2.26 }, { resettle: true, revenueRate: 7.2000004 }), true);
  assert.equal((await latest())[0], 3);
  // 重结、只有成本计法变：写
  assert.equal(await settle({ revenueUsd: 2.26 }, { resettle: true, revenueRate: 7.2, costBasis: "fixed" }), true);
  assert.deepEqual(await latest(), [4, "resettle", 2.26, 1, 7.2, "fixed", 1.25]);
  // 两版都是固定成本、只有 cost_usd 不同：不写（cost_usd 只是读到的 Key 用量，毛利不扣它）
  assert.equal(await settle({ revenueUsd: 2.26, costUsd: null }, { resettle: true, revenueRate: 7.2, costBasis: "fixed" }), true);
  assert.equal((await latest())[0], 4);
  // 不是重结：内容变了也不写（已固定的日子不再变）
  assert.equal(await settle({ revenueUsd: 3 }), true);
  assert.equal((await latest())[0], 4);

  // 提交以后把结论放进 ledger.booked：没写时带回账本里最新那一版的固定时刻，写了带这次的
  const fourth = (await repository.latestLedgerEntry(rule.id, window)).settledAt;
  const book = async (fields, options) => {
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: new Date(day + DAY + (minutes += 10) * 60000).toISOString(), profitUsd: 1.25 });
    Object.assign(snapshot.source.result.downstream, { amountUsd: fields.revenueUsd });
    const ledger = settlement(snapshot, { costBasis: "fixed", revenueRate: 7.2, ...options });
    assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger }), true);
    return [ledger.booked.write, ledger.booked.revision, ledger.booked.settledAt, snapshot.source.resultGeneratedAt];
  };
  const same = await book({ revenueUsd: 2.26 }, { resettle: true });
  assert.deepEqual(same.slice(0, 3), [false, 4, fourth]);
  const changed = await book({ revenueUsd: 2.27 }, { resettle: true });
  assert.deepEqual(changed.slice(0, 3), [true, 5, changed[3]]);
});

contract("listLedgerHistory lists the newest revision of each settled day inside the range, latest day first", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const d1 = Date.UTC(2026, 0, 5), d2 = d1 + DAY, d3 = d2 + DAY;
  const settle = (startMs, profitUsd, options) => repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(billingSnapshot({ rule, segment, fingerprint,
    window: { preset: "custom", startMs, endMs: startMs + DAY, timezone: "UTC" }, generatedAt: new Date(startMs + DAY + profitUsd * 60000).toISOString(), profitUsd }), options) });
  await settle(d1, 1);
  await settle(d2, 2);
  await settle(d2, 22, { resettle: true, revenueRate: 7.2 });
  await settle(d3, 3);

  const all = await repository.listLedgerHistory(rule.id, { startMs: d1, endMs: d3 + DAY });
  assert.equal(all.nextCursor, null);
  assert.deepEqual(all.records.map((record) => [record.billDate, record.revision, record.settlementSource, record.window.startMs, record.window.endMs, record.calculation.profitUsd]), [
    ["2026-01-07", 1, "settle", d3, d3 + DAY, 3], ["2026-01-06", 2, "resettle", d2, d2 + DAY, 22], ["2026-01-05", 1, "settle", d1, d1 + DAY, 1],
  ]);
  for (const record of all.records) {
    assert.equal(record.scopeFingerprint, fingerprint);
    assert.equal(record.window.preset, "custom");
    assert.equal(record.window.timezone, "UTC");
    assert.equal(record.upstreamSource.tokenId, rule.tokenId);
  }
  assert.deepEqual([all.records[1].confirmedAt, all.records[1].settledRates, all.records[1].costBasis], [new Date(d3 + 22 * 60000).toISOString(), { income: 7.2, cost: null }, "usage"]);
  assert.equal(new Set(all.records.map((record) => record.historyId)).size, 3);

  const days = async (range) => (await repository.listLedgerHistory(rule.id, range)).records.map((record) => record.window.startMs);
  assert.deepEqual(await days({ startMs: d2, endMs: d3 + DAY }), [d3, d2]);
  assert.deepEqual(await days({ startMs: d1, endMs: d3 + DAY - 1 }), [d2, d1]);
  assert.deepEqual(await days({ startMs: d1 + 1, endMs: d2 + DAY }), [d2]);
  assert.deepEqual((await repository.listLedgerHistory(`rr_missing${fixture.tag}`, { startMs: d1, endMs: d3 + DAY })).records, []);
});

contract("listLedgerHistory pages with a (day, rule) cursor that survives a resettle, and rejects invalid options", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const d1 = Date.UTC(2026, 1, 1);
  const settle = (index, profitUsd, options) => {
    const startMs = d1 + index * DAY;
    return repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(billingSnapshot({ rule, segment, fingerprint,
      window: { preset: "yesterday", startMs, endMs: startMs + DAY, timezone: "UTC" }, generatedAt: new Date(startMs + DAY + HOUR).toISOString(), profitUsd }), options) });
  };
  for (let index = 0; index < 3; index += 1) await settle(index, index + 1);
  const range = { startMs: d1, endMs: d1 + 3 * DAY };
  const first = await repository.listLedgerHistory(rule.id, { ...range, limit: 2 });
  assert.deepEqual(first.records.map((record) => record.calculation.profitUsd), [3, 2]);
  assert.equal(typeof first.nextCursor, "string");
  // 翻页之间重新结账了已经列过的一天：下一页既不重复也不漏。重结得出的账要和上一版不同才写新版（这里汇率从无到有）
  await settle(2, 30, { resettle: true, revenueRate: 7.2 });
  const second = await repository.listLedgerHistory(rule.id, { ...range, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.records.map((record) => record.calculation.profitUsd), [1]);
  assert.equal(second.nextCursor, null);
  const ids = [...first.records, ...second.records].map((record) => record.historyId);
  assert.equal(new Set(ids).size, 3);
  assert.equal((await repository.listLedgerHistory(rule.id, { ...range, limit: 3 })).nextCursor, null);
  assert.deepEqual((await repository.listLedgerHistory(rule.id, { ...range, limit: 1 })).records.map((record) => record.calculation.profitUsd), [30]);

  const invalid = { code: "INVALID_REQUEST" };
  await assert.rejects(repository.listLedgerHistory(rule.id, { startMs: d1, endMs: d1 }), invalid);
  await assert.rejects(repository.listLedgerHistory(rule.id, { startMs: d1, endMs: d1 + 32 * DAY }), invalid);
  await assert.rejects(repository.listLedgerHistory(rule.id, { ...range, limit: 0 }), invalid);
  await assert.rejects(repository.listLedgerHistory(rule.id, { ...range, limit: "" }), invalid);
  await assert.rejects(repository.listLedgerHistory(rule.id, { ...range, cursor: "not a cursor" }), invalid);
  await assert.rejects(repository.listLedgerHistory(rule.id, { ...range, cursor: Buffer.from("[1,2]").toString("base64url") }), invalid);
  await assert.rejects(repository.listLedgerHistory(rule.id, { ...range, cursor: Buffer.from('["2026-02-30","r"]').toString("base64url") }), invalid);
});

// ---- 账单能力核验结果 ----

contract("settlement state rows: record, overwrite, list by rule, skip a day already in the ledger, delete and prune in batches", async ({ repository, fixture }) => {
  const rule = await fixture.createRule(), other = await fixture.createRule({ tokenId: fixture.token(7), channels: [{ channelId: fixture.channel(7), name: "other" }] });
  const now = Date.UTC(2026, 0, 12, 3);
  const retry = { op: "retry", reason: "PENDING", attempts: 1, nextAttemptAt: now + 600000, firstFailedAt: now, lastAttemptAt: now,
    sourceVersion: "v1", detail: { code: "PENDING", side: "upstream" } };
  await repository.recordSettlementState(rule.id, "2026-01-10", retry, now);
  await repository.recordSettlementState(other.id, "2026-01-10", retry, now);
  assert.deepEqual(await repository.listSettlementStates([rule.id]), [{ ruleId: rule.id, billDate: "2026-01-10", retryReason: "PENDING", manualReason: null,
    manualSince: null, attempts: 1, nextAttemptAt: now + 600000, firstFailedAt: now, lastAttemptAt: now, resettleRequestedAt: null, resettleReason: null,
    sourceVersion: "v1", detail: { code: "PENDING", side: "upstream" } }]);
  assert.deepEqual(await repository.listSettlementStates([]), []);
  // 同一天再记一次：整行换成新的（读取类变成要人处理）
  const manual = { op: "manual", reason: "KEY_INVALID_OR_DENIED", attempts: 1, manualSince: now + 1, nextAttemptAt: now + 600001, firstFailedAt: now,
    lastAttemptAt: now + 1, sourceVersion: "v2", detail: { code: "KEY_INVALID_OR_DENIED", side: "upstream" } };
  await repository.recordSettlementState(rule.id, "2026-01-10", manual, now + 1);
  const [row] = await repository.listSettlementStates([rule.id]);
  assert.deepEqual([row.retryReason, row.manualReason, row.manualSince, row.sourceVersion], [null, "KEY_INVALID_OR_DENIED", now + 1, "v2"]);
  assert.equal((await repository.listSettlementStates([rule.id, other.id])).length, 2);
  assert.equal((await repository.listSettlementStates([rule.id, other.id], { fromDate: "2026-01-10", toDate: "2026-01-10" })).length, 2);
  assert.deepEqual(await repository.listSettlementStates([rule.id, other.id], { fromDate: "2026-01-11", toDate: "2026-01-31" }), []);

  // 账本里已经有这天：不写（另一处已经固定了）
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, 9), endMs: Date.UTC(2026, 0, 10), timezone: "UTC" };
  const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: "2026-01-10T00:20:00.000Z", profitUsd: 2 });
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot], { ledger: settlement(snapshot) }), true);
  await repository.recordSettlementState(rule.id, "2026-01-09", retry, now);
  assert.deepEqual((await repository.listSettlementStates([rule.id])).map((item) => item.billDate), ["2026-01-10"]);

  await repository.deleteSettlementState(other.id, "2026-01-10");
  assert.deepEqual(await repository.listSettlementStates([other.id]), []);
  await repository.deleteSettlementState(other.id, "2026-01-10");

  // 清理：只删日期早于给定那天的，一次最多 limit 行
  for (const day of ["2025-12-01", "2025-12-02", "2025-12-03"]) await repository.recordSettlementState(other.id, day, retry, now);
  assert.equal(await repository.pruneSettlementStates("2025-12-03", 1), 1);
  assert.equal(await repository.pruneSettlementStates("2025-12-03", 500), 1);
  assert.equal(await repository.pruneSettlementStates("2025-12-03", 500), 0);
  assert.deepEqual((await repository.listSettlementStates([other.id])).map((item) => item.billDate), ["2025-12-03"]);
  assert.deepEqual((await repository.listSettlementStates([rule.id])).map((item) => item.billDate), ["2026-01-10"], "别的日子不动");
});

contract("a settlement that books the day deletes its state row in the same transaction; a failing guard keeps it", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, 10), endMs: Date.UTC(2026, 0, 11), timezone: "UTC" };
  const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: "2026-01-11T00:20:00.000Z", profitUsd: 2 });
  const state = { op: "retry", reason: "PENDING", attempts: 2, nextAttemptAt: 1, firstFailedAt: 1, lastAttemptAt: 1, sourceVersion: null, detail: null };
  await repository.recordSettlementState(rule.id, "2026-01-10", state);
  let calls = 0;
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot],
    { ledger: settlement(snapshot), settlement: { billDate: "2026-01-10" }, guard: () => ++calls === 1 }), false);
  assert.equal((await repository.listSettlementStates([rule.id])).length, 1, "守卫失败：账本和删行一起回滚");
  assert.equal(await repository.latestLedgerEntry(rule.id, window), null);
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot], { ledger: settlement(snapshot), settlement: { billDate: "2026-01-10" } }), true);
  assert.deepEqual(await repository.listSettlementStates([rule.id]), []);
  assert.equal((await repository.latestLedgerEntry(rule.id, window)).revision, 1);
});

contract("listLedgerDays lists each booked day once per rule from a date on, only for the given rules", async ({ repository, fixture }) => {
  const rule = await fixture.createRule(), other = await fixture.createRule({ tokenId: fixture.token(7), channels: [{ channelId: fixture.channel(7), name: "other" }] });
  const book = async (target, day, profitUsd = 2, resettle = false) => {
    const [segment] = await repository.listSegments(target.id);
    const fingerprint = await fixture.fingerprint(target.id);
    const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, day), endMs: Date.UTC(2026, 0, day + 1), timezone: "UTC" };
    const snapshot = billingSnapshot({ rule: target, segment, fingerprint, window, generatedAt: `2026-01-${String(day + 1).padStart(2, "0")}T00:20:00.000Z`, profitUsd });
    assert.equal(await repository.saveSnapshotsForScope(target.id, fingerprint, [snapshot], { ledger: settlement(snapshot, { resettle }) }), true);
  };
  await book(rule, 8); await book(rule, 9); await book(rule, 9, 3, true); await book(other, 9);
  const days = await repository.listLedgerDays([rule.id], "2026-01-09");
  assert.deepEqual(days, [{ ruleId: rule.id, billDate: "2026-01-09" }], "两版只算一天，早于起点的不要，别的绑定不要");
  assert.equal((await repository.listLedgerDays([rule.id, other.id], "2026-01-01")).length, 3);
  assert.deepEqual(await repository.listLedgerDays([], "2026-01-01"), []);
});

contract("expected-cost backfill: listLedgerDaysByReason lists lagging days of the latest revision; fillExpectedCost fills only an empty lagging row in place (no new revision), and only once", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const book = async (day, patch, resettle = false) => {
    const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, day), endMs: Date.UTC(2026, 0, day + 1), timezone: "UTC" };
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: `2026-01-${String(day + 1).padStart(2, "0")}T00:20:00.000Z` });
    const ledger = settlement(snapshot, resettle ? { resettle, revenueRate: 7 } : {});
    ledger.entry = { ...ledger.entry, ...patch };
    assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot], { ledger }), true);
    return window;
  };
  await book(8, { expectedCostUsd: null, gapReason: "EXPECTED_COST_LAGGING", tokens: null });
  await book(9, { expectedCostUsd: null, gapReason: "EXPECTED_COST_LAGGING", tokens: null });
  const window9 = await book(9, { expectedCostUsd: 2.5, gapReason: null, tokens: 10 }, true); // 第二版已经有数
  await book(10, { expectedCostUsd: null, gapReason: "MODEL_PRICE_UNREADABLE", tokens: 5 });
  assert.deepEqual(await repository.listLedgerDaysByReason([rule.id], "2026-01-01", "EXPECTED_COST_LAGGING"), [{ ruleId: rule.id, billDate: "2026-01-08" }], "9 日最新一版有数、10 日原因不同：都不算");
  // revision 带的是调用方读到那一行时的版本号（审核 R2 #125 低-2），不是重查「现在的最新一版」：8、10 日各只写过 1 版，9 日写过 2 版
  assert.equal(await repository.fillExpectedCost(rule.id, "2026-01-08", { expectedCostUsd: 1.25, gapReason: null, tokens: 2880000, expected: { usd: 1.25, backfilledAt: "2026-01-12T00:00:00.000Z" }, revision: 1 }), true);
  const window8 = { preset: "yesterday", startMs: Date.UTC(2026, 0, 8), endMs: Date.UTC(2026, 0, 9), timezone: "UTC" };
  const filled = await repository.latestLedgerEntry(rule.id, window8);
  assert.deepEqual([filled.revision, filled.expectedCostUsd, filled.gapReason, filled.tokens, filled.detail.expected.backfilledAt, filled.detail.result != null], [1, 1.25, null, 2880000, "2026-01-12T00:00:00.000Z", true], "原地填、不写新版、明细别的部分还在");
  assert.equal(await repository.fillExpectedCost(rule.id, "2026-01-08", { expectedCostUsd: 9, revision: 1 }), false, "已经填过的不再动");
  assert.equal((await repository.latestLedgerEntry(rule.id, window8)).expectedCostUsd, 1.25);
  assert.equal(await repository.fillExpectedCost(rule.id, "2026-01-09", { expectedCostUsd: 9, revision: 2 }), false, "有数的不覆盖");
  assert.equal((await repository.latestLedgerEntry(rule.id, window9)).expectedCostUsd, 2.5);
  assert.equal(await repository.fillExpectedCost(rule.id, "2026-01-10", { expectedCostUsd: 9, revision: 1 }), false, "原因不是没读到的不填");
  // 带着读到时的旧版本号：这期间又重结写出了新版，revision 对不上，不把旧分段算出来的数填到新版上
  assert.equal(await repository.fillExpectedCost(rule.id, "2026-01-08", { expectedCostUsd: 9, revision: 999 }), false, "revision 对不上不填");
  assert.equal((await repository.latestLedgerEntry(rule.id, window8)).expectedCostUsd, 1.25);
  assert.deepEqual(await repository.listLedgerDaysByReason([rule.id], "2026-01-01", "EXPECTED_COST_LAGGING"), []);
  // 审核第二轮 低-A：带着第 1 版的号去填，这期间又重结写出了第 2 版（也还没读到、还是 LAGGING）——revision 对不上「现在的最新一版」，
  // 不能填到第 1 版上（第 1 版已经不是最新的了，填了也没用，还把旧版的 detail 改了）；内存和 MySQL 要走同一个结果
  await book(11, { expectedCostUsd: null, gapReason: "EXPECTED_COST_LAGGING", tokens: null });
  const window11 = await book(11, { expectedCostUsd: null, gapReason: "EXPECTED_COST_LAGGING", tokens: null }, true);
  assert.equal(await repository.fillExpectedCost(rule.id, "2026-01-11", { expectedCostUsd: 9, revision: 1 }), false, "已经有第 2 版、带第 1 版去填：不填");
  const stillLagging = await repository.latestLedgerEntry(rule.id, window11);
  assert.deepEqual([stillLagging.revision, stillLagging.expectedCostUsd, stillLagging.gapReason], [2, null, "EXPECTED_COST_LAGGING"], "第 2 版没被填、也没被动过");
});

contract("fixed-cost days: one row per station and day, INSERT IGNORE never rewrites or duplicates; range and station filters; earliest ledger date", async ({ repository, fixture }) => {
  assert.equal(await repository.recordFixedCostDays([]), 0);
  assert.equal(await repository.recordFixedCostDays([
    { stationId: "fxd1", billDate: "2026-01-08", costCny: 10, costRate: 6.8, note: "2 笔在用" },
    { stationId: "fxd1", billDate: "2026-01-09", costCny: 0, costRate: null },
    { stationId: "fxd2", billDate: "2026-01-08", costCny: 20.5, costRate: 7.2 }]), 3);
  // 同一天再写（金额、汇率不同；一批里还有新的一天）：已有的不动，只写新的
  assert.equal(await repository.recordFixedCostDays([
    { stationId: "fxd1", billDate: "2026-01-08", costCny: 999, costRate: 1 }, { stationId: "fxd1", billDate: "2026-01-10", costCny: 5, costRate: 6.8 }]), 1);
  assert.deepEqual((await repository.listFixedCostDays(["fxd1"], "2026-01-01", "2026-01-31")).map((row) => [row.billDate, row.costCny, row.costRate, row.note]),
    [["2026-01-08", 10, 6.8, "2 笔在用"], ["2026-01-09", 0, null, null], ["2026-01-10", 5, 6.8, null]], "写过的一天不改、没设汇率是 null");
  assert.deepEqual((await repository.listFixedCostDays(["fxd1", "fxd2"], "2026-01-08", "2026-01-08")).map((row) => [row.stationId, row.costCny]), [["fxd1", 10], ["fxd2", 20.5]], "范围和上游都按给的取");
  assert.deepEqual(await repository.listFixedCostDays([], "2026-01-01", "2026-01-31"), []);
  await repository.recordFixedCostDays([{ stationId: "fxd4", billDate: "2026-01-09", basis: "usage", costCny: 0 }, { stationId: "fxd5", billDate: "2026-01-09", basis: "excluded", costCny: 0 }]);
  const all = await repository.listFixedCostDays(null, "2026-01-09", "2026-01-09");
  assert.ok(["fxd1", "fxd4", "fxd5"].every((id) => all.some((row) => row.stationId === id)), "不给上游：取这一段里所有上游的行");
  assert.deepEqual(all.filter((row) => row.stationId === "fxd4" || row.stationId === "fxd5").map((row) => [row.stationId, row.basis, row.costCny]), [["fxd4", "usage", 0], ["fxd5", "excluded", 0]], "计法一起记，按用量、不算进利润的记 0");
  assert.equal((await repository.listFixedCostDays(["fxd1"], "2026-01-08", "2026-01-08"))[0].basis, "fixed", "不写计法就是 fixed");
  assert.equal(await repository.latestFixedCostDay("fxd1"), "2026-01-10", "这个上游已写的最后一天");
  assert.equal(await repository.latestFixedCostDay("fxd-none"), null, "没写过是 null");
  // 并发写同一天：只留一行
  await Promise.all([1, 2, 3].map((n) => repository.recordFixedCostDays([{ stationId: "fxd3", billDate: "2026-01-08", costCny: n, costRate: 5 }])));
  assert.equal((await repository.listFixedCostDays(["fxd3"], "2026-01-08", "2026-01-08")).length, 1);
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, 12), endMs: Date.UTC(2026, 0, 13), timezone: "UTC" };
  const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: "2026-01-13T00:20:00.000Z", profitUsd: 2 });
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot], { ledger: settlement(snapshot) }), true);
  const earliest = await repository.earliestLedgerDate();
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(earliest) && earliest <= "2026-01-12", `最早有账本的一天（别的用例在同一个库里也记了账）：${earliest}`);
});

contract("listLedgerDayFacts gives each rule's latest revision per day inside [from, to], with the expected-cost columns; only the given rules", async ({ repository, fixture }) => {
  const rule = await fixture.createRule(), other = await fixture.createRule({ tokenId: fixture.token(7), channels: [{ channelId: fixture.channel(7), name: "other" }] });
  const book = async (target, day, profitUsd = 2, resettle = false) => {
    const [segment] = await repository.listSegments(target.id);
    const fingerprint = await fixture.fingerprint(target.id);
    const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, day), endMs: Date.UTC(2026, 0, day + 1), timezone: "UTC" };
    const snapshot = billingSnapshot({ rule: target, segment, fingerprint, window, generatedAt: `2026-01-${String(day + 1).padStart(2, "0")}T00:20:00.000Z`, profitUsd });
    // 重算那一版换个汇率（账本内容变了才写新版）；第二版带应付成本三列，第一版算不出
    const ledger = settlement(snapshot, { resettle, ...(resettle ? { revenueRate: 7 } : {}) });
    if (day === 9) ledger.entry.detail.result.accounting = { ...ledger.entry.detail.result.accounting, includedInProfit: !resettle,
      purchaseStationId: resettle ? fixture.station("purchase") : null,
      cost: { stationId: fixture.station("billed") } };
    ledger.entry = { ...ledger.entry, expectedCostUsd: profitUsd === 3 ? 1.25 : null, gapReason: profitUsd === 3 ? null : "MODEL_PRICE_UNREADABLE", tokens: profitUsd === 3 ? 2880000 : null };
    assert.equal(await repository.saveSnapshotsForScope(target.id, fingerprint, [snapshot], { ledger }), true);
  };
  await book(rule, 8); await book(rule, 9); await book(rule, 9, 3, true); await book(rule, 12); await book(other, 9);
  const facts = await repository.listLedgerDayFacts([rule.id], "2026-01-09", "2026-01-11");
  assert.deepEqual(facts.map((fact) => [fact.billDate, fact.revision, fact.expectedCostUsd, fact.gapReason, fact.tokens, fact.costBasis]),
    [["2026-01-09", 2, 1.25, null, 2880000, "usage"]], "只有范围里的天、每天最新一版、别的绑定不要");
  assert.equal(facts[0].includedInProfit, false);
  assert.equal(facts[0].purchaseStationId, fixture.station("purchase"));
  assert.equal(facts[0].billedStationId, fixture.station("billed"));
  const recorded = await repository.listLedgerDayFacts([other.id], "2026-01-09", "2026-01-09");
  assert.equal(recorded[0].includedInProfit, true);
  assert.equal(recorded[0].purchaseStationId, undefined);
  assert.equal(recorded[0].billedStationId, fixture.station("billed"));
  const legacy = await repository.listLedgerDayFacts([rule.id], "2026-01-08", "2026-01-08");
  assert.equal(legacy[0].includedInProfit, undefined);
  assert.equal(legacy[0].purchaseStationId, undefined);
  assert.equal(legacy[0].billedStationId, undefined);
  assert.ok(facts[0].settledAt && Number.isFinite(facts[0].revenueUsd), "带固定时刻和原有金额");
  assert.deepEqual((await repository.listLedgerDayFacts([rule.id, other.id], "2026-01-01", "2026-01-31")).map((fact) => [fact.billDate, fact.ruleId === rule.id ? "r" : "o"]).sort(),
    [["2026-01-08", "r"], ["2026-01-09", "o"], ["2026-01-09", "r"], ["2026-01-12", "r"]]);
  assert.deepEqual(await repository.listLedgerDayFacts([], "2026-01-01", "2026-01-31"), []);
});

contract("billing capabilities round-trip, overwrite and delete by identity", async ({ repository, fixture }) => {
  const now = Date.now();
  const first = fixture.capabilityIdentity("first"), second = fixture.capabilityIdentity("second");
  assert.equal(await repository.getBillingCapability(first), null);
  const capability = { state: "supported", currency: "USD", window: "natural-day", verifiedAt: now - 1000, reason: "RUNTIME_FILTERS_VERIFIED" };
  await repository.saveBillingCapability(first, capability);
  await repository.saveBillingCapability(second, { ...capability, verifiedAt: now - 500 });
  assert.deepEqual(await repository.getBillingCapability(first), capability);
  // 身份大小写不同仍是同一行（utf8mb4_0900_ai_ci）。
  assert.deepEqual(await repository.getBillingCapability(first.toUpperCase()), capability);

  await repository.saveBillingCapability(first, { ...capability, verifiedAt: now });
  assert.equal((await repository.getBillingCapability(first)).verifiedAt, now);
  assert.equal((await repository.getBillingCapability(second)).verifiedAt, now - 500);

  await repository.deleteBillingCapability(first);
  assert.equal(await repository.getBillingCapability(first), null);
  assert.equal((await repository.getBillingCapability(second)).verifiedAt, now - 500);
  await repository.deleteBillingCapability(first);
  await assert.rejects(repository.saveBillingCapability(`${first}0`, capability), { code: "ER_DATA_TOO_LONG" });
});

contract("billing capabilities are kept apart by identity scheme, and one delete removes several identities of that scheme", async ({ repository, fixture }) => {
  const now = Date.now();
  const capability = (verifiedAt) => ({ state: "supported", currency: "USD", window: "natural-day", verifiedAt, reason: "RUNTIME_FILTERS_VERIFIED" });
  const [a, b, c] = ["scheme-a", "scheme-b", "scheme-c"].map((name) => fixture.capabilityIdentity(name));
  // 旧格式的行只有按旧格式才读得到；默认读的是新格式
  await repository.saveBillingCapability(a, capability(now - 2), LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME);
  assert.equal(await repository.getBillingCapability(a), null);
  assert.deepEqual(await repository.getBillingCapability(a, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME), capability(now - 2));
  // 同一身份改存成新格式：只有新格式读得到
  await repository.saveBillingCapability(a, capability(now - 1));
  assert.deepEqual(await repository.getBillingCapability(a, BILLING_CAPABILITY_IDENTITY_SCHEME), capability(now - 1));
  assert.equal(await repository.getBillingCapability(a, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME), null);
  // 一次删几个身份，只删这个格式的
  await repository.saveBillingCapability(b, capability(now));
  await repository.saveBillingCapability(c, capability(now), LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME);
  await repository.deleteBillingCapability([a, b, c]);
  assert.equal(await repository.getBillingCapability(a), null);
  assert.equal(await repository.getBillingCapability(b), null);
  assert.deepEqual(await repository.getBillingCapability(c, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME), capability(now));
  await repository.deleteBillingCapability([c.toUpperCase()], LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME);
  assert.equal(await repository.getBillingCapability(c, LEGACY_BILLING_CAPABILITY_IDENTITY_SCHEME), null);
  await repository.deleteBillingCapability([]);
});

contract("saving a billing capability never drops other identities, however long ago they were verified", async ({ repository, fixture }) => {
  const now = Date.now();
  const idle = fixture.capabilityIdentity("idle"), fresh = fixture.capabilityIdentity("fresh");
  const capability = (verifiedAt) => ({ state: "supported", currency: "USD", window: "natural-day", verifiedAt, reason: "RUNTIME_FILTERS_VERIFIED" });
  // 长期零消费的账号无法重新核验，它的旧核验结果要一直可读。
  await repository.saveBillingCapability(idle, capability(now - 400 * DAY));
  await repository.saveBillingCapability(fresh, capability(now));
  assert.equal((await repository.getBillingCapability(idle)).verifiedAt, now - 400 * DAY);
  assert.equal((await repository.getBillingCapability(fresh)).verifiedAt, now);
});

// ---- 返回值隔离 ----

contract("returned values and saved inputs are independent copies", async ({ repository, fixture }) => {
  const input = fixture.ruleInput({ initialRatio: 1 });
  const rule = await repository.createRule(input);
  fixture.ruleIds.add(rule.id);
  input.channels[0].name = "mutated input";
  rule.channels[0].name = "mutated result";
  rule.tokenName = "mutated result";
  const stored = await repository.getRule(rule.id);
  assert.equal(stored.channels[0].name, "Primary");
  assert.equal(stored.tokenName, `Contract ${fixture.tag}`);
  (await fixture.mine())[0].channels.length = 0;
  assert.equal((await repository.getRule(rule.id)).channels.length, 1);

  const segments = await repository.listSegments(rule.id);
  segments[0].ratio = 99;
  assert.equal((await repository.listSegments(rule.id))[0].ratio, 1);

  await repository.setAlertState(rule.id, "READY", { active: true, firstSeenAt: 1, lastSeenAt: 2, lastNotifiedAt: null, recoveredAt: null });
  const alert = await repository.getAlertState(rule.id, "READY");
  alert.active = 0;
  alert.last_seen_at = 99;
  assert.equal((await repository.getAlertState(rule.id, "READY")).last_seen_at, 2);

  const fingerprint = await fixture.fingerprint(rule.id);
  const day = Date.UTC(2026, 2, 1);
  const window = { preset: "custom", startMs: day, endMs: day + DAY, timezone: "UTC" };
  // 传副本：billingSnapshot 会直接引用 window，下面改写保存输入时不能连带改掉查询窗口。生成在结束满等待期以后才算结账（B-S1）
  const snapshot = billingSnapshot({ rule: stored, segment: segments[0], fingerprint, window: { ...window }, generatedAt: "2026-03-02T00:15:00.000Z", profitUsd: 4 });
  await repository.saveSnapshot(snapshot);
  snapshot.source.result.calculation.profitUsd = 40;
  snapshot.source.window.startMs = 0;

  const latest = await repository.latestSuccessfulResult(rule.id, window, fingerprint);
  assert.equal(latest.result.calculation.profitUsd, 4);
  latest.result.calculation.profitUsd = 41;
  latest.result.window.startMs = 1;
  const again = await repository.latestSuccessfulResult(rule.id, window, fingerprint);
  assert.equal(again.result.calculation.profitUsd, 4);
  assert.equal(again.result.window.startMs, day);

  const ledgerSnapshot = billingSnapshot({ rule: stored, segment: segments[0], fingerprint, window: { ...window }, generatedAt: "2026-03-02T00:05:00.000Z", profitUsd: 4 });
  const ledger = settlement(ledgerSnapshot);
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger }), true);
  ledger.entry.detail.result.calculation.profitUsd = 40;
  ledger.entry.revenueUsd = 40;
  const entry = await repository.latestLedgerEntry(rule.id, window);
  assert.deepEqual([entry.revenueUsd, entry.detail.result.calculation.profitUsd], [2.25, 4]);
  entry.detail.result.calculation.profitUsd = 41;
  entry.startMs = 1;
  const entryAgain = await repository.latestLedgerEntry(rule.id, window);
  assert.deepEqual([entryAgain.startMs, entryAgain.detail.result.calculation.profitUsd], [day, 4]);

  const history = await repository.listLedgerHistory(rule.id, { startMs: day, endMs: day + DAY });
  history.records[0].calculation.profitUsd = 42;
  history.records[0].window.startMs = 2;
  const historyAgain = await repository.listLedgerHistory(rule.id, { startMs: day, endMs: day + DAY });
  assert.equal(historyAgain.records[0].calculation.profitUsd, 4);
  assert.equal(historyAgain.records[0].window.startMs, day);

  const identity = fixture.capabilityIdentity("copies");
  const capability = { state: "supported", currency: "USD", window: "natural-day", verifiedAt: Date.now(), reason: "RUNTIME_FILTERS_VERIFIED" };
  await repository.saveBillingCapability(identity, capability);
  capability.state = "mutated input";
  const read = await repository.getBillingCapability(identity);
  assert.equal(read.state, "supported");
  read.state = "mutated result";
  assert.equal((await repository.getBillingCapability(identity)).state, "supported");
});

// ---- 重结请求（C2b）：改切换时间写进结账状态表，和改分段同一个事务 ----

const stateOf = async (repository, ruleId, billDate) => (await repository.listSettlementStates([ruleId])).find((row) => row.billDate === billDate);

contract("resettle requests: one multi-row write; a newer request moves the value up and clears retry and manual records; a failed attempt keeps the request and, with a request, is recorded even when the ledger has the day", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const now = Date.UTC(2026, 0, 12, 3);
  assert.equal(await repository.requestResettle(rule.id, ["2026-01-08", "2026-01-09", "2026-01-10"], { now }), 3);
  assert.equal(await repository.requestResettle(rule.id, [], { now }), 0);
  assert.deepEqual((await repository.listPendingResettlementDays([rule.id], "2026-01-09")).map(({ ruleId, billDate }) => [ruleId, billDate]).sort(),
    [[rule.id, "2026-01-08"], [rule.id, "2026-01-09"]]);
  assert.deepEqual(await repository.listPendingResettlementDays([], "2026-01-10"), []);
  const rows = await repository.listSettlementStates([rule.id]);
  assert.deepEqual(rows.map((row) => [row.billDate, row.resettleRequestedAt, row.resettleReason, row.attempts]), [
    ["2026-01-08", now, "transition", 0], ["2026-01-09", now, "transition", 0], ["2026-01-10", now, "transition", 0]]);
  // 这天还在退避：再来一次请求，请求时刻变大（同一毫秒也变），重试的记录清掉，马上可以结
  const retry = { op: "retry", reason: "PENDING", attempts: 4, nextAttemptAt: now + HOUR, firstFailedAt: now, lastAttemptAt: now, sourceVersion: "v1", detail: { code: "PENDING" } };
  await repository.recordSettlementState(rule.id, "2026-01-10", retry, now, { requestedAt: now });
  const kept = await stateOf(repository, rule.id, "2026-01-10");
  assert.deepEqual([kept.retryReason, kept.attempts, kept.resettleRequestedAt], ["PENDING", 4, now], "失败只记退避，请求保留");
  await repository.requestResettle(rule.id, ["2026-01-10"], { now });
  const again = await stateOf(repository, rule.id, "2026-01-10");
  assert.deepEqual([again.retryReason, again.manualReason, again.attempts, again.nextAttemptAt, again.firstFailedAt, again.detail, again.resettleRequestedAt], [null, null, 0, null, null, null, now + 1]);
  // 账本里已经有这天：平常的日子不写状态行，有重结请求的日子照写（重结没成要记退避，不然每轮都再试一次）
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const window = { preset: "yesterday", startMs: Date.UTC(2026, 0, 9), endMs: Date.UTC(2026, 0, 10), timezone: "UTC" };
  const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: "2026-01-10T00:20:00.000Z", profitUsd: 2 });
  assert.equal(await repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot], { ledger: settlement(snapshot) }), true);
  // 带请求的日子由调用方说明（requestedAt 是它读状态行时看到的请求时刻），不在这张表上再查一次（同表子查询会死锁）
  await repository.recordSettlementState(rule.id, "2026-01-09", { ...retry, attempts: 9 }, now + 4);
  assert.equal((await stateOf(repository, rule.id, "2026-01-09")).attempts, 0, "账本里有这天、没说有请求：不写");
  // 行里的请求时刻和调用方读到的不一样（取数期间又来了新请求）：这次的失败状态不盖
  await repository.recordSettlementState(rule.id, "2026-01-09", { ...retry, attempts: 7 }, now + 5, { requestedAt: now - 1 });
  assert.equal((await stateOf(repository, rule.id, "2026-01-09")).attempts, 0);
  await repository.recordSettlementState(rule.id, "2026-01-09", retry, now + 6, { requestedAt: now });
  const requestedAndBooked = await stateOf(repository, rule.id, "2026-01-09");
  assert.deepEqual([requestedAndBooked.retryReason, requestedAndBooked.attempts, requestedAndBooked.resettleRequestedAt], ["PENDING", 4, now]);
});

contract("recordSettlementState with a request only updates that row: when it was deleted meanwhile (a manual read settled the day), no orphan row is inserted", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const now = Date.UTC(2026, 0, 12, 3);
  const retry = { op: "retry", reason: "PENDING", attempts: 1, nextAttemptAt: now + HOUR, firstFailedAt: now, lastAttemptAt: now, sourceVersion: "v1", detail: { code: "PENDING" } };
  await repository.requestResettle(rule.id, ["2026-01-10"], { now });
  await repository.deleteSettlementState(rule.id, "2026-01-10"); // 手动那次同时结成了，行已经删掉
  await repository.recordSettlementState(rule.id, "2026-01-10", retry, now + 1, { requestedAt: now });
  assert.equal(await stateOf(repository, rule.id, "2026-01-10"), undefined, "不补插没有请求的孤儿行");
  // 没有请求的日子（第一次失败）照常插
  await repository.recordSettlementState(rule.id, "2026-01-11", retry, now + 2);
  assert.equal((await stateOf(repository, rule.id, "2026-01-11")).attempts, 1);
});

contract("a settlement consumes only the resettle request it read; a request made while it ran stays and is due again at once", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const now = Date.UTC(2026, 0, 12, 3);
  const book = async (day, resettleRequestedAt, extra = {}) => {
    const window = { preset: "custom", startMs: Date.UTC(2026, 0, day), endMs: Date.UTC(2026, 0, day + 1), timezone: "UTC" };
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window, generatedAt: `2026-01-${String(day + 1).padStart(2, "0")}T00:20:00.000Z`, profitUsd: 2 });
    return repository.saveSnapshotsForScope(rule.id, fingerprint, [snapshot],
      { ledger: settlement(snapshot, { resettle: true }), settlement: { billDate: `2026-01-${String(day).padStart(2, "0")}`, resettleRequestedAt }, ...extra });
  };
  const retry = { op: "retry", reason: "PENDING", attempts: 4, nextAttemptAt: now + HOUR, firstFailedAt: now, lastAttemptAt: now, sourceVersion: "v1", detail: { code: "PENDING" } };
  // 读到的请求就是现在行里的：办完，行删掉
  await repository.requestResettle(rule.id, ["2026-01-08"], { now });
  assert.equal(await book(8, now), true);
  assert.equal(await stateOf(repository, rule.id, "2026-01-08"), undefined);
  // 取数期间又来了新请求（行里的值比读到的大）：行留着，请求保留（写新请求时已经把重试记录清掉了），下一轮马上再结
  await repository.requestResettle(rule.id, ["2026-01-09"], { now });
  await repository.recordSettlementState(rule.id, "2026-01-09", retry, now);
  await repository.requestResettle(rule.id, ["2026-01-09"], { now: now + 10 });
  assert.equal(await book(9, now), true);
  const left = await stateOf(repository, rule.id, "2026-01-09");
  assert.deepEqual([left.resettleRequestedAt, left.retryReason, left.attempts, left.nextAttemptAt], [now + 10, null, 0, null]);
  // 没有请求的行（平常的退避）：读到的是 null，办完删掉
  await repository.recordSettlementState(rule.id, "2026-01-07", retry, now);
  assert.equal(await book(7, null), true);
  assert.equal(await stateOf(repository, rule.id, "2026-01-07"), undefined);
  // 守卫失败：账本和删行一起回滚，请求还在
  await repository.requestResettle(rule.id, ["2026-01-06"], { now });
  assert.equal(await book(6, now, { guard: () => false }), false);
  assert.equal((await stateOf(repository, rule.id, "2026-01-06")).resettleRequestedAt, now);
});

contract("pruneSettlementStates also drops a request made before the given time (given up long ago) but keeps a recent one", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const now = Date.UTC(2026, 0, 12, 3);
  await repository.requestResettle(rule.id, ["2025-11-01"], { now: now - 40 * DAY });
  await repository.requestResettle(rule.id, ["2025-11-02"], { now: now - 2 * DAY });
  await repository.recordSettlementState(rule.id, "2025-11-03", { op: "retry", reason: "PENDING", attempts: 1, nextAttemptAt: 1, firstFailedAt: 1, lastAttemptAt: 1, sourceVersion: null, detail: null }, now);
  assert.equal(await repository.pruneSettlementStates("2025-12-01", 500, now - 31 * DAY), 2, "没有请求的和请求早已放弃的");
  assert.deepEqual((await repository.listSettlementStates([rule.id])).map((row) => row.billDate), ["2025-11-02"]);
  // 不带第三个参数：有请求的一律不删（和以前一样）
  await repository.requestResettle(rule.id, ["2025-11-04"], { now: 1 });
  assert.equal(await repository.pruneSettlementStates("2025-12-01", 500), 0);
});

contract("createRule: a binding created on the day an earlier one was archived no longer gets an accounting floor (whole days; the day's revenue goes to the last bound)", async ({ repository, fixture }) => {
  const old = await fixture.createRule({ canonicalKey: `up:${fixture.tag}:floor`, billingPolicy: "immediate", timezone: "UTC", channels: [{ channelId: fixture.channel(1), name: "A" }] });
  const at = Date.now() - 60000;
  assert.equal(await repository.archiveRule(old.id, { now: at }), true);
  const sameChannel = await fixture.createRule({ tokenId: fixture.token(2), billingPolicy: "immediate", timezone: "UTC", channels: [{ channelId: fixture.channel(1), name: "A" }] });
  assert.equal(sameChannel.accountingFloorMs, null, "同一个渠道：不再从解除那一刻起算");
  assert.ok(sameChannel.boundAtMs >= old.boundAtMs, "后绑的绑定时刻不早于先绑的");
  const sameKey = await fixture.createRule({ tokenId: fixture.token(3), canonicalKey: `up:${fixture.tag}:floor`, billingPolicy: "immediate", timezone: "UTC", channels: [{ channelId: fixture.channel(3), name: "C" }] });
  assert.equal(sameKey.accountingFloorMs, null, "同一把 Key 也不");
});




contract("segment keys (K1c)：一段有不止一把 Key 时（K2b 开始写才会真的发生，这版用后门造），listSegments 的 JOIN 把同一段的几行折叠进一个 segment.keys 数组，不会把段拆成几份、也不会漏掉哪一把", async ({ repository, fixture, insertKey }) => {
  assert.ok(insertKey, "运行方要提供 insertSegmentKeyRow");
  const rule = await fixture.createRule({ canonicalKey: `up:${fixture.tag}:sk-multi`, billingPolicy: "immediate", timezone: "UTC" });
  const [segment] = await repository.listSegments(rule.id);
  assert.equal(segment.keys.length, 1, "造之前只有 rules 上那一把");
  const extraStationId = fixture.station("up-extra"), extraTokenId = fixture.token(77);
  await insertKey({ segmentId: segment.id, upstreamStationId: extraStationId, tokenId: extraTokenId, tokenName: "Extra" });
  const segments = await repository.listSegments(rule.id);
  assert.equal(segments.length, 1, "多了一把 Key 的行，段数不变，不会把一段拆成两段");
  const keys = segments[0].keys.map((key) => [key.upstreamStationId, key.tokenId, key.tokenName]).sort((a, b) => a[1] - b[1]);
  assert.deepEqual(keys, [[rule.upstreamStationId, rule.tokenId, rule.tokenName], [extraStationId, extraTokenId, "Extra"]].sort((a, b) => a[1] - b[1]),
    "两把都在同一段的 keys 里，不多不少");
});

contract("listSettlementStates with billDates only returns those days", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const now = Date.UTC(2026, 0, 12, 3);
  await repository.requestResettle(rule.id, ["2025-10-01", "2025-10-02", "2025-10-03"], { now, manualReason: "RESETTLE_TOO_OLD" });
  assert.deepEqual((await repository.listSettlementStates([rule.id], { billDates: ["2025-10-02"] })).map((row) => row.billDate), ["2025-10-02"]);
  assert.deepEqual(await repository.listSettlementStates([rule.id], { billDates: [] }), []);
  assert.equal((await repository.listSettlementStates([rule.id])).length, 3, "不给日期读全部");
});

contract("archiveRule writes the archive time in milliseconds; listRecentlyArchivedRules returns only anchored rules archived since the given time", async ({ repository, fixture }) => {
  const anchored = await fixture.createRule({ canonicalKey: `up:${fixture.tag}:anchored` });
  const plain = await fixture.createRule({ tokenId: fixture.token(7), channels: [{ channelId: fixture.channel(7), name: "other" }] });
  const at = Date.UTC(2026, 0, 12, 6, 30);
  assert.equal(await repository.archiveRule(anchored.id, { now: at }), true);
  assert.equal(await repository.archiveRule(plain.id, { now: at }), true);
  assert.equal((await repository.getRule(anchored.id, { includeArchived: true })).archivedAtMs, at);
  assert.equal(await repository.getRule(anchored.id), null);
  const recent = (await repository.listRecentlyArchivedRules(at - 1)).filter((rule) => [anchored.id, plain.id].includes(rule.id));
  assert.deepEqual(recent.map((rule) => [rule.id, rule.archivedAtMs]), [[anchored.id, at]], "没锚定过的（没有 canonicalKey）不回看");
  assert.equal(recent[0].channels.length, 1, "带着渠道");
  assert.deepEqual((await repository.listRecentlyArchivedRules(at + 1)).filter((rule) => rule.id === anchored.id), [], "解除得更早的不返回");
});

contract("saveSnapshotsForScope on an archived rule: only with archived: true, only a ledger entry whose day starts before the archive time", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ canonicalKey: `up:${fixture.tag}:anchored2` });
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const at = Date.UTC(2026, 0, 12, 6, 30);
  const day = (n) => ({ preset: "custom", startMs: Date.UTC(2026, 0, n), endMs: Date.UTC(2026, 0, n + 1), timezone: "UTC" });
  const entryFor = (n) => {
    const snapshot = billingSnapshot({ rule, segment, fingerprint, window: day(n), generatedAt: `2026-01-${String(n + 1).padStart(2, "0")}T00:20:00.000Z`, profitUsd: 2 });
    return { snapshot, ledger: settlement(snapshot) };
  };
  assert.equal(await repository.archiveRule(rule.id, { now: at }), true);
  const archivedFingerprint = await fixture.fingerprint(rule.id, { includeArchived: true });
  const before = entryFor(11), onArchiveDay = entryFor(12), after = entryFor(13);
  // 不说 archived: true：照旧写不进去
  assert.equal(await repository.saveSnapshotsForScope(rule.id, archivedFingerprint, [], { ledger: before.ledger, archived: false }), false);
  // 解除前的日子、解除当天（开始早于解除时刻）：写得进账本
  assert.equal(await repository.saveSnapshotsForScope(rule.id, archivedFingerprint, [], { ledger: before.ledger, archived: true }), true);
  assert.equal(await repository.saveSnapshotsForScope(rule.id, archivedFingerprint, [], { ledger: onArchiveDay.ledger, archived: true }), true);
  // 解除以后才开始的日子、不带账本的：不写
  assert.equal(await repository.saveSnapshotsForScope(rule.id, archivedFingerprint, [], { ledger: after.ledger, archived: true }), false);
  assert.equal(await repository.saveSnapshotsForScope(rule.id, archivedFingerprint, [before.snapshot], { archived: true }), false, "只许记账本");
  assert.deepEqual((await repository.listLedgerDays([rule.id], "2026-01-01")).map((row) => row.billDate).sort(), ["2026-01-11", "2026-01-12"]);
});

contract("pruneSettlementStates never drops RESETTLE_TOO_OLD or RESETTLE_SHRUNK rows (waiting for a person), however old; they go once handled", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const now = Date.UTC(2026, 0, 12, 3);
  await repository.requestResettle(rule.id, ["2025-10-01"], { now: now - 60 * DAY, manualReason: "RESETTLE_TOO_OLD" });
  await repository.requestResettle(rule.id, ["2025-10-02"], { now: now - 60 * DAY });
  const shrunk = { op: "sticky", reason: "RESETTLE_SHRUNK", attempts: 0, manualSince: now - 59 * DAY, nextAttemptAt: null, firstFailedAt: now - 60 * DAY, lastAttemptAt: now - 59 * DAY, sourceVersion: null, detail: { code: "RESETTLE_SHRUNK", side: "revenue" } };
  await repository.recordSettlementState(rule.id, "2025-10-02", shrunk, now - 59 * DAY, { requestedAt: now - 60 * DAY });
  await repository.requestResettle(rule.id, ["2025-10-03"], { now: now - 60 * DAY });
  assert.equal(await repository.pruneSettlementStates("2025-12-01", 500, now - 31 * DAY), 1, "只删放弃了的普通请求");
  assert.deepEqual((await repository.listSettlementStates([rule.id])).map((row) => [row.billDate, row.manualReason]), [["2025-10-01", "RESETTLE_TOO_OLD"], ["2025-10-02", "RESETTLE_SHRUNK"]]);
});


contract("channel optout (K2c): archiveRule({ optout: true }) records the rule's channels as user-stopped in the same transaction; plain archive records nothing; removeChannelOptouts deletes only the given channels; re-stopping is idempotent", async ({ repository, fixture }) => {
  const stopped = await fixture.createRule({ channels: [{ channelId: fixture.channel(81), name: "A" }, { channelId: fixture.channel(82), name: "B" }] });
  const plain = await fixture.createRule({ tokenId: fixture.token(83), channels: [{ channelId: fixture.channel(83), name: "C" }] });
  assert.equal(await repository.archiveRule(plain.id), true);
  assert.deepEqual((await repository.listChannelOptouts(plain.ownStationId)).filter((row) => row.channelId === fixture.channel(83)), [], "普通解除不记「用户停的」");
  const at = Date.UTC(2026, 9, 27, 3);
  assert.equal(await repository.archiveRule(stopped.id, { now: at, optout: true }), true);
  const rows = (await repository.listChannelOptouts(stopped.ownStationId)).filter((row) => [fixture.channel(81), fixture.channel(82)].includes(row.channelId));
  assert.deepEqual(rows.map((row) => [row.channelId, row.atMs]), [[fixture.channel(81), at], [fixture.channel(82), at]].sort((a, b) => a[0] - b[0]));
  // 已经解除的再停一次：什么也不记、不报错
  assert.equal(await repository.archiveRule(stopped.id, { now: at + 1000, optout: true }), false);
  assert.equal((await repository.listChannelOptouts(stopped.ownStationId)).filter((row) => row.atMs === at + 1000).length, 0);
  // 另一条绑定又用了同一个渠道、再停：不重复、时刻保留第一次
  const again = await fixture.createRule({ tokenId: fixture.token(84), channels: [{ channelId: fixture.channel(81), name: "A" }] });
  await repository.archiveRule(again.id, { now: at + 5000, optout: true });
  const first = (await repository.listChannelOptouts(stopped.ownStationId)).find((row) => row.channelId === fixture.channel(81));
  assert.equal(first.atMs, at, "时刻保留第一次");
  // 用户在「渠道」页签点「开始算利润」：删掉这一行；只删给的渠道
  assert.equal(await repository.removeChannelOptouts(stopped.ownStationId, [fixture.channel(81)]), 1);
  assert.deepEqual((await repository.listChannelOptouts(stopped.ownStationId)).filter((row) => [fixture.channel(81), fixture.channel(82)].includes(row.channelId)).map((row) => row.channelId), [fixture.channel(82)]);
  assert.equal(await repository.removeChannelOptouts(stopped.ownStationId, []), 0);
  // 别的自营站点的同编号渠道不受影响
  assert.deepEqual(await repository.listChannelOptouts(fixture.station("own-nobody")), []);
});

// 换 Key（渠道换成了同一个上游的另一把 Key，server/reconciliation.js 的 keyAgentRoundFor）：同一个事务把绑定的 Key 改成新的；倍率不变不切段，倍率变了才切段。










// 每个渠道每天用过哪几把 Key：记、读；已经记过的忽略；没记过的天不出现；按绑定、日期范围读


contract("markKeyIdle: the idle timer reads back as keyIdle (since, day, token); null clears it", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ channels: [{ channelId: fixture.channel(222), name: "I" }] });
  assert.equal((await repository.getRule(rule.id)).keyIdle ?? null, null);
  await repository.markKeyIdle(rule.id, { sinceMs: 1793000000123, day: "2026-11-03", tokenId: 77 });
  assert.deepEqual((await repository.getRule(rule.id)).keyIdle, { sinceMs: 1793000000123, day: "2026-11-03", tokenId: 77 });
  assert.deepEqual((await repository.listRules()).find((item) => item.id === rule.id).keyIdle, { sinceMs: 1793000000123, day: "2026-11-03", tokenId: 77 }, "列表里也读得到（重启后读规则就是这条路）");
  await repository.markKeyIdle(rule.id, null);
  assert.equal((await repository.getRule(rule.id)).keyIdle ?? null, null);
});

contract("markKeyIssue: an open issue reads back as keyIssue; null clears it", async ({ repository, fixture }) => {
  const rule = await fixture.createRule({ channels: [{ channelId: fixture.channel(221), name: "M" }] });
  assert.equal((await repository.getRule(rule.id)).keyIssue ?? null, null);
  await repository.markKeyIssue(rule.id, { code: "CHANNEL_KEY_UNMATCHED", sinceMs: 12345 });
  assert.deepEqual((await repository.getRule(rule.id)).keyIssue, { code: "CHANNEL_KEY_UNMATCHED", sinceMs: 12345 });
  const issue = { code: "KEY_GROUP_CHANGED", sinceMs: 12345, observedByMs: 13000, lastConfirmedAtMs: null,
    tokenId: fixture.token(9), upstreamStationId: fixture.station("up2"), channelId: fixture.channel(221) };
  await repository.markKeyIssue(rule.id, issue);
  assert.deepEqual((await repository.listRules()).find((item) => item.id === rule.id).keyIssue, issue);
  await repository.markKeyIssue(rule.id, null);
  assert.equal((await repository.getRule(rule.id)).keyIssue ?? null, null);
});

contract("markKeyIssue: stale binding or cleared issue cannot be overwritten", async ({ repository, fixture }) => {
  const { id } = await fixture.createRule({ channels: [{ channelId: fixture.channel(221), name: "M" }] });
  const rule = await repository.getRule(id);
  const issue = { code: "KEY_ROTATION_TIME_REQUIRED", sinceMs: 12345 };
  assert.equal(await repository.markKeyIssue(id, issue, { ...rule, scopeVersion: rule.scopeVersion + 1 }), false);
  assert.equal(await repository.markKeyIssue(id, issue, { ...rule, canonicalKey: "stale-key" }), false);
  assert.equal(await repository.markKeyIssue(id, issue, rule), true);
  const withIssue = await repository.getRule(id);
  await repository.markKeyIssue(id, null);
  assert.equal(await repository.markKeyIssue(id, issue, withIssue), false);
  assert.equal((await repository.getRule(id)).keyIssue ?? null, null);
});

contract("markKeyIssue compares the entire issue, including code and merged upstream details", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const issue = { code: "KEY_ROTATION_TIME_REQUIRED", sinceMs: 12345, upstreamStationId: fixture.station("up2"),
    moves: [[fixture.channel(1), fixture.station("up2"), fixture.token(1)]] };
  await repository.markKeyIssue(rule.id, issue);
  const previous = await repository.getRule(rule.id);
  const merged = { ...issue, upstreamStationId: fixture.station("up"), moves: [[fixture.channel(1), fixture.station("up"), fixture.token(1)]] };
  assert.equal(await repository.markKeyIssue(rule.id, merged, previous), true);
  assert.equal(await repository.markKeyIssue(rule.id, issue, previous), false);
  const current = await repository.getRule(rule.id);
  assert.equal(await repository.markKeyIssue(rule.id, issue, { ...current, keyIssue: { ...merged, code: "CHANNEL_KEY_UNMATCHED" } }), false);
  assert.deepEqual((await repository.getRule(rule.id)).keyIssue, merged);
});

contract("saveSnapshotsForScope rechecks a Key issue under the rule lock without invalidating prior days", async ({ repository, fixture }) => {
  const rule = await fixture.createRule();
  const [segment] = await repository.listSegments(rule.id);
  const fingerprint = await fixture.fingerprint(rule.id);
  const start = Date.UTC(2026, 0, 5);
  const book = (startMs) => repository.saveSnapshotsForScope(rule.id, fingerprint, [], { ledger: settlement(billingSnapshot({
    rule, segment, fingerprint, window: { preset: "custom", startMs, endMs: startMs + DAY, timezone: "UTC" },
    generatedAt: new Date(startMs + DAY + HOUR).toISOString(),
  })) });
  await repository.markKeyIssue(rule.id, { code: "KEY_ROTATION_TIME_REQUIRED", sinceMs: start + HOUR }, rule);
  assert.equal(await book(start), false);
  assert.equal(await book(start - DAY), true);
  assert.deepEqual((await repository.listLedgerHistory(rule.id, { startMs: start - DAY, endMs: start + DAY })).records.map((record) => record.billDate), ["2026-01-04"]);
});

contract("bindingTransaction locks rules for the requested own station and retains unrelated commits", async ({ repository, fixture }) => {
  const first = await fixture.createRule();
  const second = await fixture.createRule({ tokenId: fixture.token(2), channels: [{ channelId: fixture.channel(2), name: "Second" }] });
  const other = await fixture.createRule({ ownStationId: fixture.station("other"), tokenId: fixture.token(3),
    channels: [{ channelId: fixture.channel(3), name: "Other" }] });
  await repository.bindingTransaction(async (tx) => {
    const locked = await tx.listRules({ includeArchived: true, lockOwnStationId: first.ownStationId });
    assert.deepEqual(locked.map((rule) => rule.id), [first.id, second.id].sort());
    await tx.markKeyIssue(first.id, { code: "CHANNEL_KEY_UNMATCHED", sinceMs: 1 });
    await repository.markKeyIssue(other.id, { code: "KEY_REVEAL_DENIED", sinceMs: 2 });
  });
  assert.equal((await repository.getRule(first.id)).keyIssue.code, "CHANNEL_KEY_UNMATCHED");
  assert.equal((await repository.getRule(other.id)).keyIssue.code, "KEY_REVEAL_DENIED");
});
