import { selectOwnStation } from "./stations.js";
import { createHash } from "node:crypto";
import { ownChannelConfigHash, testOwnChannel } from "../lib/providers.js";
import { ownProbeRestriction } from "../lib/own-request-budget.js";
import { broadcast } from "../lib/notify.js";
import { CHANNEL_HEALTH_DEFAULTS, CHANNEL_HEALTH_FAILURE_CODES as CHANNEL_FAILURES, CHANNEL_HEALTH_OUTCOME as OUTCOME, CHANNEL_HEALTH_TRIGGER as TRIGGER, channelHealthModelState } from "../lib/channel-health.js";
import { ChannelHealthStore, channelHealthSourceId, CHANNEL_HEALTH_RETENTION_MS } from "./channel-health-store.js";
import { ReconciliationRepository } from "./reconciliation-repository.js";
import { channelHealthGroupMembers, channelHealthMonitoring, channelSummary, confirmedChannelAttribution, effectiveTestModels } from "./channel-health-view.js";
import { reconcileChannelHealthAlerts } from "./channel-health-alerts.js";
import { createChannelHealthActions, frozenConfiguration, sameChannelStop } from "./channel-health-actions.js";

const CONCURRENCY = 4;
const SCAN_INTERVAL_MS = 60000;
const MANUAL_COOLDOWN_MS = 30000;
const HOUR_MS = 3600000;
const selector = (job) => job.triggerKind === TRIGGER.scheduled ? "s" : "m";
const hashModel = (model) => createHash("sha256").update(model).digest("hex").slice(0, 16);
const logScanFailure = () => console.error("渠道健康轮询未完成");

export function createChannelHealth(rt, {
  store = new ChannelHealthStore(rt.pool),
  alertRepository = new ReconciliationRepository(rt.pool),
  probe = testOwnChannel,
  notify = broadcast,
  now = Date.now,
  retryDelay = () => 20000 + Math.floor(Math.random() * 10001),
  actionProviders,
} = {}) {
  const jobs = new Map(), transientJobs = new Map(), queued = [], manual = [], runningChannels = new Set();
  const removals = new Map();
  let inFlight = 0, round = null, nextScanAt = 0, nextCleanupAt = 0, cachedContext = null;
  const settings = () => ({ ...CHANNEL_HEALTH_DEFAULTS, ...rt.store.settings });

  function context(ownStationId) {
    const station = selectOwnStation(rt).station;
    if (!station || station.id !== ownStationId) return null;
    const catalogue = rt.channelOnboarding?.getSourceCatalogue({ copyChannels: false });
    if (!catalogue?.verified || catalogue.ownSource.stationId !== ownStationId) return null;
    if (cachedContext?.catalogueChannels !== catalogue.channels || cachedContext.stationId !== ownStationId
        || cachedContext.namespace !== catalogue.ownSource.namespaceKey) {
      cachedContext = {
        catalogueChannels: catalogue.channels, stationId: ownStationId, namespace: catalogue.ownSource.namespaceKey,
        sourceId: channelHealthSourceId(ownStationId, catalogue.ownSource.namespaceKey),
        channels: new Map(catalogue.channels.filter((channel) => !channel.missing && channel.id > 0 && channel.id <= 2147483647)
          .map((channel) => [channel.id, channel])),
      };
    }
    return { ...cachedContext, station, catalogue };
  }
  const actions = createChannelHealthActions(rt, { context, store, now, notify, ...actionProviders });

  const channelKeyOf = ({ sourceId }, channelId) => `${sourceId.toString("hex")}:${channelId}`;
  const activeJob = (ctx, channelId, model) => jobs.get(`${channelKeyOf(ctx, channelId)}:${hashModel(model)}`);
  const jobRef = (job) => ({ jobId: job.jobId, model: job.model, state: job.state });
  const publicJob = (job) => ({
    ...jobRef(job),
    ...(job.retryAt == null ? {} : { retryAt: job.retryAt }),
    ...(job.reasonCode ? { reasonCode: job.reasonCode } : {}),
    ...(job.result ? { result: job.result } : {}),
  });

  function pump() {
    while (inFlight < CONCURRENCY && (manual.length || queued.length)) {
      const runnable = (job) => !runningChannels.has(job.channelKey);
      const manualIndex = manual.findIndex(runnable);
      const queue = manualIndex === -1 ? queued : manual;
      const index = manualIndex === -1 ? queued.findIndex(runnable) : manualIndex;
      if (index === -1) return;
      const [job] = queue.splice(index, 1);
      job.state = "running";
      job.retryAt = null;
      inFlight++;
      runningChannels.add(job.channelKey);
      run(job).catch(() => {
        job.state = "failed";
        job.reasonCode = "INVALID_RESPONSE";
        console.error("渠道测活记录写入失败");
      }).finally(() => {
        inFlight--;
        runningChannels.delete(job.channelKey);
        if (job.state !== "waiting") {
          jobs.delete(job.key);
          if (job.priority && job.state !== "complete") {
            transientJobs.set(job.jobId, { job, expiresAt: now() + HOUR_MS });
          }
          job.finish();
        }
        pump();
      });
    }
  }

  async function run(job) {
    const ctx = context(job.ownStationId);
    const cached = ctx?.channels.get(job.channelId), config = settings();
    const scheduled = job.triggerKind === TRIGGER.scheduled;
    if (!ctx || !ctx.sourceId.equals(job.sourceId) || !job.restore && (!cached || ctx.catalogue.stale)
        || scheduled && (cached.status !== 1 || config.channelHealthEnabled !== true)) {
      job.state = "cancelled";
      return;
    }
    const saved = (await store.states(job.sourceId, job.channelId)).get(job.channelId);
    if (!job.restore && saved?.actionId) {
      job.state = "cancelled";
      return;
    }
    if (!saved?.monitored && !job.restore) {
      job.state = "cancelled";
      job.reasonCode = "CHANNEL_NOT_MONITORED";
      return;
    }
    if (scheduled && (!saved.autoEnabled || !effectiveTestModels(cached, saved).effectiveModels.includes(job.model))) {
      job.state = "cancelled";
      return;
    }
    const needsLiveRead = !!job.restore || cached.status === 2;
    if (saved?.grant && needsLiveRead && !job.restore) {
      job.state = "cancelled";
      return;
    }
    const managed = job.restore?.item.source === "balance";
    async function readProbeChannel() {
      const current = await actions.read(ctx, job.channelId).catch(() => null);
      if (!managed || !current || frozenConfiguration(current, saved, job.restore.item)) return current;
      await actions.invalidate(ctx, job.channelId, saved);
      return null;
    }
    const channel = needsLiveRead ? await readProbeChannel() : cached;
    const configHash = channel && (channel.configHash ?? ownChannelConfigHash(channel));
    if (!channel || needsLiveRead && (channel.status !== 2 || job.restore && (
      channel.revision !== job.restore.item.revision || configHash !== job.restore.item.configHash || !sameChannelStop(channel, job.restore.item)))
      || job.attemptNo === 2 && (job.channelRevision !== channel.revision || job.configHash != null && job.configHash !== configHash)) {
      Object.assign(job, { state: "cancelled", reasonCode: needsLiveRead ? "CHANNEL_CONFIG_CHANGED" : undefined });
      return;
    }
    const startRevision = channel.revision;
    job.channelRevision ??= startRevision;
    job.configHash ??= configHash;
    if (managed) {
      job.upstreamStationId = saved.grant.upstreamStationId;
      await actions.prepareProbe(ctx, job);
    }
    const result = await probe(ctx.station, job.channelId, {
      model: job.model, timeoutMs: config.channelHealthTimeoutMs,
      probeToken: rt.store.channelHealthProbeToken,
      probeUserId: config.channelHealthProbeUserId ?? (ctx.station.userId || ctx.catalogue.ownSource.accountId),
    });
    const finishedAtMs = now();
    const current = needsLiveRead ? await readProbeChannel() : null;
    const afterCtx = context(job.ownStationId);
    const afterChannel = needsLiveRead ? current : afterCtx?.channels.get(job.channelId);
    if (!afterChannel || !afterCtx?.sourceId.equals(job.sourceId) || afterChannel.revision !== startRevision
        || (afterChannel.configHash ?? ownChannelConfigHash(afterChannel)) !== configHash
        || needsLiveRead && (afterChannel.status !== 2 || !sameChannelStop(afterChannel, channel))) {
      job.state = "cancelled";
      return;
    }
    if (result.retryAt != null) {
      Object.assign(job, { state: "restricted", retryAt: result.retryAt, reasonCode: result.reasonCode });
      return;
    }
    const observedAtMs = finishedAtMs, retryAt = !result.success && job.attemptNo === 1 && CHANNEL_FAILURES.has(result.reasonCode)
      ? observedAtMs + retryDelay() : null;
    const outcome = result.success
      ? result.latencyMs >= config.channelHealthSlowMs ? OUTCOME.slow : OUTCOME.healthy
      : job.attemptNo === 2 && CHANNEL_FAILURES.has(result.reasonCode) ? OUTCOME.failing : OUTCOME.unavailable;
    const attempt = {
      channelId: job.channelId, triggerKind: job.triggerKind, slotMs: job.slotMs,
      attemptNo: job.attemptNo, observedAtMs, model: job.model, outcome, latencyMs: result.latencyMs, reasonCode: result.reasonCode, reasonDetail: managed ? null : result.reasonDetail ?? null,
    };
    await store.record(job.sourceId, attempt, (prior) => ({
      ...prior,
      ...(prior.channelRevision != null && prior.channelRevision !== startRevision || prior.configHash != null && prior.configHash !== configHash
        ? { fault: false, faultReason: null, determined: null, lastSuccessAt: null } : {}),
      ...(scheduled ? { lastScheduledSlot: job.slotMs } : { lastManualSlot: job.slotMs }),
      pending: retryAt == null ? null : { triggerKind: job.triggerKind, slotMs: job.slotMs, retryAt, channelRevision: startRevision, configHash },
      observedAtMs, latencyMs: result.success ? attempt.latencyMs : null, reasonCode: attempt.reasonCode, reasonDetail: attempt.reasonDetail,
      channelRevision: startRevision, configHash, channelStatus: channel.status, outcome, restoreActionId: job.restore?.id ?? null,
      ...(result.success ? { fault: false, lastSuccessAt: observedAtMs, determined: outcome === OUTCOME.slow ? "slow" : "healthy" } : {}),
      ...(outcome === OUTCOME.failing ? { fault: true, faultReason: attempt.reasonCode,
        faultAttempt: { slotMs: job.slotMs, triggerKind: job.triggerKind, attemptNo: job.attemptNo } } : {}),
    }));
    if (managed) await actions.finishProbe(ctx, job, attempt, result.success);
    job.result = attempt;
    if (retryAt == null) {
      job.state = "complete";
      if (!scheduled) nextScanAt = 0;
      return;
    }
    job.state = "waiting";
    job.retryAt = retryAt;
    job.attemptNo = 2;
    const timer = setTimeout(() => {
      (job.priority ? manual : queued).push(job);
      pump();
    }, Math.max(0, retryAt - now()));
    timer.unref?.();
  }

  function enqueue(ctx, channelId, kind, slotMs, model, pending = null, restore = null) {
    const channelKey = channelKeyOf(ctx, channelId), modelHash = hashModel(model);
    const job = {
      key: `${channelKey}:${modelHash}`, channelKey, sourceId: ctx.sourceId, ownStationId: ctx.station.id, channelId,
      triggerKind: kind, slotMs, model, attemptNo: pending ? 2 : 1, priority: kind === TRIGGER.manual,
      channelRevision: pending?.channelRevision, configHash: pending?.configHash, restore,
      state: "queued",
    };
    job.jobId = `${ctx.sourceId.toString("hex").slice(0, 16)}-${channelId}-${selector(job)}${slotMs}-${modelHash}`;
    job.done = new Promise((resolve) => { job.finish = resolve; });
    jobs.set(job.key, job);
    (job.priority ? manual : queued).push(job);
    pump();
    return job;
  }

  async function submit(ctx, channel, model, restoreActionId, automatic = false) {
    const restore = restoreActionId ? await actions.restoreProbe(ctx, channel.id, restoreActionId) : null;
    if (!restore && ctx.catalogue.stale) return { reasonCode: "CATALOGUE_STALE" };
    const saved = (await store.states(ctx.sourceId, channel.id)).get(channel.id);
    if (!restore && (saved?.actionId || saved?.grant && channel.status !== 1)) return { reasonCode: "RESTORE_NOT_OWNED" };
    if (!restore && !saved?.monitored) return { reasonCode: "CHANNEL_NOT_MONITORED" };
    const { effectiveModels } = effectiveTestModels(channel, saved);
    if (model !== undefined && !channel.models?.includes(model) && !effectiveModels.includes(model)) {
      return { reasonCode: "MODEL_CONFIG_ERROR", status: 400 };
    }
    const models = restore ? restore.item.requiredModels : model === undefined ? effectiveModels : [model];
    if (!models.length) return { reasonCode: "MODEL_CONFIG_ERROR" };
    const time = now(), active = models.map((name) => activeJob(ctx, channel.id, name));
    if (restore && active.some((job) => job && job.restore?.id !== restore.id)) {
      return { reasonCode: "PROBE_COOLDOWN", retryAt: time + MANUAL_COOLDOWN_MS };
    }
    if (active.some((job) => !job)) {
      const cooldownEnd = Math.max(...models.map((name, index) => {
        const slot = channelHealthModelState(saved?.state, name)?.lastManualSlot;
        return active[index] || slot == null ? 0 : slot + MANUAL_COOLDOWN_MS;
      }));
      if (time < cooldownEnd) return { reasonCode: "PROBE_COOLDOWN", retryAt: cooldownEnd };
      const restriction = ownProbeRestriction(ctx.station.baseUrl, time);
      if (restriction) return restriction;
    }
    if (restore?.item.source === "balance" && active.some((job) => !job)) {
      await actions.reserveProbes(ctx, restore, models.filter((_, i) => !active[i]), time, automatic);
    }
    const accepted = models.map((name, index) => {
      const job = active[index];
      if (!job) return enqueue(ctx, channel.id, TRIGGER.manual, time, name, null, restore);
      job.priority = true;
      const position = queued.indexOf(job);
      if (position !== -1) manual.push(...queued.splice(position, 1));
      return job;
    });
    const refs = accepted.map(jobRef), first = refs[0];
    return { jobId: first.jobId, state: first.state, ...(model === undefined ? {} : { model }), jobs: refs };
  }

  async function getJob(ctx, channelId, jobId) {
    const identity = /^([a-f0-9]{16})-([1-9]\d{0,9})-([sm])(\d{1,15})-([a-f0-9]{16})$/.exec(jobId);
    if (!identity || identity[1] !== ctx.sourceId.toString("hex").slice(0, 16) || Number(identity[2]) !== channelId) return null;
    const active = jobs.get(`${channelKeyOf(ctx, channelId)}:${identity[5]}`);
    if (active?.jobId === jobId) return publicJob(active);
    const transient = transientJobs.get(jobId);
    if (transient && transient.expiresAt > now()) return publicJob(transient.job);
    const triggerKind = identity[3] === "s" ? TRIGGER.scheduled : TRIGGER.manual;
    const slotMs = Number(identity[4]);
    if (slotMs < now() - CHANNEL_HEALTH_RETENTION_MS) return null;
    const rows = await store.jobAttempts(ctx.sourceId, channelId, triggerKind, slotMs);
    const result = rows.findLast((row) => hashModel(row.model) === identity[5]);
    if (!result) return null;
    const interrupted = result.attemptNo === 1 && result.outcome === OUTCOME.unavailable && CHANNEL_FAILURES.has(result.reasonCode);
    return { jobId, model: result.model, state: interrupted ? "interrupted" : "complete", result };
  }

  async function scan(time) {
    const config = settings();
    const own = selectOwnStation(rt).station;
    const ctx = own && context(own.id);
    if (!ctx) return;
    const source = ctx.sourceId.toString("hex");
    const removed = removals.get(source) ?? [];
    removals.delete(source);
    const initial = await store.states(ctx.sourceId);
    await actions.inspect(ctx, initial);
    const intervalMs = config.channelHealthIntervalMinutes * 60000;
    const slotMs = Math.floor(time / intervalMs) * intervalMs;
    const pending = [];
    if (config.channelHealthEnabled && !ctx.catalogue.stale && !ownProbeRestriction(own.baseUrl, time)) {
      for (const channel of ctx.channels.values()) {
        const current = initial.get(channel.id);
        if (channel.status !== 1 || current?.monitored !== true || !current.autoEnabled) continue;
        for (const model of effectiveTestModels(channel, current).effectiveModels) {
          if (activeJob(ctx, channel.id, model)) continue;
          const state = channelHealthModelState(current?.state, model);
          const retry = state?.pending;
          if (retry?.triggerKind === TRIGGER.scheduled && retry.slotMs === slotMs) {
            if (retry.retryAt <= time) pending.push(enqueue(ctx, channel.id, TRIGGER.scheduled, slotMs, model, retry).done);
          } else if (state?.lastScheduledSlot == null || state.lastScheduledSlot < slotMs) {
            pending.push(enqueue(ctx, channel.id, TRIGGER.scheduled, slotMs, model).done);
          }
        }
      }
    }
    await Promise.all(pending);
    // 一轮结束后只给仍属于同一目录来源的渠道发告警。
    const current = context(own.id);
    if (!current || !current.sourceId.equals(ctx.sourceId)) return;
    const attribution = await confirmedChannelAttribution(rt, current);
    const states = await store.states(current.sourceId);
    const items = [...current.channels.values()].filter(({ id }) => states.get(id)?.monitored === true).map((channel) => {
      const saved = states.get(channel.id), monitoring = channelHealthMonitoring(channel, saved);
      const allHealthy = monitoring.modelStates.every((state) => state.healthState === "healthy" || state.healthState === "slow");
      const lastSuccessAt = allHealthy ? Math.max(-1, ...monitoring.modelStates.map((state) => state.lastSuccessAt ?? -1)) : -1;
      return { ...channelSummary(channel, saved, attribution.get(channel.id), monitoring), lastSuccessAt };
    });
    const removedGroups = channelHealthGroupMembers([...removed].filter((id) => !states.get(id)?.monitored).map((id) => {
      const match = attribution.get(id);
      return { channelId: id, attribution: { upstreamAccountId: match?.accountId, sharedKeyId: match?.keyId } };
    }));
    await reconcileChannelHealthAlerts(rt, alertRepository, notify, current.sourceId, items, now(), {
      enabled: !current.catalogue.stale && settings().channelHealthEnabled, removedGroups,
    });
  }

  async function tick() {
    const time = now();
    if (time >= nextCleanupAt) {
      nextCleanupAt = time + HOUR_MS;
      for (const [id, job] of transientJobs) if (job.expiresAt <= time) transientJobs.delete(id);
      await store.cleanup(time);
    }
    if (round || time < nextScanAt) return round;
    nextScanAt = time + SCAN_INTERVAL_MS;
    round = scan(time).finally(() => { round = null; });
    return round;
  }

  function wake(sourceId, removed = []) {
    if (removed.length) {
      const source = sourceId.toString("hex");
      if (!removals.has(source)) removals.set(source, new Set());
      for (const id of removed) removals.get(source).add(id);
    }
    nextScanAt = 0;
    if (round) {
      // 这轮可能已读过旧清单，结束后补一轮。多次保存共用下一轮。
      round.finally(() => {
        if (nextScanAt === 0) tick().catch(logScanFailure);
      }).catch(logScanFailure);
    } else tick().catch(logScanFailure);
  }

  async function balanceSaved(observation, amount) {
    const own = selectOwnStation(rt).station;
    const ctx = own && context(own.id);
    if (ctx) await actions.observe(ctx, observation, amount, submit);
  }

  function probing(stationId) {
    return [...jobs.values()].some((job) => job.restore?.item.source === "balance"
      && (job.ownStationId === stationId || job.upstreamStationId === stationId) && job.state === "running");
  }

  return { context, store, actions, balanceSaved, probing, submit, getJob, tick, wake, now };
}

export function startChannelHealth(rt, dependencies) {
  const service = rt.channelHealth = createChannelHealth(rt, dependencies);
  const reconcileStartup = async () => {
    const own = selectOwnStation(rt).station;
    if (!own) return;
    let ctx = service.context(own.id);
    if (!ctx && rt._channelOnboardingSync) {
      await rt._channelOnboardingSync;
      ctx = service.context(own.id);
    }
    if (ctx) await service.actions.reconcilePending(ctx);
  };
  reconcileStartup().catch(() => console.error("渠道操作记录未能更新"));
  const timer = setInterval(() => service.tick().catch(logScanFailure), 15000);
  timer.unref?.();
  return service;
}
