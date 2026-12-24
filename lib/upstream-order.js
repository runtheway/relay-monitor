// 上游列表的默认排法（纯函数，不依赖 React；表格和手机卡片用同一个）。从上到下五组：
//   0 已置顶关注（pinned，且不在最底）：组内先紧急（用完/读不到/红色需处理），再按可用小时短、花费体量高、余额多、名字；
//   1 要马上动手的（未降权的用完、读不到、红色需处理）：先用完、再读不到、再红色需处理（同类按花费体量从高到低，再按名字）；
//   2 正在花钱的（未降权且余额读得到）：3 天以内（≤72 小时）按剩余小时从短到长防断流；3 天以上按有效花费体量 max(今日花费, 日均花费) 从高到低突出主力（跨零点今日归零时不失真），再按剩余小时和名字；
//   3 最近没在花钱的或已停用降权的（demoted，含渠道全禁用/零消耗空站/无今日花费的残余零头）：按余额从多到少（人民币金额）；
//   4 最底下：自营站点、不再续费的（按名字）。
// 小时现算、不舍入：后台的可用天数舍到 0.1 天，差几个小时的上游会并列，并列就只剩名字顺序，一直不变。
const HOUR_MS = 3600 * 1000;
const URGENT_HOURS = 72;
const byName = (a, b) => String(a.name ?? "").localeCompare(String(b.name ?? ""), "zh-CN");
const spendWeight = (item) => Math.max(Number(item.todayCny) || 0, Number(item.burnCny) || 0);
const bySpendDesc = (a, b) => spendWeight(b) - spendWeight(a);

// item：{ id, name, pinned（置顶关注）, demoted（无启用渠道/零消耗空站等降权）, bottom（自营站点或不再续费）,
//         red（挂着红色需处理）, empty（余额用完）, unreadable（读不到余额）,
//         remaining（余额，美元额度）, burnPerDay（日均花费，同一单位；没在花钱是 0 或 null）,
//         cny（页面上显示的人民币余额）, todayCny（今日花费人民币，可选）, burnCny（日均花费人民币，可选）, endAt（包月的到期时间戳，没有是 null）}
export function hoursLeft(item, now) {
  if (item.endAt != null) return Math.max(0, (Number(item.endAt) - now) / HOUR_MS);
  if (!item.unreadable && !item.empty && Number(item.remaining) > 0 && Number(item.burnPerDay) > 0) return (Number(item.remaining) / Number(item.burnPerDay)) * 24;
  return null;
}

export function upstreamGroupOf(item, now) {
  if (item.bottom) return 4;
  if (item.pinned) return 0;
  if (item.demoted) return 3;
  if (item.empty || item.unreadable || item.red) return 1;
  return hoursLeft(item, now) != null ? 2 : 3;
}

const urgency = (item) => (item.empty ? 0 : item.unreadable ? 1 : item.red ? 2 : 3);

export function orderUpstreams(items, now) {
  const rank = new Map(items.map((item) => [item.id, { group: upstreamGroupOf(item, now), hours: hoursLeft(item, now) }]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.id), rb = rank.get(b.id);
    if (ra.group !== rb.group) return ra.group - rb.group;
    if (ra.group === 0) {
      const ua = urgency(a), ub = urgency(b);
      if (ua !== ub) return ua - ub;
      if (ra.hours != null && rb.hours != null && ra.hours !== rb.hours) return ra.hours - rb.hours;
      if ((ra.hours != null) !== (rb.hours != null)) return ra.hours != null ? -1 : 1;
      return bySpendDesc(a, b) || (Number(b.cny) || 0) - (Number(a.cny) || 0) || byName(a, b);
    }
    if (ra.group === 1) return urgency(a) - urgency(b) || bySpendDesc(a, b) || byName(a, b);
    if (ra.group === 2) {
      const aUrgent = ra.hours <= URGENT_HOURS, bUrgent = rb.hours <= URGENT_HOURS;
      if (aUrgent !== bUrgent) return aUrgent ? -1 : 1;
      if (!aUrgent && !bUrgent) {
        const diff = bySpendDesc(a, b);
        if (diff !== 0) return diff;
      }
      return ra.hours - rb.hours || byName(a, b);
    }
    if (ra.group === 3) return (Number(b.cny) || 0) - (Number(a.cny) || 0) || byName(a, b);
    return byName(a, b);
  });
}
