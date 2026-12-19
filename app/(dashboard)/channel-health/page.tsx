"use client";
import "../../styles/pages/channel-health.css";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { App, Button, Input, Popconfirm, Select, Tooltip } from "antd";
import { CHANNEL_HEALTH_DEFAULTS, CHANNEL_HEALTH_PENDING_JOB_STATES, CHANNEL_HEALTH_STATE_GROUPS } from "../../../lib/channel-health";
import { api } from "../../../lib/client";
import { failureText } from "../../../lib/error-copy";
import { formatZonedTime } from "../../../lib/format";
import { visibleInterval } from "../../../lib/visible-interval";
import { ErrorState, PanelSkeleton } from "../../components/data-state";
import { Icon } from "../../components/icons";
import { Panel } from "../../components/panel";
import { useShellPage } from "../../components/shell-context";
import { StatusTag } from "../../components/status";
import { COPY } from "./copy";
import { classifyOwnStations, ownStationRestoreLabel } from "../stations/own-station-state";
import type { OwnStationState } from "../stations/own-station-state";
import { ChannelHealthActionModal } from "./action-modal";
import type { ActionModalRequest } from "./action-modal";
import { ChannelHealthActionsDrawer } from "./actions-drawer";
import { ChannelHealthDetailDrawer } from "./detail-drawer";
import { ChannelHealthManageDrawer } from "./manage-drawer";
import { ChannelHealthSettingsDrawer } from "./settings-drawer";
import { formatAvailability, formatLatency, levelOfHealthState, reasonLabel } from "./types";
import type {
  ChannelHealthIncident,
  ChannelHealthItem,
  ChannelHealthListResponse,
  ChannelHealthSettings,
} from "./types";

const POLL_MS = 60_000;
const JOB_POLL_MS = 1200;
const JOB_POLL_MAX_MS = 5 * 60_000;
const DRAIN_BATCH_MAX = 8;

type OwnStation = { id: string; name?: string; baseUrl?: string; isOwn?: boolean; type?: string; archivedAt?: number | null; monitorEnabled?: boolean };

function HeartbeatStrip({
  heartbeat,
  startMs,
  stepMs,
  tz,
  slots = 48,
}: {
  heartbeat: string;
  startMs: number;
  stepMs: number;
  tz?: string;
  slots?: number;
}) {
  const chars = (heartbeat || "").slice(-slots).split("");
  const offset = Math.max(0, (heartbeat || "").length - chars.length);
  return (
    <div className="jy-ch-hb">
      {chars.map((code, idx) => {
        const slotTime = startMs + (offset + idx) * stepMs;
        return (
          <Tooltip key={idx} title={COPY.heartbeatTooltip(formatZonedTime(slotTime, tz), code)}>
            <span className={`jy-ch-hb-bar jy-ch-hb-bar--${code}`} />
          </Tooltip>
        );
      })}
    </div>
  );
}

export default function ChannelHealthPage() {
  const { message } = App.useApp();

  const [bootLoading, setBootLoading] = useState(true);
  const [ownState, setOwnState] = useState<OwnStationState>({ status: "empty" });
  const [ownStationId, setOwnStationId] = useState("");
  const [tz, setTz] = useState<string | undefined>(undefined);
  const [secretsEncrypted, setSecretsEncrypted] = useState(false);
  const [hasProbeToken, setHasProbeToken] = useState(false);
  const [settings, setSettings] = useState<ChannelHealthSettings>({
    ...CHANNEL_HEALTH_DEFAULTS,
    channelHealthProbeUserId: null,
  });

  const [stateFilter, setStateFilter] = useState("all");
  const [upstreamFilter, setUpstreamFilter] = useState<string>("");
  const [searchText, setSearchText] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  const [data, setData] = useState<ChannelHealthListResponse | null>(null);
  const [items, setItems] = useState<ChannelHealthItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cataloguePending, setCataloguePending] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);

  const [probingMap, setProbingMap] = useState<Record<number, string | null>>({});
  // 默认全部折叠，一屏可扫读更多渠道；按需点箭头单独展开或工具栏一键展开
  const [expandedMap, setExpandedMap] = useState<Record<number, boolean>>({});
  const [detailTarget, setDetailTarget] = useState<{ channelId: number; model?: string | null } | null>(null);
  const [detailRefreshTick, setDetailRefreshTick] = useState(0);
  const [manageOpen, setManageOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [actionModalReq, setActionModalReq] = useState<ActionModalRequest | null>(null);
  const [actionsHistoryOpen, setActionsHistoryOpen] = useState(false);
  const [loadingDrainTargets, setLoadingDrainTargets] = useState(false);
  const aliveRef = useRef(true);
  const requestSeqRef = useRef(0);
  const loadedPagesRef = useRef(1);
  const ownStationIdRef = useRef("");
  ownStationIdRef.current = ownStationId;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(searchText.trim()), 250);
    return () => clearTimeout(id);
  }, [searchText]);

  const loadBoot = useCallback(async (silent = false, rethrow = false) => {
    if (!silent) {
      setBootLoading(true);
      setLoadError(null);
    }
    try {
      const [stationsRes, settingsRes] = await Promise.all([api("/api/stations?includeArchived=true&includeUnmonitored=true"), api("/api/settings")]);
      const all: OwnStation[] = Array.isArray(stationsRes) ? stationsRes : stationsRes?.stations || [];
      const classified = classifyOwnStations(all);
      const nextOwnId = classified.status === "active" ? classified.station.id : "";
      if (!aliveRef.current) return null;
      setLoadError(null);
      setOwnState(classified);
      if (ownStationIdRef.current !== nextOwnId) {
        setData(null);
        setItems([]);
        setNextCursor(null);
        setCataloguePending(false);
        setOwnStationId(nextOwnId);
      }
      setTz(settingsRes?.tz || undefined);
      setSecretsEncrypted(!!settingsRes?.secretsEncrypted);
      setHasProbeToken(!!settingsRes?.channelHealthHasProbeToken);
      setSettings({
        channelHealthEnabled: !!settingsRes?.settings?.channelHealthEnabled,
        channelHealthIntervalMinutes: Number(settingsRes?.settings?.channelHealthIntervalMinutes || CHANNEL_HEALTH_DEFAULTS.channelHealthIntervalMinutes),
        channelHealthTimeoutMs: Number(settingsRes?.settings?.channelHealthTimeoutMs || CHANNEL_HEALTH_DEFAULTS.channelHealthTimeoutMs),
        channelHealthSlowMs: Number(settingsRes?.settings?.channelHealthSlowMs || CHANNEL_HEALTH_DEFAULTS.channelHealthSlowMs),
        channelHealthProbeUserId: settingsRes?.settings?.channelHealthProbeUserId ?? null,
      });
      return { classified, nextOwnId };
    } catch (err) {
      if (aliveRef.current && !silent) setLoadError(err);
      if (rethrow) throw err;
      return null;
    } finally {
      if (aliveRef.current && !silent) setBootLoading(false);
    }
  }, []);

  useEffect(() => {
    loadBoot();
  }, [loadBoot]);

  const buildListQuery = useCallback(
    (cursor?: string | null) => {
      const qs = new URLSearchParams({ ownStationId });
      if (stateFilter && stateFilter !== "all") qs.set("state", stateFilter);
      if (upstreamFilter) qs.set("upstreamId", upstreamFilter);
      if (debouncedSearch) qs.set("q", debouncedSearch);
      if (cursor) qs.set("cursor", cursor);
      return qs;
    },
    [ownStationId, stateFilter, upstreamFilter, debouncedSearch],
  );

  const loadList = useCallback(
    async (cursor?: string | null, silent = false, preservePages = false, rethrow = false) => {
      if (!ownStationId) return;
      const seq = ++requestSeqRef.current;
      if (cursor) setLoadingMore(true);
      else if (!silent) setLoading(true);
      try {
        if (cursor) {
          const res = (await api(`/api/channel-health?${buildListQuery(cursor)}`)) as ChannelHealthListResponse;
          if (!aliveRef.current || seq !== requestSeqRef.current) return;
          setCataloguePending(false);
          setLoadError(null);
          setData(res);
          setItems((prev) => {
            const seen = new Set(prev.map((item) => item.channelId));
            return [...prev, ...res.items.filter((item) => !seen.has(item.channelId))];
          });
          setNextCursor(res.nextCursor);
          loadedPagesRef.current += 1;
          return;
        }
        const pagesToLoad = preservePages ? Math.max(1, loadedPagesRef.current) : 1;
        const merged: ChannelHealthItem[] = [];
        const seen = new Set<number>();
        let pageCursor: string | null = null;
        let lastRes: ChannelHealthListResponse | null = null;
        let actualPages = 0;
        for (let page = 0; page < pagesToLoad; page++) {
          const res = (await api(`/api/channel-health?${buildListQuery(pageCursor)}`)) as ChannelHealthListResponse;
          if (!aliveRef.current || seq !== requestSeqRef.current) return;
          lastRes = res;
          actualPages += 1;
          for (const item of res.items) {
            if (!seen.has(item.channelId)) {
              seen.add(item.channelId);
              merged.push(item);
            }
          }
          pageCursor = res.nextCursor;
          if (!pageCursor) break;
        }
        if (!aliveRef.current || seq !== requestSeqRef.current || !lastRes) return;
        loadedPagesRef.current = Math.max(1, actualPages);
        setCataloguePending(false);
        setLoadError(null);
        setData(lastRes);
        setItems(merged);
        setNextCursor(pageCursor);
      } catch (err: any) {
        if (!aliveRef.current || seq !== requestSeqRef.current) return;
        if (err?.status === 404 || err?.code === "OWN_STATION_ALREADY_EXISTS") {
          void loadBoot(true).then((booted) => {
            if (!booted && aliveRef.current) setLoadError(err);
          });
          if (rethrow) throw err;
          return;
        }
        if (err?.code === "CATALOGUE_UNVERIFIED") {
          setCataloguePending(true);
          setLoadError(null);
        } else {
          setLoadError(err);
        }
        if (rethrow) throw err;
      } finally {
        if (aliveRef.current && seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [ownStationId, buildListQuery, loadBoot],
  );

  useEffect(() => {
    if (!ownStationId) {
      return visibleInterval(() => void loadBoot(true), POLL_MS);
    }
    loadedPagesRef.current = 1;
    loadList(null, false, false);
    return visibleInterval(() => loadList(null, true, true), POLL_MS);
  }, [ownStationId, loadList, loadBoot]);

  const handleEnableNow = useCallback(async () => {
    try {
      const res = await api("/api/settings", {
        method: "PUT",
        body: { channelHealthEnabled: true },
      });
      setSettings((prev) => ({ ...prev, channelHealthEnabled: !!res.settings?.channelHealthEnabled }));
      message.success(COPY.settings.saved);
      loadList(null, true, true);
    } catch {
      message.error(COPY.settings.saveFailed);
    }
  }, [loadList, message]);

  const handleProbe = useCallback(
    async (channelId: number, model?: string) => {
      if (!ownStationId) return;
      setProbingMap((prev) => ({ ...prev, [channelId]: model ?? null }));
      try {
        const res = await api(`/api/channel-health/${channelId}/probe?ownStationId=${encodeURIComponent(ownStationId)}`, {
          method: "POST",
          body: model ? { model } : {},
        });
        const jobs: Array<{ jobId: string; model?: string; state: string }> =
          Array.isArray(res?.jobs) && res.jobs.length ? res.jobs : res?.jobId ? [{ jobId: res.jobId, state: res.state }] : [];
        if (!jobs.length) {
          message.warning(reasonLabel(res?.reasonCode) || COPY.probeRestricted);
          return;
        }
        message.info(COPY.probeSubmitted);
        const pending = new Set(jobs.map((j) => j.jobId));
        const deadline = Date.now() + JOB_POLL_MAX_MS;
        let worstOutcome = 0;
        let lastReason = "";
        while (pending.size > 0 && aliveRef.current && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, JOB_POLL_MS));
          if (!aliveRef.current) break;
          for (const jobId of [...pending]) {
            try {
              const st = await api(
                `/api/channel-health/${channelId}/probe?ownStationId=${encodeURIComponent(ownStationId)}&jobId=${encodeURIComponent(jobId)}`,
              );
              if (!CHANNEL_HEALTH_PENDING_JOB_STATES.includes(st.state)) {
                pending.delete(jobId);
                const outcome = st.result?.outcome ?? 0;
                if (outcome >= worstOutcome) {
                  lastReason = st.result?.reasonCode || st.reasonCode || (outcome === worstOutcome ? lastReason : "");
                  worstOutcome = outcome;
                }
              }
            } catch {
              pending.delete(jobId);
            }
          }
        }
        if (!aliveRef.current) return;
        await loadList(null, true, true);
        if (pending.size > 0) message.info(COPY.probeStillRunning);
        else if (worstOutcome === 3) message.error(`${COPY.probeFailed}${lastReason ? `：${reasonLabel(lastReason)}` : ""}`);
        else if (worstOutcome === 2) message.warning(COPY.probeSlow);
        else if (worstOutcome === 1) message.success(COPY.probePassed);
        else message.warning(reasonLabel(lastReason) || COPY.probeRestricted);
      } catch (err: any) {
        const text = reasonLabel(err?.code) || COPY.probeRestricted;
        message.warning(text);
      } finally {
        if (aliveRef.current) {
          setProbingMap((prev) => {
            const next = { ...prev };
            delete next[channelId];
            return next;
          });
        }
      }
    },
    [ownStationId, loadList, message],
  );

  const handleRemoveChannel = useCallback(
    async (channelId: number) => {
      if (!ownStationId) return;
      try {
        await api(`/api/channel-health/${channelId}/config?ownStationId=${encodeURIComponent(ownStationId)}`, {
          method: "PATCH",
          body: { monitored: false },
        });
        message.success(COPY.drawer.removed);
        setDetailTarget((prev) => (prev?.channelId === channelId ? null : prev));
        await loadList(null, true, true);
      } catch {
        message.error(COPY.drawer.removeFailed);
      }
    },
    [ownStationId, loadList, message],
  );

  const drainableCount = data?.actionsSummary?.drainableCount ?? 0;
  const restorableCount = data?.actionsSummary?.restorableCount ?? 0;

  const channelNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const item of items) map.set(item.channelId, item.name);
    return map;
  }, [items]);

  const handleOpenDrainFromToolbar = useCallback(async () => {
    if (!ownStationId || loadingDrainTargets) return;
    setLoadingDrainTargets(true);
    try {
      const qs = new URLSearchParams({ ownStationId, state: "failing" });
      const fetchedIds = new Set<number>();
      let cursor: string | null = null;
      do {
        if (cursor) qs.set("cursor", cursor);
        const res = (await api(`/api/channel-health?${qs}`)) as ChannelHealthListResponse;
        if (!aliveRef.current) return;
        for (const item of res.items) {
          if (item.channelStatus === 1 && item.healthState === "failing") fetchedIds.add(item.channelId);
          if (fetchedIds.size === DRAIN_BATCH_MAX) break;
        }
        cursor = res.nextCursor;
      } while (cursor && fetchedIds.size < DRAIN_BATCH_MAX);
      if (!fetchedIds.size) {
        message.info(COPY.reasonText.CHANNEL_NOT_FAILING);
        return;
      }
      setActionModalReq({ action: "drain", channelIds: [...fetchedIds] });
    } catch {
      if (aliveRef.current) message.error(COPY.actions.previewFailed);
    } finally {
      if (aliveRef.current) setLoadingDrainTargets(false);
    }
  }, [ownStationId, loadingDrainTargets, message]);

  const headingExtra = useMemo(
    () => (
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {drainableCount > 0 && (
          <Button size="small" danger loading={loadingDrainTargets} onClick={() => void handleOpenDrainFromToolbar()}>
            {COPY.actions.drainToolbarBtn(drainableCount)}
          </Button>
        )}
        <Button size="small" onClick={() => setActionsHistoryOpen(true)}>
          {restorableCount > 0 ? COPY.actions.historyBtnWithCount(restorableCount) : COPY.actions.historyBtn}
        </Button>
        <Button type="primary" size="small" icon={<Icon name="plus" />} onClick={() => setManageOpen(true)}>
          {COPY.manageChannels}
        </Button>
        {!settings.channelHealthEnabled && (
          <Button size="small" onClick={handleEnableNow}>
            {COPY.enableNow}
          </Button>
        )}
        <Button size="small" onClick={() => setSettingsOpen(true)}>
          {COPY.openSettings}
        </Button>
      </div>
    ),
    [
      drainableCount,
      restorableCount,
      loadingDrainTargets,
      handleOpenDrainFromToolbar,
      settings.channelHealthEnabled,
      handleEnableNow,
    ],
  );

  const handleRefresh = useCallback(async () => {
    const booted = await loadBoot(true, true);
    const activeId = booted?.nextOwnId || "";
    if (!activeId) return;
    // 手动刷新时顺带触发一次渠道目录同步，让新增、改名或删除的渠道立即更新；接口顶层 error/errorCode 为业务失败，先交给外壳提示
    const syncRes = await api("/api/channel-onboarding/sync", { method: "POST" });
    if (syncRes?.error) {
      throw Object.assign(new Error(syncRes.error), { code: syncRes.errorCode || "SYNC_FAILED" });
    }
    if (activeId === ownStationId) await loadList(null, false, true, true);
  }, [ownStationId, loadBoot, loadList]);

  useShellPage({
    asOf: data?.asOf ?? null,
    tz,
    layout: "viewport",
    autoRefreshMs: POLL_MS,
    subtitle: COPY.pageSubtitle(settings.channelHealthEnabled, settings.channelHealthIntervalMinutes),
    headingExtra: ownState.status === "active" ? headingExtra : undefined,
    onRefresh: handleRefresh,
  });

  const summary = data?.summary || {};
  const count = (states: readonly string[]) => states.reduce((total, state) => total + (summary[state] || 0), 0);
  const alertCount = count(CHANNEL_HEALTH_STATE_GROUPS.incidents);
  const slowCount = count(CHANNEL_HEALTH_STATE_GROUPS.degraded);
  const healthyCount = summary.healthy || 0;
  const inactiveCount = count(CHANNEL_HEALTH_STATE_GROUPS.inactive);

  const upstreamOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const up of data?.upstreams || []) map.set(up.id, up.name);
    if (map.size === 0) {
      for (const item of items) if (item.upstream) map.set(item.upstream.id, item.upstream.name);
      for (const inc of data?.incidents || []) if (inc.upstream) map.set(inc.upstream.id, inc.upstream.name);
    }
    return [{ value: "", label: COPY.allUpstreams }, ...[...map.entries()].map(([value, label]) => ({ value, label }))];
  }, [data?.upstreams, items, data?.incidents]);

  const incidentForChannel = useCallback(
    (channelId: number): ChannelHealthIncident | null =>
      (data?.incidents || []).find((inc) => inc.channelIds.includes(channelId)) || null,
    [data?.incidents],
  );

  const multiChannelIds = useMemo(
    () => items.filter((item) => (item.models?.length || 0) > 1).map((item) => item.channelId),
    [items],
  );
  const allMultiExpanded = multiChannelIds.length > 0 && multiChannelIds.every((id) => !!expandedMap[id]);
  const toggleExpandAll = () => {
    setExpandedMap(allMultiExpanded ? {} : Object.fromEntries(multiChannelIds.map((id) => [id, true])));
  };

  if (bootLoading) return <PanelSkeleton lines={6} />;

  if (loadError && !ownStationId) {
    return (
      <Panel>
        <ErrorState what={COPY.loadFailed} error={loadError} onRetry={() => void loadBoot()} retrying={bootLoading} center />
      </Panel>
    );
  }

  if (ownState.status === "conflict") {
    return (
      <Panel>
        <div className="jy-state jy-state--center">
          <h3>{COPY.conflictOwnTitle}</h3>
          <p className="jy-caption">{COPY.conflictOwnDesc}</p>
          <div className="actions">
            <Link href="/stations">
              <Button type="primary">{COPY.manageStationsBtn}</Button>
            </Link>
          </div>
        </div>
      </Panel>
    );
  }

  if (ownState.status === "archived") {
    const multi = ownState.stations.length > 1;
    return (
      <Panel>
        <div className="jy-state jy-state--center">
          <h3>{COPY.archivedOwnTitle}</h3>
          <p className="jy-caption">{COPY.archivedOwnDesc}</p>
          <div className="actions" style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
            {ownState.stations.map((s) => (
              <Link key={s.id} href={`/stations?edit=${encodeURIComponent(s.id)}&restore=1&focus=accessToken`}>
                <Button type="primary">{COPY.restoreOwnBtn(ownStationRestoreLabel(s, multi))}</Button>
              </Link>
            ))}
            <Link href="/stations">
              <Button>{COPY.manageStationsBtn}</Button>
            </Link>
          </div>
        </div>
      </Panel>
    );
  }

  if (!ownStationId) {
    return (
      <Panel>
        <div className="jy-state jy-state--center">
          <h3>{COPY.noOwnTitle}</h3>
          <p className="jy-caption">{COPY.noOwnDesc}</p>
          <div className="actions">
            <Link href="/stations">
              <Button type="primary">{COPY.goStations}</Button>
            </Link>
          </div>
        </div>
      </Panel>
    );
  }

  return (
    <div className="jy-ch-page">
      {/* 顶部 4 格状态摘要 */}
      <div className="jy-ch-summary">
        <button
          type="button"
          className={`jy-ch-summary-cell${stateFilter === "incidents" ? " is-active" : ""}`}
          onClick={() => setStateFilter((prev) => (prev === "incidents" ? "all" : "incidents"))}
        >
          <span className="jy-ch-summary-label">{COPY.summary.alert}</span>
          <span className={`jy-ch-summary-val${alertCount > 0 ? " is-crit" : " is-muted"}`}>{alertCount}</span>
        </button>
        <button
          type="button"
          className={`jy-ch-summary-cell${stateFilter === "degraded" ? " is-active" : ""}`}
          onClick={() => setStateFilter((prev) => (prev === "degraded" ? "all" : "degraded"))}
        >
          <span className="jy-ch-summary-label">{COPY.summary.slow}</span>
          <span className={`jy-ch-summary-val${slowCount > 0 ? " is-warn" : " is-muted"}`}>{slowCount}</span>
        </button>
        <button
          type="button"
          className={`jy-ch-summary-cell${stateFilter === "healthy" ? " is-active" : ""}`}
          onClick={() => setStateFilter((prev) => (prev === "healthy" ? "all" : "healthy"))}
        >
          <span className="jy-ch-summary-label">{COPY.summary.healthy}</span>
          <span className="jy-ch-summary-val is-good">{healthyCount}</span>
        </button>
        <button
          type="button"
          className={`jy-ch-summary-cell${stateFilter === "inactive" ? " is-active" : ""}`}
          onClick={() => setStateFilter((prev) => (prev === "inactive" ? "all" : "inactive"))}
        >
          <span className="jy-ch-summary-label">{COPY.summary.inactive}</span>
          <span className="jy-ch-summary-val is-muted">{inactiveCount}</span>
        </button>
      </div>

      {cataloguePending ? (
        <Panel className="jy-ch-panel">
          <div className="jy-state jy-state--center">
            <p className="jy-caption">{COPY.cataloguePending}</p>
            <div className="actions">
              <Button onClick={() => void handleRefresh().catch((e) => message.error(failureText(COPY.loadFailed, e)))}>刷新</Button>
            </div>
          </div>
        </Panel>
      ) : loadError && !data ? (
        <Panel className="jy-ch-panel">
          <ErrorState what={COPY.loadFailed} error={loadError} onRetry={() => loadList(null)} retrying={loading} center />
        </Panel>
      ) : (
        <Panel body={false} className="jy-ch-panel">
          <div className="jy-ch-toolbar">
            <div className="jy-ch-pills">
              {COPY.filters.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  className={`jy-ch-pill${stateFilter === f.key ? " is-active" : ""}`}
                  onClick={() => setStateFilter(f.key)}
                >
                  {f.label}
                </button>
              ))}
              {(data?.incidents || []).slice(0, 2).map((inc) => {
                const upName = inc.upstream?.name || COPY.unboundUpstream;
                const active = Boolean(inc.upstream?.id && upstreamFilter === inc.upstream.id);
                return (
                  <span key={inc.id} className="jy-ch-incident-group">
                    <Tooltip title={COPY.incidentText(upName, inc.channelCount, inc.healthState)}>
                      <button
                        type="button"
                        className={`jy-ch-incident-chip${active ? " is-active" : ""}`}
                        onClick={() =>
                          inc.upstream?.id && setUpstreamFilter((prev) => (prev === inc.upstream?.id ? "" : inc.upstream?.id || ""))
                        }
                      >
                        {COPY.incidentChip(upName, inc.channelCount)}
                      </button>
                    </Tooltip>
                    {inc.healthState === "failing" && (
                      <button
                        type="button"
                        className="jy-ch-incident-drain"
                        onClick={() =>
                          setActionModalReq({
                            action: "drain",
                            incidentId: inc.id,
                            titleHint: COPY.incidentText(upName, inc.channelCount, inc.healthState),
                          })
                        }
                      >
                        {COPY.actions.drainBtn}
                      </button>
                    )}
                  </span>
                );
              })}
            </div>
            <div className="jy-ch-controls">
              {multiChannelIds.length > 0 && (
                <Button size="small" onClick={toggleExpandAll}>
                  {allMultiExpanded ? COPY.collapseAll : COPY.expandAll}
                </Button>
              )}
              <Select
                size="small"
                value={upstreamFilter}
                options={upstreamOptions}
                onChange={(v) => setUpstreamFilter(v || "")}
              />
              <Input
                size="small"
                allowClear
                prefix={<Icon name="search" />}
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder={COPY.searchPlaceholder}
              />
            </div>
          </div>

          {loading && !data ? (
            <div style={{ padding: 20 }}>
              <PanelSkeleton lines={5} />
            </div>
          ) : items.length === 0 ? (
            stateFilter !== "all" || upstreamFilter || debouncedSearch ? (
              <div className="jy-state jy-state--center" style={{ padding: 36 }}>
                <p className="jy-caption">{COPY.emptyMatch}</p>
              </div>
            ) : (
              <div className="jy-state jy-state--center" style={{ padding: 48 }}>
                <h3>{COPY.emptyWatchlistTitle}</h3>
                <p className="jy-caption">{COPY.emptyWatchlistDesc}</p>
                <div className="actions">
                  <Button type="primary" onClick={() => setManageOpen(true)}>
                    {COPY.selectChannelsBtn}
                  </Button>
                </div>
              </div>
            )
          ) : (
            <>
              {/* 桌面表格 */}
              <div className="jy-ch-table-wrap">
                <table className="jy-ch-table">
                  <thead>
                    <tr>
                      <th>{COPY.cols.channel}</th>
                      <th>{COPY.cols.state}</th>
                      <th>{COPY.cols.heartbeat}</th>
                      <th className="jy-ch-num">{COPY.cols.latency}</th>
                      <th className="jy-ch-num">{COPY.cols.availability}</th>
                      <th>{COPY.cols.models}</th>
                      <th className="jy-ch-num">{COPY.cols.action}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => {
                      const isProbing = item.channelId in probingMap;
                      const probingModel = probingMap[item.channelId];
                      const modelRows = item.models && item.models.length ? item.models : [];
                      const isMulti = modelRows.length > 1;
                      const expanded = isMulti && !!expandedMap[item.channelId];
                      const rawReason = reasonLabel(item.reasonCode);
                      const subReason =
                        item.healthState === "failing"
                          ? COPY.failedModelsHint(item.failedModelCount, item.modelCount, rawReason)
                          : rawReason;
                      const singleDetail = !isMulti ? (modelRows[0]?.reasonDetail || item.reasonDetail || "") : "";
                      const toggleExpand = (e: React.MouseEvent) => {
                        e.stopPropagation();
                        setExpandedMap((prev) => ({ ...prev, [item.channelId]: !prev[item.channelId] }));
                      };
                      return (
                        <Fragment key={item.channelId}>
                          <tr
                            className={isMulti ? `jy-ch-group-row${expanded ? " is-expanded" : ""}` : undefined}
                            onClick={() => setDetailTarget({ channelId: item.channelId })}
                          >
                            <td>
                              <div className={isMulti ? "jy-ch-group-head" : undefined}>
                                {isMulti && (
                                  <button
                                    type="button"
                                    className={`jy-ch-fold-btn${expanded ? " is-expanded" : ""}`}
                                    aria-label={expanded ? COPY.collapseModels : COPY.expandModels}
                                    aria-expanded={expanded}
                                    onClick={toggleExpand}
                                  >
                                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                      <path d="M6 3.5 10.5 8 6 12.5" />
                                    </svg>
                                  </button>
                                )}
                                <div style={{ minWidth: 0 }}>
                                  <div className="jy-ch-name">{item.name}</div>
                                  <div className="jy-ch-sub">
                                    {item.upstream?.name || COPY.unboundUpstream}
                                    {item.runway?.days != null ? ` · ${COPY.runwayPrefix} ${COPY.runwayDays(item.runway.days)}` : ""}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td>
                              <Tooltip title={singleDetail || subReason || undefined}>
                                <div className="jy-ch-status-inline">
                                  <StatusTag level={levelOfHealthState(item.healthState)}>
                                    {COPY.stateLabel[item.healthState] || item.healthState}
                                  </StatusTag>
                                  {subReason && <span className="jy-ch-inline-reason">{subReason}</span>}
                                </div>
                              </Tooltip>
                            </td>
                            <td>
                              {expanded ? (
                                <span className="jy-ch-group-hint">{COPY.modelsBelowHint}</span>
                              ) : (
                                <HeartbeatStrip
                                  heartbeat={item.heartbeat}
                                  startMs={data?.heartbeatStartMs || 0}
                                  stepMs={data?.heartbeatStepMs || 1800000}
                                  tz={tz}
                                  slots={48}
                                />
                              )}
                            </td>
                            <td className="jy-ch-num">{formatLatency(item.latencyMs)}</td>
                            <td className="jy-ch-num">{formatAvailability(item.availability24h)}</td>
                            <td>
                              <div className="jy-ch-model-cell">
                                <span className="jy-ch-model">
                                  {isMulti
                                    ? COPY.groupModelBadge(modelRows.length)
                                    : COPY.modelCountText(item.effectiveModel, item.effectiveModels.length)}
                                </span>
                                {item.modelSource === "custom" && <span className="jy-ch-custom-tag">{COPY.customTag}</span>}
                              </div>
                            </td>
                            <td className="jy-ch-num" onClick={(e) => e.stopPropagation()}>
                              <div className="jy-ch-row-actions">
                                {item.channelStatus === 1 && item.healthState === "failing" && (
                                  <Button
                                    size="small"
                                    danger
                                    onClick={() =>
                                      setActionModalReq({
                                        action: "drain",
                                        channelIds: [item.channelId],
                                        titleHint: `${item.name}（#${item.channelId}）`,
                                      })
                                    }
                                  >
                                    {COPY.actions.drainBtn}
                                  </Button>
                                )}
                                {item.consoleDrained && (
                                  <Button
                                    size="small"
                                    type="primary"
                                    ghost
                                    onClick={() =>
                                      setActionModalReq({
                                        action: "restore",
                                        channelId: item.channelId,
                                        titleHint: `${item.name}（#${item.channelId}）`,
                                      })
                                    }
                                  >
                                    {COPY.actions.restoreBtn}
                                  </Button>
                                )}
                                <Button
                                  size="small"
                                  loading={isProbing && !probingModel}
                                  disabled={isProbing}
                                  onClick={() => handleProbe(item.channelId)}
                                >
                                  {isProbing && !probingModel ? COPY.probingBtn : isMulti ? COPY.probeAllBtn : COPY.probeBtn}
                                </Button>
                                <Popconfirm
                                  title={COPY.drawer.removeConfirmTitle}
                                  description={COPY.drawer.removeConfirmDesc}
                                  onConfirm={() => handleRemoveChannel(item.channelId)}
                                >
                                  <Button size="small" type="text" danger>
                                    {COPY.removeShortBtn}
                                  </Button>
                                </Popconfirm>
                              </div>
                            </td>
                          </tr>
                          {expanded &&
                            modelRows.map((m) => {
                              const mReason = reasonLabel(m.reasonCode);
                              const mDetail = m.reasonDetail || "";
                              const mProbing = isProbing && probingModel === m.model;
                              return (
                                <tr
                                  key={`${item.channelId}:${m.model}`}
                                  className="jy-ch-model-subrow"
                                  onClick={() => setDetailTarget({ channelId: item.channelId, model: m.model })}
                                >
                                  <td>
                                    <div className="jy-ch-subrow-model">
                                      <span className="jy-ch-model">{m.model}</span>
                                    </div>
                                  </td>
                                  <td>
                                    <Tooltip title={mDetail || mReason || undefined}>
                                      <div className="jy-ch-status-inline">
                                        <StatusTag level={levelOfHealthState(m.healthState)}>
                                          {COPY.stateLabel[m.healthState] || m.healthState}
                                        </StatusTag>
                                        {(mReason || mDetail) && (
                                          <span className="jy-ch-inline-reason">{mReason || mDetail}</span>
                                        )}
                                      </div>
                                    </Tooltip>
                                  </td>
                                  <td>
                                    <HeartbeatStrip
                                      heartbeat={m.heartbeat}
                                      startMs={data?.heartbeatStartMs || 0}
                                      stepMs={data?.heartbeatStepMs || 1800000}
                                      tz={tz}
                                      slots={48}
                                    />
                                  </td>
                                  <td className="jy-ch-num">{formatLatency(m.latencyMs)}</td>
                                  <td className="jy-ch-num">{formatAvailability(m.availability24h)}</td>
                                  <td />
                                  <td className="jy-ch-num">
                                    <Button
                                      size="small"
                                      loading={mProbing}
                                      disabled={isProbing}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleProbe(item.channelId, m.model);
                                      }}
                                    >
                                      {mProbing ? COPY.probingBtn : COPY.probeBtn}
                                    </Button>
                                  </td>
                                </tr>
                              );
                            })}
                        </Fragment>
                      );
                    })}
                    {nextCursor && (
                      <tr className="jy-ch-more-tr">
                        <td colSpan={7}>
                          <Button size="small" loading={loadingMore} onClick={() => loadList(nextCursor)}>
                            {COPY.loadMore}
                          </Button>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {/* 手机 390 两行列表（多模型分组显示） */}
              <div className="jy-ch-mobile">
                {items.map((item) => {
                  const isProbing = item.channelId in probingMap;
                  const modelRows = item.models && item.models.length ? item.models : [];
                  const isMulti = modelRows.length > 1;
                  const canDrain = item.channelStatus === 1 && item.healthState === "failing";
                  return (
                    <div key={item.channelId} className="jy-ch-m-item" onClick={() => setDetailTarget({ channelId: item.channelId })}>
                      <div className="jy-ch-m-top">
                        <div style={{ minWidth: 0 }}>
                          <div className="jy-ch-name">{item.name}</div>
                          <div className="jy-ch-sub">{item.upstream?.name || COPY.unboundUpstream}</div>
                        </div>
                        <div style={{ textAlign: "right", flexShrink: 0 }}>
                          <StatusTag level={levelOfHealthState(item.healthState)}>
                            {COPY.stateLabel[item.healthState] || item.healthState}
                          </StatusTag>
                          <div className="jy-ch-sub jy-ch-num">{formatLatency(item.latencyMs)}</div>
                        </div>
                      </div>
                      {isMulti ? (
                        <div className="jy-ch-m-models">
                          {modelRows.map((m) => (
                            <div
                              key={m.model}
                              className="jy-ch-m-model-row"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDetailTarget({ channelId: item.channelId, model: m.model });
                              }}
                            >
                              <div className="jy-ch-m-model-top">
                                <span className="jy-ch-model">{m.model}</span>
                                <StatusTag level={levelOfHealthState(m.healthState)}>
                                  {COPY.stateLabel[m.healthState] || m.healthState}
                                </StatusTag>
                              </div>
                              <div className="jy-ch-m-bot" style={{ marginTop: 2 }}>
                                <HeartbeatStrip
                                  heartbeat={m.heartbeat}
                                  startMs={data?.heartbeatStartMs || 0}
                                  stepMs={data?.heartbeatStepMs || 1800000}
                                  tz={tz}
                                  slots={24}
                                />
                                <Button
                                  size="small"
                                  loading={isProbing && probingMap[item.channelId] === m.model}
                                  disabled={isProbing}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleProbe(item.channelId, m.model);
                                  }}
                                >
                                  {COPY.probeBtn}
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="jy-ch-m-bot">
                          <HeartbeatStrip
                            heartbeat={item.heartbeat}
                            startMs={data?.heartbeatStartMs || 0}
                            stepMs={data?.heartbeatStepMs || 1800000}
                            tz={tz}
                            slots={24}
                          />
                          <Button
                            size="small"
                            loading={isProbing}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleProbe(item.channelId);
                            }}
                          >
                            {isProbing ? COPY.probingBtn : COPY.probeBtn}
                          </Button>
                        </div>
                      )}
                      {(canDrain || item.consoleDrained) && (
                        <div className="jy-ch-m-actions">
                          {canDrain && (
                            <Button
                              size="small"
                              danger
                              onClick={(e) => {
                                e.stopPropagation();
                                setActionModalReq({
                                  action: "drain",
                                  channelIds: [item.channelId],
                                  titleHint: `${item.name}（#${item.channelId}）`,
                                });
                              }}
                            >
                              {COPY.actions.drainBtn}
                            </Button>
                          )}
                          {item.consoleDrained && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              onClick={(e) => {
                                e.stopPropagation();
                                setActionModalReq({
                                  action: "restore",
                                  channelId: item.channelId,
                                  titleHint: `${item.name}（#${item.channelId}）`,
                                });
                              }}
                            >
                              {COPY.actions.restoreBtn}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {nextCursor && (
                  <div className="jy-ch-more-row">
                    <Button size="small" loading={loadingMore} onClick={() => loadList(nextCursor)}>
                      {COPY.loadMore}
                    </Button>
                  </div>
                )}
              </div>
            </>
          )}
        </Panel>
      )}

      <ChannelHealthDetailDrawer
        open={detailTarget != null}
        ownStationId={ownStationId}
        channelId={detailTarget?.channelId ?? null}
        initialModel={detailTarget?.model ?? null}
        refreshTick={detailRefreshTick}
        tz={tz}
        incident={detailTarget != null ? incidentForChannel(detailTarget.channelId) : null}
        probing={detailTarget != null && detailTarget.channelId in probingMap}
        probingModel={detailTarget != null ? probingMap[detailTarget.channelId] : null}
        onClose={() => setDetailTarget(null)}
        onProbe={handleProbe}
        onConfigSaved={() => loadList(null, true, true)}
        onRequestAction={(req) => setActionModalReq(req)}
      />

      <ChannelHealthActionModal
        open={actionModalReq != null}
        ownStationId={ownStationId}
        request={actionModalReq}
        channelNameById={channelNameById}
        tz={tz}
        onClose={() => setActionModalReq(null)}
        onCompleted={() => {
          setDetailRefreshTick((tick) => tick + 1);
          void loadList(null, true, true);
        }}
      />

      <ChannelHealthActionsDrawer
        open={actionsHistoryOpen}
        ownStationId={ownStationId}
        tz={tz}
        onClose={() => setActionsHistoryOpen(false)}
        onRequestRestore={(channelId, channelName) => {
          setActionsHistoryOpen(false);
          setActionModalReq({ action: "restore", channelId, titleHint: `${channelName}（#${channelId}）` });
        }}
        onRequestResolve={(req) => {
          setActionsHistoryOpen(false);
          setActionModalReq(req);
        }}
      />

      <ChannelHealthManageDrawer
        open={manageOpen}
        ownStationId={ownStationId}
        onClose={() => setManageOpen(false)}
        onOpenDetail={(channelId) => {
          setManageOpen(false);
          setDetailTarget({ channelId });
        }}
        onSaved={() => loadList(null, false, false)}
      />

      <ChannelHealthSettingsDrawer
        open={settingsOpen}
        settings={settings}
        hasProbeToken={hasProbeToken}
        secretsEncrypted={secretsEncrypted}
        onClose={() => setSettingsOpen(false)}
        onSaved={({ settings: next, hasProbeToken: nextHas }) => {
          setSettings(next);
          setHasProbeToken(nextHas);
          loadList(null, true, true);
        }}
      />
    </div>
  );
}
