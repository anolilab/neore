/** The live sign-in check for an action, which has no database (`lib/live-sign-in.ts`). */
import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { requireLiveSignIn } from "./lib/live-sign-in";

/** Takes no caller: an action's query runs as the action's own. */
export const checkLiveSignIn = internalQuery
    .input({})
    .output(v.null())
    .query(async ({ ctx }) => {
        await requireLiveSignIn(ctx);

        return null;
    });
