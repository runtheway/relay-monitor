"use client";
// 自营业务 → 定价管理：桌面端整页锁死一屏（外层 0 滚动条），支持「按渠道分组」与「按客户」双视角搜索与批量改价。
import "../../styles/pages/pricing.css";
import { visibleInterval } from "../../../lib/visible-interval";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Alert, App, Button, Checkbox, Input, Popover, Select, Switch, Tooltip } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { EMPTY, formatZonedTime } from "../../../lib/format";
import { ErrorState, PanelSkeleton } from "../../components/data-state";
import { ErrorDetail } from "../../components/error-detail";
import { Icon } from "../../components/icons";
import { Panel } from "../../components/panel";
import { StatusSym, StatusText } from "../../components/status";
import { PricingApplyModal } from "./pricing-apply-modal";
import { PricingAssignUserModal } from "./pricing-assign-user-modal";
import { PricingChannelMetaModal, PricingCreateChannelGroupModal } from "./pricing-channel-modals";
import { PRICING_COPY as C } from "./pricing-copy";
import { PricingCreateGroupModal } from "./pricing-create-group-modal";
import { PricingCustomerPane } from "./pricing-customer-pane";
import {
  applyBatchDelta,
  applyFloorToDraft,
  targetPrice,
  applyPublicFollow,
  buildDraftPlan,
  buildUserGroupViews,
  formatInputNumber,
  formatPriceCny,
  formatRatioText,
  formatSignedPrice,
  initGroupDraft,
  initUserGroupDraft,
  parsePositiveNumber,
  pickInitialGroup,
  pickInitialUserGroup,
  ratioFromPriceCny,
  roundPrice,
} from "./pricing-format";
import type {
  ChannelGroupPricing,
  CustomerSearchHit,
  GroupDraft,
  GroupPricingData,
  GroupPricingRevision,
  UserAssignmentRecord,
  UserGroupDraft,
  UserGroupDraftPlan,
  UserGroupPricingView,
} from "./pricing-format";
import { PricingHistoryDrawer } from "./pricing-history-drawer";

type PricingView = "group" | "customer";
type GroupFilter = "all" | "overrides" | "belowCost";

const QUICK_STEPS = [-0.1, -0.05, 0.05, 0.1, 0.2] as const;

function formatStepLabel(step: number): string {
  return step > 0 ? `+${step}` : `${step}`;
}

export function PricingTab({
  initialView = "group",
  initialGroup,
  initialUserGroup,
  onUrlPatch,
  onOpenOwnSettings,
  onUnconfigured,
  onFreshness,
  registerRefresh,
}: {
  initialView?: PricingView;
  initialGroup?: string | null;
  initialUserGroup?: string | null;
  onUrlPatch?: (patch: Record<string, string | null | undefined>) => void;
  onOpenOwnSettings: (trigger?: HTMLElement | null) => void;
  onUnconfigured?: () => void;
  onFreshness?: (asOf: number | null, tz?: string) => void;
  registerRefresh?: (fn: (() => Promise<void>) | null) => void;
}) {
  const { message } = App.useApp();
  const [data, setData] = useState<GroupPricingData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<{ code?: string; error: Error } | null>(null);
  const [view, setView] = useState<PricingView>(initialView);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<GroupFilter>("all");
  const [selectedName, setSelectedName] = useState<string>(initialGroup || "");
  const [draft, setDraft] = useState<GroupDraft | null>(null);
  const [selectedUserGroupName, setSelectedUserGroupName] = useState<string>(initialUserGroup || "");
  const [userDraft, setUserDraft] = useState<UserGroupDraft | null>(null);
  const [marginText, setMarginText] = useState("20");
  const [floorPopoverOpen, setFloorPopoverOpen] = useState(false);
  const [batchPopoverOpen, setBatchPopoverOpen] = useState(false);
  const [batchDeltaText, setBatchDeltaText] = useState("");
  const [batchIncludePublic, setBatchIncludePublic] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);
  const [customerApplyState, setCustomerApplyState] = useState<{ view: UserGroupPricingView; plan: UserGroupDraftPlan } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [createChannelOpen, setCreateChannelOpen] = useState(false);
  const [channelMetaModal, setChannelMetaModal] = useState<{ groupName: string; initialDefaultUsable?: boolean | null } | null>(null);
  const [assignModal, setAssignModal] = useState<
    | { mode: "standalone"; initialUser?: CustomerSearchHit | null }
    | { mode: "revert"; record: UserAssignmentRecord }
    | null
  >(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const reqSeq = useRef(0);

  const syncSelections = useCallback(
    (res: GroupPricingData, preferredChannelGroup?: string) => {
      setSelectedName((prev) => {
        const picked = pickInitialGroup(res.channelGroups, preferredChannelGroup || prev || initialGroup);
        const found = res.channelGroups.find((g) => g.name === picked);
        setDraft(found ? initGroupDraft(found) : null);
        return picked;
      });
      const views = buildUserGroupViews(res);
      setSelectedUserGroupName((prev) => {
        const picked = pickInitialUserGroup(views, prev || initialUserGroup);
        const found = views.find((v) => v.name === picked);
        setUserDraft(found ? initUserGroupDraft(found) : null);
        return picked;
      });
    },
    [initialGroup, initialUserGroup],
  );

  const load = useCallback(async (force = false, rethrow = false, preferredChannelGroup?: string): Promise<GroupPricingData | null> => {
    const mine = ++reqSeq.current;
    setLoading(true);
    try {
      const res: GroupPricingData = await api(force ? "/api/group-pricing?refresh=1" : "/api/group-pricing");
      if (mine !== reqSeq.current) return null;
      setData(res);
      setLoadErr(null);
      onFreshness?.(res.asOf, res.tz);
      syncSelections(res, preferredChannelGroup);
      return res;
    } catch (err: any) {
      if (mine !== reqSeq.current) return null;
      const e = err as ApiError;
      if (e.code === "OWN_STATION_UNSET" || e.code === "OWN_STATION_ALREADY_EXISTS" || describeError(e).category === "unset") {
        onUnconfigured?.();
        return null;
      }
      setLoadErr({ code: e.code, error: e });
      if (rethrow) throw e;
      return null;
    } finally {
      if (mine === reqSeq.current) setLoading(false);
    }
  }, [onFreshness, onUnconfigured, syncSelections]);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!data?.baseHash) return;
    return visibleInterval(async () => {
      const updated: GroupPricingData | null = await api("/api/group-pricing?costs=1").catch(() => null);
      if (!updated) return;
      const byName = new Map(updated.channelGroups.map(group => [group.name, group]));
      setData(current => !current || current.baseHash !== updated.baseHash ? current : {
        ...current, summary: updated.summary, channelGroups: current.channelGroups.map(group => {
          const info = byName.get(group.name);
          if (!info) return group;
          const { cost, belowCostCount } = info;
          return { ...group, cost, belowCostCount, overrides: group.overrides.map(row => ({
            ...row, belowCost: cost.maxCny != null && row.priceCny + 1e-9 < cost.maxCny,
          })) };
        }),
      });
    }, 60000);
  }, [data?.baseHash]);

  useEffect(() => {
    if (!registerRefresh) return;
    registerRefresh(async () => { await load(true, true); });
    return () => registerRefresh(null);
  }, [registerRefresh, load]);

  const userGroupMap = useMemo(
    () => new Map((data?.userGroups || []).map((u) => [u.name, u])),
    [data?.userGroups],
  );

  const channelMap = useMemo(
    () => new Map((data?.channelGroups || []).map((g) => [g.name, g])),
    [data?.channelGroups],
  );

  const userGroupViews = useMemo(
    () => (data ? buildUserGroupViews(data) : []),
    [data],
  );

  const selectedGroup: ChannelGroupPricing | null = useMemo(
    () => data?.channelGroups.find((g) => g.name === selectedName) || null,
    [data, selectedName],
  );

  const switchView = (next: PricingView) => {
    setView(next);
    setFloorPopoverOpen(false);
    setBatchPopoverOpen(false);
    onUrlPatch?.({ view: next === "group" ? null : next });
  };

  const selectGroup = (group: ChannelGroupPricing) => {
    setSelectedName(group.name);
    setDraft(initGroupDraft(group));
    setBatchDeltaText("");
    setFloorPopoverOpen(false);
    setBatchPopoverOpen(false);
    onUrlPatch?.({ group: group.name });
  };

  const selectUserGroup = (ugView: UserGroupPricingView) => {
    setSelectedUserGroupName(ugView.name);
    setUserDraft(initUserGroupDraft(ugView));
    onUrlPatch?.({ view: "customer", userGroup: ugView.name });
  };

  const filteredGroups = useMemo(() => {
    const groups = data?.channelGroups || [];
    const q = search.trim().toLowerCase();
    return groups.filter((g) => {
      if (filter === "overrides" && g.overrideCount === 0) return false;
      if (filter === "belowCost" && g.belowCostCount === 0) return false;
      if (q) {
        const matchName = g.name.toLowerCase().includes(q);
        const matchDesc = (g.description || "").toLowerCase().includes(q);
        const matchCustomer = g.overrides.some(
          (o) => o.userGroup.toLowerCase().includes(q) || o.sampleUsers.some((u) => u.toLowerCase().includes(q)),
        );
        if (!matchName && !matchDesc && !matchCustomer) return false;
      }
      return true;
    });
  }, [data?.channelGroups, search, filter]);

  const sellRate = data?.own.sellRate || 1;

  const plan = useMemo(() => {
    if (!selectedGroup || !draft) {
      return {
        items: [],
        errors: [],
        belowCostCount: 0,
        flooredCount: 0,
        publicAfterPriceCny: null,
        publicChange: null,
        overrideChanges: [],
        floorCny: null,
      };
    }
    return buildDraftPlan(selectedGroup, draft, sellRate, userGroupMap);
  }, [selectedGroup, draft, sellRate, userGroupMap]);

  const overrideKeys = useMemo(() => {
    if (!selectedGroup || !draft) return [];
    return [...selectedGroup.overrides.map((o) => o.userGroup), ...draft.addedOrder];
  }, [selectedGroup, draft]);

  const selectedOverrideCount = useMemo(() => {
    if (!draft) return 0;
    return overrideKeys.filter((k) => draft.overrides[k]?.selected).length;
  }, [draft, overrideKeys]);

  const allExistingSelected = overrideKeys.length > 0 && selectedOverrideCount === overrideKeys.length;
  const someSelected = selectedOverrideCount > 0;

  const availableToAdd = useMemo(() => {
    if (!data || !draft) return [];
    return data.userGroups
      .filter((u) => !draft.overrides[u.name])
      .map((u) => ({
        value: u.name,
        label: u.totalUsers > 0 ? `${u.name}（${u.activeUsers} 人）` : u.name,
      }));
  }, [data, draft]);

  const applyNewSnapshot = (nextData: GroupPricingData, focusUserGroup?: string, focusChannelGroup?: string) => {
    setData(nextData);
    onFreshness?.(nextData.asOf, nextData.tz);
    const preferredCg = focusChannelGroup || selectedName;
    const refreshedGroup = nextData.channelGroups.find((g) => g.name === preferredCg) || nextData.channelGroups[0] || null;
    if (refreshedGroup) {
      setSelectedName(refreshedGroup.name);
      setDraft(initGroupDraft(refreshedGroup));
    }
    const nextViews = buildUserGroupViews(nextData);
    const preferredUg = focusUserGroup || selectedUserGroupName;
    const refreshedUg = nextViews.find((v) => v.name === preferredUg) || nextViews[0] || null;
    if (refreshedUg) {
      setSelectedUserGroupName(refreshedUg.name);
      setUserDraft(initUserGroupDraft(refreshedUg));
    }
  };

  const handleApplyDone = (nextData: GroupPricingData, _rev: GroupPricingRevision) => {
    setApplyOpen(false);
    setCustomerApplyState(null);
    applyNewSnapshot(nextData);
    setHistoryRefreshKey((k) => k + 1);
    message.success(C.modalSuccess);
  };

  const handleChannelGroupCreated = (nextData: GroupPricingData, _rev: GroupPricingRevision, channelGroup: string) => {
    setCreateChannelOpen(false);
    setView("group");
    applyNewSnapshot(nextData, undefined, channelGroup);
    onUrlPatch?.({ view: null, group: channelGroup });
    setHistoryRefreshKey((k) => k + 1);
    message.success(C.createChannelSuccess(channelGroup));
  };

  const handlePartialFixVisibility = async (channelGroup: string): Promise<boolean> => {
    const refreshed = await load(true, false, channelGroup);
    const found = refreshed?.channelGroups.find((g) => g.name === channelGroup);
    if (!found) return false;
    setCreateChannelOpen(false);
    setView("group");
    setSelectedName(found.name);
    setDraft(initGroupDraft(found));
    onUrlPatch?.({ view: null, group: found.name });
    setChannelMetaModal({ groupName: found.name, initialDefaultUsable: true });
    return true;
  };

  const handleChannelMetaSaved = (nextData: GroupPricingData, _rev: GroupPricingRevision | null, localOnly: boolean) => {
    setChannelMetaModal(null);
    applyNewSnapshot(nextData);
    if (!localOnly) setHistoryRefreshKey((k) => k + 1);
    message.success(localOnly ? C.editChannelMetaLocalSuccess : C.editChannelMetaSuccess);
  };

  const handleChannelGroupDeleted = (
    nextData: GroupPricingData,
    _rev: GroupPricingRevision | null,
    deletedName: string,
    localOnly: boolean,
  ) => {
    setChannelMetaModal(null);
    applyNewSnapshot(nextData);
    const nextPicked = nextData.channelGroups.find((g) => g.name === selectedName && g.name !== deletedName)?.name
      || nextData.channelGroups[0]?.name
      || null;
    if (selectedName === deletedName) onUrlPatch?.({ group: nextPicked });
    setHistoryRefreshKey((k) => k + 1);
    message.success(localOnly ? C.deleteChannelLocalSuccess(deletedName) : C.deleteChannelSuccess(deletedName));
  };

  const handleGroupCreated = (nextData: GroupPricingData, _rev: GroupPricingRevision, userGroup: string) => {
    setView("customer");
    applyNewSnapshot(nextData, userGroup);
    onUrlPatch?.({ view: "customer", userGroup });
    setHistoryRefreshKey((k) => k + 1);
  };

  const handleUserAssigned = (_assignment?: UserAssignmentRecord) => {
    setHistoryRefreshKey((k) => k + 1);
    void load(true);
  };

  const handleRolledBack = (
    nextData: GroupPricingData,
    _rev: GroupPricingRevision | null,
    retainedUserGroups?: string[],
    retainedChannelGroups?: string[],
  ) => {
    applyNewSnapshot(nextData);
    setHistoryRefreshKey((k) => k + 1);
    const retained = [...(retainedUserGroups || []), ...(retainedChannelGroups || [])];
    if (retained.length > 0) {
      message.success(`${C.rollbackSuccess}（已保留组名键：${retained.join("、")}）`);
    } else {
      message.success(C.rollbackSuccess);
    }
  };

  const nudgePublic = (step: number) => {
    if (!selectedGroup || !draft) return;
    const base = parsePositiveNumber(draft.publicPriceText) ?? selectedGroup.publicPriceCny;
    if (base == null) return;
    const next = roundPrice(base + step);
    if (next <= 0) {
      message.warning("公开价必须大于 0");
      return;
    }
    setDraft(applyPublicFollow(draft, selectedGroup, formatInputNumber(next), sellRate));
  };

  const applyFloor = (floor: number) => {
    if (!draft) return;
    if (!Number.isFinite(floor) || floor <= 0) {
      message.warning("请先填写大于 0 的保底价");
      return;
    }
    const { draft: next, lifted } = applyFloorToDraft(draft, floor, sellRate);
    setDraft(next);
    setFloorPopoverOpen(false);
    if (lifted === 0) message.info(C.liftFloorNone);
    else message.success(C.liftFloorDone(lifted));
  };

  const applyBatchStep = (delta: number) => {
    if (!draft) return;
    if (!Number.isFinite(delta) || Math.abs(delta) < 1e-9) {
      message.warning("请输入非零的加减金额，例如 +0.2 或 -0.1");
      return;
    }
    setDraft(applyBatchDelta(draft, delta, batchIncludePublic, sellRate));
    setBatchDeltaText("");
    setBatchPopoverOpen(false);
  };

  const onApplyBatchDelta = () => {
    const raw = batchDeltaText.trim();
    const delta = Number(raw);
    if (!raw || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) {
      message.warning("请输入非零的加减金额，例如 +0.2 或 -0.1");
      return;
    }
    applyBatchStep(delta);
  };

  const onQuickAddOverride = (userGroup: string | null) => {
    if (!userGroup || !draft || !selectedGroup || draft.overrides[userGroup]) return;
    const defaultPrice = draft.publicPriceText || formatInputNumber(selectedGroup.publicPriceCny) || "1";
    setDraft({
      ...draft,
      overrides: {
        ...draft.overrides,
        [userGroup]: {
          userGroup,
          selected: true,
          action: "set",
          priceText: defaultPrice,
          isNew: true,
          floored: false,
        },
      },
      addedOrder: [...draft.addedOrder, userGroup],
    });
  };

  if (loading && !data) {
    return (
      <div className="jy-gp-loading" aria-busy="true">
        <PanelSkeleton title={C.tabLabel} lines={2} />
        <PanelSkeleton title={C.tableTitle} height={320} />
      </div>
    );
  }

  if (loadErr && !data) {
    if (loadErr.code === "OWN_OPTION_READ_DENIED") {
      return (
        <Panel title={C.readDeniedTitle}>
          <div className="jy-gp-guard-box">
            <p>{C.readDeniedDesc}</p>
            <ErrorDetail raw={loadErr.error.message} />
            <div className="jy-gp-guard-actions">
              <Button type="primary" onClick={(e) => onOpenOwnSettings(e.currentTarget)}>{C.ownSettingsBtn}</Button>
              <Button onClick={() => void load(true)}>{C.retryBtn}</Button>
            </div>
          </div>
        </Panel>
      );
    }
    if (loadErr.code === "GROUP_RATIO_MALFORMED") {
      return (
        <Panel title={C.malformedTitle}>
          <div className="jy-gp-guard-box">
            <p>{C.malformedDesc}</p>
            <ErrorDetail raw={loadErr.error.message} />
            <div className="jy-gp-guard-actions">
              <Button onClick={() => void load(true)}>{C.retryBtn}</Button>
            </div>
          </div>
        </Panel>
      );
    }
    const errCat = describeError(loadErr.error).category;
    const isAuthErr = errCat === "auth" || errCat === "permission" || ["ACCESS_TOKEN_SCOPE_DENIED", "ACCESS_TOKEN_LEGACY_RETIRED"].includes(String(loadErr.code || ""));
    return (
      <Panel label={C.tabLabel}>
        <ErrorState
          center
          what={C.loadFailed}
          error={loadErr.error}
          onRetry={() => void load(true)}
          extra={isAuthErr ? <Button onClick={(e) => onOpenOwnSettings(e.currentTarget)}>{C.ownSettingsBtn}</Button> : undefined}
        />
      </Panel>
    );
  }

  if (!data) return null;

  const hasEnabledChannelGroup = data.channelGroups.some((g) => g.channelCount > 0);
  const assignableTargets = Array.isArray(data.assignableUserGroups)
    ? data.assignableUserGroups
    : [
      ...new Set([
        ...data.userGroups.map((u) => u.name),
        ...(data.channelGroups.some((g) => g.name === "default" && g.inGroupRatio) ? ["default"] : []),
      ]),
    ].filter((name) => name !== "auto");

  const filterCounts = {
    all: data.channelGroups.length,
    overrides: data.channelGroups.filter((g) => g.overrideCount > 0).length,
    belowCost: data.channelGroups.filter((g) => g.belowCostCount > 0).length,
  };

  const draftDirty =
    selectedGroup && draft
      ? plan.items.length > 0 || plan.errors.length > 0 || draft.addedOrder.length > 0
      : false;
  const pubChangeCount = plan.publicChange ? 1 : 0;
  const ovChangeCount = plan.overrideChanges.length;

  const referenceCost = selectedGroup?.cost.maxCny;
  const target = referenceCost != null && marginText.trim() ? targetPrice(referenceCost, Number(marginText), sellRate) : null;
  const costPopoverContent = selectedGroup && selectedGroup.cost.sources.length > 0 ? (
    <div className="jy-gp-popover-cost">
      <table className="jy-gp-preview-table jy-gp-preview-table--compact jy-num">
        <thead>
          <tr>
            <th>渠道</th>
            <th>上游</th>
            <th className="r">参考成本</th>
            <th className="r">说明</th>
          </tr>
        </thead>
        <tbody>
          {selectedGroup.cost.sources.map((src) => (
            <tr key={src.channelId}>
              <td>{src.channelName}</td>
              <td>{src.upstreamName || EMPTY}</td>
              <td className="r">
                {src.kind === "usage" ? formatPriceCny(src.costCny) : src.kind === "fixed" ? "固定采购" : EMPTY}
              </td>
              <td className="r jy-caption">
                {src.kind === "usage"
                  ? `${formatRatioText(src.upstreamRatio)} × ${formatPriceCny(src.buyRate)}${src.observedAtMs ? ` · ${formatZonedTime(src.observedAtMs, data.tz)}` : ""}`
                  : src.reason || (src.kind === "fixed" ? "按固定成本分摊" : EMPTY)}
                {src.quote && <div>{src.quote.currency === "USD" ? "美元" : "人民币"}结算 · {src.quote.mode === "weighted" ? "充值均价" :
                  `充值比例 ${src.quote.ratio} · 汇率 ${src.quote.rate ?? "待更新"}${src.quote.rateDay ? " · " + src.quote.rateDay : ""}`}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="jy-caption jy-gp-cost-caveat">{C.costCaveat}</p>
    </div>
  ) : null;

  const floorPopoverContent = selectedGroup && draft ? (
    <div className="jy-gp-popover-form">
      <label className="jy-caption" htmlFor="jy-gp-floor-price">{C.floorPriceLabel}</label>
      <div className="jy-gp-popover-row">
        <Input
          id="jy-gp-floor-price"
          size="small"
          className="jy-gp-pop-input jy-num"
          inputMode="decimal"
          prefix="¥"
          placeholder={C.floorPlaceholder(selectedGroup.cost.maxCny != null ? formatInputNumber(selectedGroup.cost.maxCny) : null)}
          value={draft.floorPriceText}
          onChange={(e) => setDraft({ ...draft, floorPriceText: e.target.value })}
          onPressEnter={() => {
            const val = parsePositiveNumber(draft.floorPriceText);
            if (val != null) applyFloor(val);
          }}
        />
        <Button
          size="small"
          type="primary"
          onClick={() => {
            const val = parsePositiveNumber(draft.floorPriceText);
            if (val == null) message.warning("请先填写大于 0 的保底价");
            else applyFloor(val);
          }}
        >
          {C.liftFloorBtn}
        </Button>
      </div>
      {selectedGroup.cost.maxCny != null && (
        <div className="jy-gp-popover-chips">
          {[0, 0.05, 0.1].map((extra) => {
            const target = roundPrice(selectedGroup.cost.maxCny! + extra);
            return (
              <button
                key={extra}
                type="button"
                className="jy-gp-step-btn jy-num"
                onClick={() => applyFloor(target)}
              >
                {extra === 0 ? `平本 ${formatPriceCny(target)}` : `成本+${extra} (${formatPriceCny(target)})`}
              </button>
            );
          })}
        </div>
      )}
    </div>
  ) : null;

  const batchPopoverContent = draft ? (
    <div className="jy-gp-popover-form">
      <div className="jy-gp-popover-chips">
        {QUICK_STEPS.map((step) => (
          <button
            key={step}
            type="button"
            className="jy-gp-step-btn jy-num"
            onClick={() => applyBatchStep(step)}
          >
            {formatStepLabel(step)}
          </button>
        ))}
      </div>
      <div className="jy-gp-popover-row">
        <Input
          id="jy-gp-batch-delta"
          size="small"
          className="jy-gp-pop-input jy-num"
          inputMode="decimal"
          placeholder={C.batchDeltaPlaceholder}
          value={batchDeltaText}
          onChange={(e) => setBatchDeltaText(e.target.value)}
          onPressEnter={onApplyBatchDelta}
        />
        <Button size="small" type="primary" onClick={onApplyBatchDelta}>应用</Button>
      </div>
      <Checkbox
        checked={batchIncludePublic}
        onChange={(e) => setBatchIncludePublic(e.target.checked)}
      >
        <span className="jy-caption">{C.batchDeltaIncludePublic}</span>
      </Checkbox>
    </div>
  ) : null;

  return (
    <div className="jy-gp">
      {/* 顶栏双视角切换 + 改价记录与自营站点设置 */}
      <div className="jy-gp-topbar">
        <div className="jy-seg jy-gp-view-seg" role="tablist" aria-label="定价视角">
          <button
            type="button"
            role="tab"
            aria-selected={view === "group"}
            aria-pressed={view === "group"}
            onClick={() => switchView("group")}
          >
            {C.viewGroup}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "customer"}
            aria-pressed={view === "customer"}
            onClick={() => switchView("customer")}
          >
            {C.viewCustomer}
          </button>
        </div>
        <div className="jy-gp-tabs-extra">
          {view === "group" && (
            <Button
              size="small"
              type="primary"
              onClick={() => setCreateChannelOpen(true)}
            >
              + {C.createChannelGroupBtn}
            </Button>
          )}
          {view === "customer" && (
            <>
              <Button
                size="small"
                type="primary"
                disabled={!hasEnabledChannelGroup}
                onClick={() => setCreateGroupOpen(true)}
              >
                + {C.createGroupBtn}
              </Button>
              <Button
                size="small"
                onClick={() => setAssignModal({ mode: "standalone", initialUser: null })}
              >
                {C.assignUserBtn}
              </Button>
            </>
          )}
          <Button size="small" onClick={() => setHistoryOpen(true)}>{C.historyTitle}</Button>
          <Button size="small" icon={<Icon name="gear" />} onClick={(e) => onOpenOwnSettings(e.currentTarget)}>
            {C.ownSettingsBtn}
          </Button>
        </div>
      </div>

      {data.pendingRevision && (
        <Alert
          type="warning"
          showIcon
          title={C.pendingNoticeTitle}
          description={`${data.pendingRevision.summary}（${C.statusLabel[data.pendingRevision.status] || data.pendingRevision.status}）。${C.pendingNoticeDesc}`}
          action={<Button size="small" onClick={() => setHistoryOpen(true)}>{C.historyBtn}</Button>}
        />
      )}

      {view === "customer" ? (
        userGroupViews.length === 0 ? (
          <Panel label={C.tabLabel}>
            <div className="jy-gp-empty-block">
              <p className="jy-gp-empty">{C.noUserGroupsOnSite}</p>
              {hasEnabledChannelGroup && (
                <Button type="primary" size="small" onClick={() => setCreateGroupOpen(true)}>
                  + {C.createGroupBtn}
                </Button>
              )}
            </div>
          </Panel>
        ) : (
          <PricingCustomerPane
            data={data}
            views={userGroupViews}
            channelMap={channelMap}
            selectedName={selectedUserGroupName}
            draft={userDraft}
            onSelectUserGroup={selectUserGroup}
            onDraftChange={setUserDraft}
            onOpenApply={(ugView, ugPlan) => setCustomerApplyState({ view: ugView, plan: ugPlan })}
            onAssignCustomer={(customer) => setAssignModal({ mode: "standalone", initialUser: customer })}
          />
        )
      ) : data.channelGroups.length === 0 ? (
        <Panel label={C.tabLabel}>
          <div className="jy-gp-empty-block">
            <p className="jy-gp-empty">{C.noGroupsOnSite}</p>
            <Button type="primary" size="small" onClick={() => setCreateChannelOpen(true)}>
              + {C.createChannelGroupBtn}
            </Button>
          </div>
        </Panel>
      ) : (
        <div className="jy-gp-workspace">
          {/* 左栏：渠道分组快速筛选，独立内部滚动 */}
          <aside className="jy-gp-rail" aria-label="渠道分组列表">
            <div className="jy-gp-rail-head">
              <Input
                size="small"
                prefix={<Icon name="search" />}
                type="search"
                allowClear
                placeholder={C.searchPlaceholder}
                aria-label={C.searchPlaceholder}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="jy-seg jy-gp-rail-seg" role="tablist" aria-label="渠道分组筛选">
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === "all"}
                  className={filter === "all" ? "is-active" : undefined}
                  onClick={() => setFilter("all")}
                >
                  {C.filterAll}
                  <span className="jy-gp-seg-count jy-num">{filterCounts.all}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === "overrides"}
                  className={filter === "overrides" ? "is-active" : undefined}
                  onClick={() => setFilter("overrides")}
                >
                  {C.filterOverrides}
                  <span className="jy-gp-seg-count jy-num">{filterCounts.overrides}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === "belowCost"}
                  className={filter === "belowCost" ? "is-active" : undefined}
                  onClick={() => setFilter("belowCost")}
                >
                  {C.filterBelowCost}
                  {filterCounts.belowCost > 0 && (
                    <span className="jy-gp-seg-count is-crit jy-num">{filterCounts.belowCost}</span>
                  )}
                </button>
              </div>
            </div>

            <div className="jy-gp-rail-list" role="listbox" aria-label="选择渠道分组">
              {filteredGroups.length === 0 ? (
                <p className="jy-gp-empty">{C.emptyGroups}</p>
              ) : (
                filteredGroups.map((g) => {
                  const active = g.name === selectedName;
                  return (
                    <button
                      key={g.name}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`jy-gp-group-btn${active ? " is-active" : ""}`}
                      onClick={() => selectGroup(g)}
                    >
                      <div className="jy-gp-group-row1">
                        <span className="jy-gp-group-name" title={g.description ? `${g.name} — ${g.description}` : g.name}>{g.name}</span>
                        <span className="jy-gp-group-price jy-num">{formatPriceCny(g.publicPriceCny)}</span>
                      </div>
                      {g.description && (
                        <div className="jy-gp-group-desc" title={g.description}>{g.description}</div>
                      )}
                      <div className="jy-gp-group-row2">
                        <span className="jy-caption jy-num">
                          {g.cost.maxCny != null
                            ? `参考 ${formatPriceCny(g.cost.maxCny)}`
                            : g.cost.fixedChannels > 0
                              ? "固定采购"
                              : g.channelCount === 0
                                ? ((g.disabledChannelCount ?? 0) > 0 ? C.channelDisabledOnlyTag : C.channelEmptyTag)
                                : "暂无参考"}
                        </span>
                        <span className="jy-gp-group-meta">
                          {g.belowCostCount > 0 && <StatusSym level="crit" />}
                          {g.defaultUsable === false && (
                            <span className="jy-gp-rail-pill">{C.channelHiddenTag}</span>
                          )}
                          <span className="jy-caption">{C.overrideCountText(g.overrideCount)}</span>
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* 右栏：固定顶栏 + 固定快捷调价条 + 仅中间客户表内部滚动 + 固定底部提交条 */}
          {selectedGroup && draft && (
            <section className="jy-gp-editor" aria-label={`${selectedGroup.name} 渠道分组调价`}>
              <header className="jy-gp-editor-head">
                <div className="jy-gp-head-stack">
                  <div className="jy-gp-head-main">
                    <div className="jy-gp-head-title-row">
                      <h2>{selectedGroup.name}</h2>
                      {selectedGroup.defaultUsable != null && (
                        <span className={`jy-gp-pill ${selectedGroup.defaultUsable ? "jy-gp-pill--good" : "jy-gp-pill--muted"}`}>
                          {selectedGroup.defaultUsable ? C.channelUsableTag : C.channelHiddenTag}
                        </span>
                      )}
                    </div>
                    <span className="jy-gp-head-meta jy-num">
                      <span>
                        {selectedGroup.channelCount} 条启用渠道
                        {(selectedGroup.disabledChannelCount ?? 0) > 0 && `（${C.channelDisabledCountText(selectedGroup.disabledChannelCount!)}）`}
                      </span>
                      <span className="jy-gp-dot">·</span>
                      <span>
                        {C.costTitle}{" "}
                        <strong>
                          {selectedGroup.cost.minCny != null && selectedGroup.cost.maxCny != null
                            ? C.costRange(formatPriceCny(selectedGroup.cost.minCny), formatPriceCny(selectedGroup.cost.maxCny))
                            : selectedGroup.cost.fixedChannels > 0
                              ? C.costFixedOnly(selectedGroup.cost.fixedChannels)
                              : C.costEmpty}
                        </strong>
                      </span>
                      {costPopoverContent && (
                        <Popover
                          content={costPopoverContent}
                          title={`${selectedGroup.name} · ${C.costCoverage(selectedGroup.cost.knownChannels, selectedGroup.cost.totalChannels)}`}
                          trigger="click"
                          placement="bottomLeft"
                        >
                          <button type="button" className="jy-my-linkbtn jy-link jy-gp-inline-link">
                            {C.costSourcesToggle}
                          </button>
                        </Popover>
                      )}
                      {referenceCost != null && referenceCost > 0 && <Popover trigger="click" placement="bottomLeft" title="目标毛利率" content={<div className="jy-gp-popover-form">
                        <p className="jy-caption">按已知最高参考成本 {formatPriceCny(referenceCost)} 计算</p>
                        <Input aria-label="目标毛利率" inputMode="decimal" value={marginText} suffix="%" onChange={(e) => setMarginText(e.target.value)} />
                        {target ? <p className="jy-num" role="status">最低售价 {formatPriceCny(target.price)} · {data.own.sellRateConfigured ? `建议倍率 ${formatRatioText(target.ratio)}` : "设置自营售价后显示建议倍率"}</p> : <p>请输入 0 到 100 之间的毛利率，低于 100%。</p>}
                        <p className="jy-caption">只计算建议值，客户价格保持不变。</p>
                      </div>}><button type="button" className="jy-my-linkbtn jy-link jy-gp-inline-link">目标毛利率</button></Popover>}
                      {data.own.sellRateConfigured && (
                        <>
                          <span className="jy-gp-dot">·</span>
                          <span>{C.sellRateConfigured(formatPriceCny(data.own.sellRate))}</span>
                        </>
                      )}
                    </span>
                  </div>
                  {selectedGroup.description && (
                    <p className="jy-gp-head-desc">{selectedGroup.description}</p>
                  )}
                </div>
                <div className="jy-gp-head-actions">
                  <Button size="small" onClick={() => setChannelMetaModal({ groupName: selectedGroup.name })}>
                    {C.editChannelMetaBtn}
                  </Button>
                  <Link
                    className="jy-link jy-gp-usage-link"
                    href={`/users?tab=groups&channelGroup=${encodeURIComponent(selectedGroup.name)}`}
                  >
                    {C.viewUsageLink} →
                  </Link>
                </div>
              </header>

              {/* 紧凑两行快捷操作区：1 次点击完成涨价跟调或按成本拉齐 */}
              <div className="jy-gp-ribbon">
                <div className="jy-gp-ribbon-row">
                  <label className="jy-gp-ribbon-label" htmlFor="jy-gp-public-price">{C.publicPriceLabel}</label>
                  <Input
                    id="jy-gp-public-price"
                    size="small"
                    className="jy-gp-pub-input jy-num"
                    inputMode="decimal"
                    prefix="¥"
                    value={draft.publicPriceText}
                    onChange={(e) => setDraft(applyPublicFollow(draft, selectedGroup, e.target.value, sellRate))}
                  />
                  <div className="jy-gp-step-group" role="group" aria-label="公开价快捷加减">
                    {QUICK_STEPS.map((step) => (
                      <button
                        key={step}
                        type="button"
                        className="jy-gp-step-btn jy-num"
                        onClick={() => nudgePublic(step)}
                      >
                        {formatStepLabel(step)}
                      </button>
                    ))}
                  </div>
                  <span className="jy-caption jy-num jy-gp-pub-ratio">
                    {(() => {
                      const p = parsePositiveNumber(draft.publicPriceText);
                      const r = p != null ? ratioFromPriceCny(p, sellRate) : null;
                      return r != null ? C.publicRatioHint(formatRatioText(r)) : "请输入正数";
                    })()}
                  </span>
                  {plan.publicChange && selectedGroup.publicPriceCny != null && plan.publicAfterPriceCny != null && (
                    <span className="jy-gp-delta-pill jy-num">
                      {!selectedGroup.inGroupRatio
                        ? C.initialPublicPill
                        : formatSignedPrice(plan.publicAfterPriceCny - selectedGroup.publicPriceCny)}
                    </span>
                  )}
                  {!selectedGroup.inGroupRatio && !plan.publicChange && (
                    <Button
                      size="small"
                      onClick={() => setDraft({ ...draft, commitInitialPublic: true })}
                    >
                      {C.saveInitialPublicBtn}
                    </Button>
                  )}
                  {selectedGroup.overrides.length > 0 && (
                    <Tooltip title={C.followPublicTip}>
                      <label className="jy-gp-switch-row jy-gp-follow-toggle">
                        <Switch
                          size="small"
                          checked={draft.followPublic}
                          onChange={(checked) => setDraft({ ...draft, followPublic: checked })}
                        />
                        <span>{C.followPublicLabel}</span>
                      </label>
                    </Tooltip>
                  )}
                </div>

                <div className="jy-gp-ribbon-row jy-gp-ribbon-row--tools">
                  {selectedGroup.cost.maxCny != null && (
                    <Button
                      size="small"
                      onClick={() => applyFloor(selectedGroup.cost.maxCny!)}
                    >
                      {C.liftCostBtn(formatPriceCny(selectedGroup.cost.maxCny))}
                    </Button>
                  )}
                  <Popover
                    open={floorPopoverOpen}
                    onOpenChange={setFloorPopoverOpen}
                    content={floorPopoverContent}
                    trigger="click"
                    placement="bottomLeft"
                  >
                    <Button size="small">
                      {draft.floorPriceText ? `保底 ¥${draft.floorPriceText}` : C.customFloorBtn}
                    </Button>
                  </Popover>
                  <Popover
                    open={batchPopoverOpen}
                    onOpenChange={setBatchPopoverOpen}
                    content={batchPopoverContent}
                    trigger="click"
                    placement="bottomLeft"
                  >
                    <Button size="small">{C.batchDeltaApply}</Button>
                  </Popover>
                  <div className="jy-gp-ribbon-spacer" />
                  <Select
                    size="small"
                    showSearch
                    allowClear
                    placeholder={C.addOverridePlaceholder}
                    value={null}
                    onChange={(val) => onQuickAddOverride(val ?? null)}
                    options={availableToAdd}
                    className="jy-gp-add-select"
                    disabled={availableToAdd.length === 0}
                  />
                </div>
              </div>

              {/* 客户专属价明细表：桌面端唯一内部滚动区域，表头吸顶 */}
              <div className="jy-gp-table-section">
                {selectedGroup.overrides.length === 0 && draft.addedOrder.length === 0 ? (
                  <p className="jy-gp-empty">{C.tableEmpty}</p>
                ) : (
                  <div className="jy-gp-table-wrap">
                    <table className="jy-gp-table jy-num">
                      <thead>
                        <tr>
                          <th className="jy-gp-col-check">
                            <Checkbox
                              aria-label="全选客户专属价"
                              checked={allExistingSelected}
                              indeterminate={!allExistingSelected && someSelected}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                const next = { ...draft.overrides };
                                for (const k of Object.keys(next)) next[k] = { ...next[k], selected: checked };
                                setDraft({ ...draft, overrides: next });
                              }}
                            />
                          </th>
                          <th>{C.colUserGroup}</th>
                          <th className="r">{C.colBefore}</th>
                          <th className="r">{C.colAfter}</th>
                          <th className="r">{C.colMargin}</th>
                          <th className="r">{C.colAction}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...selectedGroup.overrides.map((o) => ({ existing: o, name: o.userGroup })), ...draft.addedOrder.map((name) => ({ existing: null, name }))].map(({ existing, name }) => {
                          const row = draft.overrides[name];
                          if (!row) return null;
                          const meta = userGroupMap.get(name);
                          const activeUsers = existing?.activeUsers ?? meta?.activeUsers ?? 0;
                          const totalUsers = existing?.totalUsers ?? meta?.totalUsers ?? 0;
                          const sampleUsers = existing?.sampleUsers ?? meta?.sampleUsers ?? [];
                          const parsedPrice = row.action === "remove" ? plan.publicAfterPriceCny : parsePositiveNumber(row.priceText);
                          const computedRatio = row.action === "remove" ? null : (parsedPrice != null ? ratioFromPriceCny(parsedPrice, sellRate) : null);
                          const delta = existing && parsedPrice != null ? parsedPrice - existing.priceCny : null;
                          const changed = row.selected && (
                            row.action === "remove"
                            || !existing
                            || (computedRatio != null && Math.abs(computedRatio - existing.ratio) > 1e-9)
                          );
                          const margin = selectedGroup.cost.maxCny != null && parsedPrice != null
                            ? roundPrice(parsedPrice - selectedGroup.cost.maxCny)
                            : null;
                          const belowCost = margin != null && margin < -1e-6;

                          return (
                            <tr key={name} className={changed ? "is-edited" : !row.selected ? "is-skipped" : undefined}>
                              <td className="jy-gp-col-check">
                                <Checkbox
                                  aria-label={`勾选 ${name}`}
                                  checked={row.selected}
                                  onChange={(e) =>
                                    setDraft({
                                      ...draft,
                                      overrides: { ...draft.overrides, [name]: { ...row, selected: e.target.checked } },
                                    })
                                  }
                                />
                              </td>
                              <td>
                                <Tooltip title={`${C.activeUsersText(activeUsers, totalUsers)}${sampleUsers.length ? ` · 示例：${sampleUsers.join("、")}` : ""}`}>
                                  <div className="jy-gp-ug-cell">
                                    <button
                                      type="button"
                                      className="jy-my-linkbtn jy-gp-ug-link"
                                      onClick={() => {
                                        const target = userGroupViews.find((v) => v.name === name);
                                        if (target) {
                                          setView("customer");
                                          selectUserGroup(target);
                                        }
                                      }}
                                    >
                                      {name}
                                    </button>
                                    {totalUsers > 0 && <span className="jy-gp-ug-count">{activeUsers} 人</span>}
                                  </div>
                                </Tooltip>
                              </td>
                              <td className="r">
                                {existing ? (
                                  <Tooltip title={`主站倍率 ${formatRatioText(existing.ratio)}`}>
                                    <span className="jy-gp-before-inline">
                                      <span>{formatPriceCny(existing.priceCny)}</span>
                                      {existing.diffFromPublicCny != null && (
                                        <span className="jy-gp-before-diff">
                                          {Math.abs(existing.diffFromPublicCny) < 1e-6
                                            ? C.diffPublicSame
                                            : existing.diffFromPublicCny < 0
                                              ? C.diffPublicBelow(formatPriceCny(Math.abs(existing.diffFromPublicCny)))
                                              : C.diffPublicAbove(formatPriceCny(existing.diffFromPublicCny))}
                                        </span>
                                      )}
                                    </span>
                                  </Tooltip>
                                ) : (
                                  <span className="jy-caption">原走公开价</span>
                                )}
                              </td>
                              <td className="r">
                                {row.action === "remove" ? (
                                  <span className="jy-gp-after-inline">
                                    <span>{formatPriceCny(plan.publicAfterPriceCny)}</span>
                                    <StatusText level="info">{C.willRemoveTag}</StatusText>
                                  </span>
                                ) : (
                                  <div className="jy-gp-after-inline">
                                    <Input
                                      size="small"
                                      prefix="¥"
                                      inputMode="decimal"
                                      className="jy-gp-cell-input jy-num"
                                      aria-label={`${name} 改价后价格`}
                                      disabled={!row.selected}
                                      value={row.priceText}
                                      onChange={(e) =>
                                        setDraft({
                                          ...draft,
                                          overrides: {
                                            ...draft.overrides,
                                            [name]: { ...row, priceText: e.target.value, floored: false },
                                          },
                                        })
                                      }
                                    />
                                    <span className="jy-gp-inline-delta">
                                      {row.isNew ? (
                                        <StatusText level="info">{C.newOverrideTag}</StatusText>
                                      ) : row.floored ? (
                                        <StatusText level="warn">{C.flooredTag}</StatusText>
                                      ) : computedRatio == null ? (
                                        <StatusText level="crit">无效</StatusText>
                                      ) : delta != null && Math.abs(delta) > 1e-6 ? (
                                        <span className={delta > 0 ? "jy-gp-up" : "jy-gp-down"}>
                                          {formatSignedPrice(delta)}
                                        </span>
                                      ) : (
                                        <span className="jy-muted">{formatRatioText(computedRatio)}</span>
                                      )}
                                    </span>
                                  </div>
                                )}
                              </td>
                              <td className="r">
                                {margin == null ? (
                                  <span className="jy-muted">{EMPTY}</span>
                                ) : belowCost ? (
                                  <span className="jy-gp-margin jy-gp-margin--crit">
                                    <StatusSym level="crit" />
                                    {formatSignedPrice(margin)}
                                  </span>
                                ) : Math.abs(margin) <= 1e-6 ? (
                                  <span className="jy-gp-margin jy-gp-margin--flat">平本</span>
                                ) : (
                                  <span className="jy-gp-margin jy-gp-margin--good">
                                    {formatSignedPrice(margin)}
                                  </span>
                                )}
                              </td>
                              <td className="r">
                                {existing ? (
                                  <button
                                    type="button"
                                    className="jy-my-linkbtn jy-link"
                                    onClick={() =>
                                      setDraft({
                                        ...draft,
                                        overrides: {
                                          ...draft.overrides,
                                          [name]: {
                                            ...row,
                                            selected: true,
                                            action: row.action === "remove" ? "set" : "remove",
                                            floored: false,
                                          },
                                        },
                                      })
                                    }
                                  >
                                    {row.action === "remove" ? C.cancelRestoreBtn : C.restorePublicBtn}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="jy-my-linkbtn jy-link"
                                    onClick={() => {
                                      const nextOv = { ...draft.overrides };
                                      delete nextOv[name];
                                      setDraft({
                                        ...draft,
                                        overrides: nextOv,
                                        addedOrder: draft.addedOrder.filter((n) => n !== name),
                                      });
                                    }}
                                  >
                                    {C.removeNewBtn}
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* 底部固定操作栏：始终锚定在右栏底端，不跳动不滚走 */}
              <div className={`jy-gp-action-bar${draftDirty ? " is-dirty" : ""}`} role="region" aria-label="待提交调价汇总">
                <div className="jy-gp-action-info">
                  {plan.errors.length > 0 ? (
                    <StatusText level="crit">{plan.errors[0]}</StatusText>
                  ) : draftDirty ? (
                    <>
                      <strong>{C.pendingBarSummary(pubChangeCount, ovChangeCount)}</strong>
                      {plan.flooredCount > 0 && <span className="jy-caption">{C.pendingBarFloored(plan.flooredCount)}</span>}
                      {plan.belowCostCount > 0 && <StatusText level="crit">{C.pendingBarBelowCost(plan.belowCostCount)}</StatusText>}
                    </>
                  ) : (
                    <span className="jy-caption">{C.idleBarHint(selectedOverrideCount, overrideKeys.length)}</span>
                  )}
                </div>
                <div className="jy-gp-action-btns">
                  {draftDirty && (
                    <Button size="small" onClick={() => setDraft(initGroupDraft(selectedGroup))}>{C.resetDraftBtn}</Button>
                  )}
                  <Button
                    type="primary"
                    size="small"
                    disabled={!draftDirty || plan.items.length === 0 || plan.errors.length > 0}
                    onClick={() => setApplyOpen(true)}
                  >
                    {C.reviewAndApplyBtn}
                  </Button>
                </div>
              </div>
            </section>
          )}
        </div>
      )}

      <PricingApplyModal
        open={applyOpen || customerApplyState != null}
        mode={customerApplyState ? "customer" : "group"}
        group={selectedGroup}
        plan={plan}
        userGroupView={customerApplyState?.view ?? null}
        userPlan={customerApplyState?.plan ?? null}
        baseHash={data.baseHash}
        onClose={() => {
          setApplyOpen(false);
          setCustomerApplyState(null);
        }}
        onApplied={handleApplyDone}
        onStaleRefresh={() => void load(true)}
      />

      <PricingCreateChannelGroupModal
        open={createChannelOpen}
        data={data}
        onClose={() => setCreateChannelOpen(false)}
        onCreated={handleChannelGroupCreated}
        onPartialFixVisibility={handlePartialFixVisibility}
        onStaleRefresh={() => void load(true)}
      />

      <PricingChannelMetaModal
        open={channelMetaModal != null && data.channelGroups.some((g) => g.name === channelMetaModal.groupName)}
        group={channelMetaModal ? data.channelGroups.find((g) => g.name === channelMetaModal.groupName) || null : null}
        baseHash={data.baseHash}
        initialDefaultUsable={channelMetaModal?.initialDefaultUsable}
        onClose={() => setChannelMetaModal(null)}
        onSaved={handleChannelMetaSaved}
        onDeleted={handleChannelGroupDeleted}
        onStaleRefresh={() => void load(true)}
      />

      <PricingCreateGroupModal
        open={createGroupOpen}
        data={data}
        channelMap={channelMap}
        onClose={() => setCreateGroupOpen(false)}
        onCreated={handleGroupCreated}
        onAssigned={handleUserAssigned}
        onStaleRefresh={() => void load(true)}
      />

      <PricingAssignUserModal
        open={assignModal != null}
        mode={assignModal?.mode ?? "standalone"}
        sellRate={sellRate}
        availableTargetGroups={assignableTargets}
        initialUser={assignModal?.mode === "standalone" ? (assignModal.initialUser ?? null) : null}
        lockedUserId={assignModal?.mode === "revert" ? assignModal.record.userId : null}
        lockedUsername={assignModal?.mode === "revert" ? assignModal.record.username : null}
        lockedToGroup={assignModal?.mode === "revert" ? assignModal.record.fromGroup : null}
        expectedCurrentGroupForRevert={assignModal?.mode === "revert" ? assignModal.record.toGroup : null}
        revertAssignmentId={assignModal?.mode === "revert" ? assignModal.record.id : null}
        onClose={() => setAssignModal(null)}
        onAssigned={handleUserAssigned}
      />

      <PricingHistoryDrawer
        open={historyOpen}
        channelGroup={view === "group" ? selectedName : null}
        baseHash={data.baseHash}
        tz={data.tz}
        refreshKey={historyRefreshKey}
        onClose={() => setHistoryOpen(false)}
        onRolledBack={handleRolledBack}
        onRevertAssignment={(record) => setAssignModal({ mode: "revert", record })}
        onNeedRefresh={() => void load(true)}
      />
    </div>
  );
}
