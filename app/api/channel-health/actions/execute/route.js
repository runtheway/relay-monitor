import { withAuth } from "../../../../../lib/api.js";
import { handleChannelHealthActions } from "../handler.js";

export const POST = withAuth((request, rt, _params, session) => handleChannelHealthActions(request, rt, "execute", session?.u));
