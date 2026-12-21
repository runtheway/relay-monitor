import { selectOwnStation } from "../../../../server/stations.js";
import { CHANNEL_HEALTH_ACTION_ID } from "../../../../lib/channel-health.js";
import { errorCodeOf, errorText } from "../../../../lib/error-copy.js";
import { validAccessTokenScope } from "../../../../lib/access-token-scopes.js";
import { actionRecord, CHANNEL_ACTION_MAX } from "../../../../server/channel-health-actions.js";
import { CHANNEL_HEALTH_RECORD_LIMIT } from "../../../../server/channel-health-store.js";

const stationIdPattern = /^[A-Za-z0-9_-]{1,32}$/;
const incidentPattern = /^failing:(?:upstream|key):[a-f0-9]{32}$/;
const channelId = (value) => Number.isInteger(value) && value > 0 && value <= 2147483647;
const isActionId = (value) => typeof value === "string" && CHANNEL_HEALTH_ACTION_ID.test(value);
const validUsername = (value) => typeof value === "string" && value.length > 0 && value === value.trim();
const invalid = () => Response.json({ error: "渠道操作请求无效", code: "INVALID_REQUEST" }, { status: 400 });
const notFound = () => Response.json({ error: "找不到这个站点或渠道操作", code: "NOT_FOUND" }, { status: 404 });

export function actionFailure(error) {
  const code = errorCodeOf({ code: error.code }, "OWN_STATION_UNAVAILABLE");
  const scope = validAccessTokenScope(error.scope);
  const status = error.status ?? (["ACCESS_TOKEN_SCOPE_DENIED", "ACCESS_TOKEN_LEGACY_RETIRED", "ADMIN_AUTH_DENIED", "UPSTREAM_AUTH_DENIED"].includes(code) ? 403 : 409);
  return Response.json({ code, error: errorText({ code }), ...(scope ? { scope } : {}) }, { status });
}

export function resolutionInput(body) {
  const { actionId, observedStatus, confirmed } = body;
  const disposition = typeof body.disposition === "string" ? body.disposition.trim() : "";
  if (body.action !== "resolve" || confirmed !== true || !isActionId(actionId) || !channelId(body.channelId)
      || ![1, 2, 3].includes(observedStatus) || !disposition || [...disposition].length > 500
      || Object.keys(body).some((key) => !["ownStationId", "action", "actionId", "channelId", "observedStatus",
        "disposition", "confirmed"].includes(key))) return null;
  return { actionId, channelId: body.channelId, observedStatus, disposition };
}

export async function handleChannelHealthActions(request, rt, operation, actor) {
  const service = rt.channelHealth;
  if (!service) return actionFailure({ code: "NOT_READY", status: 503 });
  const query = new URL(request.url).searchParams;
  let body;
  if (operation !== "list") {
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return invalid();
    body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
  }
  const stationId = body ? body.ownStationId : query.get("ownStationId");
  if (typeof stationId !== "string" || !stationIdPattern.test(stationId)) return invalid();
  const { station, conflict } = selectOwnStation(rt);
  if (conflict) return Response.json(conflict, { status: 409 });
  if (station?.id !== stationId) return notFound();
  const configured = rt.store.auth?.username;
  if (!validUsername(actor) || !validUsername(configured) || actor !== configured) {
    return actionFailure({ code: "PERMISSION_DENIED", status: 403 });
  }
  const ctx = service.context(stationId);
  if (operation === "execute" && body.action === "resolve") {
    const input = resolutionInput(body);
    if (!input) return invalid();
    try {
      const source = ctx ?? { station, sourceId: await service.store.actionSource(stationId, input.actionId) };
      return Response.json(await service.actions.resolve(source, input, actor));
    } catch (error) {
      return actionFailure(error);
    }
  }
  if (!ctx) return actionFailure({ code: "CATALOGUE_UNVERIFIED" });

  if (operation === "list") {
    const id = query.get("actionId"), before = query.get("cursor");
    if (id !== null) {
      if (!isActionId(id) || before !== null) return invalid();
      const row = await service.store.getAction(ctx.sourceId, id);
      if (row?.status === "pending") await service.actions.history(ctx, [row]);
      return row ? Response.json({ action: actionRecord(row) }) : notFound();
    }
    const cursor = before === null ? null : /^(\d{1,15}):(.+)$/.exec(before);
    if (before !== null && (!cursor || !isActionId(cursor[2]))) return invalid();
    const limit = CHANNEL_HEALTH_RECORD_LIMIT;
    const pageOptions = {
      limit: limit + 1, cursor: cursor && { createdAtMs: Number(cursor[1]), id: cursor[2] },
    };
    const rows = await service.actions.history(ctx, await service.store.listActions(ctx.sourceId, pageOptions));
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return Response.json({ items: page.map(actionRecord), nextCursor: rows.length > limit ? `${last.createdAtMs}:${last.id}` : null });
  }
  if (operation === "execute") {
    const { previewHash, confirmed, intentVerified, windowVerified } = body;
    if (confirmed !== true || typeof previewHash !== "string" || !previewHash || previewHash.length > 4096
        || ("intentVerified" in body || "windowVerified" in body) && (intentVerified !== true || windowVerified !== true)
        || Object.keys(body).some((key) => !["ownStationId", "previewHash", "confirmed", "intentVerified", "windowVerified"].includes(key))) return invalid();
    return service.actions.execute(ctx, previewHash, actor, { intentVerified, windowVerified })
      .then((result) => Response.json(result), actionFailure);
  }
  const { action, channelIds, incidentId } = body;
  if (Object.keys(body).some((key) => !["ownStationId", "action", "channelIds", "incidentId"].includes(key))) return invalid();
  if (incidentId !== undefined) {
    if (action !== "drain" || channelIds !== undefined || typeof incidentId !== "string" || !incidentPattern.test(incidentId)) return invalid();
  } else if ((action !== "drain" && action !== "restore") || !Array.isArray(channelIds) || !channelIds.length
      || channelIds.length > (action === "restore" ? 1 : CHANNEL_ACTION_MAX) || !channelIds.every(channelId)
      || new Set(channelIds).size !== channelIds.length) return invalid();
  return service.actions.preview(ctx, { action, incidentId, channelIds: channelIds?.toSorted((a, b) => a - b) }, actor)
    .then((result) => Response.json(result), actionFailure);
}
