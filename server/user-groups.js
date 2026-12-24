// 用户为主的渠道分组消费。只在查看本模块时按需读取；不读取或写入对账账本。
import { createHash } from "node:crypto";
import { businessTimeZone, dayKeyInTz, dayStartInTz } from "../lib/business-time.js";
import { presetTimeRange } from "../lib/time-range.js";
import { stationQuotaUnit, queryOwnData, queryOwnFlow, queryOwnGroupRatios } from "../lib/providers.js";
import { OWN_RATE_LIMIT, ownRequestState } from "../lib/own-request-budget.js";

const HOUR = 3600000, HISTORY_TTL = 10 * 60000, PAGE_SIZE = 50;
const invalid = message => Object.assign(new Error(message), { code: "USER_GROUPS_RANGE_INVALID", status: 400 });

export function resolveUserGroupsWindow(input, now = Date.now(), tz = businessTimeZone()) {
  const preset = input.preset || "today";
  if (!["today", "yesterday", "7d", "month", "custom"].includes(preset)) throw invalid("请选择有效的消费时间范围。");
  const window = preset === "custom" ? { startMs: Number(input.startMs), endMs: Number(input.endMs) } : presetTimeRange(preset, { now, tz });
  if (!Number.isSafeInteger(window.startMs) || !Number.isSafeInteger(window.endMs) || window.startMs < 0 || window.startMs >= window.endMs || window.endMs > now
    || (preset === "custom" && window.endMs - window.startMs > 31 * 86400000)) throw invalid("请选择有效的起止时间，一次最多查询 31 天。");
  const live = preset !== "custom" && window.endMs >= now - 60000;
  if (preset === "custom" && (window.startMs % HOUR !== 0 || window.endMs % HOUR !== 0)) throw invalid("主站按小时汇总，自定义时间请选择整点；实时消费可选择今天、近 7 天或本月。");
  return { ...window, preset, tz, live };
}

// 保留原始额度再汇总；同组内的模型、渠道和 Key 只做加总，不重新乘倍率。
export function buildUserGroupPage({ directory, current = [], usage = [], flow = [], ready, live, segments = [{ usage, flow, live }], startMs, endMs, asOf, balanceAt, rate, paused, error = null, intervalMs, tz, preset,
  quotaPerUnit, ratios = null, ratiosAt = null, ratiosError = null }, input = {}) {
  const currentById = new Map(current.map(user => [Number(user.id), user]));
  const bySegment = segments.map(({ usage, flow, live }) => {
    const users = new Map();
    const userOf = (name) => {
      if (!users.has(name)) users.set(name, { quota: 0, requests: 0, assigned: 0, groups: new Map() });
      return users.get(name);
    };
    for (const row of usage) {
      const user = userOf(row.username ?? row.key);
      user.quota += row.quota ?? row.quotaUnits;
      user.requests += row.requests;
    }
    for (const row of flow) {
      const user = userOf(row.user), name = row.group || null;
      const group = user.groups.get(name) || { name, quota: 0, requests: 0 };
      group.quota += row.quotaUnits;
      group.requests += row.requests;
      user.assigned += row.quotaUnits;
      user.groups.set(name, group);
    }
    return { users, live };
  });
  const allRows = directory.filter(user => user.role < 10).map(user => {
    const previous = currentById.get(Number(user.id));
    const grouped = new Map(), gaps = new Map();
    let quota = 0, requests = 0, pending = false, confirmed = false;
    for (const { users, live } of bySegment) {
      const segment = users.get(user.username);
      if (!segment) continue;
      quota += segment.quota; requests += segment.requests;
      const gap = segment.quota - segment.assigned;
      pending ||= gap < 0 || live && gap !== 0;
      // 实时分组领先总额时只暂缓这一段，已经核对过的历史分组仍可筛选和汇总。
      if (gap < 0) {
        if (segment.quota > 0) gaps.set(true, (gaps.get(true) || 0) + segment.quota);
        continue;
      }
      confirmed = true;
      for (const [name, group] of segment.groups) {
        const total = grouped.get(name) || { name, quota: 0, requests: 0 };
        total.quota += group.quota; total.requests += group.requests;
        grouped.set(name, total);
      }
      if (gap > 0) gaps.set(live === true, (gaps.get(live === true) || 0) + gap);
    }
    const groups = [...grouped.values()].sort((a, b) => b.quota - a.quota || String(a.name).localeCompare(String(b.name)));
    const unclassified = gaps.get(false);
    if (unclassified != null) {
      const group = grouped.get(null);
      if (group) { group.quota += unclassified; group.requests = null; }
      else groups.push({ name: null, quota: unclassified, requests: null });
    }
    if (gaps.has(true)) groups.push({ name: null, quota: gaps.get(true), requests: null, pending: true });
    const hasGroups = ready && (confirmed || (!pending && quota === 0));
    return { id: user.id, username: user.username, disabled: user.status !== 1, big: user.status === 1 && previous?.big === true,
      balanceUsd: user.quotaUsd ?? previous?.balanceUsd ?? null, days: previous?.days ?? null, runwayState: previous?.runwayState ?? "unknown",
      total: ready ? quota / quotaPerUnit : null, requests: ready ? requests : null, pending: ready && pending,
      groups: !hasGroups ? null : groups.map(group => {
        const special = group.name == null ? null : ratios?.overrides[user.group]?.[group.name] ?? null;
        const ratio = special ?? (group.name == null ? null : ratios?.base[group.name] ?? null);
        return { name: group.name, amount: group.quota / quotaPerUnit, requests: group.requests, ratio,
          ratioSource: ratio == null ? null : special != null ? "user" : "group",
          share: quota > 0 ? group.quota / quota : 0, pending: group.pending === true };
      }) };
  }).filter(user => !user.disabled || user.total > 0);
  const groupNames = [...new Set(allRows.flatMap(user => user.groups || []).filter(group => group.name != null).map(group => group.name))].sort((a, b) => a.localeCompare(b));
  const q = String(input.q || "").trim().toLowerCase(), group = input.channelGroup || "", sort = ["amount", "balance", "user"].includes(input.sort) ? input.sort : "amount", dir = input.dir === "asc" ? 1 : -1;
  const unclassified = input.unclassified === "1", filtered = unclassified || !!group;
  const matched = allRows.filter(user => user.username.toLowerCase().includes(q) && (input.active === "false" || user.total == null || user.total > 0))
    .map(user => ({ ...user, shownGroups: user.groups?.filter(item => !filtered || (unclassified ? item.name == null && !item.pending : item.name === group)) ?? null }))
    .filter(user => !filtered || user.shownGroups?.length)
    .map(user => ({ ...user, shownAmount: !ready ? null : !filtered ? user.total : user.shownGroups.reduce((sum, item) => sum + item.amount, 0) }));
  matched.sort((a, b) => {
    if (sort === "user") return a.username.localeCompare(b.username) * dir;
    const av = sort === "balance" ? a.balanceUsd : a.shownAmount, bv = sort === "balance" ? b.balanceUsd : b.shownAmount;
    return av == null || bv == null ? Number(av == null) - Number(bv == null) || a.id - b.id : (av - bv) * dir || a.id - b.id;
  });
  const pages = Math.max(1, Math.ceil(matched.length / PAGE_SIZE)), page = Math.min(pages, Math.max(1, Math.floor(Number(input.page)) || 1));
  const selected = allRows.find(user => Number(user.id) === Number(input.user));
  return { preset, startMs, endMs, asOf, balanceAt, rate, tz, paused, error, ratiosAt, ratiosError, starting: !ready, intervalMs, channelGroups: groupNames,
    hasUnclassified: allRows.some(user => user.groups?.some(item => item.name == null && !item.pending)), pendingUsers: allRows.filter(user => user.pending).length,
    selectedUser: selected ? { ...selected, shownAmount: selected.total, shownGroups: selected.groups } : null,
    summary: { users: matched.length, amount: ready ? matched.reduce((sum, user) => sum + (user.shownAmount || 0), 0) : null },
    list: { rows: matched.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: matched.length, page, pages, pageSize: PAGE_SIZE } };
}

export async function userGroupsPage(rt, { own, page, directory, ops, input, refresh = false, now = Date.now(), readers = { user: queryOwnData, flow: queryOwnFlow, ratios: queryOwnGroupRatios, unit: stationQuotaUnit } }) {
  const window = resolveUserGroupsWindow(input, now), midnight = dayStartInTz(dayKeyInTz(now, window.tz), window.tz);
  if (refresh && !window.live && !page.paused) await ops.refreshLive();
  const identity = createHash("sha256").update(JSON.stringify([own.id, own.baseUrl, own.userId, own.authVersion, own.accessToken])).digest("hex");
  if (rt._userGroups?.identity !== identity) rt._userGroups = { identity, entries: new Map() };
  const cache = rt._userGroups.entries, intervalMs = Math.max(30, rt.store.settings.refreshIntervalSec || 60) * 1000;
  const budget = needed => {
    const state = ownRequestState(own.baseUrl);
    if (state.broken || state.used + needed > Math.floor(OWN_RATE_LIMIT * .6)) throw Object.assign(new Error("busy"), { code: "USER_DATA_BUSY" });
  };
  const collect = (startMs, endMs, today) => {
    const key = `${startMs}|${today ? "today" : endMs}`, ttl = today ? intervalMs : HISTORY_TTL;
    let entry = cache.get(key);
    if (entry?.promise) return entry.promise;
    if (!refresh && entry && now - entry.at < ttl || page.paused) return Promise.resolve(entry || { data: null, error: page.paused ? "USER_DATA_DISABLED" : null });
    entry ||= { data: null, error: null, at: now };
    entry.at = now; cache.set(key, entry);
    entry.promise = (async () => {
      try {
        let usage, flow, at = now, cutoff = endMs;
        if (today) {
          const todayKey = dayKeyInTz(now, window.tz);
          const existing = rt._userOpsToday;
          const freshLive = existing && existing.stationId === own.id && existing.day === todayKey && existing.at >= now - intervalMs ? existing : null;
          let live = !refresh ? freshLive : null;
          if (!live) {
            const result = await ops.refreshLive();
            const current = rt._userOpsToday;
            if (result.skipped) {
              const reusable = current && current.stationId === own.id && current.day === todayKey && current.at >= now - Math.max(intervalMs * 3, 5 * 60000) ? current : null;
              if (!reusable) throw Object.assign(new Error("busy"), { code: "USER_DATA_BUSY" });
              live = reusable;
            } else {
              live = current;
            }
          }
          if (!live || live.stationId !== own.id || live.day !== todayKey || live.at < now - Math.max(intervalMs * 3, 5 * 60000)) {
            throw Object.assign(new Error("today unavailable"), { code: "USER_DATA_UNAVAILABLE" });
          }
          budget(1);
          usage = live.rows.filter(row => row.hourMs >= startMs); cutoff = live.at; at = live.at;
          flow = await readers.flow(own, startMs, cutoff, { includeQuotaUnits: true });
        } else {
          budget(2);
          [usage, flow] = await Promise.all([readers.user(own, startMs, endMs, "user", { includeQuotaUnits: true }), readers.flow(own, startMs, endMs, { includeQuotaUnits: true })]);
        }
        entry.data = { usage, flow, live: today, quotaPerUnit: await readers.unit(own), startMs, endMs: cutoff, at }; entry.error = null;
      } catch (error) { entry.error = error?.code || "USER_GROUPS_UNAVAILABLE"; }
      return entry;
    })().finally(() => { entry.promise = null; });
    // 不按用户、筛选条件建读取缓存，完整窗口共用一份；只保留最近用过的几个范围。
    if (cache.size > 8) for (const [oldKey, old] of cache) if (oldKey !== key && !old.promise) { cache.delete(oldKey); break; }
    return entry.promise;
  };
  // 跨今天的范围：历史部分缓存十分钟，今天单独刷新，避免每分钟重复读取整月。
  const reads = [];
  if (window.live && window.endMs > midnight) {
    if (window.startMs < midnight) reads.push(collect(window.startMs, midnight, false));
    reads.push(collect(Math.max(window.startMs, midnight), window.endMs, true));
  } else reads.push(collect(window.startMs, window.endMs, false));
  // 倍率独立缓存、独立失败：改设置后可刷新查看，既不重算消费，也不因读不到倍率隐藏金额。
  let ratioEntry = rt._userGroups.ratios;
  if (!page.paused && !ratioEntry?.promise && (refresh || !ratioEntry || now - ratioEntry.at >= intervalMs)) {
    ratioEntry ||= { data: null, asOf: null, error: null };
    rt._userGroups.ratios = ratioEntry; ratioEntry.at = now;
    ratioEntry.promise = (async () => {
      try { budget(1); ratioEntry.data = await readers.ratios(own); ratioEntry.asOf = now; ratioEntry.error = null; }
      catch { ratioEntry.data = null; ratioEntry.asOf = null; ratioEntry.error = "OWN_GROUP_RATIOS_UNAVAILABLE"; }
    })().finally(() => { ratioEntry.promise = null; });
  }
  const entries = await Promise.all(reads);
  await ratioEntry?.promise;
  // 余额可以比消费新；消费本身始终使用一整份缓存，不拼新总额和旧分组。
  const cached = rt._userOpsPageCache?.payload;
  const current = cached?.ownStationId === own.id ? cached : page;
  const liveDirectory = rt._userOpsDirectory?.stationId === own.id ? rt._userOpsDirectory : directory;
  const ready = !!liveDirectory && entries.every(entry => entry.data);
  const data = entries.map(entry => entry.data).filter(Boolean);
  return buildUserGroupPage({ quotaPerUnit: data.at(-1)?.quotaPerUnit, directory: liveDirectory?.users || [], current: current.users || [], segments: data, ready,
    live: window.live, preset: window.preset, startMs: window.startMs, endMs: ready ? data.at(-1).endMs : window.endMs,
    asOf: ready ? data.at(-1).at : null, balanceAt: liveDirectory?.at ?? page.balanceSyncedMs ?? null,
    rate: page.rate, paused: page.paused, error: entries.find(entry => entry.error)?.error || null, intervalMs, tz: window.tz,
    ratios: ratioEntry?.data, ratiosAt: ratioEntry?.asOf, ratiosError: ratioEntry?.error }, input);
}
