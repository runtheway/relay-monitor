import { BRAND } from "../lib/brand.js";
import { CHANNEL_HEALTH_ALERT_RULES, DEFAULT_RULES } from "../lib/alert-rules.js";
import { channelsForEvent } from "../lib/alerts.js";
import { redactDiagnostic } from "../lib/connection-test.js";
import { aggregateChannelHealth, channelHealthGroupMembers } from "./channel-health-view.js";

const [autoDisabled, probeFailed, recovered] = CHANNEL_HEALTH_ALERT_RULES;
const isProbeFailure = (item) => item.channelStatus === 1 && item.failedModelCount > 0;
const isAutoDisabled = (item) => item.healthState === "auto_disabled";
const alertName = (name, station) => Array.from(
  redactDiagnostic(String(name ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim(), station)
).slice(0, 40).join("");

export async function reconcileChannelHealthAlerts(rt, repository, notify, sourceId, items, now, { enabled, removedGroups }) {
  const ruleId = `ch_health:${sourceId.toString("hex").slice(0, 22)}`;
  const previous = new Map((await repository.listAlertStates(ruleId)).map((row) => [row.event_code, row]));
  const rules = rt.store.rules || DEFAULT_RULES;
  const cooldown = (rules.renotifyHours ?? DEFAULT_RULES.renotifyHours) * 3600000;
  const members = channelHealthGroupMembers(items), recoveredItems = new Map(), sends = [];
  const targetsFor = (rule) => rules[rule.key] === false ? [] : channelsForEvent(rt.store.channels, rules, rule.ev);
  function queue(rule, { level, items: affected }, channels, event) {
    const ids = affected.slice(0, 12).map(({ channelId, name, upstream }) => {
      const label = alertName(name, upstream && rt.store.get(upstream.id));
      return label ? `${label}(#${channelId})` : `#${channelId}`;
    }).join("、");
    const upstream = level === "upstream" ? affected[0].upstream : null;
    const upstreamName = upstream ? alertName(upstream.name, rt.store.get(upstream.id)) : "";
    const modelCount = rule === probeFailed ? new Set(affected.flatMap((item) => item.failedModels)).size : 0;
    sends.push({ channels, event, title: `【${BRAND.name}告警】${rule.text}`,
      body: [upstreamName ? `上游：${upstreamName}` : "", `影响渠道：${ids}（共 ${affected.length} 个）`,
        modelCount ? `影响模型：${modelCount} 个` : "", BRAND.notificationSignature].filter(Boolean).join("\n") });
  }

  for (const [rule, matches] of [[autoDisabled, isAutoDisabled], [probeFailed, isProbeFailure]]) {
    const prefix = `${rule.ev}:`, targets = targetsFor(rule);
    const active = [...previous.keys()].filter((key) => key.startsWith(prefix) && previous.get(key).active);
    const groups = enabled ? aggregateChannelHealth(items.filter(matches), active.map((key) => key.slice(prefix.length))) : [];
    const live = new Set();
    for (const group of groups) {
      // event_code 最长 64 字符，事件名和分组都用固定长度内部标识。
      const code = prefix + group.id;
      live.add(code);
      const earlier = previous.get(code);
      const firstSeenAt = earlier?.active ? Number(earlier.first_seen_at) : now;
      const lastNotifiedAt = earlier?.active && earlier.last_notified_at != null ? Number(earlier.last_notified_at) : null;
      if (lastNotifiedAt != null && (!cooldown || now - lastNotifiedAt < cooldown)) continue;
      if (!targets.length && earlier?.active) continue;
      const state = { active: true, firstSeenAt, lastSeenAt: now, lastNotifiedAt, recoveredAt: null };
      if (targets.length) queue(rule, group, targets, { code, state });
      else await repository.setAlertState(ruleId, code, state);
    }
    for (const code of active) {
      if (live.has(code)) continue;
      const earlier = previous.get(code);
      const groupId = code.slice(prefix.length);
      const group = members.get(groupId);
      const removed = removedGroups.has(groupId);
      // 暂停定时探测时仍清理已移出清单的事件，不推送新的告警或恢复。
      if (!enabled && group && !removed) continue;
      if (group?.items.some((item) => isAutoDisabled(item) || isProbeFailure(item))) continue;
      const successful = removed ? [] : (group?.items || []).filter((item) => item.channelStatus === 1 && item.lastSuccessAt >= Number(earlier.first_seen_at));
      // New API 恢复启用后等一次成功测活，周期尚未到时保留原告警。
      if (!removed && !successful.length && group?.items.some((item) => item.channelStatus === 1)) continue;
      await repository.setAlertState(ruleId, code, { active: false, firstSeenAt: Number(earlier.first_seen_at), lastSeenAt: now,
        lastNotifiedAt: earlier.last_notified_at, recoveredAt: successful.length ? now : null });
      if (earlier.last_notified_at != null) for (const item of successful) recoveredItems.set(item.channelId, item);
    }
  }
  const recoveryTargets = targetsFor(recovered);
  if (recoveryTargets.length) {
    for (const group of aggregateChannelHealth([...recoveredItems.values()])) queue(recovered, group, recoveryTargets);
  }
  await Promise.all(sends.map(async ({ channels, title, body, event }) => {
    try {
      const results = await notify(channels, title, body);
      if (event && results.some(({ ok }) => ok === true)) event.state.lastNotifiedAt = now;
    } finally {
      if (event) await repository.setAlertState(ruleId, event.code, event.state);
    }
  }));
}

export async function notifyBalance(rt, notify, items, planId) {
  const rules = rt.store.rules || DEFAULT_RULES;
  if (rules.onExhaust === false) return;
  const targets = channelsForEvent(rt.store.channels, rules, "exhaust");
  if (!targets.length) return;
  const gaps = (pairs) => pairs.map(({ group, model, level }) => `${alertName(group)} / ${alertName(model)}（${level === "verified" ? "有备用" : level === "none" ? "无备用" : "待核实"}）`).join("、") || "待核实";
  const lines = items.map((item) => {
    const stopped = item.state === "confirmed" || item.state === "resolved" && item.observedStatus !== 1;
    const status = item.state === "unconfirmed" ? "状态待核实" : stopped ? "已停用" : "未停用";
    const actual = item.state === "resolved" && !item.actualGaps.length ? status : `${gaps(item.actualGaps)}，${status}`;
    return `渠道 #${item.channelId} 计划 ${gaps(item.plannedGaps)}，实际 ${actual}`;
  });
  await notify(targets, `【${BRAND.name}告警】上游额度耗尽`,
    [`计划 ${planId}`, ...lines, "停用最后一路会返回 503，并断开被停渠道的活跃 WebSocket"].join("\n"));
}
