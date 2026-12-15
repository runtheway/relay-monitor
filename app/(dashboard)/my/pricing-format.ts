// 分组定价前端类型与纯计算：人民币单价与倍率双向换算、按差额联动、保底拉齐与待提交变更整理。

export const MAX_WRITABLE_RATIO = 1000;
export const DEFAULT_REGISTER_RATIO = 10;
export const MAX_USER_GROUP_NAME_LEN = 64;
export const MAX_CHANNEL_GROUP_DESC_LEN = 200;
const EPS = 1e-9;

export type CostSource = {
  channelId: number;
  channelName: string;
  upstreamStationId: string | null;
  upstreamName: string | null;
  kind: "usage" | "fixed" | "unknown";
  costCny: number | null;
  upstreamRatio: number | null;
  buyRate: number | null;
  quote?: { currency: "USD" | "CNY"; mode: string; rateDay: string | null; ratio: number | null; rate: number | null };
  observedAtMs: number | null;
  reason: string | null;
};

export type GroupCostInfo = {
  minCny: number | null;
  maxCny: number | null;
  knownChannels: number;
  totalChannels: number;
  fixedChannels: number;
  missingChannels: number;
  sources: CostSource[];
};

export type GroupOverrideItem = {
  userGroup: string;
  ratio: number;
  priceCny: number;
  diffFromPublicCny: number | null;
  activeUsers: number;
  totalUsers: number;
  sampleUsers: string[];
  belowCost: boolean;
};

export type ChannelGroupPricing = {
  name: string;
  description?: string | null;
  defaultUsable?: boolean;
  upstreamDescription?: string | null;
  savedDescription?: string | null;
  disabledChannelCount?: number;
  managedByConsole?: boolean;
  inAutoGroups?: boolean;
  specialUsableRuleCount?: number;
  inGroupRatio: boolean;
  publicRatio: number | null;
  publicPriceCny: number | null;
  overrideCount: number;
  belowCostCount: number;
  channelCount: number;
  cost: GroupCostInfo;
  overrides: GroupOverrideItem[];
};

export type UserGroupMeta = {
  name: string;
  activeUsers: number;
  totalUsers: number;
  sampleUsers: string[];
};

export type GroupPricingChange = {
  target:
    | "public"
    | "override"
    | "user_group_register"
    | "channel_group_create"
    | "channel_group_visibility"
    | "channel_group_delete_visibility"
    | "channel_group_delete_ratio"
    | "channel_group_delete_meta";
  channelGroup: string | null;
  userGroup: string | null;
  action: "set" | "remove";
  beforeRatio?: number | null;
  afterRatio?: number | null;
  beforePriceCny?: number | null;
  afterPriceCny?: number | null;
  effectiveAfterPriceCny?: number | null;
  beforeDefaultUsable?: boolean;
  afterDefaultUsable?: boolean;
  beforeDescription?: string | null;
  afterDescription?: string | null;
  applied: boolean | null;
};

export type GroupPricingRevision = {
  id: number;
  stationId: string;
  channelGroup: string | null;
  actor: string;
  kind: "apply" | "rollback" | "create_channel_group" | "channel_visibility" | "delete_channel_group";
  sourceRevisionId: number | null;
  sellRate: number;
  sellRateConfigured: boolean;
  floorCny: number | null;
  summary: string;
  status: "pending" | "applied" | "partial" | "unchanged" | "unverified" | "failed";
  changes: GroupPricingChange[];
  errorMessage: string | null;
  createdAtMs: number;
  updatedAtMs: number;
};

export type RollbackConflict = {
  target: "public" | "override" | "channel_group_visibility" | "user_group_register" | "channel_group_create";
  channelGroup: string | null;
  userGroup: string | null;
  reason?: "group_deleted" | "missing_group_ratio" | string;
  expectedRatio?: number | null;
  currentRatio?: number | null;
  expectedDefaultUsable?: boolean;
  currentDefaultUsable?: boolean;
  expectedDescription?: string | null;
  currentDescription?: string | null;
};

export type DeleteChannelGroupBlocker = {
  code: string;
  message: string;
  count?: number;
};

export type DeleteChannelGroupWarning = {
  code: string;
  message: string;
};

export type DeleteChannelGroupPreview = {
  name: string;
  mode: "upstream" | "local_only";
  baseHash: string;
  checkedAtMs: number;
  canDelete: boolean;
  blockers: DeleteChannelGroupBlocker[];
  warnings: DeleteChannelGroupWarning[];
  removal: {
    inGroupRatio: boolean;
    publicRatio: number | null;
    publicPriceCny: number | null;
    inUserUsableGroups: boolean;
    upstreamDescription: string | null;
    hasLocalMeta: boolean;
    savedDescription: string | null;
  };
  previewToken: string | null;
  expiresAtMs: number | null;
};

export type RollbackPreview = {
  revisionId: number;
  channelGroup: string | null;
  changes: GroupPricingChange[];
  conflicts: RollbackConflict[];
  retainedUserGroups?: string[];
  retainedChannelGroups?: string[];
};

export type CreateChannelGroupPlan = {
  name: string;
  publicRatio: number | null;
  publicPriceCny: number | null;
  description: string;
  defaultUsable: boolean;
  errors: string[];
};

export type AssignUserPreviewUser = {
  id: number;
  username: string;
  displayName: string;
  currentGroup: string;
  status: number;
};

export type GroupOverridePair = {
  channelGroup: string;
  ratio: number;
};

export type AssignUserPreview = {
  ok: true;
  sellRate?: number;
  user: AssignUserPreviewUser;
  toGroup: string;
  alreadyInGroup: boolean;
  oldGroupOverrides: GroupOverridePair[];
  oldGroupOverrideCount: number;
  targetGroupOverrides: GroupOverridePair[];
  targetGroupOverrideCount: number;
  targetHasEnabledChannel: boolean | null;
  userPreviewHash: string | null;
  previewExpiresAtMs: number | null;
};

export type UserAssignmentStatus = "pending" | "applied" | "applied_post_error" | "unchanged" | "unverified";

export type UserAssignmentRecord = {
  id: number;
  stationId: string;
  userId: number;
  username: string;
  actor: string;
  fromGroup: string;
  toGroup: string;
  observedGroup: string | null;
  pricingRevisionId: number | null;
  note: string | null;
  status: UserAssignmentStatus;
  resultCode: string | null;
  createdAtMs: number;
  updatedAtMs: number;
};

export type CreateGroupOverrideRow = {
  channelGroup: string;
  priceText: string;
};

export type CreateGroupPreviewItem = {
  channelGroup: string;
  publicPriceCny: number | null;
  afterRatio: number;
  afterPriceCny: number;
  diffFromPublicCny: number | null;
  costMaxCny: number | null;
  marginCny: number | null;
  belowCost: boolean;
};

export type CreateGroupPlan = {
  userGroup: string;
  registerRatio: number | null;
  items: CreateGroupPreviewItem[];
  changes: Array<{ channelGroup: string; action: "set"; ratio: number }>;
  errors: string[];
  belowCostCount: number;
  floorCny: number | null;
};

export type CustomerSearchHit = {
  id: number;
  username: string;
  displayName: string;
  group: string;
  status: number;
};

export type UserGroupOverrideRow = {
  channelGroup: string;
  description: string | null;
  publicRatio: number | null;
  publicPriceCny: number | null;
  ratio: number;
  priceCny: number;
  diffFromPublicCny: number | null;
  costMaxCny: number | null;
  belowCost: boolean;
};

export type UserGroupPricingView = {
  name: string;
  activeUsers: number;
  totalUsers: number;
  sampleUsers: string[];
  overrideCount: number;
  belowCostCount: number;
  overrides: UserGroupOverrideRow[];
};

export type UserGroupChannelDraft = {
  channelGroup: string;
  selected: boolean;
  action: "set" | "remove";
  priceText: string;
  isNew: boolean;
  floored: boolean;
};

export type UserGroupDraft = {
  floorPriceText: string;
  overrides: Record<string, UserGroupChannelDraft>;
  addedOrder: string[];
};

export type UserGroupDraftPreviewItem = {
  channelGroup: string;
  userGroup: string;
  action: "set" | "remove";
  beforeRatio: number | null;
  afterRatio: number | null;
  beforePriceCny: number | null;
  afterPriceCny: number | null;
  effectiveAfterPriceCny: number | null;
  floored: boolean;
  belowCost: boolean;
  isNew: boolean;
};

export type UserGroupDraftPlan = {
  items: UserGroupDraftPreviewItem[];
  errors: string[];
  belowCostCount: number;
  flooredCount: number;
  changes: Array<{ channelGroup: string; action: "set"; ratio: number } | { channelGroup: string; action: "remove" }>;
  floorCny: number | null;
};

export type GroupPricingData = {
  own: {
    id: string;
    name: string;
    namespaceKey: string;
    sellRate: number;
    sellRateConfigured: boolean;
  };
  asOf: number;
  tz: string;
  baseHash: string;
  aliasKeysPresent: string[];
  pendingRevision: GroupPricingRevision | null;
  summary: {
    channelGroupCount: number;
    overrideUserGroupCount: number;
    overrideEntryCount: number;
    belowCostGroupCount: number;
    belowCostEntryCount: number;
  };
  userGroups: UserGroupMeta[];
  assignableUserGroups?: string[];
  channelGroups: ChannelGroupPricing[];
};

export type OverrideDraft = {
  userGroup: string;
  selected: boolean;
  action: "set" | "remove";
  priceText: string;
  isNew: boolean;
  floored: boolean;
};

export type GroupDraft = {
  publicPriceText: string;
  floorPriceText: string;
  followPublic: boolean;
  commitInitialPublic?: boolean;
  overrides: Record<string, OverrideDraft>;
  addedOrder: string[];
};

export type DraftPreviewItem = {
  target: "public" | "override";
  userGroup: string | null;
  action: "set" | "remove";
  beforeRatio: number | null;
  afterRatio: number | null;
  beforePriceCny: number | null;
  afterPriceCny: number | null;
  effectiveAfterPriceCny: number | null;
  activeUsers: number;
  totalUsers: number;
  floored: boolean;
  belowCost: boolean;
  isNew: boolean;
};

export type DraftPlan = {
  items: DraftPreviewItem[];
  errors: string[];
  belowCostCount: number;
  flooredCount: number;
  publicAfterPriceCny: number | null;
  publicChange: { action: "set"; ratio: number } | null;
  overrideChanges: Array<{ userGroup: string; action: "set"; ratio: number } | { userGroup: string; action: "remove" }>;
  floorCny: number | null;
};

export function roundRatio(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function roundPrice(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

export function parsePositiveNumber(raw: string): number | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function ratioFromPriceCny(priceCny: number, sellRate: number): number | null {
  if (!Number.isFinite(priceCny) || priceCny <= 0 || !Number.isFinite(sellRate) || sellRate <= 0) return null;
  const r = roundRatio(priceCny / sellRate);
  if (!Number.isFinite(r) || r <= 0 || r > MAX_WRITABLE_RATIO) return null;
  return r;
}

// 拉齐保底价时按后端 6 位倍率向上取整，避免反算单价因舍入略低于保底价。
export function ceilRatioFromPriceCny(priceCny: number, sellRate: number): number | null {
  if (!Number.isFinite(priceCny) || priceCny <= 0 || !Number.isFinite(sellRate) || sellRate <= 0) return null;
  const scaled = (priceCny / sellRate) * 1e6;
  const r = Math.ceil(scaled - Number.EPSILON * scaled) / 1e6;
  if (!Number.isFinite(r) || r <= 0 || r > MAX_WRITABLE_RATIO) return null;
  return r;
}

export function ceilPriceForFloor(floorCny: number, sellRate: number): number | null {
  const ratio = ceilRatioFromPriceCny(floorCny, sellRate);
  if (ratio == null) return null;
  return roundRatio(ratio * sellRate);
}

export function targetPrice(cost: number, margin: number, sellRate: number) {
  if (!(margin >= 0 && margin < 100)) return null;
  const price = Math.ceil(cost * 1e4 / (1 - margin / 100) - 1e-9) / 1e4;
  const ratio = ceilRatioFromPriceCny(price, sellRate);
  return ratio == null ? null : { price, ratio };
}

export function priceFromRatio(ratio: number | null | undefined, sellRate: number): number | null {
  if (ratio == null || !Number.isFinite(ratio) || !Number.isFinite(sellRate) || sellRate <= 0) return null;
  return roundPrice(ratio * sellRate);
}

export function formatInputNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "";
  return String(roundRatio(value));
}

export function formatPriceCny(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const rounded = roundPrice(value);
  return `¥${rounded.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

export function formatRatioText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const rounded = roundRatio(value);
  return `${rounded.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}×`;
}

export function formatSignedPrice(delta: number | null | undefined): string {
  if (delta == null || !Number.isFinite(delta)) return "—";
  if (Math.abs(delta) < 1e-6) return "不变";
  const abs = Math.abs(roundPrice(delta)).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return `${delta > 0 ? "+" : "−"}¥${abs}`;
}

export function initGroupDraft(group: ChannelGroupPricing): GroupDraft {
  const overrides: Record<string, OverrideDraft> = {};
  for (const item of group.overrides) {
    overrides[item.userGroup] = {
      userGroup: item.userGroup,
      selected: true,
      action: "set",
      priceText: formatInputNumber(item.priceCny),
      isNew: false,
      floored: false,
    };
  }
  return {
    publicPriceText: formatInputNumber(group.publicPriceCny),
    floorPriceText: "",
    followPublic: group.overrides.length > 0,
    commitInitialPublic: false,
    overrides,
    addedOrder: [],
  };
}

// 公开价变化时，保持原有差额跟调所有已勾选且未标记恢复公开价的专属价，并按已填保底价夹紧。
export function applyPublicFollow(
  draft: GroupDraft,
  group: ChannelGroupPricing,
  nextPublicText: string,
  sellRate = 1,
): GroupDraft {
  const nextDraft: GroupDraft = { ...draft, publicPriceText: nextPublicText, overrides: { ...draft.overrides } };
  if (!draft.followPublic || group.publicPriceCny == null) return nextDraft;
  const nextPublic = parsePositiveNumber(nextPublicText);
  if (nextPublic == null) return nextDraft;
  const delta = nextPublic - group.publicPriceCny;
  const floor = parsePositiveNumber(draft.floorPriceText);
  const floorTarget = floor != null ? ceilPriceForFloor(floor, sellRate) : null;
  for (const item of group.overrides) {
    const cur = nextDraft.overrides[item.userGroup];
    if (!cur || !cur.selected || cur.action === "remove") continue;
    let target = roundPrice(item.priceCny + delta);
    let floored = false;
    if (floor != null && floorTarget != null && target < floor - EPS) {
      target = floorTarget;
      floored = true;
    }
    if (target > 0) {
      nextDraft.overrides[item.userGroup] = { ...cur, priceText: formatInputNumber(target), floored };
    }
  }
  return nextDraft;
}

// 批量对所有已勾选专属价（以及可选的公开价）统一加减固定人民币金额，并尊重已填保底价。
export function applyBatchDelta(
  draft: GroupDraft,
  deltaCny: number,
  includePublic: boolean,
  sellRate = 1,
): GroupDraft {
  if (!Number.isFinite(deltaCny) || Math.abs(deltaCny) < 1e-9) return draft;
  const floor = parsePositiveNumber(draft.floorPriceText);
  const floorTarget = floor != null ? ceilPriceForFloor(floor, sellRate) : null;
  const nextOverrides: Record<string, OverrideDraft> = { ...draft.overrides };
  let publicPriceText = draft.publicPriceText;
  if (includePublic) {
    const curPublic = parsePositiveNumber(draft.publicPriceText);
    if (curPublic != null) {
      let nextPub = roundPrice(curPublic + deltaCny);
      if (floor != null && floorTarget != null && nextPub < floor - EPS) nextPub = floorTarget;
      if (nextPub > 0) publicPriceText = formatInputNumber(nextPub);
    }
  }
  for (const [key, row] of Object.entries(nextOverrides)) {
    if (!row.selected || row.action === "remove") continue;
    const cur = parsePositiveNumber(row.priceText);
    if (cur == null) continue;
    let next = roundPrice(cur + deltaCny);
    let floored = false;
    if (floor != null && floorTarget != null && next < floor - EPS) {
      next = floorTarget;
      floored = true;
    }
    if (next > 0) nextOverrides[key] = { ...row, priceText: formatInputNumber(next), floored };
  }
  return { ...draft, publicPriceText, overrides: nextOverrides };
}

// 把低于保底价的已勾选条目（含公开价）一键拉齐到满足保底的最小 6 位倍率对应价格。
export function applyFloorToDraft(draft: GroupDraft, floorCny: number, sellRate = 1): { draft: GroupDraft; lifted: number } {
  if (!Number.isFinite(floorCny) || floorCny <= 0) return { draft, lifted: 0 };
  const target = ceilPriceForFloor(floorCny, sellRate);
  if (target == null) return { draft, lifted: 0 };
  let lifted = 0;
  let publicPriceText = draft.publicPriceText;
  const curPub = parsePositiveNumber(draft.publicPriceText);
  if (curPub != null && curPub < floorCny - EPS) {
    publicPriceText = formatInputNumber(target);
    lifted += 1;
  }
  const nextOverrides: Record<string, OverrideDraft> = { ...draft.overrides };
  for (const [key, row] of Object.entries(nextOverrides)) {
    if (!row.selected || row.action === "remove") continue;
    const cur = parsePositiveNumber(row.priceText);
    if (cur != null && cur < floorCny - EPS) {
      nextOverrides[key] = { ...row, priceText: formatInputNumber(target), floored: true };
      lifted += 1;
    }
  }
  return { draft: { ...draft, publicPriceText, floorPriceText: formatInputNumber(floorCny), overrides: nextOverrides }, lifted };
}

// 按实际写入倍率反算最终变动计划，保证确认页展示的金额与实际写回主站的倍率完全一致。
export function buildDraftPlan(
  group: ChannelGroupPricing,
  draft: GroupDraft,
  sellRate: number,
  userGroupMap: Map<string, UserGroupMeta>,
): DraftPlan {
  const items: DraftPreviewItem[] = [];
  const errors: string[] = [];
  const maxCost = group.cost.maxCny;
  const floorRaw = draft.floorPriceText.trim();
  const floorCny = floorRaw ? parsePositiveNumber(floorRaw) : null;
  if (floorRaw && floorCny == null) errors.push("保底价须为大于 0 的数字");

  let publicChange: { action: "set"; ratio: number } | null = null;
  let effectivePublicPriceCny = group.publicPriceCny;
  const pubText = draft.publicPriceText.trim();
  const commitInitial = !group.inGroupRatio && Boolean(draft.commitInitialPublic);

  if (commitInitial || pubText !== formatInputNumber(group.publicPriceCny)) {
    const pubPrice = parsePositiveNumber(pubText);
    if (pubPrice == null) {
      errors.push("公开价须为大于 0 的数字");
    } else {
      const nextRatio = ratioFromPriceCny(pubPrice, sellRate);
      if (nextRatio == null) {
        errors.push(`公开价折算倍率超出允许范围（须大于 0 且不超过 ${MAX_WRITABLE_RATIO}）`);
      } else {
        const actualPrice = priceFromRatio(nextRatio, sellRate)!;
        effectivePublicPriceCny = actualPrice;
        if (!group.inGroupRatio || group.publicRatio == null || Math.abs(nextRatio - group.publicRatio) > EPS) {
          publicChange = { action: "set", ratio: nextRatio };
          items.push({
            target: "public",
            userGroup: null,
            action: "set",
            beforeRatio: group.inGroupRatio ? group.publicRatio : null,
            afterRatio: nextRatio,
            beforePriceCny: group.inGroupRatio ? group.publicPriceCny : null,
            afterPriceCny: actualPrice,
            effectiveAfterPriceCny: actualPrice,
            activeUsers: 0,
            totalUsers: 0,
            floored: floorCny != null && Math.abs(actualPrice - floorCny) < 1e-4,
            belowCost: maxCost != null && actualPrice < maxCost - EPS,
            isNew: !group.inGroupRatio,
          });
        }
      }
    }
  }

  const existingMap = new Map(group.overrides.map((item) => [item.userGroup, item]));
  const orderedNames = [...group.overrides.map((item) => item.userGroup), ...draft.addedOrder];
  const overrideChanges: DraftPlan["overrideChanges"] = [];

  for (const name of orderedNames) {
    const row = draft.overrides[name];
    if (!row || !row.selected) continue;
    const existing = existingMap.get(name) || null;
    const meta = userGroupMap.get(name);
    const activeUsers = existing?.activeUsers ?? meta?.activeUsers ?? 0;
    const totalUsers = existing?.totalUsers ?? meta?.totalUsers ?? 0;

    if (row.action === "remove") {
      if (!existing) continue;
      overrideChanges.push({ userGroup: name, action: "remove" });
      items.push({
        target: "override",
        userGroup: name,
        action: "remove",
        beforeRatio: existing.ratio,
        afterRatio: null,
        beforePriceCny: existing.priceCny,
        afterPriceCny: null,
        effectiveAfterPriceCny: effectivePublicPriceCny,
        activeUsers,
        totalUsers,
        floored: false,
        belowCost: maxCost != null && effectivePublicPriceCny != null && effectivePublicPriceCny < maxCost - EPS,
        isNew: false,
      });
      continue;
    }

    const parsed = parsePositiveNumber(row.priceText);
    if (parsed == null) {
      errors.push(`用户组「${name}」的价格须为大于 0 的数字`);
      continue;
    }
    const nextRatio = ratioFromPriceCny(parsed, sellRate);
    if (nextRatio == null) {
      errors.push(`用户组「${name}」折算倍率超出允许范围`);
      continue;
    }
    if (existing && Math.abs(nextRatio - existing.ratio) <= EPS) continue;
    const actualPrice = priceFromRatio(nextRatio, sellRate)!;
    overrideChanges.push({ userGroup: name, action: "set", ratio: nextRatio });
    items.push({
      target: "override",
      userGroup: name,
      action: "set",
      beforeRatio: existing?.ratio ?? null,
      afterRatio: nextRatio,
      beforePriceCny: existing?.priceCny ?? null,
      afterPriceCny: actualPrice,
      effectiveAfterPriceCny: actualPrice,
      activeUsers,
      totalUsers,
      floored: row.floored,
      belowCost: maxCost != null && actualPrice < maxCost - EPS,
      isNew: !existing,
    });
  }

  const enforcedFloorCny =
    floorCny != null && items.length > 0 && items.every((item) => (item.effectiveAfterPriceCny ?? 0) + 1e-9 >= floorCny)
      ? floorCny
      : null;

  return {
    items,
    errors,
    belowCostCount: items.filter((item) => item.belowCost).length,
    flooredCount: items.filter((item) => item.floored).length,
    publicAfterPriceCny: effectivePublicPriceCny,
    publicChange,
    overrideChanges,
    floorCny: enforcedFloorCny,
  };
}

export function pickInitialGroup(groups: ChannelGroupPricing[], preferred?: string | null): string {
  if (preferred && groups.some((g) => g.name === preferred)) return preferred;
  const below = groups.find((g) => g.belowCostCount > 0);
  if (below) return below.name;
  const withOverrides = groups.find((g) => g.overrideCount > 0);
  if (withOverrides) return withOverrides.name;
  return groups[0]?.name || "";
}

// 按客户用户组反查其全部渠道专属价（复用同一份 /api/group-pricing 返回体，零额外主站请求）。
export function buildUserGroupViews(data: GroupPricingData): UserGroupPricingView[] {
  const byUser = new Map<string, UserGroupPricingView>();
  for (const ug of data.userGroups) {
    byUser.set(ug.name, {
      name: ug.name,
      activeUsers: ug.activeUsers,
      totalUsers: ug.totalUsers,
      sampleUsers: ug.sampleUsers,
      overrideCount: 0,
      belowCostCount: 0,
      overrides: [],
    });
  }
  for (const cg of data.channelGroups) {
    for (const ov of cg.overrides) {
      let view = byUser.get(ov.userGroup);
      if (!view) {
        view = {
          name: ov.userGroup,
          activeUsers: ov.activeUsers,
          totalUsers: ov.totalUsers,
          sampleUsers: ov.sampleUsers,
          overrideCount: 0,
          belowCostCount: 0,
          overrides: [],
        };
        byUser.set(ov.userGroup, view);
      }
      view.overrides.push({
        channelGroup: cg.name,
        description: cg.description ?? null,
        publicRatio: cg.publicRatio,
        publicPriceCny: cg.publicPriceCny,
        ratio: ov.ratio,
        priceCny: ov.priceCny,
        diffFromPublicCny: ov.diffFromPublicCny,
        costMaxCny: cg.cost.maxCny,
        belowCost: ov.belowCost,
      });
    }
  }
  const list = [...byUser.values()];
  for (const view of list) {
    view.overrides.sort((a, b) => a.channelGroup.localeCompare(b.channelGroup));
    view.overrideCount = view.overrides.length;
    view.belowCostCount = view.overrides.filter((o) => o.belowCost).length;
  }
  return list.sort((a, b) => {
    if (b.belowCostCount !== a.belowCostCount) return b.belowCostCount - a.belowCostCount;
    if ((b.overrideCount > 0 ? 1 : 0) !== (a.overrideCount > 0 ? 1 : 0)) return b.overrideCount - a.overrideCount;
    return a.name.localeCompare(b.name);
  });
}

export function pickInitialUserGroup(views: UserGroupPricingView[], preferred?: string | null): string {
  if (preferred && views.some((v) => v.name === preferred)) return preferred;
  const below = views.find((v) => v.belowCostCount > 0);
  if (below) return below.name;
  const withOverrides = views.find((v) => v.overrideCount > 0);
  if (withOverrides) return withOverrides.name;
  return views[0]?.name || "";
}

export function initUserGroupDraft(view: UserGroupPricingView): UserGroupDraft {
  const overrides: Record<string, UserGroupChannelDraft> = {};
  for (const row of view.overrides) {
    overrides[row.channelGroup] = {
      channelGroup: row.channelGroup,
      selected: true,
      action: "set",
      priceText: formatInputNumber(row.priceCny),
      isNew: false,
      floored: false,
    };
  }
  return { floorPriceText: "", overrides, addedOrder: [] };
}

export function applyUserGroupBatchDelta(draft: UserGroupDraft, deltaCny: number, sellRate = 1): UserGroupDraft {
  if (!Number.isFinite(deltaCny) || Math.abs(deltaCny) < 1e-9) return draft;
  const floor = parsePositiveNumber(draft.floorPriceText);
  const floorTarget = floor != null ? ceilPriceForFloor(floor, sellRate) : null;
  const nextOverrides: Record<string, UserGroupChannelDraft> = { ...draft.overrides };
  for (const [key, row] of Object.entries(nextOverrides)) {
    if (!row.selected || row.action === "remove") continue;
    const cur = parsePositiveNumber(row.priceText);
    if (cur == null) continue;
    let next = roundPrice(cur + deltaCny);
    let floored = false;
    if (floor != null && floorTarget != null && next < floor - EPS) {
      next = floorTarget;
      floored = true;
    }
    if (next > 0) nextOverrides[key] = { ...row, priceText: formatInputNumber(next), floored };
  }
  return { ...draft, overrides: nextOverrides };
}

export function applyUserGroupFloor(
  draft: UserGroupDraft,
  floorCny: number,
  sellRate = 1,
): { draft: UserGroupDraft; lifted: number } {
  if (!Number.isFinite(floorCny) || floorCny <= 0) return { draft, lifted: 0 };
  const target = ceilPriceForFloor(floorCny, sellRate);
  if (target == null) return { draft, lifted: 0 };
  let lifted = 0;
  const nextOverrides: Record<string, UserGroupChannelDraft> = { ...draft.overrides };
  for (const [key, row] of Object.entries(nextOverrides)) {
    if (!row.selected || row.action === "remove") continue;
    const cur = parsePositiveNumber(row.priceText);
    if (cur != null && cur < floorCny - EPS) {
      nextOverrides[key] = { ...row, priceText: formatInputNumber(target), floored: true };
      lifted += 1;
    }
  }
  return { draft: { ...draft, floorPriceText: formatInputNumber(floorCny), overrides: nextOverrides }, lifted };
}

// 按每个渠道分组各自的参考成本上限，一键拉齐该客户所有低于成本的已勾选条目。
export function applyUserGroupCostFloor(
  draft: UserGroupDraft,
  channelMap: Map<string, ChannelGroupPricing>,
  sellRate = 1,
): { draft: UserGroupDraft; lifted: number } {
  let lifted = 0;
  const nextOverrides: Record<string, UserGroupChannelDraft> = { ...draft.overrides };
  for (const [key, row] of Object.entries(nextOverrides)) {
    if (!row.selected || row.action === "remove") continue;
    const costMax = channelMap.get(key)?.cost.maxCny ?? null;
    if (costMax == null || costMax <= 0) continue;
    const cur = parsePositiveNumber(row.priceText);
    if (cur != null && cur < costMax - EPS) {
      const target = ceilPriceForFloor(costMax, sellRate);
      if (target != null) {
        nextOverrides[key] = { ...row, priceText: formatInputNumber(target), floored: true };
        lifted += 1;
      }
    }
  }
  return { draft: { ...draft, overrides: nextOverrides }, lifted };
}

export function buildUserGroupDraftPlan(
  view: UserGroupPricingView,
  draft: UserGroupDraft,
  sellRate: number,
  channelMap: Map<string, ChannelGroupPricing>,
): UserGroupDraftPlan {
  const errors: string[] = [];
  const items: UserGroupDraftPreviewItem[] = [];
  const changes: Array<{ channelGroup: string; action: "set"; ratio: number } | { channelGroup: string; action: "remove" }> = [];
  const floorRaw = draft.floorPriceText.trim();
  const floorCny = floorRaw ? parsePositiveNumber(floorRaw) : null;
  if (floorRaw && floorCny == null) {
    errors.push("保底价须为大于 0 的数字");
  }

  const existingByChannel = new Map(view.overrides.map((o) => [o.channelGroup, o]));
  const orderedNames = [...view.overrides.map((o) => o.channelGroup), ...draft.addedOrder];

  for (const cgName of orderedNames) {
    const row = draft.overrides[cgName];
    if (!row || !row.selected) continue;
    const existing = existingByChannel.get(cgName) ?? null;
    const cg = channelMap.get(cgName) ?? null;
    const maxCost = cg?.cost.maxCny ?? existing?.costMaxCny ?? null;
    const publicPrice = cg?.publicPriceCny ?? existing?.publicPriceCny ?? null;

    if (row.action === "remove") {
      if (!existing) continue;
      changes.push({ channelGroup: cgName, action: "remove" });
      items.push({
        channelGroup: cgName,
        userGroup: view.name,
        action: "remove",
        beforeRatio: existing.ratio,
        afterRatio: null,
        beforePriceCny: existing.priceCny,
        afterPriceCny: null,
        effectiveAfterPriceCny: publicPrice,
        floored: false,
        belowCost: maxCost != null && publicPrice != null && publicPrice < maxCost - EPS,
        isNew: false,
      });
      continue;
    }

    const parsed = parsePositiveNumber(row.priceText);
    if (parsed == null) {
      errors.push(`渠道分组「${cgName}」的价格须为大于 0 的数字`);
      continue;
    }
    const nextRatio = ratioFromPriceCny(parsed, sellRate);
    if (nextRatio == null) {
      errors.push(`渠道分组「${cgName}」折算倍率超出允许范围`);
      continue;
    }
    if (existing && Math.abs(nextRatio - existing.ratio) <= EPS) continue;
    const actualPrice = priceFromRatio(nextRatio, sellRate)!;
    changes.push({ channelGroup: cgName, action: "set", ratio: nextRatio });
    items.push({
      channelGroup: cgName,
      userGroup: view.name,
      action: "set",
      beforeRatio: existing?.ratio ?? null,
      afterRatio: nextRatio,
      beforePriceCny: existing?.priceCny ?? null,
      afterPriceCny: actualPrice,
      effectiveAfterPriceCny: actualPrice,
      floored: row.floored,
      belowCost: maxCost != null && actualPrice < maxCost - EPS,
      isNew: !existing,
    });
  }

  const enforcedFloorCny =
    floorCny != null && items.length > 0 && items.every((item) => (item.effectiveAfterPriceCny ?? 0) + 1e-9 >= floorCny)
      ? floorCny
      : null;

  return {
    items,
    errors,
    belowCostCount: items.filter((i) => i.belowCost).length,
    flooredCount: items.filter((i) => i.floored).length,
    changes,
    floorCny: enforcedFloorCny,
  };
}

const RESERVED_USER_GROUP_NAMES = new Set(["default", "auto"]);
const INVALID_GROUP_CHAR_RE = /[,\p{Cc}]/u;

export function validateNewUserGroupName(raw: string, existingNames?: Set<string>): string | null {
  const name = String(raw ?? "").trim();
  if (!name) return "请填写新客户组名称";
  if ([...name].length > MAX_USER_GROUP_NAME_LEN) return `新客户组名称不能超过 ${MAX_USER_GROUP_NAME_LEN} 个字符`;
  if (INVALID_GROUP_CHAR_RE.test(name)) return "新客户组名称不能包含逗号或控制字符";
  if (RESERVED_USER_GROUP_NAMES.has(name)) return "该名称为系统保留分组名，请换一个名称";
  if (existingNames?.has(name)) return "该名称已存在，请换一个未占用的客户组名称";
  return null;
}

export function suggestCustomerGroupName(username: string, existingNames: Set<string>): string {
  const cleaned = String(username ?? "")
    .trim()
    .replaceAll(",", "_")
    .replace(/\p{Cc}/gu, "");
  if (!cleaned) return "";
  const base = RESERVED_USER_GROUP_NAMES.has(cleaned) ? `${cleaned}_custom` : cleaned;
  const clip = (s: string, max = MAX_USER_GROUP_NAME_LEN) => [...s].slice(0, max).join("");
  const candidate = clip(base);
  if (!existingNames.has(candidate) && !RESERVED_USER_GROUP_NAMES.has(candidate)) return candidate;
  for (let i = 2; i <= 99; i++) {
    const suffix = `_${i}`;
    const next = `${clip(base, MAX_USER_GROUP_NAME_LEN - suffix.length)}${suffix}`;
    if (!existingNames.has(next)) return next;
  }
  return candidate;
}

export function parseRegisterRatio(raw: string): number | null {
  const parsed = parsePositiveNumber(raw);
  if (parsed == null || parsed > MAX_WRITABLE_RATIO) return null;
  const rounded = roundRatio(parsed);
  if (rounded <= 0 || Math.abs(parsed - rounded) > 1e-12) return null;
  return rounded;
}

// 校验新建客户专属组第一步输入并生成预览计划（复用 6 位倍率与人民币换算规则；保底价仅校验专属价）。
export function buildCreateCustomerGroupPlan(
  input: {
    userGroupText: string;
    registerRatioText: string;
    floorPriceText?: string;
    rows: CreateGroupOverrideRow[];
  },
  sellRate: number,
  channelMap: Map<string, ChannelGroupPricing>,
  existingNames: Set<string>,
): CreateGroupPlan {
  const errors: string[] = [];
  const userGroup = String(input.userGroupText ?? "").trim();
  const nameErr = validateNewUserGroupName(userGroup, existingNames);
  if (nameErr) errors.push(nameErr);

  const registerRatio = parseRegisterRatio(input.registerRatioText);
  if (registerRatio == null) {
    errors.push(`分组注册倍率须大于 0、不超过 ${MAX_WRITABLE_RATIO}，且最多保留 6 位小数`);
  }

  const floorRaw = String(input.floorPriceText ?? "").trim();
  const floorCny = floorRaw ? parsePositiveNumber(floorRaw) : null;
  if (floorRaw && floorCny == null) errors.push("保底价须为大于 0 的数字");

  const items: CreateGroupPreviewItem[] = [];
  const changes: Array<{ channelGroup: string; action: "set"; ratio: number }> = [];
  const seen = new Set<string>();

  if (input.rows.length === 0) {
    errors.push("请至少添加一个渠道分组的专属价");
  } else if (input.rows.length > 200) {
    errors.push("一次最多绑定 200 个渠道分组的专属价");
  }

  for (const row of input.rows) {
    const cgName = String(row.channelGroup ?? "").trim();
    if (!cgName || seen.has(cgName)) {
      errors.push(`渠道分组「${cgName || "未命名"}」重复或无效`);
      continue;
    }
    seen.add(cgName);
    const cg = channelMap.get(cgName);
    if (!cg) {
      errors.push(`渠道分组「${cgName}」不是当前已启用的渠道分组`);
      continue;
    }
    const parsed = parsePositiveNumber(row.priceText);
    if (parsed == null) {
      errors.push(`渠道分组「${cgName}」的专属价须为大于 0 的数字`);
      continue;
    }
    const nextRatio = ratioFromPriceCny(parsed, sellRate);
    if (nextRatio == null) {
      errors.push(`渠道分组「${cgName}」折算倍率超出允许范围`);
      continue;
    }
    const actualPrice = priceFromRatio(nextRatio, sellRate)!;
    const publicPriceCny = cg.publicPriceCny;
    const diffFromPublicCny = publicPriceCny != null ? roundPrice(actualPrice - publicPriceCny) : null;
    const costMaxCny = cg.cost.maxCny;
    const marginCny = costMaxCny != null ? roundPrice(actualPrice - costMaxCny) : null;
    const belowCost = marginCny != null && marginCny < -1e-6;
    changes.push({ channelGroup: cgName, action: "set", ratio: nextRatio });
    items.push({
      channelGroup: cgName,
      publicPriceCny,
      afterRatio: nextRatio,
      afterPriceCny: actualPrice,
      diffFromPublicCny,
      costMaxCny,
      marginCny,
      belowCost,
    });
  }

  const enforcedFloorCny =
    floorCny != null && items.length > 0 && items.every((item) => item.afterPriceCny + 1e-9 >= floorCny)
      ? floorCny
      : null;

  return {
    userGroup,
    registerRatio,
    items,
    changes,
    errors,
    belowCostCount: items.filter((item) => item.belowCost).length,
    floorCny: enforcedFloorCny,
  };
}

const INVALID_CONTROL_CHAR_RE = /\p{Cc}/u;

export function validateNewChannelGroupName(
  raw: string,
  existingNames?: Set<string>,
  existingChannelNames?: Iterable<string>,
): string | null {
  const name = String(raw ?? "").trim();
  if (!name) return "请填写渠道分组名称";
  if ([...name].length > MAX_USER_GROUP_NAME_LEN) return `渠道分组名称不能超过 ${MAX_USER_GROUP_NAME_LEN} 个字符`;
  if (INVALID_GROUP_CHAR_RE.test(name)) return "渠道分组名称不能包含逗号或控制字符";
  const lower = name.toLowerCase();
  if (RESERVED_USER_GROUP_NAMES.has(lower)) return "该名称为系统保留分组名，请换一个名称";
  if (existingNames?.has(name)) return "该名称已存在，请换一个未占用的分组名称";
  if (existingChannelNames) {
    for (const existing of existingChannelNames) {
      if (existing.toLowerCase() === lower) return "主站已有仅大小写不同的同名渠道分组，请换一个名称";
    }
  }
  return null;
}

export function validateChannelGroupDescription(raw: string): string | null {
  if (INVALID_CONTROL_CHAR_RE.test(String(raw ?? ""))) return "分组说明不能包含控制字符";
  if ([...String(raw ?? "").trim()].length > MAX_CHANNEL_GROUP_DESC_LEN) {
    return `分组说明不能超过 ${MAX_CHANNEL_GROUP_DESC_LEN} 个字符`;
  }
  return null;
}

export function buildCreateChannelGroupPlan(
  input: {
    nameText: string;
    priceText: string;
    descriptionText: string;
    defaultUsable: boolean;
  },
  sellRate: number,
  existingNames?: Set<string>,
  existingChannelNames?: Iterable<string>,
): CreateChannelGroupPlan {
  const errors: string[] = [];
  const name = String(input.nameText ?? "").trim();
  const nameErr = validateNewChannelGroupName(name, existingNames, existingChannelNames);
  if (nameErr) errors.push(nameErr);

  const description = String(input.descriptionText ?? "").trim();
  const descErr = validateChannelGroupDescription(input.descriptionText);
  if (descErr) errors.push(descErr);

  const parsedPrice = parsePositiveNumber(input.priceText);
  let publicRatio: number | null = null;
  let publicPriceCny: number | null = null;
  if (parsedPrice == null) {
    errors.push("公开价须为大于 0 的数字");
  } else {
    publicRatio = ratioFromPriceCny(parsedPrice, sellRate);
    if (publicRatio == null) {
      errors.push(`公开价折算倍率超出允许范围（须大于 0 且不超过 ${MAX_WRITABLE_RATIO}）`);
    } else {
      publicPriceCny = priceFromRatio(publicRatio, sellRate);
    }
  }

  return {
    name,
    publicRatio,
    publicPriceCny,
    description,
    defaultUsable: Boolean(input.defaultUsable),
    errors,
  };
}

const REVERTIBLE_CHANGE_TARGETS = new Set<GroupPricingChange["target"]>([
  "public",
  "override",
  "channel_group_visibility",
]);

// 仅当不是删除记录且存在已实际写入的白名单可恢复变更时，才允许发起恢复。
export function hasRevertibleChanges(rev: GroupPricingRevision): boolean {
  if (rev.kind === "delete_channel_group") return false;
  if (rev.status !== "applied" && rev.status !== "partial") return false;
  return rev.changes.some((ch) => REVERTIBLE_CHANGE_TARGETS.has(ch.target) && ch.applied === true);
}
