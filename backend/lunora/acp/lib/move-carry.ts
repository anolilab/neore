import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { collectHandoffSource } from "../../agent/handoff-source";
import { pendingHandoffOf } from "./pending-handoff";

/**
 * Whether a move of this chat would hand the new session a conversation: a turn since the newest `/clear` (the first page of the path is enough to say so), or
 * a handoff it was given and has not been sent yet. The same answer the job gets from the handoff it builds (`switchForMove`, `carried !== ""`), read cheaply.
 */
export const carriesConversation = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<boolean> => {
    const leaf = await leafRowOf(ctx, thread);

    if (!leaf) {
        return false;
    }

    const source = await collectHandoffSource(ctx, thread._id, leaf, { maxPages: 1 });

    return source.turns.length > 0 || ((await pendingHandoffOf(ctx, thread)) ?? "") !== "";
};
