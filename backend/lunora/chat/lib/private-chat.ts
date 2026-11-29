/**
 * The chat checks of the tools that answer only in a chat that is the user's alone, kept apart from the tools and the
 * queries that use them so the step save (`private-tool-results.ts`, reached from `agent/messages.ts`) can run them too.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { threadSharedWithOthers } from "../../agent/live-grant";
import { isDeviceEligibleThread } from "../../devices/internal";
import { isThreadLocked } from "../../lib/thread-lock";
import type { WithheldReason } from "./person-tools";
import { isTypedChatKind } from "./typed-chat-kind";

/** Chats a sub-agent or a worker runs in (`sub-agents/`): what they post goes to the chat that started them, not here. */
const CHILD_RUN_TAGS: ReadonlySet<string> = new Set(["sub-agent", "worker"]);

/**
 * Why past chats may not be searched for an answer in `thread`, or `undefined` when they may: the chat is not the caller's
 * alone (grants read on the primary: a replica may not yet hold one made a moment ago), or it is a sub-agent's or worker's
 * chat, which passes that check but posts its result to the chat that started it, which others may read. Also re-read
 * when a `searchPastChats` result is saved (`private-tool-results.ts`).
 */
export const pastChatsRefusal = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Doc<"threads"> | null,
    userId: string,
    now: number,
): Promise<"background_run" | "not_private" | undefined> => {
    if (!thread || !isDeviceEligibleThread(thread, userId, await threadSharedWithOthers(ctx, thread._id, userId, now))) {
        return "not_private";
    }

    return (thread.tags ?? []).some((tag) => CHILD_RUN_TAGS.has(tag)) ? "background_run" : undefined;
};

/**
 * Why a chat is not the owner's alone, as a requested memory change needs it (`checkRequestedSource`), or `undefined` when
 * it is: locked; shared (an expired grant does not count; grants read on the primary); or anything else, `not_private`:
 * someone else's, public, a group, a messenger conversation, temporary or being deleted, or a chat an agent runs in. Also
 * re-read when a `remember` or `forget` result is saved (`private-tool-results.ts`).
 */
export const requestedChatRefusal = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Doc<"threads">,
    userId: string,
    now: number,
): Promise<WithheldReason | undefined> => {
    if (
        thread.userId !== userId ||
        thread.deleted === true ||
        thread.deletingAt !== undefined ||
        thread.isPublic === true ||
        thread.isTemporary === true ||
        thread.groupChat !== undefined ||
        thread.externalThreadId !== undefined ||
        thread.messengerConnectionId !== undefined ||
        // A tagged chat must be one a person types into (`isTypedChatKind`): a sub-agent's, worker's, task's, trigger's or eval's is not.
        ((thread.tags ?? []).length > 0 && !isTypedChatKind(thread))
    ) {
        return "not_private";
    }

    if (isThreadLocked(thread)) {
        return "locked";
    }

    return (await threadSharedWithOthers(ctx, thread._id, userId, now)) ? "shared" : undefined;
};
