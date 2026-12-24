import { selectOwnStation } from "../../../../../server/stations.js";
import { withAuth, json } from "../../../../../lib/api.js";
import { OWN_STATION_UNSET } from "../../../../../lib/format.js";
import { ownRequestState } from "../../../../../lib/own-request-budget.js";
import { queryOwnUserBalance } from "../../../../../lib/providers.js";
import { USER_OPS } from "../../../../../server/user-ops.js";

export const POST = withAuth(async (request, rt, { id }) => {
  const userId = Number(id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return json({ code: "USER_NOT_FOUND" }, 404);
  const { station: own, conflict } = selectOwnStation(rt);
  if (conflict) return json(conflict, 409);
  if (!own) return json({ error: OWN_STATION_UNSET, code: "OWN_STATION_UNSET" }, 400);
  if (rt.store.settings?.userOpsEnabled === false) return json({ code: "USER_DATA_DISABLED" }, 403);
  const budget = ownRequestState(own.baseUrl);
  if (budget.broken || budget.used >= USER_OPS.BUDGET_MAX_USED) return json({ code: "USER_DATA_BUSY" }, 503);
  const balanceUsd = await queryOwnUserBalance(own, userId);
  if (balanceUsd == null) return json({ code: "USER_NOT_FOUND" }, 404);
  const readMs = Date.now();
  // 回写内存目录并失效页面缓存，确保关闭抽屉后用户表与抽屉保持一致
  const dir = rt._userOpsDirectory;
  if (dir?.stationId === own.id && Array.isArray(dir.users)) {
    const idx = dir.users.findIndex((user) => Number(user.id) === userId);
    if (idx >= 0) {
      const nextUsers = dir.users.slice();
      nextUsers[idx] = { ...nextUsers[idx], quotaUsd: balanceUsd };
      rt._userOpsDirectory = { ...dir, users: nextUsers, at: Math.max(dir.at || 0, readMs) };
      rt._userOpsPageCache = null;
    }
  }
  return json({ balanceUsd, readMs });
});
