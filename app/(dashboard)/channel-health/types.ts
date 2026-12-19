import type { Level } from "../../components/status";
import { COPY } from "./copy";

export type HealthState =
  | "auto_disabled"
  | "failing"
  | "slow"
  | "needs_model"
  | "healthy"
  | "unknown"
  | "paused"
  | "disabled";

export type ChannelUpstream = { id: string; name: string };
export type ChannelRunway = { days: number | null; level?: string; state?: string } | null;

export type ChannelModelRow = {
  model: string;
  healthState: HealthState;
  reasonCode: string | null;
  reasonDetail?: string | null;
  latencyMs: number | null;
  observedAtMs: number | null;
  availability24h: number | null;
  heartbeat: string;
};

export type ChannelHealthItem = {
  channelId: number;
  name: string;
  channelStatus: number;
  statusTime: number | null;
  autoBan: boolean | null;
  healthState: HealthState;
  reasonCode: string | null;
  reasonDetail?: string | null;
  effectiveModel: string | null;
  effectiveModels: string[];
  modelSource: "custom" | "newapi" | "auto" | "allowlist" | null;
  autoEnabled: boolean;
  customTestModels: string[];
  failedModels: string[];
  modelCount: number;
  failedModelCount: number;
  latencyMs: number | null;
  observedAtMs: number | null;
  availability24h: number | null;
  heartbeat: string;
  models?: ChannelModelRow[];
  upstream: ChannelUpstream | null;
  runway: ChannelRunway;
  attribution: { upstreamAccountId: string; sharedKeyId: string | null } | null;
  consoleDrained?: boolean;
  restoreActionId?: string | null;
  monitored?: boolean;
  balanceEnabled?: boolean;
  allowLastRoute?: boolean;
  balanceVersion?: string;
  blockedCode?: string | null;
  canRestore?: boolean;
};

export type ChannelBalanceConfigResponse = {
  channelId?: number;
  balanceEnabled: boolean;
  allowLastRoute: boolean;
  balanceVersion: string;
  blockedCode?: string | null;
  canRestore?: boolean;
  restoreActionId?: string | null;
};

export type ChannelHealthIncident = {
  id: string;
  level: "upstream" | "key";
  healthState: "auto_disabled" | "failing";
  channelCount: number;
  channelIds: number[];
  upstream: ChannelUpstream | null;
};

export type ChannelHealthListResponse = {
  asOf: number;
  catalogueSyncedAt: number;
  heartbeatStartMs: number;
  heartbeatStepMs: number;
  monitoredCount?: number;
  totalCandidateCount?: number;
  upstreams?: ChannelUpstream[];
  actionsSummary?: { drainableCount: number; restorableCount: number };
  summary: Record<string, number>;
  incidents: ChannelHealthIncident[];
  items: ChannelHealthItem[];
  nextCursor: string | null;
};

export type ChannelHealthCandidate = {
  channelId: number;
  name: string;
  channelStatus: number;
  upstream: ChannelUpstream | null;
  modelCount: number;
  customModelCount: number;
  monitored: boolean;
};

export type ChannelHealthCandidatesResponse = {
  asOf: number;
  catalogueSyncedAt: number;
  items: ChannelHealthCandidate[];
};

export type ModelHealthSummary = {
  model: string;
  healthState: HealthState;
  reasonCode: string | null;
  reasonDetail?: string | null;
  latencyMs: number | null;
  observedAtMs: number | null;
  availability: number | null;
};

export type HealthSeriesPoint = {
  slotMs: number;
  observedAtMs: number;
  latencyMs: number | null;
  outcome: number;
  reasonCode: string | null;
};

export type HealthAttemptRecord = {
  channelId: number;
  triggerKind: number;
  slotMs: number;
  attemptNo: number;
  observedAtMs: number;
  model: string;
  outcome: number;
  latencyMs: number | null;
  reasonCode: string | null;
  reasonDetail?: string | null;
};

export type ChannelHealthDetailResponse = {
  asOf: number;
  range: "24h" | "7d";
  startMs: number;
  summary: Omit<ChannelHealthItem, "availability24h" | "heartbeat">;
  supportedModels: string[];
  maxModels: number;
  modelSummaries: ModelHealthSummary[];
  series: HealthSeriesPoint[];
  observedSlots: number;
  successfulSlots: number;
  availability: number | null;
  records: HealthAttemptRecord[];
  nextCursor: string | null;
};

export type ChannelHealthSettings = {
  channelHealthEnabled: boolean;
  channelHealthIntervalMinutes: number;
  channelHealthTimeoutMs: number;
  channelHealthSlowMs: number;
  channelHealthProbeUserId: string | null;
};

export type ChannelActionKind = "drain" | "restore";
export type ChannelCoverageLevel = "covered_verified" | "covered_unprobed" | "uncovered";
export type ChannelActionGapLevel = "verified" | "none" | "unknown";

export type ChannelActionGap = {
  group: string;
  model: string;
  level: ChannelActionGapLevel;
};

export type ChannelActionRetest = {
  model: string;
  success: boolean;
  startedAtMs: number;
  finishedAtMs: number;
  errorCode?: string | null;
};

export type ChannelActionResolution = {
  dutyOperator: string;
  sessionActor: string;
  observedStatus: number;
  disposition: string;
  resolvedAtMs: number;
};

export type ChannelActionPreviewItem = {
  channelId: number;
  name: string;
  channelStatus: number | null;
  eligible: boolean;
  code: string | null;
  blockedCode?: string | null;
  sourceActionId: string | null;
  requiredModels: string[];
  passedModels: string[];
};

export type ChannelActionCoverageRow = {
  group: string;
  model: string;
  level: ChannelCoverageLevel;
  affectedChannelIds: number[];
  backupChannelIds: number[];
};

export type ChannelActionPreviewResponse = {
  action: ChannelActionKind;
  previewHash: string | null;
  expiresAtMs: number | null;
  selectedChannelIds: number[];
  candidateCount: number;
  blockedCode: string | null;
  items: ChannelActionPreviewItem[];
  coverage: ChannelActionCoverageRow[];
};

export type ChannelActionProbeReceipt = {
  model: string;
  observedAtMs: number;
  outcome: number;
};

export type ChannelActionCoverageCounts = {
  covered_verified: number;
  covered_unprobed: number;
  uncovered: number;
};

export type ChannelActionItemRecord = {
  channelId: number;
  name: string;
  source?: string | null;
  reason?: string | null;
  fromStatus: number;
  toStatus: number;
  observedStatus: number | null;
  confirmedAtMs?: number | null;
  state: "not_sent" | "sending" | "confirmed" | "failed" | "unconfirmed";
  ack: "changed" | "unchanged" | "rejected" | "unknown" | null;
  code: string | null;
  blockedCode?: string | null;
  scope?: string | null;
  requiredModels: string[];
  probes: ChannelActionProbeReceipt[];
  coverageCounts: ChannelActionCoverageCounts | null;
  plannedGaps?: ChannelActionGap[] | null;
  actualGaps?: ChannelActionGap[] | null;
  retests?: ChannelActionRetest[] | null;
  resolution?: ChannelActionResolution | null;
};

export type ChannelActionRecord = {
  id: string;
  ownStationId: string;
  action: ChannelActionKind;
  actor: string;
  sourceActionId: string | null;
  status: "pending" | "confirmed" | "partial" | "unconfirmed" | "failed";
  createdAtMs: number;
  updatedAtMs: number;
  items: ChannelActionItemRecord[];
};

export type ChannelActionExecuteResponse = {
  action: ChannelActionRecord;
  catalogueRefreshed?: boolean;
};

export type ChannelActionResolveResponse = {
  action: ChannelActionRecord;
};

export type ChannelActionListResponse = {
  items: ChannelActionRecord[];
  nextCursor: string | null;
};

export function levelOfHealthState(state: string): Level {
  if (state === "failing" || state === "auto_disabled") return "crit";
  if (state === "slow" || state === "needs_model") return "warn";
  if (state === "healthy") return "good";
  return "muted";
}

export function levelOfOutcome(outcome: number): Level {
  if (outcome === 3) return "crit";
  if (outcome === 2) return "warn";
  if (outcome === 1) return "good";
  return "muted";
}

export function labelOfOutcome(outcome: number): string {
  if (outcome === 1) return COPY.stateLabel.healthy;
  if (outcome === 2) return COPY.stateLabel.slow;
  if (outcome === 3) return COPY.stateLabel.failing;
  return COPY.stateLabel.unknown;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

export function formatAvailability(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const pct = value * 100;
  return `${pct === 100 || pct === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function reasonLabel(code: string | null | undefined): string {
  if (!code) return "";
  return COPY.reasonText[code] || "";
}

export function describeChannelHealthError(err: unknown, fallback: string): string {
  if (!err || typeof err !== "object") return fallback;
  const e = err as { code?: string; status?: number; scope?: string; payload?: { code?: string; scope?: string } };
  const code = e.code || e.payload?.code || "";
  const scope = typeof e.scope === "string" && e.scope
    ? e.scope
    : typeof e.payload?.scope === "string" && e.payload.scope
      ? e.payload.scope
      : "";
  if (code === "ACCESS_TOKEN_SCOPE_DENIED" && scope) return COPY.actions.scopeMissingHint(scope);
  if (code) {
    const mapped = reasonLabel(code);
    if (mapped) return mapped;
  }
  const status = typeof e.status === "number" ? e.status : NaN;
  if (Number.isFinite(status) && COPY.httpError[status]) return COPY.httpError[status];
  return fallback;
}
