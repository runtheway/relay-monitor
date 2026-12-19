"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Input, Modal, Select, Spin } from "antd";
import { CHANNEL_HEALTH_PENDING_JOB_STATES } from "../../../lib/channel-health";
import { api } from "../../../lib/client";
import { formatZonedDateTime } from "../../../lib/format";
import { StatusTag } from "../../components/status";
import type { Level } from "../../components/status";
import { COPY } from "./copy";
import { describeChannelHealthError, reasonLabel } from "./types";
import type {
  ChannelActionCoverageRow,
  ChannelActionExecuteResponse,
  ChannelActionPreviewResponse,
  ChannelActionRecord,
  ChannelActionResolveResponse,
} from "./types";

const MAX_BATCH = 8;
const COVERAGE_PREVIEW_LIMIT = 12;
const JOB_POLL_MS = 1200;
const JOB_POLL_MAX_MS = 5 * 60_000;
const DISPOSITION_MAX = 500;
const PREVIEW_EXPIRED_CODES = new Set(["ACTION_PREVIEW_STALE", "PREVIEW_EXPIRED", "PREVIEW_MISMATCH"]);

export type ActionModalResolveRequest = {
  action: "resolve";
  actionId: string;
  channelId: number;
  channelName?: string;
  observedStatus?: number | null;
  titleHint?: string;
};

export type ActionModalRequest =
  | { action: "drain"; incidentId: string; titleHint?: string }
  | { action: "drain"; channelIds: number[]; titleHint?: string }
  | { action: "restore"; channelId: number; titleHint?: string }
  | ActionModalResolveRequest;

type Props = {
  open: boolean;
  ownStationId: string;
  request: ActionModalRequest | null;
  channelNameById: Map<number, string>;
  tz?: string;
  onClose: () => void;
  onCompleted: () => void;
};

function levelOfCoverage(level: ChannelActionCoverageRow["level"]): Level {
  if (level === "covered_verified") return "good";
  if (level === "covered_unprobed") return "warn";
  return "crit";
}

function levelOfActionStatus(status: string): Level {
  if (status === "confirmed") return "good";
  if (status === "partial" || status === "unconfirmed" || status === "pending" || status === "sending") return "warn";
  if (status === "failed") return "crit";
  return "muted";
}

function statusText(code: number | null | undefined): string {
  if (code == null) return "—";
  return COPY.actions.statusShort[code] || String(code);
}

function isValidObservedStatus(value: number | null | undefined): value is 1 | 2 | 3 {
  return value === 1 || value === 2 || value === 3;
}

export function ChannelHealthActionModal({
  open,
  ownStationId,
  request,
  channelNameById,
  tz,
  onClose,
  onCompleted,
}: Props) {
  const { message } = App.useApp();
  const [preview, setPreview] = useState<ChannelActionPreviewResponse | null>(null);
  const [baseItems, setBaseItems] = useState<ChannelActionPreviewResponse["items"]>([]);
  const [baseCandidateCount, setBaseCandidateCount] = useState(0);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [dutyOperator, setDutyOperator] = useState("");
  const [intentVerified, setIntentVerified] = useState(false);
  const [windowVerified, setWindowVerified] = useState(false);
  const [resolveObservedStatus, setResolveObservedStatus] = useState<number | null>(null);
  const [resolveDisposition, setResolveDisposition] = useState("");
  const [showAllCoverage, setShowAllCoverage] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [retesting, setRetesting] = useState(false);
  const [pollingAction, setPollingAction] = useState(false);
  const [execError, setExecError] = useState<string | null>(null);
  const [result, setResult] = useState<ChannelActionExecuteResponse | null>(null);

  const previewSeqRef = useRef(0);
  const actionPollSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      actionPollSeqRef.current += 1;
    };
  }, []);

  const runPreview = useCallback(
    async (payload: Record<string, unknown>, { seedBase = false } = {}) => {
      const seq = ++previewSeqRef.current;
      setLoadingPreview(true);
      setPreviewError(null);
      setExecError(null);
      setConfirmed(false);
      try {
        const res = (await api("/api/channel-health/actions/preview", {
          method: "POST",
          body: { ownStationId, ...payload },
        })) as ChannelActionPreviewResponse;
        if (!aliveRef.current || seq !== previewSeqRef.current) return null;
        setPreview(res);
        setSelectedIds(res.selectedChannelIds || []);
        if (seedBase) {
          setBaseItems(res.items || []);
          setBaseCandidateCount(res.candidateCount ?? (res.items?.length || 0));
        }
        return res;
      } catch (err: any) {
        if (!aliveRef.current || seq !== previewSeqRef.current) return null;
        setPreview(null);
        setPreviewError(describeChannelHealthError(err, COPY.actions.previewFailed));
        return null;
      } finally {
        if (aliveRef.current && seq === previewSeqRef.current) setLoadingPreview(false);
      }
    },
    [ownStationId],
  );

  useEffect(() => {
    if (!open || !ownStationId || !request) return;
    actionPollSeqRef.current += 1;
    setPollingAction(false);
    setPreview(null);
    setBaseItems([]);
    setBaseCandidateCount(0);
    setPreviewError(null);
    setExecError(null);
    setResult(null);
    setConfirmed(false);
    setDutyOperator("");
    setIntentVerified(false);
    setWindowVerified(false);
    setResolveDisposition("");
    setShowAllCoverage(false);
    setSelectedIds([]);
    if (request.action === "resolve") {
      setResolveObservedStatus(isValidObservedStatus(request.observedStatus) ? request.observedStatus : null);
      return;
    }
    setResolveObservedStatus(null);
    if (request.action === "restore") {
      void runPreview({ action: "restore", channelIds: [request.channelId] }, { seedBase: true });
    } else if ("incidentId" in request) {
      void runPreview({ action: "drain", incidentId: request.incidentId }, { seedBase: true });
    } else {
      void runPreview({ action: "drain", channelIds: request.channelIds.slice(0, MAX_BATCH) }, { seedBase: true });
    }
  }, [open, ownStationId, request, runPreview]);

  const mode = request?.action ?? "drain";
  const busy = loadingPreview || executing || retesting || pollingAction;

  const handleToggleChannel = async (channelId: number, checked: boolean) => {
    if (busy || mode !== "drain" || !preview) return;
    const next = checked
      ? [...new Set([...selectedIds, channelId])].sort((a, b) => a - b)
      : selectedIds.filter((id) => id !== channelId);
    if (next.length > MAX_BATCH) {
      message.warning(COPY.actions.batchHint(MAX_BATCH, preview.candidateCount, MAX_BATCH));
      return;
    }
    setSelectedIds(next);
    setConfirmed(false);
    if (!next.length) {
      setPreview((prev) => (prev ? {
        ...prev, previewHash: null, expiresAtMs: null, selectedChannelIds: [], coverage: [], blockedCode: null,
      } : prev));
      setExecError(null);
      return;
    }
    await runPreview({ action: "drain", channelIds: next });
  };

  const handleRefreshPreview = async () => {
    if (!request || request.action === "resolve" || busy) return;
    if (request.action === "restore") {
      await runPreview({ action: "restore", channelIds: [request.channelId] }, { seedBase: true });
    } else if (selectedIds.length) {
      await runPreview({ action: "drain", channelIds: selectedIds });
    } else if ("incidentId" in request) {
      await runPreview({ action: "drain", incidentId: request.incidentId }, { seedBase: true });
    } else {
      await runPreview({ action: "drain", channelIds: request.channelIds.slice(0, MAX_BATCH) }, { seedBase: true });
    }
  };

  const handleRestoreRetest = async () => {
    if (!request || request.action !== "restore" || !preview || busy) return;
    const item = preview.items[0];
    if (!item?.sourceActionId) return;
    setRetesting(true);
    setExecError(null);
    try {
      const res = await api(`/api/channel-health/${request.channelId}/probe?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "POST",
        body: { restoreActionId: item.sourceActionId },
      });
      const jobs: Array<{ jobId: string; state: string }> =
        Array.isArray(res?.jobs) && res.jobs.length ? res.jobs : res?.jobId ? [{ jobId: res.jobId, state: res.state }] : [];
      if (!jobs.length) {
        setExecError(describeChannelHealthError(res, COPY.actions.executeFailed));
        return;
      }
      message.info(COPY.actions.retestSubmitted);
      const pending = new Set(jobs.map((j) => j.jobId));
      const deadline = Date.now() + JOB_POLL_MAX_MS;
      let consecutivePollErrors = 0;
      let pollFailed = false;
      while (pending.size > 0 && aliveRef.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
        if (!aliveRef.current) return;
        let roundHadSuccess = false;
        for (const jobId of [...pending]) {
          try {
            const st = await api(
              `/api/channel-health/${request.channelId}/probe?ownStationId=${encodeURIComponent(ownStationId)}&jobId=${encodeURIComponent(jobId)}`,
            );
            roundHadSuccess = true;
            if (!CHANNEL_HEALTH_PENDING_JOB_STATES.includes(st.state)) pending.delete(jobId);
          } catch {
            // 不把查询异常误当成任务结束，累计连续失败后明确提示用户重新预览
          }
        }
        if (roundHadSuccess) consecutivePollErrors = 0;
        else if (++consecutivePollErrors >= 3) {
          pollFailed = true;
          break;
        }
      }
      if (!aliveRef.current) return;
      if (pollFailed) {
        setExecError(COPY.actions.retestPollFailed);
        return;
      }
      if (pending.size > 0) {
        message.info(COPY.actions.retestTimeout);
        return;
      }
      const next = await runPreview({ action: "restore", channelIds: [request.channelId] });
      if (!next) return;
      const nextBlocked = next.blockedCode || next.items?.[0]?.blockedCode || null;
      if (!nextBlocked && next.previewHash) message.success(COPY.actions.retestAllPassed);
      else message.warning(COPY.actions.retestStillFailing);
    } catch (err: any) {
      if (aliveRef.current) setExecError(describeChannelHealthError(err, COPY.actions.executeFailed));
    } finally {
      if (aliveRef.current) setRetesting(false);
    }
  };

  const handleResolveExecute = async () => {
    if (!request || request.action !== "resolve" || busy || !confirmed) return;
    const trimmedDuty = dutyOperator.trim();
    const trimmedDisposition = resolveDisposition.trim();
    if (
      !isValidObservedStatus(resolveObservedStatus) ||
      !trimmedDuty ||
      trimmedDisposition.length < 1 ||
      trimmedDisposition.length > DISPOSITION_MAX
    ) {
      return;
    }
    setExecuting(true);
    setExecError(null);
    try {
      const res = (await api("/api/channel-health/actions/execute", {
        method: "POST",
        body: {
          ownStationId,
          action: "resolve",
          actionId: request.actionId,
          channelId: request.channelId,
          observedStatus: resolveObservedStatus,
          disposition: trimmedDisposition,
          dutyOperator: trimmedDuty,
          confirmed: true,
        },
      })) as ChannelActionResolveResponse;
      if (!aliveRef.current) return;
      setResult({ action: res.action, catalogueRefreshed: true });
      message.success(COPY.actions.resolveSubmitted);
      onCompleted();
    } catch (err: any) {
      if (!aliveRef.current) return;
      setExecError(describeChannelHealthError(err, COPY.actions.resolveFailed));
    } finally {
      if (aliveRef.current) setExecuting(false);
    }
  };

  const handleExecute = async () => {
    if (request?.action === "resolve") {
      await handleResolveExecute();
      return;
    }
    if (!preview?.previewHash || !confirmed || busy) return;
    if (mode === "restore" && (!dutyOperator.trim() || !intentVerified || !windowVerified)) return;
    setExecuting(true);
    setExecError(null);
    try {
      const body =
        mode === "restore"
          ? {
              ownStationId,
              previewHash: preview.previewHash,
              confirmed: true,
              dutyOperator: dutyOperator.trim(),
              intentVerified: true,
              windowVerified: true,
            }
          : {
              ownStationId,
              previewHash: preview.previewHash,
              confirmed: true,
            };
      const res = (await api("/api/channel-health/actions/execute", {
        method: "POST",
        body,
      })) as ChannelActionExecuteResponse;
      if (!aliveRef.current) return;
      setResult(res);
      if (res.action.status === "pending") {
        const pollSeq = ++actionPollSeqRef.current;
        setPollingAction(true);
        const deadline = Date.now() + 60_000;
        void (async () => {
          try {
            while (aliveRef.current && pollSeq === actionPollSeqRef.current && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
              if (!aliveRef.current || pollSeq !== actionPollSeqRef.current) return;
              const qs = new URLSearchParams({ ownStationId, actionId: res.action.id });
              const latest = (await api(`/api/channel-health/actions?${qs}`).catch(() => null)) as { action?: ChannelActionRecord } | null;
              if (!aliveRef.current || pollSeq !== actionPollSeqRef.current) return;
              if (latest?.action) {
                setResult((prev) => (prev ? { ...prev, action: latest.action! } : prev));
                if (latest.action.status !== "pending") {
                  onCompleted();
                  break;
                }
              }
            }
          } finally {
            if (aliveRef.current && pollSeq === actionPollSeqRef.current) setPollingAction(false);
          }
        })();
      } else {
        onCompleted();
      }
    } catch (err: any) {
      if (!aliveRef.current) return;
      setExecError(describeChannelHealthError(err, COPY.actions.executeFailed));
      if (typeof err?.code === "string" && PREVIEW_EXPIRED_CODES.has(err.code)) {
        setConfirmed(false);
        setPreview((prev) => (prev ? { ...prev, previewHash: null, expiresAtMs: null } : prev));
      }
    } finally {
      if (aliveRef.current) setExecuting(false);
    }
  };

  const coverageSorted = useMemo(() => {
    const rank = { uncovered: 0, covered_unprobed: 1, covered_verified: 2 } as const;
    return [...(preview?.coverage || [])].sort(
      (a, b) => rank[a.level] - rank[b.level] || a.group.localeCompare(b.group) || a.model.localeCompare(b.model),
    );
  }, [preview?.coverage]);

  const coverageCounts = useMemo(() => {
    let verified = 0;
    let unprobed = 0;
    let uncovered = 0;
    for (const row of coverageSorted) {
      if (row.level === "covered_verified") verified++;
      else if (row.level === "covered_unprobed") unprobed++;
      else uncovered++;
    }
    return { verified, unprobed, uncovered };
  }, [coverageSorted]);

  const visibleCoverage = useMemo(() => {
    if (showAllCoverage) return coverageSorted;
    const uncoveredCount = coverageCounts.uncovered;
    const limit = Math.max(COVERAGE_PREVIEW_LIMIT, uncoveredCount);
    return coverageSorted.slice(0, limit);
  }, [coverageSorted, coverageCounts.uncovered, showAllCoverage]);

  const channelLabel = (id: number) => {
    const known = channelNameById.get(id);
    return known ? `${known}（#${id}）` : COPY.actions.channelIdTag(id);
  };

  const displayItems = useMemo(() => {
    if (!preview) return [];
    if (mode !== "drain" || !baseItems.length) return preview.items;
    const latestById = new Map(preview.items.map((item) => [item.channelId, item]));
    return baseItems.map((item) => latestById.get(item.channelId) ?? item);
  }, [mode, baseItems, preview]);

  const restoreItem = mode === "restore" ? preview?.items?.[0] ?? null : null;
  const effectiveBlockedCode = preview?.blockedCode || restoreItem?.blockedCode || null;
  const trimmedDuty = dutyOperator.trim();
  const trimmedDisposition = resolveDisposition.trim();
  const canExecute =
    mode === "resolve"
      ? Boolean(
          isValidObservedStatus(resolveObservedStatus) &&
            trimmedDuty.length > 0 &&
            trimmedDisposition.length >= 1 &&
            trimmedDisposition.length <= DISPOSITION_MAX &&
            confirmed &&
            !busy &&
            !result,
        )
      : mode === "restore"
        ? Boolean(
            preview?.previewHash &&
              !effectiveBlockedCode &&
              trimmedDuty.length > 0 &&
              intentVerified &&
              windowVerified &&
              confirmed &&
              !busy &&
              !result,
          )
        : Boolean(preview?.previewHash && !preview.blockedCode && confirmed && !busy && !result);
  const canRetest = Boolean(
    mode === "restore" &&
      effectiveBlockedCode === "RESTORE_RETEST_REQUIRED" &&
      restoreItem?.sourceActionId &&
      !busy &&
      !result,
  );

  const renderResult = (res: ChannelActionExecuteResponse) => {
    const rec: ChannelActionRecord = res.action;
    return (
      <div className="jy-ch-act-body">
        <div className="jy-ch-act-res-head">
          <span>{COPY.actions.resultTitle}</span>
          <StatusTag level={levelOfActionStatus(rec.status)}>
            {COPY.actions.actionStatusLabel[rec.status] || rec.status}
          </StatusTag>
        </div>
        {rec.status === "pending" && (
          <div className="jy-ch-act-notice jy-ch-act-notice--warn">{COPY.actions.resultPolling}</div>
        )}
        {rec.status !== "pending" && res.catalogueRefreshed === false && (
          <div className="jy-ch-act-notice jy-ch-act-notice--warn">{COPY.actions.catalogueRefreshWarn}</div>
        )}
        <div className="jy-ch-act-list">
          {rec.items.map((item) => {
            const itemError = item.code === "ACCESS_TOKEN_SCOPE_DENIED" && item.scope
              ? COPY.actions.scopeMissingHint(item.scope)
              : item.code ? reasonLabel(item.code) || "" : "";
            const blockedText = item.blockedCode ? reasonLabel(item.blockedCode) || COPY.balance.blockedFallback : "";
            return (
              <div key={item.channelId} className="jy-ch-act-item" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div className="jy-ch-act-item-main">
                    <div className="jy-ch-name">
                      {item.name || channelLabel(item.channelId)} <span className="jy-ch-sub">#{item.channelId}</span>
                    </div>
                    <div className="jy-ch-sub" style={{ maxWidth: "100%", whiteSpace: "normal" }}>
                      {COPY.actions.targetStatusLabel}：{statusText(item.fromStatus)} → {statusText(item.toStatus)} · {COPY.actions.observedStatusLabel}：{statusText(item.observedStatus)}
                      {item.confirmedAtMs != null
                        ? ` · ${COPY.actions.historyConfirmedAt}：${formatZonedDateTime(item.confirmedAtMs, tz)}`
                        : ""}
                      {itemError ? ` · ${itemError}` : ""}
                    </div>
                    {blockedText && (
                      <div className="jy-ch-act-item-err">
                        {COPY.balance.blockedLabel}：{blockedText}
                      </div>
                    )}
                  </div>
                  <StatusTag level={levelOfActionStatus(item.state)}>
                    {COPY.actions.itemStateLabel[item.state] || item.state}
                  </StatusTag>
                </div>
                {item.resolution && (
                  <div style={{ fontSize: 12, color: "var(--jy-ink-2)", paddingTop: 4, borderTop: "1px dashed var(--jy-rule-soft)" }}>
                    {COPY.actions.historyResolutionDuty}：{item.resolution.dutyOperator} · {COPY.actions.historyResolutionStatus}：{statusText(item.resolution.observedStatus)} · {COPY.actions.historyResolutionAt}：{formatZonedDateTime(item.resolution.resolvedAtMs, tz)} · {item.resolution.disposition}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="jy-ch-field-hint">
          {COPY.actions.historyActorPrefix}：{rec.actor} · {formatZonedDateTime(rec.updatedAtMs, tz)}
        </div>
      </div>
    );
  };

  const modalTitle =
    mode === "resolve"
      ? COPY.actions.resolveTitle
      : mode === "restore"
        ? COPY.actions.restoreTitle
        : COPY.actions.drainTitle;

  const observedStatusOptions = [
    { value: 1, label: `${COPY.actions.statusShort[1]}（1）` },
    { value: 2, label: `${COPY.actions.statusShort[2]}（2）` },
    { value: 3, label: `${COPY.actions.statusShort[3]}（3）` },
  ];

  return (
    <Modal
      open={open}
      onCancel={busy ? undefined : onClose}
      closable={!busy}
      maskClosable={!busy}
      width={680}
      title={
        <div>
          <div>{modalTitle}</div>
          {request?.titleHint && <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>{request.titleHint}</div>}
        </div>
      }
      footer={
        result ? (
          <Button type="primary" onClick={onClose}>
            {COPY.actions.doneClose}
          </Button>
        ) : (
          <div className="jy-ch-act-foot">
            {mode === "resolve" ? (
              <span />
            ) : (
              <Button disabled={busy} onClick={handleRefreshPreview}>
                {COPY.actions.refreshPreview}
              </Button>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <Button disabled={busy} onClick={onClose}>
                {COPY.actions.cancel}
              </Button>
              {canRetest && (
                <Button type="primary" loading={retesting} disabled={busy} onClick={handleRestoreRetest}>
                  {retesting ? COPY.actions.retestingBtn : COPY.actions.retestBtn}
                </Button>
              )}
              {mode === "resolve" ? (
                <Button type="primary" loading={executing} disabled={!canExecute} onClick={handleExecute}>
                  {COPY.actions.resolveConfirmBtn}
                </Button>
              ) : mode === "drain" ? (
                <Button type="primary" danger loading={executing} disabled={!canExecute} onClick={handleExecute}>
                  {COPY.actions.confirmDrainBtn(selectedIds.length)}
                </Button>
              ) : (
                !canRetest && (
                  <Button type="primary" loading={executing} disabled={!canExecute} onClick={handleExecute}>
                    {COPY.actions.confirmRestoreBtn}
                  </Button>
                )
              )}
            </div>
          </div>
        )
      }
    >
      {result ? (
        renderResult(result)
      ) : mode === "resolve" && request?.action === "resolve" ? (
        <div className="jy-ch-act-body">
          {execError && <div className="jy-ch-act-notice jy-ch-act-notice--crit">{execError}</div>}
          <div className="jy-ch-act-notice jy-ch-act-notice--warn">{COPY.actions.resolveWarn}</div>
          <div className="jy-ch-act-list">
            <div className="jy-ch-act-item">
              <div className="jy-ch-act-item-main">
                <div className="jy-ch-name">
                  {request.channelName || channelLabel(request.channelId)}{" "}
                  <span className="jy-ch-sub">#{request.channelId}</span>
                </div>
                <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
                  {COPY.actions.resolveActionIdLabel}：<span className="jy-ch-model">{request.actionId}</span>
                </div>
              </div>
              <StatusTag level="warn">{COPY.actions.itemStateLabel.unconfirmed}</StatusTag>
            </div>
          </div>
          <div>
            <label className="jy-ch-field-label">{COPY.actions.resolveObservedLabel}</label>
            <Select
              style={{ width: "100%" }}
              value={resolveObservedStatus}
              placeholder={COPY.actions.resolveObservedPlaceholder}
              options={observedStatusOptions}
              disabled={busy}
              onChange={(val) => setResolveObservedStatus(val)}
            />
          </div>
          <div>
            <label className="jy-ch-field-label">{COPY.actions.resolveDutyLabel}</label>
            <Input
              value={dutyOperator}
              maxLength={120}
              disabled={busy}
              placeholder={COPY.actions.resolveDutyPlaceholder}
              onChange={(e) => setDutyOperator(e.target.value)}
            />
          </div>
          <div>
            <label className="jy-ch-field-label">{COPY.actions.resolveDispositionLabel}</label>
            <Input.TextArea
              rows={3}
              value={resolveDisposition}
              maxLength={DISPOSITION_MAX}
              showCount
              disabled={busy}
              placeholder={COPY.actions.resolveDispositionPlaceholder}
              onChange={(e) => setResolveDisposition(e.target.value)}
            />
          </div>
          <div className="jy-ch-act-confirm">
            <Checkbox checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)}>
              {COPY.actions.resolveConfirmCheck}
            </Checkbox>
          </div>
        </div>
      ) : loadingPreview && !preview ? (
        <div style={{ padding: 36, textAlign: "center" }}>
          <Spin />
          <div className="jy-ch-field-hint" style={{ marginTop: 10 }}>
            {COPY.actions.previewLoading}
          </div>
        </div>
      ) : previewError ? (
        <div className="jy-ch-act-notice jy-ch-act-notice--crit">{previewError}</div>
      ) : !preview ? null : (
        <div className="jy-ch-act-body">
          {execError && <div className="jy-ch-act-notice jy-ch-act-notice--crit">{execError}</div>}

          {effectiveBlockedCode && (
            <div className="jy-ch-act-notice jy-ch-act-notice--warn">
              {reasonLabel(effectiveBlockedCode) || COPY.balance.blockedFallback}
            </div>
          )}

          {/* 渠道列表 */}
          <div>
            <div className="jy-ch-act-sec-head">
              <span>{COPY.actions.channelsSection}</span>
              {mode === "drain" && (
                <span className="jy-ch-field-hint" style={{ marginTop: 0 }}>
                  {COPY.actions.batchHint(selectedIds.length, Math.max(baseCandidateCount, preview.candidateCount), MAX_BATCH)}
                </span>
              )}
              {mode === "restore" && preview.expiresAtMs != null && (
                <span className="jy-ch-field-hint jy-ch-num" style={{ marginTop: 0 }}>
                  {COPY.actions.previewExpiresLabel}：{formatZonedDateTime(preview.expiresAtMs, tz)}
                </span>
              )}
            </div>
            <div className="jy-ch-act-list">
              {displayItems.map((item) => {
                const checked = selectedIds.includes(item.channelId);
                const itemCode = item.code || item.blockedCode || null;
                const hardBlocked = itemCode === "CHANNEL_NOT_FAILING" || itemCode === "CHANNEL_STATUS_CHANGED" || itemCode === "ROUTING_UNVERIFIED";
                const canToggle = mode === "drain" && (checked || (!hardBlocked && selectedIds.length < MAX_BATCH));
                return (
                  <div key={item.channelId} className="jy-ch-act-item">
                    {mode === "drain" && (
                      <Checkbox
                        checked={checked}
                        disabled={busy || !canToggle}
                        onChange={(e) => void handleToggleChannel(item.channelId, e.target.checked)}
                      />
                    )}
                    <div className="jy-ch-act-item-main">
                      <div className="jy-ch-name">
                        {item.name || channelLabel(item.channelId)}{" "}
                        <span className="jy-ch-sub">
                          #{item.channelId} · {statusText(item.channelStatus)}
                        </span>
                      </div>
                      {item.requiredModels.length > 0 && (
                        <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
                          {item.requiredModels.join("、")}
                        </div>
                      )}
                      {itemCode && (
                        <div className="jy-ch-act-item-err">{reasonLabel(itemCode) || COPY.balance.blockedFallback}</div>
                      )}
                    </div>
                    <StatusTag level={item.eligible ? "good" : "crit"}>
                      {item.eligible
                        ? mode === "restore"
                          ? COPY.actions.restoreModelPassed
                          : COPY.actions.drainEligibleTag
                        : COPY.actions.itemStateLabel.failed}
                    </StatusTag>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 摘流模式：备用渠道汇总与明细 */}
          {mode === "drain" && (
            <div>
              <div className="jy-ch-act-sec-head">
                <span>{COPY.actions.backupSection}</span>
                <div className="jy-ch-act-badges">
                  <StatusTag level="good">{COPY.actions.backupVerifiedLabel(coverageCounts.verified)}</StatusTag>
                  <StatusTag level="warn">{COPY.actions.backupUnprobedLabel(coverageCounts.unprobed)}</StatusTag>
                  {coverageCounts.uncovered > 0 && (
                    <StatusTag level="crit">{COPY.actions.backupUncoveredLabel(coverageCounts.uncovered)}</StatusTag>
                  )}
                </div>
              </div>
              {coverageSorted.length === 0 ? (
                <div className="jy-ch-field-hint">
                  {preview.blockedCode === "ACTION_BATCH_TOO_LARGE" ? COPY.actions.backupOmittedTooLarge : COPY.actions.backupEmpty}
                </div>
              ) : (
                <>
                  <div className="jy-ch-act-cov-wrap">
                    <table className="jy-ch-act-cov-table">
                      <thead>
                        <tr>
                          <th>{COPY.actions.backupCols.group}</th>
                          <th>{COPY.actions.backupCols.model}</th>
                          <th>{COPY.actions.backupCols.level}</th>
                          <th>{COPY.actions.backupCols.backups}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleCoverage.map((row) => (
                          <tr key={`${row.group}:${row.model}`}>
                            <td>{row.group}</td>
                            <td className="jy-ch-model">{row.model}</td>
                            <td>
                              <StatusTag level={levelOfCoverage(row.level)}>
                                {COPY.actions.coverageLevelText[row.level] || row.level}
                              </StatusTag>
                            </td>
                            <td className="jy-ch-act-backups">
                              {row.backupChannelIds.length
                                ? row.backupChannelIds.slice(0, 4).map(channelLabel).join("、") +
                                  (row.backupChannelIds.length > 4 ? ` 等 ${row.backupChannelIds.length} 条` : "")
                                : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {coverageSorted.length > Math.max(COVERAGE_PREVIEW_LIMIT, coverageCounts.uncovered) && (
                    <Button
                      type="link"
                      size="small"
                      style={{ paddingInline: 0, marginTop: 4 }}
                      onClick={() => setShowAllCoverage((v) => !v)}
                    >
                      {showAllCoverage
                        ? COPY.actions.backupToggleLess
                        : COPY.actions.backupToggleMore(
                            coverageSorted.length - Math.max(COVERAGE_PREVIEW_LIMIT, coverageCounts.uncovered),
                          )}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}

          {/* 恢复模式：必测模型复测清单 */}
          {mode === "restore" && restoreItem && (
            <div>
              <div className="jy-ch-act-sec-head">
                <span>{COPY.actions.restoreModelsSection}</span>
                <span className="jy-ch-field-hint" style={{ marginTop: 0 }}>
                  {restoreItem.passedModels.length} / {restoreItem.requiredModels.length}
                </span>
              </div>
              {restoreItem.requiredModels.length === 0 ? (
                <div className="jy-ch-field-hint">{COPY.actions.restoreNoModels}</div>
              ) : (
                <div className="jy-ch-act-list">
                  {restoreItem.requiredModels.map((model) => {
                    const passed = restoreItem.passedModels.includes(model);
                    return (
                      <div key={model} className="jy-ch-act-item">
                        <span className="jy-ch-model">{model}</span>
                        <StatusTag level={passed ? "good" : "warn"}>
                          {passed ? COPY.actions.restoreModelPassed : COPY.actions.restoreModelPending}
                        </StatusTag>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* 确认告知与勾选 */}
          {preview.previewHash && !effectiveBlockedCode && (
            <div className="jy-ch-act-confirm" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="jy-ch-field-hint" style={{ marginTop: 0 }}>
                {mode === "restore" ? COPY.actions.restoreWarn : COPY.actions.drainWarn}
              </div>
              {mode === "restore" && (
                <>
                  <div>
                    <label className="jy-ch-field-label">{COPY.actions.restoreDutyLabel}</label>
                    <Input
                      value={dutyOperator}
                      maxLength={120}
                      disabled={busy}
                      placeholder={COPY.actions.restoreDutyPlaceholder}
                      onChange={(e) => setDutyOperator(e.target.value)}
                    />
                  </div>
                  <Checkbox checked={intentVerified} disabled={busy} onChange={(e) => setIntentVerified(e.target.checked)}>
                    {COPY.actions.restoreIntentCheck}
                  </Checkbox>
                  <Checkbox checked={windowVerified} disabled={busy} onChange={(e) => setWindowVerified(e.target.checked)}>
                    {COPY.actions.restoreWindowCheck}
                  </Checkbox>
                </>
              )}
              <Checkbox checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)}>
                {mode === "restore" ? COPY.actions.restoreConfirmCheck : COPY.actions.drainConfirmCheck}
              </Checkbox>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
