/**
 * The write behind a context reset (`/clear`, `chat/context-reset.ts`), as a plain function over one transaction: the
 * app's action, a messenger's command and a fresh send's save (`start-claim.ts#saveStartPrompt`) all write through it.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isHostRunThread } from "../../acp/lib/host-thread";
import { leafRowOf } from "../../agent/agent-switch";
import { CONTEXT_CLEAR_CONFLICT } from "../../agent/context-reset-shape";
import { getMaxMessage } from "../../agent/messages";
import { insertContextResetRow, patchThread } from "../../agent/table-writes";
import { THREAD_FOLD_CLAIM_SCOPE } from "../../agent/thread-compaction-logic";
import { requireThreadPermission } from "../../agent/thread-read-access";
import { claimOnce, hasClaim } from "../../lib/claim-once";
import { assertNotStreaming, assertReplyStarted } from "./reply-gate";

/** How long a click id stays claimed: a repeat of the same click inside it is refused rather than writing a second reset. */
const CLEAR_CLAIM_TTL_MS = 10 * 60 * 1000;

export const clearContextRowHandler = async (
    ctx: MutationCtx,
    args: { clientId: string; threadId: Id<"threads">; unlockProof?: string; userId: string },
): Promise<{ messageId: string }> => {
    const { thread } = await requireThreadPermission(ctx, args.threadId, args.userId, "write", args.unlockProof);

    // The context is shared by everyone who can write the chat; only the owner resets it, as only the owner compacts it.
    if (thread.userId !== args.userId) {
        throw new LunoraError("FORBIDDEN", "Only the owner of a chat can clear its context");
    }

    if (isHostRunThread(thread)) {
        throw new LunoraError("BAD_REQUEST", "A coding agent's chat clears through its session");
    }

    if (thread.groupChat) {
        throw new LunoraError("BAD_REQUEST", "A group chat has no single context to clear");
    }

    const leaf = await leafRowOf(ctx, thread);

    // A reply running, or a prompt saved whose reply has not started yet (its stream is created by a later mutation): a
    // divider written then would sit under that prompt, and the reply would land beside it, off the path shown.
    try {
        await assertNotStreaming(ctx, thread);

        if (leaf) {
            await assertReplyStarted(ctx, thread, leaf);
        }
    } catch {
        throw new LunoraError("CONFLICT", "Wait for the reply to finish, or stop it, before clearing the context", {
            data: { code: CONTEXT_CLEAR_CONFLICT.replyRunning },
        });
    }

    // A summary or compaction being paid for would be made for the context this clear ends and never read: wait for it.
    if (await hasClaim(ctx, THREAD_FOLD_CLAIM_SCOPE, thread._id)) {
        throw new LunoraError("CONFLICT", "The conversation is being condensed; try again in a moment", {
            data: { code: CONTEXT_CLEAR_CONFLICT.summarising },
        });
    }

    if (!(await claimOnce(ctx, "context-clear", `${args.userId}:${thread._id}:${args.clientId}`, CLEAR_CLAIM_TTL_MS, args.userId))) {
        throw new LunoraError("CONFLICT", "This clear was already made", { data: { code: CONTEXT_CLEAR_CONFLICT.alreadyMade } });
    }

    // Past every row, so a sibling branch's `order` is never reused; a branched thread also names its parent.
    const last = await getMaxMessage(ctx, thread._id);
    const messageId = await insertContextResetRow(ctx.db, {
        order: (last?.order ?? -1) + 1,
        ...(thread.activeLeafMessageId && leaf && { parentMessageId: leaf._id }),
        threadId: thread._id,
        userId: args.userId,
    });

    await patchThread(ctx.db, thread._id, {
        contextResetMessageId: messageId,
        hasContextReset: true,
        // A branched thread's path ends at the row just written.
        ...(thread.activeLeafMessageId && { activeLeafMessageId: messageId }),
        // A path found too long for summaries is read from the reset now: the next summary job reads it again at once.
        ...(thread.summaryPathTooLongAt !== undefined && { summaryPathTooLongAt: 0 }),
        updatedAt: Date.now(),
    });

    return { messageId };
};
