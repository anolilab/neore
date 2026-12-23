/** The pause check of the chat's HTTP routes, which run on the thread owner's shard. */
import { internal } from "../../_generated/internal";
import type { HttpActionCtx } from "lunorash/server";

import { callOnShard } from "../../lib/cross-shard";
import { PAUSED_CODE } from "./paused-code";
import { pausedMessage } from "./pause-scope";

/** The refusal of a send that would start something paused, or `undefined`. */
export const pausedSendRefusal = async (
    context: Pick<HttpActionCtx, "runQuery">,
    args: { botId?: string; threadId?: string; userId: string },
): Promise<Response | undefined> => {
    const onThread = await context.runQuery(internal.chat.pause_scope.pauseScopeForSend, args);
    let scope = onThread?.scope;

    // A collaborator's own pause of everything lives on their shard, not the owner's this route runs on.
    if (scope === undefined && onThread?.ownThread === false) {
        const own = await callOnShard(internal.chat.pause_scope.pauseScopeForSend, { userId: args.userId }, { shardKey: args.userId });

        scope = own?.scope;
    }

    return scope === undefined ? undefined : Response.json({ code: PAUSED_CODE, error: PAUSED_CODE, message: pausedMessage(scope) }, { status: 409 });
};
