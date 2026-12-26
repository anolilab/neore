import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { walkPath } from "../../agent/branch-rows";
import type { HostReplyReason } from "./reply";

/**
 * A prompt that was saved but that its agent never took: the computer was gone, or its app stopped, before the turn began. The failed reply under it says so
 * (`providerMetadata.neore.unreceived`), because the stream that knew is swept after a week. A saved session of the agent does not hold such a prompt, so a new
 * session must not be opened from it as if it did (`switch.ts#nativePlanFor`): the agent would go on with older work.
 */
type HostState = Doc<"persistentStreams">["hostState"];

/**
 * Whether a turn that ended for `reason` never reached the agent. `accepted`: the computer did not take it. `received`: the computer had it and no word of the
 * agent came before the cut, so it may have been held for a session that never opened; told as not taken, since the other way round loses the prompt. An end
 * the computer itself reports as `failed` after it took the turn is the agent's own failure.
 */
export const isUnreceived = (hostState: HostState, reason: HostReplyReason): boolean => {
    const wasCutOff = reason === "interrupted" || reason === "timeout";

    return (hostState === "accepted" && (wasCutOff || reason === "failed")) || (hostState === "received" && wasCutOff);
};

/** A turn saves one reply row; more than these after a prompt is no prompt left unanswered. */
const ROWS_AFTER_PROMPT = 5;

/** Whether the last prompt on the path that ends at `leaf` was never taken by its agent. */
export const isLastPromptUnreceived = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, leaf: Doc<"messages">): Promise<boolean> => {
    const { rows } = await walkPath(ctx, threadId, leaf, { limit: ROWS_AFTER_PROMPT });

    for (const row of rows) {
        const { role } = (row.message ?? {}) as { role?: string };

        if (role === "user") {
            return false;
        }

        if (role === "assistant") {
            return (row.providerMetadata as { neore?: { unreceived?: unknown } } | undefined)?.neore?.unreceived === true;
        }
    }

    return false;
};
