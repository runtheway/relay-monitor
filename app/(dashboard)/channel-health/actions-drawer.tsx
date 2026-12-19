"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Drawer, Grid, Spin } from "antd";
import { api } from "../../../lib/client";
import { formatZonedDateTime } from "../../../lib/format";
import { StatusTag } from "../../components/status";
import type { Level } from "../../components/status";
import { COPY } from "./copy";
import { describeChannelHealthError, reasonLabel } from "./types";
import type {
  ChannelActionGap,
  ChannelActionGapLevel,
  ChannelActionListResponse,
  ChannelActionRecord,
} from "./types";
import { ChannelHealthActionModal, type ActionModalResolveRequest } from "./action-modal";

type Props = {
  open: boolean;
  ownStationId: string;
  tz?: string;
  onClose: () => void;
  onRequestRestore: (channelId: number, channelName: string) => void;
};

const GAP_PREVIEW_LIMIT = 6;
const GAP_RANK: Record<ChannelActionGapLevel, number> = { none: 0, unknown: 1, verified: 2 };

function levelOfStatus(status: string): Level {
  if (status === "confirmed") return "good";
  if (status === "partial" || status === "unconfirmed" || status === "pending" || status === "sending") return "warn";
  if (status === "failed") return "crit";
  return "muted";
}

function levelOfGap(level: ChannelActionGapLevel): Level {
  if (level === "verified") return "good";
  if (level === "none") return "crit";
  return "warn";
}

function statusShort(code: number | null | undefined): string {
  if (code == null) return "—";
  return COPY.actions.statusShort[code] || String(code);
}

function GapSection({ title, gaps }: { title: string; gaps: ChannelActionGap[] }) {
  const [expanded, setExpanded] = useState(false);
  if (!gaps.length) return null;
  let verified = 0;
  let none = 0;
  let unknown = 0;
  for (const g of gaps) {
    if (g.level === "verified") verified += 1;
    else if (g.level === "none") none += 1;
    else unknown += 1;
  }
  const sorted = [...gaps].sort(
    (a, b) => (GAP_RANK[a.level] ?? 1) - (GAP_RANK[b.level] ?? 1) || a.group.localeCompare(b.group) || a.model.localeCompare(b.model),
  );
  const visible = expanded ? sorted : sorted.slice(0, GAP_PREVIEW_LIMIT);

  return (
    <div style={{ marginTop: 6, paddingTop: 6, borderTop: "1px dashed var(--jy-rule-soft)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, fontWeight: 500, color: "var(--jy-ink-2)" }}>{title}</span>
        <span className="jy-ch-sub" style={{ maxWidth: "100%" }}>
          {COPY.actions.historyGapSummary(verified, none, unknown)}
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 4 }}>
        {visible.map((g) => (
          <div
            key={`${g.group}:${g.model}:${g.level}`}
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}
          >
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {g.group} / <span className="jy-ch-model">{g.model}</span>
            </span>
            <StatusTag level={levelOfGap(g.level)}>
              {COPY.actions.historyGapLevelLabel[g.level] || g.level}
            </StatusTag>
          </div>
        ))}
      </div>
      {sorted.length > GAP_PREVIEW_LIMIT && (
        <Button
          type="link"
          size="small"
          style={{ paddingInline: 0, marginTop: 2, height: "auto" }}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? COPY.actions.backupToggleLess : COPY.actions.backupToggleMore(sorted.length - GAP_PREVIEW_LIMIT)}
        </Button>
      )}
    </div>
  );
}

export function ChannelHealthActionsDrawer({
  open,
  ownStationId,
  tz,
  onClose,
  onRequestRestore,
}: Props) {
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const [items, setItems] = useState<ChannelActionRecord[]>([]);
  const [resolution, setResolution] = useState<ActionModalResolveRequest | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(
    async (cursor?: string | null) => {
      if (!open || !ownStationId) return;
      const seq = ++loadSeqRef.current;
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ ownStationId });
        if (cursor) qs.set("cursor", cursor);
        const res = (await api(`/api/channel-health/actions?${qs}`)) as ChannelActionListResponse;
        if (!aliveRef.current || seq !== loadSeqRef.current) return;
        setItems((prev) => (cursor ? [...prev, ...(res.items || [])] : res.items || []));
        setNextCursor(res.nextCursor ?? null);
      } catch (err) {
        if (!aliveRef.current || seq !== loadSeqRef.current) return;
        setError(describeChannelHealthError(err, COPY.actions.historyLoadFailed));
      } finally {
        if (aliveRef.current && seq === loadSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [open, ownStationId],
  );

  useEffect(() => {
    if (open) void load(null);
  }, [open, load]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "86vh" : 560}
      title={
        <div>
          <div>{COPY.actions.historyTitle}</div>
          <div className="jy-ch-sub" style={{ maxWidth: "100%", whiteSpace: "normal" }}>
            {COPY.actions.historySubtitle}
          </div>
        </div>
      }
      extra={
        <Button size="small" loading={loading} onClick={() => void load(null)}>
          刷新
        </Button>
      }
    >
      {loading && items.length === 0 ? (
        <div style={{ padding: 36, textAlign: "center" }}>
          <Spin />
        </div>
      ) : error ? (
        <div className="jy-ch-act-notice jy-ch-act-notice--crit">{error}</div>
      ) : items.length === 0 ? (
        <div className="jy-ch-field-hint">{COPY.actions.historyEmpty}</div>
      ) : (
        <div className="jy-ch-act-history">
          {items.map((rec) => (
            <div key={rec.id} className="jy-ch-act-card">
              <div className="jy-ch-act-card-head">
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <StatusTag level={rec.action === "drain" ? "warn" : "good"}>
                    {COPY.actions.actionKindLabel[rec.action] || rec.action}
                  </StatusTag>
                  <StatusTag level={levelOfStatus(rec.status)}>
                    {COPY.actions.actionStatusLabel[rec.status] || rec.status}
                  </StatusTag>
                  <span className="jy-ch-sub">
                    {COPY.actions.historyActorPrefix}：{rec.actor}
                  </span>
                </div>
                <span className="jy-ch-sub jy-ch-num">{formatZonedDateTime(rec.createdAtMs, tz)}</span>
              </div>
              <div className="jy-ch-act-card-items">
                {rec.items.map((item) => {
                  const displayName = item.name || COPY.actions.channelIdTag(item.channelId);
                  const sourceText = item.source ? COPY.actions.historySourceLabel[item.source] || "" : "";
                  const reasonText = item.reason ? reasonLabel(item.reason) : "";
                  const blockedText = item.blockedCode && item.blockedCode !== item.code
                    ? reasonLabel(item.blockedCode) || COPY.balance.blockedFallback : "";
                  const itemError = item.code === "ACCESS_TOKEN_SCOPE_DENIED" && item.scope
                    ? COPY.actions.scopeMissingHint(item.scope)
                    : item.code ? reasonLabel(item.code) || "" : "";
                  const plannedGaps = Array.isArray(item.plannedGaps) ? item.plannedGaps : [];
                  const actualGaps = Array.isArray(item.actualGaps) ? item.actualGaps : [];
                  const retests = Array.isArray(item.retests) ? item.retests : [];
                  return (
                    <div
                      key={item.channelId}
                      className="jy-ch-act-card-row"
                      style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}
                    >
                      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                        <div className="jy-ch-act-item-main">
                          <div className="jy-ch-name" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span>
                              {displayName} <span className="jy-ch-sub">#{item.channelId}</span>
                            </span>
                            {sourceText && <StatusTag level="muted">{sourceText}</StatusTag>}
                          </div>
                          <div className="jy-ch-sub" style={{ maxWidth: "100%", whiteSpace: "normal" }}>
                            {COPY.actions.targetStatusLabel}：{statusShort(item.fromStatus)} → {statusShort(item.toStatus)} · {COPY.actions.observedStatusLabel}：{statusShort(item.observedStatus)}
                            {item.confirmedAtMs != null
                              ? ` · ${COPY.actions.historyConfirmedAt}：${formatZonedDateTime(item.confirmedAtMs, tz)}`
                              : ""}
                            {reasonText && ` · ${rec.action === "restore" ? COPY.actions.originalReason(reasonText) : reasonText}`}
                            {!plannedGaps.length && !actualGaps.length && item.coverageCounts
                              ? ` · ${COPY.actions.historyCoverageBrief(item.coverageCounts.covered_verified, item.coverageCounts.covered_unprobed)}`
                              : ""}
                            {itemError ? ` · ${itemError}` : ""}
                          </div>
                          {blockedText && (
                            <div className="jy-ch-act-item-err">
                              {COPY.balance.blockedLabel}：{blockedText}
                            </div>
                          )}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          <StatusTag level={levelOfStatus(item.state)}>
                            {COPY.actions.itemStateLabel[item.state] || item.state}
                          </StatusTag>
                          {rec.action === "drain" && item.state === "confirmed" && (
                            <Button
                              size="small"
                              onClick={() => onRequestRestore(item.channelId, displayName)}
                            >
                              {COPY.actions.historyCheckRestore}
                            </Button>
                          )}
                          {item.state === "unconfirmed" && !item.resolution && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              onClick={() =>
                                setResolution({
                                  action: "resolve",
                                  actionId: rec.id,
                                  channelId: item.channelId,
                                  channelName: displayName,
                                  observedStatus: item.observedStatus,
                                  titleHint: `${displayName}（#${item.channelId}）`,
                                })
                              }
                            >
                              {COPY.actions.resolveBtn}
                            </Button>
                          )}
                        </div>
                      </div>

                      {item.state === "unconfirmed" && !item.resolution && (
                        <div className="jy-ch-act-notice jy-ch-act-notice--warn">
                          {COPY.actions.historyUnconfirmedHint}
                        </div>
                      )}

                      {plannedGaps.length > 0 && (
                        <GapSection title={COPY.actions.historyPlannedGaps} gaps={plannedGaps} />
                      )}
                      {actualGaps.length > 0 && (
                        <GapSection title={COPY.actions.historyActualGaps} gaps={actualGaps} />
                      )}

                      {retests.length > 0 && (
                        <div style={{ marginTop: 4, paddingTop: 6, borderTop: "1px dashed var(--jy-rule-soft)" }}>
                          <div style={{ fontSize: 12, fontWeight: 500, color: "var(--jy-ink-2)", marginBottom: 4 }}>
                            {COPY.actions.historyRetestsTitle}
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            {retests.map((rt, idx) => {
                              const errText = rt.errorCode ? reasonLabel(rt.errorCode) : "";
                              return (
                                <div
                                  key={`${rt.model}-${rt.startedAtMs}-${idx}`}
                                  style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12, flexWrap: "wrap" }}
                                >
                                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                    <span className="jy-ch-model">{rt.model}</span>
                                    <StatusTag level={rt.success ? "good" : "crit"}>
                                      {rt.success ? COPY.actions.historyRetestPass : COPY.actions.historyRetestFail}
                                    </StatusTag>
                                    {!rt.success && errText && <span className="jy-ch-act-item-err" style={{ marginTop: 0 }}>{errText}</span>}
                                  </div>
                                  <span className="jy-ch-sub jy-ch-num" style={{ maxWidth: "100%" }}>
                                    {formatZonedDateTime(rt.startedAtMs, tz)} – {formatZonedDateTime(rt.finishedAtMs, tz)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {item.resolution && (
                        <div
                          style={{
                            marginTop: 4,
                            padding: "6px 8px",
                            borderRadius: "var(--jy-r1)",
                            background: "var(--jy-sunken)",
                            fontSize: 12,
                            lineHeight: "18px",
                          }}
                        >
                          <div style={{ fontWeight: 500, color: "var(--jy-ink)" }}>
                            {COPY.actions.historyResolutionTitle}
                          </div>
                          <div className="jy-ch-sub" style={{ maxWidth: "100%", whiteSpace: "normal" }}>
                            {COPY.actions.historyResolutionDuty}：{item.resolution.dutyOperator} · {COPY.actions.historyResolutionActor}：{item.resolution.sessionActor} · {COPY.actions.historyResolutionStatus}：{statusShort(item.resolution.observedStatus)} · {COPY.actions.historyResolutionAt}：{formatZonedDateTime(item.resolution.resolvedAtMs, tz)}
                          </div>
                          <div style={{ marginTop: 2, color: "var(--jy-ink-2)", wordBreak: "break-word" }}>
                            {COPY.actions.historyResolutionDisposition}：{item.resolution.disposition}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {nextCursor && (
            <div className="jy-ch-more-row">
              <Button size="small" loading={loadingMore} onClick={() => void load(nextCursor)}>
                {COPY.loadMoreRecords}
              </Button>
            </div>
          )}
        </div>
      )}
      {resolution && (
        <ChannelHealthActionModal
          open
          ownStationId={ownStationId}
          request={resolution}
          channelNameById={new Map([[resolution.channelId, resolution.channelName]])}
          tz={tz}
          onClose={() => setResolution(null)}
          onCompleted={() => void load(null)}
        />
      )}
    </Drawer>
  );
}
