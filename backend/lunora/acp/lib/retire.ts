/**
 * Keeping one chat of a run (`acp/keep-one.ts`): what becomes of each of the others, decided once for the question the person is asked and for what is then
 * done, and what a computer's answer to `acp_retire` means for its chat.
 *
 * The chat's session row ends in the same transaction that queues the call, so nothing is committed or restored in a chat that is on its way out, and its
 * marker holds off every way of starting its agent again (`retire-marker.ts`). Once the call has ended, a later message opens a new session, in the worktree or
 * in one made again from its branch.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { markThreadArchived } from "../../agent/threads";
import { hasOpenCallRoom } from "../../devices/lib/acp-call";
import { isDeviceInScope } from "../../devices/lib/scope";
import { folderFactsOf, isDeviceOnline, isRetireCapable } from "../../devices/lib/state";
import { patchRow } from "../../lib/patch";
import { isThreadLocked } from "../../lib/thread-lock";
import { hasOpenFileWork } from "./open-calls";
import { type RetireMarker, retireOf, type RetireReason } from "./retire-marker";
import { parseRetireOutput, retireReasonOf } from "./retire-result";
import { sessionOfThread } from "./sessions";

type Session = Doc<"acpSessions">;

/**
 * What becomes of one of the others:
 * - `remove`: stopped, its work committed, its worktree removed, archived.
 * - `archive`: stopped and archived; it has no worktree.
 * - `leave`: stopped and archived; the folder stays for the person to remove in the computer's own window, for `reason`.
 * - `nothing`: left as it is, for `reason`: it can be tried again.
 * - `running`: on its way out already.
 */
export interface Fate {
    reason?: RetireReason;
    will: "archive" | "leave" | "nothing" | "remove" | "running";
}

/** How much of a chat each of them takes away. */
const WEIGHT: Readonly<Record<Fate["will"], number>> = { archive: 1, leave: 1, nothing: 0, remove: 2, running: 0 };

/** The sessions of one chat read for its worktree: it has one for each agent switch, `/clear` and failed start. */
const SESSIONS_READ = 50;

/**
 * Whether the chat has a worktree on its computer, or may have. The newest session alone does not say it: one whose start failed says that this start failed
 * (`failed`), while an earlier one worked in the folder. A removal is written on all of them (`worktree-state.ts`).
 */
const mayHaveWorktree = async (ctx: Pick<QueryCtx, "db">, { deviceId, threadId, worktreeId, worktreeState }: Session): Promise<boolean> => {
    if (worktreeId === undefined || worktreeState === "removed") {
        return false;
    }

    if (worktreeState !== "failed") {
        return true;
    }

    const { page } = await ctx.db.acpSessions.findMany({ limit: SESSIONS_READ, orderBy: [{ _creationTime: "desc" }], where: { deviceId, worktreeId } });

    return page.some((session) => session.threadId === threadId && (session.worktreeState === "active" || session.worktreeState === "kept"));
};

export const fateOf = async (ctx: Pick<QueryCtx, "db">, { session, thread }: { session: Session; thread: Doc<"threads"> }, now: number): Promise<Fate> => {
    if (retireOf(session, now)?.state === "running") {
        return { will: "running" };
    }

    // Its files are what the person locked it for.
    if (isThreadLocked(thread)) {
        return { reason: "locked", will: "nothing" };
    }

    // From the primary: the pairing decides whether the computer is still the caller's.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId: session.userId } });
    const isPaired = Boolean(device?.encryptedSecret) && device?.revokedAt === undefined;

    // Before anything else is said of it: a stop would not reach the computer either, and its agent would go on in a chat that reads as ended.
    if (device && isPaired && !isDeviceOnline(device, now)) {
        return { reason: "offline", will: "nothing" };
    }

    if (!(await mayHaveWorktree(ctx, session))) {
        return { will: "archive" };
    }

    if (!device || !isPaired) {
        return { reason: "unpaired", will: "leave" };
    }

    if (!isRetireCapable(device)) {
        return { reason: "outdated", will: "leave" };
    }

    if (!folderFactsOf(device, session.folderId).worktrees) {
        return { reason: "not_enabled", will: "leave" };
    }

    return isDeviceInScope(device, thread.projectId) ? { will: "remove" } : { reason: "out_of_scope", will: "leave" };
};

/**
 * What is done of `fate` when the person was shown `shown`: never more than that. The question can be old by the time they agree: a computer that was away is back,
 * or its Worktrees switch on. One they were not shown at all counts as `nothing`, and one shown as being ended already is not asked for again.
 */
export const agreedFate = (fate: Fate, shown: Fate["will"] | undefined): Fate => {
    if (WEIGHT[fate.will] <= WEIGHT[shown ?? "nothing"]) {
        return fate;
    }

    return { reason: "changed", will: WEIGHT[shown ?? "nothing"] === 0 ? "nothing" : "leave" };
};

/** Whether the computer has room for the call and does nothing else with the chat's files: a commit or a restore under way is waited for. */
export const canQueueRetire = async (
    ctx: Pick<MutationCtx, "db">,
    { deviceId, threadId }: Pick<Session, "deviceId" | "threadId">,
    now: number,
): Promise<boolean> => (await hasOpenCallRoom(ctx, deviceId, "acp_retire", now)) && !(await hasOpenFileWork(ctx, deviceId, threadId, now));

/** Writes how it ended on the chat's session, and archives the chat unless its folder can be asked for again. */
export const settleRetire = async (ctx: MutationCtx, session: Session, marker: RetireMarker): Promise<void> => {
    await patchRow(ctx.db, "acpSessions", session, { retire: marker, ...(marker.state === "removed" && { worktreeState: "removed" as const }) });

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: session.userId } });

    if (marker.state !== "stayed" && thread !== null && thread.deleted !== true && thread.deletingAt === undefined && thread.status !== "archived") {
        await markThreadArchived(ctx, session.threadId);
    }
};

/** Where the work of a chat is, as its computer said it: both or neither. */
interface Place {
    branch?: string;
    commit?: string;
}

/** The marker of a chat whose folder is gone. Only what was said of this removal: a branch from before it may not be the one the work is on. */
const removedMarker = ({ at, callId, keptThreadId }: RetireMarker, { branch, commit }: Place): RetireMarker => {
    return {
        at,
        ...(callId !== undefined && { callId }),
        keptThreadId,
        state: "removed",
        ...(branch !== undefined && commit !== undefined && { branch, commit }),
    };
};

/** Reasons no later try from another device changes: the person finishes in the computer's own window. */
const FINISH_THERE: ReadonlySet<RetireReason> = new Set<RetireReason>(["kept_gone", "not_approved", "not_enabled", "not_of_run", "outdated"]);

/**
 * Run by `onAcpCallEnded` with the call as it was before its terminal write. `end.output` is the computer's signed answer, judged here and nowhere trusted.
 * An answer that never came is not one that nothing was done: the computer's own report of the removal (`worktree-state.ts`) has the last word.
 */
export const onRetireEnded = async (
    ctx: MutationCtx,
    call: Doc<"deviceCalls">,
    end: { error?: string; output?: string; status: "completed" | "denied" | "expired" | "failed" },
): Promise<void> => {
    const session = call.threadId === undefined ? null : await sessionOfThread(ctx, call.threadId as Id<"threads">);
    const marker = session?.retire;

    // The chat went on in a new session, or a later press took the row.
    if (!session || session.userId !== call.userId || marker?.callId !== String(call._id)) {
        return;
    }

    const answer = end.status === "completed" ? parseRetireOutput(end.output) : undefined;

    if (answer?.phrase === "removed" || session.worktreeState === "removed") {
        // A report that came before the answer wrote on the marker what it said.
        await settleRetire(ctx, session, removedMarker(marker, answer?.branch === undefined ? marker : answer));

        return;
    }

    let reason: RetireReason;

    if (answer !== undefined) {
        reason = answer.reason;
    } else if (end.status === "expired") {
        reason = call.claimedAt === undefined ? "offline" : "timed_out";
    } else {
        // A redelivered answer signs a bare `accepted`: what was done cannot be told, so it is read as cut off.
        reason = end.status === "completed" ? "interrupted" : retireReasonOf(end.error);
    }

    // Given up in its first seconds, before the computer had made a worktree: there is nothing to remove. One it makes after all goes with the archived chat.
    if (reason === "not_registered" && session.worktreeState === undefined) {
        await settleRetire(ctx, session, { ...marker, state: "archived" });

        return;
    }

    await settleRetire(ctx, session, {
        ...marker,
        ...(answer?.branch !== undefined && { branch: answer.branch, commit: answer.commit }),
        reason,
        state: FINISH_THERE.has(reason) ? "left" : "stayed",
    });
};

/**
 * The computer reports a worktree removed: by a call whose answer was lost or came too late, by the person in its window, or by its own cleanup later. The chat
 * says so and is archived. One whose answer is still awaited keeps what the report says until then.
 */
export const onRetiredWorktreeRemoved = async (ctx: MutationCtx, session: Session, place: Place, now: number): Promise<void> => {
    const marker = retireOf(session, now);

    if (marker?.state === "running") {
        await patchRow(ctx.db, "acpSessions", session, { retire: { ...marker, ...place }, worktreeState: "removed" });
    } else if (marker?.state === "stayed" || marker?.state === "left") {
        await settleRetire(ctx, session, removedMarker(marker, place));
    }
};
