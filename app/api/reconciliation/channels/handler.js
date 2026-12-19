import { selectOwnStation } from "../../../../server/stations.js";
import { createReconciliationModule } from "../../../../server/reconciliation.js";
import { startChannelOnboarding } from "../../../../server/channel-onboarding.js";
import { createChannelProfitModule } from "../../../../server/channel-profit.js";
import { connectionDiagnostic } from "../../../../lib/connection-test.js";

// 渠道的选 Key / 解绑（K2c）。登录由路由那一层包好；这一层只管请求格式、错误码和模块的接线，方便单独测
// operation：options（GET，?ownStationId=）/ key-usage（GET，?ownStationId=&channelId=&upstreamStationId=&tokenId=：绑定、换 Key 的小窗口里选中一把 Key 时查
// 「这个渠道最近 24 小时有收入、这把 Key 一点用量都没有」，只读，返回 { checked, idle }，查不到不报错）/ stop / select-key（POST，手选也要核对渠道实际使用的 Key）
export async function handleChannelProfitRequest(request, rt, operation) {
  let body = {};
  const search = new URL(request.url).searchParams;
  const readOnly = operation === "options" || operation === "key-usage";
  if (!readOnly) {
    try { body = await request.json(); } catch { return Response.json({ error: "页面已过期，请刷新后重新打开", code: "INVALID_REQUEST" }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "页面已过期，请刷新后重新打开", code: "INVALID_REQUEST" }, { status: 400 });
  }
  const ownStationId = String((readOnly ? search.get("ownStationId") : body.ownStationId) || "");
  if (!ownStationId) return Response.json({ error: "请先设置自营站点", code: "OWN_STATION_UNSET" }, { status: 400 });
  const { conflict } = selectOwnStation(rt);
  if (conflict) return Response.json(conflict, { status: 409 });
  try {
    // 接入向导和对账模块没起来时先起（和别的接口一样按需起）
    rt.reconciliation ||= createReconciliationModule(rt);
    if (operation === "key-usage") {
      return Response.json(await rt.reconciliation.checkKeyUsage({ ownStationId, channelId: search.get("channelId"), upstreamStationId: search.get("upstreamStationId"), tokenId: search.get("tokenId") }));
    }
    if (!rt.channelOnboarding) await startChannelOnboarding(rt);
    const module = rt.channelProfit ||= createChannelProfitModule(rt);
    const result = operation === "options" ? await module.options(ownStationId, { force: search.get("force") === "true" })
      : operation === "select-key" ? await module.selectKey({ ownStationId, channelId: body.channelId, upstreamStationId: body.upstreamStationId ?? null, tokenId: body.tokenId,
        ...(body.changeMode !== undefined && { changeMode: body.changeMode }), ...(body.effectiveAtMs !== undefined && { effectiveAtMs: body.effectiveAtMs }),
        ...(body.expectedRuleId !== undefined && { expectedRuleId: body.expectedRuleId }) })
      : await module.stop({ ownStationId, channelIds: body.channelIds, ...(body.expectedRuleId !== undefined && { expectedRuleId: body.expectedRuleId }) });
    return Response.json(result);
  } catch (error) {
    // 原文可能回显令牌：脱敏以后再给（和接入向导的接口一个做法）
    const upstreamId = readOnly ? search.get("upstreamStationId") : body.upstreamStationId;
    const stations = [rt.store?.get?.(ownStationId), upstreamId && rt.store?.get?.(upstreamId),
      ...(rt.store?.list?.({ includeUnmonitored: true }) || [])];
    const reason = connectionDiagnostic(error?.message || "操作没完成，请稍后再试", stations);
    return Response.json({ error: reason, code: error?.code || "CHANNEL_PROFIT_FAILED" }, { status: 400 });
  }
}
