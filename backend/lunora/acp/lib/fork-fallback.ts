import type { Doc } from "../../_generated/dataModel";
import type { SessionTaint } from "./session-taint";
import { goesOnWithUntypedWork } from "./untyped-work";
import { taintOfSession } from "./session-taint";
import type { MutationCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { composeHandoff, composeTailHandoff, HandoffTooLargeError, jsonBytes } from "../../agent/handoff";
import { collectHandoffSource } from "../../agent/handoff-source";
import { insertAgentSwitchRow, patchAgentSwitchRow, patchThread } from "../../agent/table-writes";
import { HOST_HANDOFF_TAINT } from "../../agent/thread-summary-taint";
import { mergeTaint } from "../../devices/lib/taint";
import { patchRow } from "../../lib/patch";

/** The most the summary carried into a fresh session may weigh, in UTF-8 bytes as a signed call carries it: a short note, not the whole conversation. */
export const FORK_HANDOFF_MAX_BYTES = 6 * 1024;

/** Pages of 100 rows the fallback reads of the copied history: 500 rows, more than a handoff of {@link FORK_HANDOFF_MAX_BYTES} can use. */
export const FORK_FALLBACK_MAX_PAGES = 5;

/**
 * The most stored bytes the fallback reads of the copied history: 8 MiB, a quarter of the 32 MiB a transaction may read. Rows hold up to
 * 2 MB, so five pages of 100 can read 1 GB; the pages are cut by this budget instead (the next starts at the row that ended the last, so
 * none is skipped) and the scan stops once it is spent, with the earlier rows noted as left out. The walk overshoots the budget by a
 * couple of rows at most (each read takes only the rows that cannot pass it at the 2 MB maximum), and the rest of the open report's
 * mutation (the session, thread and device rows, the divider insert) is small, so about 12 MiB is the most it reads, and as much again in a chat
 * whose rows do not say whose work it goes on with (`untyped-work.ts`);
 * this scan is smaller than the fork-end walk's `FORK_READ_BYTES` (16 MiB) because a 6 KiB handoff needs far less than a copy does.
 */
export const FORK_FALLBACK_READ_BYTES = 8 * 1024 * 1024;

/** What a fork that fell back is handed: the row its divider follows, and the summary of the copied history. */
export interface ForkFallbackPlan {
    handoff: string;
    leaf: NonNullable<Awaited<ReturnType<typeof leafRowOf>>>;
    /** The summary holds what an API key wrote (`HandoffSource.originPrompted`), or goes on with work nobody typed in the chat the fork was made of. */
    originPrompted: boolean;
    thread: Doc<"threads">;
}

/**
 * A fork whose agent could not fork its session (`fork_unsupported`, `fork_failed`) opened a FRESH session: it holds none of the copied
 * history. This decides whether the fallback has history to hand over, and what the summary is, writing nothing; {@link writeForkFallback}
 * marks that in the new chat, and carries what came before into the session:
 *
 * - a `portable` divider after the copied history, the marker a person sees where the agent started fresh and was handed the conversation;
 * - the summary as its handoff, which the session's first turn carries in front of the prompt (`pending-handoff.ts`). It is built from the
 *   chat's own rows, which are the copied SETTLED messages and nothing else (never host text; a failed or interrupted last reply that the copy keeps is no turn of it), as the newest whole turns that fit
 *   {@link FORK_HANDOFF_MAX_BYTES}, with a line saying how many earlier ones are left out.
 *
 * The chat is marked as handed over (`hasHandoff`), as any chat that takes over from another agent is. A chat in the trash is marked too: a restore brings back a session that is as fresh as the report said, and without the
 * divider and summary it would run with none of the history while the report is recorded as handled. Plans nothing for a chat that no
 * longer exists or is being deleted for good, or one with no copied history (no message at all, or only what a context reset cleared). A
 * copied history with messages but no text (images and files) still gets the divider and a note that earlier content is not included.
 *
 * Answers the plan, or `null` when there is nothing to hand over.
 */
export const planForkFallback = async (ctx: MutationCtx, session: Doc<"acpSessions">): Promise<ForkFallbackPlan | null> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId } });

    if (!thread || thread.deletingAt !== undefined) {
        return null;
    }

    const leaf = await leafRowOf(ctx, thread);

    // A divider as the leaf (a native switch copied in) does not end the fallback: the fresh session still needs the handoff after it.
    if (!leaf) {
        return null;
    }

    // Bounded by pages AND stored bytes: this runs inside the open report's mutation, and a path of images, files or very large messages has
    // no text to reach the summary's limit, so an unbounded walk would meet the transaction's read limit and roll back the report with the handoff.
    const source = await collectHandoffSource(ctx, thread._id, leaf, {
        maxPages: FORK_FALLBACK_MAX_PAGES,
        meter: { limit: FORK_FALLBACK_READ_BYTES, used: 0 },
        successOnly: true,
    });

    // No text to summarise is no history only when there is no message either: a copied history of images and files alone still left the
    // agent without it, and the chat still says so with a note that earlier content is not included. Rows left unread are history too.
    if (source.turns.length === 0 && !source.omittedEarlier && !source.sawMessage) {
        return null;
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

    // Asked while the chat's link to its source stands, which {@link settleForkFallback} takes back: the copied rows alone may not say whose work they go on with.
    const originPrompted = source.originPrompted || (await goesOnWithUntypedWork(ctx, { session, threadId: thread._id }));

    return { handoff, leaf, originPrompted, thread };
};

/** Writes the divider and marks the chat as handed over, for a plan made by {@link planForkFallback}. */
const writeForkFallback = async (ctx: MutationCtx, session: Doc<"acpSessions">, { handoff, leaf, originPrompted, thread }: ForkFallbackPlan): Promise<void> => {
    const agent = {
        agentKey: session.agentKey,
        agentLabel: session.agentLabel,
        folderId: session.folderId,
        folderLabel: session.folderLabel,
        hostId: session.deviceId as string,
        kind: "host" as const,
    };
    const part = { from: agent, handoff, ...(originPrompted && { originPrompted: true as const }), mode: "portable" as const, to: agent };
    const dividerId = await insertAgentSwitchRow(ctx.db, {
        order: leaf.order + 1,
        parentMessageId: leaf._id,
        part: { ...part, startMessageId: "first" },
        threadId: thread._id,
        userId: session.userId,
    });

    await patchAgentSwitchRow(ctx.db, dividerId, { ...part, startMessageId: dividerId });
    await patchThread(ctx.db, thread._id, { hasHandoff: true });
};

/**
 * What a session that takes the fallback's handoff is warned about: what it carried, and the copied history's own taint
 * (`HOST_HANDOFF_TAINT`) when there is a handoff. A session that is opened for the fallback signs its start with this.
 */
export const forkFallbackTaint = (session: SessionTaint, plan: ForkFallbackPlan | null): Doc<"acpSessions">["taintedBy"] =>
    plan === null ? taintOfSession(session) : mergeTaint(taintOfSession(session), HOST_HANDOFF_TAINT);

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
 * ({@link writeForkFallback}) and the session is warned about as one that took over from another agent is (`switch.ts#takeoverTaint`), with
 * what the source session carried kept. The wait ends in this same write, so the first turn is never signed without the taint, and the
 * mark (`forkFallbackAt`) makes a report sent again a no-op. A chat with no history to hand over is left unmarked.
 *
 * `plan` is what {@link planForkFallback} found when the caller already needed it (a reopened fork signs its new start with its taint first);
 * left out, it is made here.
 */
export const settleForkFallback = async (ctx: MutationCtx, session: Doc<"acpSessions">, now: number, plan?: ForkFallbackPlan | null): Promise<void> => {
    const fallback = plan === undefined ? await planForkFallback(ctx, session) : plan;

    await dropBranchLinks(ctx, session.threadId);

    if (fallback !== null) {
        await writeForkFallback(ctx, session, fallback);
    }

    await patchRow(ctx.db, "acpSessions", session, {
        awaitingForkResult: undefined,
        forkFallbackAt: now,
        forkSourceThreadId: undefined,
        ...(fallback !== null && { taintedBy: forkFallbackTaint(session, fallback) }),
        ...(fallback?.originPrompted === true && { originPrompted: true as const }),
    });
};
