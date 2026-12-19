"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Drawer, Grid, Input, Popconfirm, Spin, Switch, Tooltip } from "antd";
import { CHANNEL_HEALTH_PENDING_JOB_STATES } from "../../../lib/channel-health";
import { api } from "../../../lib/client";
import { formatZonedTime } from "../../../lib/format";
import { StatusTag } from "../../components/status";
import { COPY } from "./copy";
import {
  describeChannelHealthError,
  formatAvailability,
  formatLatency,
  labelOfOutcome,
  levelOfHealthState,
  levelOfOutcome,
  reasonLabel,
} from "./types";
import type {
  ChannelBalanceConfigResponse,
  ChannelHealthDetailResponse,
  ChannelHealthIncident,
  HealthAttemptRecord,
} from "./types";
import type { ActionModalRequest } from "./action-modal";

const RETEST_POLL_MS = 1200;
const RETEST_POLL_MAX_MS = 5 * 60_000;

type Props = {
  open: boolean;
  ownStationId: string;
  channelId: number | null;
  initialModel?: string | null;
  refreshTick: number;
  tz?: string;
  incident?: ChannelHealthIncident | null;
  probing: boolean;
  probingModel?: string | null;
  onClose: () => void;
  onProbe: (channelId: number, model?: string) => Promise<void>;
  onConfigSaved: () => void;
  onRequestAction?: (req: ActionModalRequest) => void;
};

export function ChannelHealthDetailDrawer({
  open,
  ownStationId,
  channelId,
  initialModel,
  refreshTick,
  tz,
  incident,
  probing,
  probingModel,
  onClose,
  onProbe,
  onConfigSaved,
  onRequestAction,
}: Props) {
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  const [range, setRange] = useState<"24h" | "7d">("24h");
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChannelHealthDetailResponse | null>(null);
  const [records, setRecords] = useState<HealthAttemptRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [savingBalance, setSavingBalance] = useState(false);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [retestingRestore, setRetestingRestore] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const loadDetail = useCallback(
    async (cursor?: string | null) => {
      if (!open || !ownStationId || !channelId) return;
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      try {
        const qs = new URLSearchParams({ ownStationId, range });
        if (selectedModel) qs.set("model", selectedModel);
        if (cursor) qs.set("cursor", cursor);
        const res = (await api(`/api/channel-health/${channelId}?${qs}`)) as ChannelHealthDetailResponse;
        setDetail(res);
        setRecords((prev) => (cursor ? [...prev, ...res.records] : res.records));
        setNextCursor(res.nextCursor);
      } catch {
        if (!cursor) setDetail(null);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [open, ownStationId, channelId, range, selectedModel, refreshTick],
  );

  useEffect(() => {
    if (!open) return;
    setSelectedModel(initialModel ?? null);
    setModelSearch("");
    setBalanceError(null);
  }, [open, channelId, initialModel]);

  useEffect(() => {
    loadDetail(null);
  }, [loadDetail]);

  const updateBalanceConfig = async (next: { balanceEnabled: boolean; allowLastRoute: boolean }) => {
    if (!ownStationId || !channelId || savingBalance || !detail?.summary) return;
    const expectedVersion = detail.summary.balanceVersion;
    if (typeof expectedVersion !== "string" || !expectedVersion) return;
    setSavingBalance(true);
    setBalanceError(null);
    try {
      const res = (await api(`/api/channel-health/${channelId}/config?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "PATCH",
        body: {
          balanceEnabled: next.balanceEnabled,
          allowLastRoute: next.allowLastRoute,
          expectedVersion,
        },
      })) as ChannelBalanceConfigResponse;
      if (!aliveRef.current) return;
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              summary: {
                ...prev.summary,
                balanceEnabled: res.balanceEnabled,
                allowLastRoute: res.allowLastRoute,
                balanceVersion: res.balanceVersion,
                ...(res.blockedCode !== undefined ? { blockedCode: res.blockedCode } : {}),
                ...(res.canRestore !== undefined ? { canRestore: res.canRestore } : {}),
                ...(res.restoreActionId !== undefined ? { restoreActionId: res.restoreActionId } : {}),
              },
            }
          : prev,
      );
      message.success(COPY.balance.saved);
      onConfigSaved();
      await loadDetail(null);
    } catch (err: any) {
      if (!aliveRef.current) return;
      const errText = describeChannelHealthError(err, COPY.balance.saveFailed);
      setBalanceError(errText);
      message.error(errText);
      if (err?.status === 409) await loadDetail(null);
    } finally {
      if (aliveRef.current) setSavingBalance(false);
    }
  };

  const handleRestoreRetest = async () => {
    const restoreActionId = detail?.summary?.restoreActionId;
    if (!ownStationId || !channelId || !restoreActionId || retestingRestore || probing) return;
    setRetestingRestore(true);
    setBalanceError(null);
    try {
      const res = await api(`/api/channel-health/${channelId}/probe?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "POST",
        body: { restoreActionId },
      });
      const jobs: Array<{ jobId: string; state: string }> =
        Array.isArray(res?.jobs) && res.jobs.length ? res.jobs : res?.jobId ? [{ jobId: res.jobId, state: res.state }] : [];
      if (!jobs.length) {
        const errText = describeChannelHealthError(res, COPY.balance.retestFailed);
        setBalanceError(errText);
        message.warning(errText);
        return;
      }
      message.info(COPY.balance.retestSubmitted);
      const pending = new Set(jobs.map((j) => j.jobId));
      const deadline = Date.now() + RETEST_POLL_MAX_MS;
      let consecutiveErrors = 0;
      while (pending.size > 0 && aliveRef.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, RETEST_POLL_MS));
        if (!aliveRef.current) return;
        let roundOk = false;
        for (const jobId of [...pending]) {
          try {
            const st = await api(
              `/api/channel-health/${channelId}/probe?ownStationId=${encodeURIComponent(ownStationId)}&jobId=${encodeURIComponent(jobId)}`,
            );
            roundOk = true;
            if (!CHANNEL_HEALTH_PENDING_JOB_STATES.includes(st.state)) pending.delete(jobId);
          } catch {
            // 保留任务待下次查询，连续失败 3 轮后提示刷新
          }
        }
        if (roundOk) consecutiveErrors = 0;
        else if (++consecutiveErrors >= 3) break;
      }
      if (!aliveRef.current) return;
      await loadDetail(null);
      onConfigSaved();
      if (pending.size > 0) message.info(COPY.balance.retestTimeout);
      else message.success(COPY.balance.retestDone);
    } catch (err: any) {
      if (!aliveRef.current) return;
      const errText = describeChannelHealthError(err, COPY.balance.retestFailed);
      setBalanceError(errText);
      message.error(errText);
    } finally {
      if (aliveRef.current) setRetestingRestore(false);
    }
  };

  const updateConfig = async (patch: { autoEnabled?: boolean; testModels?: string[] | null }) => {
    if (!ownStationId || !channelId || savingConfig) return;
    setSavingConfig(true);
    try {
      await api(`/api/channel-health/${channelId}/config?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "PATCH",
        body: patch,
      });
      message.success(COPY.drawer.saved);
      onConfigSaved();
      await loadDetail(null);
    } catch {
      message.error(COPY.drawer.saveFailed);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRemoveFromWatchlist = async () => {
    if (!ownStationId || !channelId || savingConfig) return;
    setSavingConfig(true);
    try {
      await api(`/api/channel-health/${channelId}/config?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "PATCH",
        body: { monitored: false },
      });
      message.success(COPY.drawer.removed);
      onConfigSaved();
      onClose();
    } catch {
      message.error(COPY.drawer.removeFailed);
    } finally {
      setSavingConfig(false);
    }
  };

  const toggleModel = (model: string, checked: boolean) => {
    if (!detail) return;
    const supported = new Set(detail.supportedModels || []);
    // 先剔除已从渠道下线的历史自定义模型，避免保存时被后端拒绝
    const current = (detail.summary.customTestModels || []).filter((m) => supported.has(m));
    const max = detail.maxModels || 5;
    if (checked) {
      if (current.length >= max) {
        message.warning(COPY.drawer.maxModelsReached(max));
        return;
      }
      updateConfig({ testModels: current.includes(model) ? current : [...current, model] });
    } else {
      const next = current.filter((m) => m !== model);
      updateConfig({ testModels: next.length ? next : null });
    }
  };

  const filteredSupported = useMemo(() => {
    const all = detail?.supportedModels || [];
    const q = modelSearch.trim().toLowerCase();
    return q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
  }, [detail?.supportedModels, modelSearch]);

  const maxLatency = useMemo(() => {
    const vals = (detail?.series || []).map((p) => p.latencyMs || 0).filter((v) => v > 0);
    return Math.max(1000, ...vals);
  }, [detail?.series]);

  const summary = detail?.summary;
  const supportedSet = useMemo(() => new Set(detail?.supportedModels || []), [detail?.supportedModels]);
  const rawCustomSelected = summary?.customTestModels || [];
  const customSelected = useMemo(
    () => rawCustomSelected.filter((m) => supportedSet.has(m)),
    [rawCustomSelected, supportedSet],
  );
  const staleCustomCount = rawCustomSelected.length - customSelected.length;
  const maxModels = detail?.maxModels || 5;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "86vh" : 540}
      title={
        summary ? (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span>{summary.name}</span>
              <StatusTag level={levelOfHealthState(summary.healthState)}>
                {COPY.stateLabel[summary.healthState] || summary.healthState}
              </StatusTag>
            </div>
            <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
              {summary.upstream?.name || COPY.unboundUpstream}
              {summary.runway?.days != null ? ` · ${COPY.runwayPrefix} ${COPY.runwayDays(summary.runway.days)}` : ""}
            </div>
          </div>
        ) : (
          COPY.drawer.modelsTitle
        )
      }
      extra={
        summary ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {onRequestAction && summary.channelStatus === 1 && summary.healthState === "failing" && (
              <Button
                size="small"
                danger
                onClick={() =>
                  onRequestAction({
                    action: "drain",
                    channelIds: [summary.channelId],
                    titleHint: `${summary.name}（#${summary.channelId}）`,
                  })
                }
              >
                {COPY.actions.drainBtn}
              </Button>
            )}
            {onRequestAction && (summary.consoleDrained || summary.canRestore || Boolean(summary.restoreActionId)) && (
              <Button
                size="small"
                type="primary"
                ghost
                onClick={() =>
                  onRequestAction({
                    action: "restore",
                    channelId: summary.channelId,
                    titleHint: `${summary.name}（#${summary.channelId}）`,
                  })
                }
              >
                {COPY.actions.restoreBtn}
              </Button>
            )}
            <Button
              type="primary"
              size="small"
              loading={probing && !probingModel}
              disabled={probing}
              onClick={async () => {
                await onProbe(summary.channelId);
                await loadDetail(null);
              }}
            >
              {summary.effectiveModels.length > 1 ? COPY.probeAllBtn : COPY.probeSingleBtn}
            </Button>
          </div>
        ) : null
      }
    >
      {loading && !detail ? (
        <div style={{ padding: 40, textAlign: "center" }}>
          <Spin />
        </div>
      ) : !detail || !summary ? null : (
        <div>
          {incident && (
            <div className="jy-ch-banner jy-ch-banner--crit" style={{ marginBottom: 14 }}>
              <span>
                {incident.level === "upstream" && incident.upstream?.name
                  ? COPY.drawer.attrUpstream(incident.upstream.name)
                  : COPY.drawer.attrKey}
              </span>
            </div>
          )}

          {summary.monitored === false && (
            <div className="jy-ch-act-notice jy-ch-act-notice--warn" style={{ marginBottom: 14 }}>
              {COPY.drawer.unmonitoredHint}
            </div>
          )}

          {/* 逐渠道余额自动停用与恢复 */}
          <div className="jy-ch-drawer-sec" style={{ paddingBottom: 14, borderBottom: "1px solid var(--jy-rule)" }}>
            <div className="jy-ch-drawer-title">
              <span>{COPY.balance.sectionTitle}</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <StatusTag level={summary.balanceEnabled ? "good" : "muted"}>
                  {summary.balanceEnabled ? COPY.balance.enabledTag : COPY.balance.disabledTag}
                </StatusTag>
                {summary.allowLastRoute && <StatusTag level="warn">{COPY.balance.lastRouteTag}</StatusTag>}
              </div>
            </div>

            {balanceError && (
              <div className="jy-ch-act-notice jy-ch-act-notice--crit" style={{ marginBottom: 10 }}>
                {balanceError}
              </div>
            )}

            {summary.blockedCode && (
              <div className="jy-ch-act-notice jy-ch-act-notice--warn" style={{ marginBottom: 10 }}>
                {COPY.balance.blockedLabel}：{reasonLabel(summary.blockedCode) || COPY.balance.blockedFallback}
              </div>
            )}

            <div className="jy-ch-field" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div style={{ fontSize: 13 }}>{COPY.balance.enableSwitch}</div>
                <div className="jy-ch-field-hint">{COPY.balance.enableHint}</div>
              </div>
              <Switch
                checked={Boolean(summary.balanceEnabled)}
                loading={savingBalance}
                disabled={savingBalance || typeof summary.balanceVersion !== "string"}
                onChange={(checked) =>
                  void updateBalanceConfig({
                    balanceEnabled: checked,
                    allowLastRoute: checked ? Boolean(summary.allowLastRoute) : false,
                  })
                }
              />
            </div>

            <div className="jy-ch-field" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div style={{ fontSize: 13 }}>{COPY.balance.lastRouteSwitch}</div>
              </div>
              <Switch
                checked={Boolean(summary.allowLastRoute)}
                loading={savingBalance}
                disabled={
                  savingBalance ||
                  typeof summary.balanceVersion !== "string" ||
                  (!summary.balanceEnabled && !summary.allowLastRoute)
                }
                onChange={(checked) =>
                  void updateBalanceConfig({
                    balanceEnabled: Boolean(summary.balanceEnabled),
                    allowLastRoute: checked,
                  })
                }
              />
            </div>

            <div className="jy-ch-act-notice jy-ch-act-notice--warn" style={{ marginBottom: 10 }}>
              {COPY.balance.lastRouteWarn}
            </div>

            {typeof summary.balanceVersion !== "string" && (
              <div className="jy-ch-field-hint" style={{ marginBottom: 8 }}>
                {COPY.balance.versionMissingHint}
              </div>
            )}

            {(summary.restoreActionId || summary.canRestore || summary.consoleDrained) && (
              <div
                style={{
                  marginTop: 10,
                  paddingTop: 10,
                  borderTop: "1px solid var(--jy-rule-soft)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>{COPY.balance.restoreSectionTitle}</span>
                  <StatusTag level={summary.canRestore ? "good" : "warn"}>
                    {summary.canRestore ? COPY.balance.canRestoreTag : COPY.balance.retestNeededTag}
                  </StatusTag>
                </div>
                {summary.restoreActionId && (
                  <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
                    {COPY.balance.restoreActionLabel}：<span className="jy-ch-model">{summary.restoreActionId}</span>
                  </div>
                )}
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {summary.restoreActionId && (
                    <Button
                      size="small"
                      loading={retestingRestore}
                      disabled={retestingRestore || probing}
                      onClick={() => void handleRestoreRetest()}
                    >
                      {retestingRestore ? COPY.balance.runningRetestBtn : COPY.balance.runRetestBtn}
                    </Button>
                  )}
                  {onRequestAction && (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      onClick={() =>
                        onRequestAction({
                          action: "restore",
                          channelId: summary.channelId,
                          titleHint: `${summary.name}（#${summary.channelId}）`,
                        })
                      }
                    >
                      {COPY.balance.manualRestoreBtn}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 已监测模型拆解 */}
          <div className="jy-ch-drawer-sec">
            <div className="jy-ch-drawer-title">
              <span>
                {COPY.drawer.modelsTitle}（{detail.modelSummaries.length}）
              </span>
              {selectedModel && (
                <Button type="link" size="small" onClick={() => setSelectedModel(null)}>
                  {COPY.drawer.allModelsChip}
                </Button>
              )}
            </div>
            {detail.modelSummaries.length === 0 ? (
              <div className="jy-ch-field-hint">
                {summary.modelSource === "custom" ? COPY.drawer.customOfflineHint : COPY.drawer.autoModelHint}
              </div>
            ) : (
              <div className="jy-ch-model-list">
                {detail.modelSummaries.map((ms) => {
                  const active = selectedModel === ms.model;
                  const reason = reasonLabel(ms.reasonCode);
                  return (
                    <div
                      key={ms.model}
                      className={`jy-ch-model-row${active ? " is-active" : ""}`}
                      onClick={() => setSelectedModel(active ? null : ms.model)}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="jy-ch-model">{ms.model}</div>
                        {(reason || ms.reasonDetail) && (
                          <Tooltip title={ms.reasonDetail || reason}>
                            <div className="jy-ch-sub">
                              {reason}
                              {ms.reasonDetail ? `${reason ? "：" : ""}${ms.reasonDetail}` : ""}
                            </div>
                          </Tooltip>
                        )}
                      </div>
                      <div className="jy-ch-model-row-r">
                        <span className="jy-ch-sub jy-ch-num">{formatLatency(ms.latencyMs)}</span>
                        <StatusTag level={levelOfHealthState(ms.healthState)}>
                          {COPY.stateLabel[ms.healthState] || ms.healthState}
                        </StatusTag>
                        <Button
                          size="small"
                          loading={probing && probingModel === ms.model}
                          disabled={probing}
                          onClick={async (e) => {
                            e.stopPropagation();
                            await onProbe(summary.channelId, ms.model);
                            await loadDetail(null);
                          }}
                        >
                          {COPY.probeBtn}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 趋势与指标 */}
          <div className="jy-ch-drawer-sec">
            <div className="jy-ch-drawer-title">
              <span>{COPY.drawer.trendTitle}</span>
              <div className="jy-ch-pills">
                <button
                  type="button"
                  className={`jy-ch-pill${range === "24h" ? " is-active" : ""}`}
                  onClick={() => setRange("24h")}
                >
                  {COPY.drawer.range24h}
                </button>
                <button
                  type="button"
                  className={`jy-ch-pill${range === "7d" ? " is-active" : ""}`}
                  onClick={() => setRange("7d")}
                >
                  {COPY.drawer.range7d}
                </button>
              </div>
            </div>

            <div className="jy-ch-kpi-grid" style={{ marginBottom: 10 }}>
              <div className="jy-ch-kpi">
                <div className="jy-ch-kpi-k">{COPY.drawer.kpiAvail}</div>
                <div className="jy-ch-kpi-v">{formatAvailability(detail.availability)}</div>
              </div>
              <div className="jy-ch-kpi">
                <div className="jy-ch-kpi-k">{COPY.drawer.kpiLatency}</div>
                <div className="jy-ch-kpi-v">{formatLatency(summary.latencyMs)}</div>
              </div>
              <div className="jy-ch-kpi">
                <div className="jy-ch-kpi-k">{COPY.drawer.kpiCount}</div>
                <div className="jy-ch-kpi-v">
                  {summary.effectiveModels.length} / {maxModels}
                </div>
              </div>
            </div>

            {detail.series.length === 0 ? (
              <div className="jy-ch-field-hint">{COPY.drawer.trendEmpty}</div>
            ) : (
              <div className="jy-ch-bars">
                {detail.series.slice(-48).map((pt) => {
                  const pct =
                    pt.outcome === 3
                      ? 88
                      : pt.latencyMs != null
                        ? Math.max(14, Math.min(96, Math.round((pt.latencyMs / maxLatency) * 92)))
                        : 12;
                  const tip = `${formatZonedTime(pt.observedAtMs, tz)} · ${labelOfOutcome(pt.outcome)}${pt.latencyMs != null ? ` · ${formatLatency(pt.latencyMs)}` : ""}`;
                  return (
                    <Tooltip key={`${pt.slotMs}-${pt.observedAtMs}`} title={tip}>
                      <span className={`jy-ch-bar jy-ch-bar--${pt.outcome}`} style={{ height: `${pct}%` }} />
                    </Tooltip>
                  );
                })}
              </div>
            )}
          </div>

          {/* 最近探测记录 */}
          <div className="jy-ch-drawer-sec">
            <div className="jy-ch-drawer-title">
              <span>{COPY.drawer.recordsTitle}</span>
            </div>
            {records.length === 0 ? (
              <div className="jy-ch-field-hint">{COPY.drawer.recordsEmpty}</div>
            ) : (
              <>
                <table className="jy-ch-rec-table">
                  <tbody>
                    {records.map((rec) => (
                      <tr key={`${rec.slotMs}-${rec.triggerKind}-${rec.attemptNo}-${rec.model}`}>
                        <td>{formatZonedTime(rec.observedAtMs, tz)}</td>
                        <td>{rec.triggerKind === 1 ? COPY.drawer.triggerManual : COPY.drawer.triggerScheduled}</td>
                        <td className="jy-ch-model">{rec.model}</td>
                        <td>
                          <Tooltip title={rec.reasonDetail || reasonLabel(rec.reasonCode) || undefined}>
                            <span>
                              <StatusTag level={levelOfOutcome(rec.outcome)}>{labelOfOutcome(rec.outcome)}</StatusTag>
                            </span>
                          </Tooltip>
                        </td>
                        <td className="jy-ch-num">{formatLatency(rec.latencyMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {nextCursor && (
                  <div className="jy-ch-more-row">
                    <Button size="small" loading={loadingMore} onClick={() => loadDetail(nextCursor)}>
                      {COPY.loadMoreRecords}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* 本渠道探测设置：开关 + 多模型勾选 */}
          <div className="jy-ch-drawer-sec" style={{ borderTop: "1px solid var(--jy-rule)", paddingTop: 16 }}>
            <div className="jy-ch-drawer-title">
              <span>{COPY.drawer.configTitle}</span>
            </div>

            <div className="jy-ch-field" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <div style={{ fontSize: 13 }}>{COPY.drawer.autoSwitch}</div>
                {summary.channelStatus === 2 && <div className="jy-ch-field-hint">{COPY.drawer.autoDisabledHint}</div>}
              </div>
              <Switch
                checked={summary.autoEnabled}
                disabled={savingConfig}
                onChange={(checked) => updateConfig({ autoEnabled: checked })}
              />
            </div>

            <div className="jy-ch-field">
              <div className="jy-ch-picker-head">
                <span className="jy-ch-field-label" style={{ marginBottom: 0 }}>
                  {COPY.drawer.modelPickerLabel(customSelected.length, maxModels)}
                </span>
                {(customSelected.length > 0 || staleCustomCount > 0) && (
                  <Button
                    type="link"
                    size="small"
                    disabled={savingConfig}
                    onClick={() => updateConfig({ testModels: null })}
                  >
                    {COPY.drawer.clearCustomModels}
                  </Button>
                )}
              </div>
              {staleCustomCount > 0 && (
                <div className="jy-ch-field-hint" style={{ color: "var(--jy-warn)", marginBottom: 6 }}>
                  {COPY.drawer.staleCustomNotice(staleCustomCount)}
                </div>
              )}
              <div className="jy-ch-field-hint" style={{ marginBottom: 8 }}>
                {COPY.drawer.modelPickerHint}
              </div>

              {detail.supportedModels.length === 0 ? (
                <div className="jy-ch-field-hint">{COPY.drawer.noSupportedModels}</div>
              ) : (
                <>
                  {detail.supportedModels.length > 8 && (
                    <Input
                      allowClear
                      size="small"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder={COPY.drawer.modelSearchPlaceholder}
                      style={{ marginBottom: 8 }}
                    />
                  )}
                  <div className="jy-ch-picker">
                    {filteredSupported.map((m) => {
                      const checked = customSelected.includes(m);
                      const disabled = savingConfig || (!checked && customSelected.length >= maxModels);
                      return (
                        <label key={m} className="jy-ch-picker-item">
                          <Checkbox
                            checked={checked}
                            disabled={disabled}
                            onChange={(e) => toggleModel(m, e.target.checked)}
                          >
                            <span className="jy-ch-model">{m}</span>
                          </Checkbox>
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            {summary.monitored !== false && (
              <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--jy-rule-soft)" }}>
                <Popconfirm
                  title={COPY.drawer.removeConfirmTitle}
                  description={COPY.drawer.removeConfirmDesc}
                  onConfirm={handleRemoveFromWatchlist}
                >
                  <Button danger type="text" size="small" disabled={savingConfig} style={{ paddingInline: 0 }}>
                    {COPY.drawer.removeBtn}
                  </Button>
                </Popconfirm>
              </div>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}
