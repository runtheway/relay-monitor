"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Button, Checkbox, Drawer, Grid, Input, Select, Spin } from "antd";
import { api } from "../../../lib/client";
import { Icon } from "../../components/icons";
import { StatusTag } from "../../components/status";
import { COPY } from "./copy";
import type { ChannelHealthCandidate, ChannelHealthCandidatesResponse } from "./types";

type Props = {
  open: boolean;
  ownStationId: string;
  onClose: () => void;
  onSaved: () => void;
  onOpenDetail?: (channelId: number) => void;
};

type FilterTab = "all" | "enabled" | "selected";

function routeStatusMeta(status: number): { level: "good" | "crit" | "muted"; label: string } {
  if (status === 1) return { level: "good", label: COPY.manage.statusEnabled };
  if (status === 3) return { level: "crit", label: COPY.manage.statusAutoDisabled };
  return { level: "muted", label: COPY.manage.statusDisabled };
}

export function ChannelHealthManageDrawer({ open, ownStationId, onClose, onSaved, onOpenDetail }: Props) {
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  const [items, setItems] = useState<ChannelHealthCandidate[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [filterTab, setFilterTab] = useState<FilterTab>("all");
  const [upstreamFilter, setUpstreamFilter] = useState("");

  const loadCandidates = useCallback(async () => {
    if (!open || !ownStationId) return;
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = (await api(
        `/api/channel-health/candidates?ownStationId=${encodeURIComponent(ownStationId)}`,
      )) as ChannelHealthCandidatesResponse;
      const list = Array.isArray(res?.items) ? res.items : [];
      setItems(list);
      setSelectedIds(new Set(list.filter((it) => it.monitored).map((it) => it.channelId)));
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [open, ownStationId]);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setFilterTab("all");
    setUpstreamFilter("");
    loadCandidates();
  }, [open, loadCandidates]);

  const upstreamOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const it of items) if (it.upstream) map.set(it.upstream.id, it.upstream.name);
    return [{ value: "", label: COPY.allUpstreams }, ...[...map.entries()].map(([value, label]) => ({ value, label }))];
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((it) => {
      if (filterTab === "enabled" && it.channelStatus !== 1) return false;
      if (filterTab === "selected" && !selectedIds.has(it.channelId)) return false;
      if (upstreamFilter && it.upstream?.id !== upstreamFilter) return false;
      if (q && !(it.name.toLowerCase().includes(q) || String(it.channelId) === q || it.upstream?.name.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
  }, [items, search, filterTab, upstreamFilter, selectedIds]);

  const toggleOne = (id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const selectFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of filtered) next.add(it.channelId);
      return next;
    });
  };

  const clearFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of filtered) next.delete(it.channelId);
      return next;
    });
  };

  const handleSave = async () => {
    if (!ownStationId || saving) return;
    setSaving(true);
    try {
      const channelIds = [...selectedIds].sort((a, b) => a - b);
      await api(`/api/channel-health/selection?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "PUT",
        body: { channelIds },
      });
      message.success(COPY.manage.saved(channelIds.length));
      onSaved();
      onClose();
    } catch {
      message.error(COPY.manage.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "86vh" : 520}
      title={
        <div>
          <div>{COPY.manage.title}</div>
          <div className="jy-ch-sub">{COPY.manage.subtitle}</div>
        </div>
      }
      footer={
        <div className="jy-ch-manage-foot">
          <span className="jy-ch-sub">{COPY.manage.selectedCount(selectedIds.size, items.length)}</span>
          <div style={{ display: "flex", gap: 8 }}>
            <Button onClick={onClose}>{COPY.manage.cancel}</Button>
            <Button type="primary" loading={saving} disabled={loading || loadFailed} onClick={handleSave}>
              {COPY.manage.save}
            </Button>
          </div>
        </div>
      }
    >
      {loading ? (
        <div style={{ padding: 48, textAlign: "center" }}>
          <Spin />
        </div>
      ) : loadFailed ? (
        <div className="jy-state jy-state--center" style={{ padding: 32 }}>
          <p className="jy-caption">{COPY.manage.loadFailed}</p>
          <div className="actions">
            <Button onClick={loadCandidates}>刷新</Button>
          </div>
        </div>
      ) : items.length === 0 ? (
        <div className="jy-state jy-state--center" style={{ padding: 32 }}>
          <p className="jy-caption">{COPY.manage.emptySite}</p>
        </div>
      ) : (
        <div className="jy-ch-manage-body">
          <div className="jy-ch-manage-tools">
            <Input
              size="small"
              allowClear
              prefix={<Icon name="search" />}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={COPY.manage.searchPlaceholder}
            />
            <Select
              size="small"
              value={upstreamFilter}
              options={upstreamOptions}
              onChange={(v) => setUpstreamFilter(v || "")}
              style={{ width: 160, flexShrink: 0 }}
            />
          </div>

          <div className="jy-ch-manage-bar">
            <div className="jy-ch-pills">
              {(
                [
                  ["all", COPY.manage.filterAll],
                  ["enabled", COPY.manage.filterEnabled],
                  ["selected", COPY.manage.filterSelected],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`jy-ch-pill${filterTab === k ? " is-active" : ""}`}
                  onClick={() => setFilterTab(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              <Button type="link" size="small" onClick={selectFiltered} disabled={filtered.length === 0}>
                {COPY.manage.selectFiltered}
              </Button>
              <Button type="link" size="small" onClick={clearFiltered} disabled={filtered.length === 0}>
                {COPY.manage.clearFiltered}
              </Button>
            </div>
          </div>

          {filtered.length === 0 ? (
            <div className="jy-state jy-state--center" style={{ padding: 32 }}>
              <p className="jy-caption">{COPY.manage.emptySearch}</p>
            </div>
          ) : (
            <div className="jy-ch-manage-list">
              {filtered.map((it) => {
                const checked = selectedIds.has(it.channelId);
                const statusMeta = routeStatusMeta(it.channelStatus);
                return (
                  <div key={it.channelId} className={`jy-ch-manage-item${checked ? " is-selected" : ""}`}>
                    <label style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0, cursor: "pointer" }}>
                      <Checkbox checked={checked} onChange={(e) => toggleOne(it.channelId, e.target.checked)} />
                      <div className="jy-ch-manage-info">
                        <div className="jy-ch-name">{it.name}</div>
                        <div className="jy-ch-sub">
                          {it.upstream?.name || COPY.unboundUpstream}
                          {it.customModelCount > 0 ? ` · ${COPY.manage.customModelsTag(it.customModelCount)}` : ""}
                        </div>
                      </div>
                    </label>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {!it.monitored && onOpenDetail && (
                        <Button
                          type="link"
                          size="small"
                          style={{ paddingInline: 4 }}
                          onClick={() => onOpenDetail(it.channelId)}
                        >
                          {COPY.manage.viewDetailBtn}
                        </Button>
                      )}
                      <StatusTag level={statusMeta.level}>{statusMeta.label}</StatusTag>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}
