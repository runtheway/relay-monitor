import { withAuth, json } from "../../../lib/api.js";

export const GET = withAuth(async (_, rt) => json(rt.exchange.status()));
export const POST = withAuth(async (_, rt) => json(await rt.exchange.refresh()));
