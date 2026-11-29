import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { walkPath } from "../../agent/branch-rows";
import { isContextResetRow } from "../../agent/context-reset-shape";
import { composeHandoff, composeTailHandoff, HandoffTooLargeError, jsonBytes } from "../../agent/handoff";
import { collectHandoffSource, MAX_SEARCH_PAGES } from "../../agent/handoff-source";
import { insertAgentSwitchRow, patchAgentSwitchRow, patchThread } from "../../agent/table-writes";
import { HOST_HANDOFF_TAINT } from "../../agent/thread-summary-taint";
import { mergeTaint } from "../../devices/lib/taint";
import { patchRow } from "../../lib/patch";

/** The most the summary carried into a fresh session may weigh, in UTF-8 bytes as a signed call carries it: a short note, not the whole conversation. */
export const FORK_HANDOFF_MAX_BYTES = 6 * 1024;

/** Pages of 100 rows the fallback reads of the copied history: 500 rows, more than a handoff of {@link FORK_HANDOFF_MAX_BYTES} can use. */
export const FORK_FALLBACK_MAX_PAGES = 5;

/** Whether the path ending at `leaf` holds a user or assistant message after its newest context reset, text or not (a divider and a reset are not messages). */
const hasCopiedMessages = async (ctx: MutationCtx, threadId: Doc<"threads">["_id"], leaf: Doc<"messages">): Promise<boolean> => {
    let cursor: Doc<"messages"> | null = leaf;

    for (let page = 0; cursor && page < MAX_SEARCH_PAGES; page += 1) {
        const { next, rows } = await walkPath(ctx, threadId, cursor, { limit: 100 });

        for (const row of rows) {
            if (isContextResetRow(row)) {
                return false;
            }

            const role = (row.message as { role?: string } | undefined)?.role;

            if (role === "user" || role === "assistant") {
                return true;
            }
        }

        cursor = next;
    }

    return false;
};

/**
 * A fork whose agent could not fork its session (`fork_unsupported`, `fork_failed`) opened a FRESH session: it holds none of the copied
 * history. This marks that in the new chat, and carries what came before into the session:
 *
 * - a `portable` divider after the copied history, the marker a person sees where the agent started fresh and was handed the conversation;
 * - the summary as its handoff, which the session's first turn carries in front of the prompt (`pending-handoff.ts`). It is built from the
 *   chat's own rows, which are the copied SETTLED messages and nothing else (never host text), as the newest whole turns that fit
 *   {@link FORK_HANDOFF_MAX_BYTES}, with a line saying how many earlier ones are left out.
 *
 * The chat is marked as handed over (`hasHandoff`), as any chat that takes over from another agent is. A chat in the trash is marked too: a restore brings back a session that is as fresh as the report said, and without the
 * divider and summary it would run with none of the history while the report is recorded as handled. Does nothing for a chat that no
 * longer exists or is being deleted for good, or one with no copied history (no message at all, or only what a context reset cleared). A
 * copied history with messages but no text (images and files) still gets the divider and a note that earlier content is not included.
 *
 * Answers whether the divider and handoff were written.
 */
const markForkFellBack = async (ctx: MutationCtx, session: Doc<"acpSessions">): Promise<boolean> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId } });

    if (!thread || thread.deletingAt !== undefined) {
        return false;
    }

    const leaf = await leafRowOf(ctx, thread);

    // A divider as the leaf (a native switch copied in) does not end the fallback: the fresh session still needs the handoff after it.
    if (!leaf) {
        return false;
    }

    // Bounded: this runs inside the open report's mutation, and a path of images and files has no text to reach the summary's limit, so an
    // unbounded walk of a media-heavy chat would meet the transaction's read limit and roll back the report with the handoff.
    const source = await collectHandoffSource(ctx, thread._id, leaf, { maxPages: FORK_FALLBACK_MAX_PAGES });

    // No text to summarise is no history only when there is no message either: a copied history of images and files alone still left the
    // agent without it, and the chat still says so with a note that earlier content is not included. Rows left unread are history too.
    if (source.turns.length === 0 && !source.omittedEarlier && !(await hasCopiedMessages(ctx, thread._id, leaf))) {
        return false;
    }

    let handoff: string;

    try {
        // Rows with no text (a chat of images or files only) give no turns: the chat still has history, so the note says it is not included.
        handoff =
            source.turns.length === 0
                ? composeHandoff({ kind: "portable", omittedTurns: 0, tail: [] })
                : composeTailHandoff(source.turns, FORK_HANDOFF_MAX_BYTES, source.omittedEarlier);
    } catch (error) {
        if (!(error instanceof HandoffTooLargeError)) {
            throw error;
        }

        // The newest turn alone is over the cap: the note says earlier turns are not included.
        handoff = composeHandoff({ kind: "portable", omittedTurns: 0, tail: [] });
    }

    // Never dropped for its size: the divider and a note that earlier turns are not included still go in, so the chat says it started fresh.
    if (jsonBytes(handoff) > FORK_HANDOFF_MAX_BYTES) {
        handoff = composeHandoff({ kind: "portable", omittedTurns: 0, tail: [] });
    }

    const agent = {
        agentKey: session.agentKey,
        agentLabel: session.agentLabel,
        folderId: session.folderId,
        folderLabel: session.folderLabel,
        hostId: session.deviceId as string,
        kind: "host" as const,
    };
    const part = { from: agent, handoff, mode: "portable" as const, to: agent };
    const dividerId = await insertAgentSwitchRow(ctx.db, {
        order: leaf.order + 1,
        parentMessageId: leaf._id,
        part: { ...part, startMessageId: "first" },
        threadId: thread._id,
        userId: session.userId,
    });

    await patchAgentSwitchRow(ctx.db, dividerId, { ...part, startMessageId: dividerId });
    await patchThread(ctx.db, thread._id, { hasHandoff: true });

    return true;
};

/** Takes back the branch link made when a fork was queued: the chat is not a branch of a source whose conversation its agent does not hold. */
export const dropBranchLinks = async (ctx: MutationCtx, threadId: Doc<"acpSessions">["threadId"]): Promise<void> => {
    const { page: links } = await ctx.db.threadRelationships.findMany({ where: { threadId } });

    for (const link of links) {
        if (link.branchType === "branch") {
            await ctx.db.delete("threadRelationships", link._id);
        }
    }
};

/**
 * Settles a fork whose agent did not fork its session, or never opened it (a restored fork whose start lapsed): the link made when the fork was
 * queued is taken back ({@link dropBranchLinks}); the agent starts fresh, so the copied history is handed over
 * ({@link markForkFellBack}) and the session is warned about as one that took over from another agent is (`switch.ts#takeoverTaint`), with
 * what the source session carried kept. The wait ends in this same write, so the first turn is never signed without the taint, and the
 * mark (`forkFallbackAt`) makes a report sent again a no-op. A chat with no history to hand over is left unmarked.
 */
export const settleForkFallback = async (ctx: MutationCtx, session: Doc<"acpSessions">, now: number): Promise<void> => {
    await dropBranchLinks(ctx, session.threadId);

    const handedOver = await markForkFellBack(ctx, session);

    await patchRow(ctx.db, "acpSessions", session, {
        awaitingForkResult: undefined,
        forkFallbackAt: now,
        forkSourceThreadId: undefined,
        ...(handedOver && { taintedBy: mergeTaint(session.taintedBy, HOST_HANDOFF_TAINT) }),
    });
};
