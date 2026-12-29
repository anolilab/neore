/**
 * Keeping one chat of a run (`acp/keep-one.ts`): what becomes of each of the others, decided once for the question the person is asked and for what is then
 * done, and what a computer's answer to `acp_retire` means for its chat.
 *
 * The chat's session row ends in the same transaction that queues the call, so nothing is sent to, switched, forked or committed from a chat that is on its way
 * out: every one of those already refuses an ended session. When the call has ended, the row takes the mark that lets the chat go on (`stoppedBy`), whether its
 * folder went or stayed: a later message opens a new session, in the worktree or in one made again from its branch.
 */
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { markThreadArchived } from "../../agent/threads";
import { hasOpenCallRoom } from "../../devices/lib/acp-call";
import { DEVICE_CALL_DEADLINE_MS } from "../../devices/lib/constants";
import { isDeviceInScope } from "../../devices/lib/scope";
import { folderFactsOf, isDeviceOnline, isRetireCapable } from "../../devices/lib/state";
import { patchRow } from "../../lib/patch";
import { isThreadLocked } from "../../lib/thread-lock";
import type { vRetireMarker, vRetireReason } from "../validators";
import { hasOpenThreadCall } from "./open-calls";
import { parseRetireOutput, retireReasonOf } from "./retire-result";
import { sessionOfThread } from "./sessions";

type Session = Doc<"acpSessions">;
type RetireMarker = Infer<typeof vRetireMarker>;
export type RetireReason = Infer<typeof vRetireReason>;

/** The call's own deadline and a minute for the answer to land: past it a chat is no longer on its way out. */
const RETIRE_BOUND_MS = DEVICE_CALL_DEADLINE_MS + 60_000;

/** The marker as it reads now: one whose call can no longer answer did not get through. Live queries do not run again as time passes, so readers ask this. */
export const retireOf = (session: Pick<Session, "retire">, now: number): RetireMarker | undefined => {
    const marker = session.retire;

    return marker?.state === "running" && now >= marker.at + RETIRE_BOUND_MS ? { ...marker, reason: "timed_out", state: "stayed" } : marker;
};

/** The part of the marker the owner's clients are shown. */
export const retireViewOf = (session: Pick<Session, "retire">, now: number) => {
    const marker = retireOf(session, now);

    if (marker === undefined) {
        return {};
    }

    const { branch, commit, reason, state } = marker;

    return { retire: { state, ...(branch !== undefined && { branch }), ...(commit !== undefined && { commit }), ...(reason !== undefined && { reason }) } };
};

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

/** Reasons no later try from another device changes: the person finishes in the computer's own window. */
const FINISH_THERE: ReadonlySet<RetireReason> = new Set<RetireReason>([
    "kept_gone",
    "not_approved",
    "not_enabled",
    "not_of_run",
    "out_of_scope",
    "outdated",
    "unpaired",
]);

export const fateOf = async (ctx: Pick<QueryCtx, "db">, { session, thread }: { session: Session; thread: Doc<"threads"> }, now: number): Promise<Fate> => {
    if (retireOf(session, now)?.state === "running") {
        return { will: "running" };
    }

    // Its files are what the person locked it for.
    if (isThreadLocked(thread)) {
        return { reason: "locked", will: "nothing" };
    }

    if (session.worktreeId === undefined || session.worktreeState === "failed" || session.worktreeState === "removed") {
        return { will: "archive" };
    }

    // From the primary: the pairing decides whether the computer is still the caller's.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId: session.userId } });

    if (!device?.encryptedSecret || device.revokedAt !== undefined) {
        return { reason: "unpaired", will: "leave" };
    }

    if (!isRetireCapable(device)) {
        return { reason: "outdated", will: "leave" };
    }

    if (!folderFactsOf(device, session.folderId).worktrees) {
        return { reason: "not_enabled", will: "leave" };
    }

    if (!isDeviceInScope(device, thread.projectId)) {
        return { reason: "out_of_scope", will: "leave" };
    }

    return isDeviceOnline(device, now) ? { will: "remove" } : { reason: "offline", will: "nothing" };
};

/** Whether the computer has room for the call and does nothing else with the chat's files: a commit or a restore under way is waited for. */
export const canQueueRetire = async (
    ctx: Pick<MutationCtx, "db">,
    { deviceId, threadId }: Pick<Session, "deviceId" | "threadId">,
    now: number,
): Promise<boolean> =>
    (await hasOpenCallRoom(ctx, deviceId, "acp_retire", now)) &&
    !(await hasOpenThreadCall(ctx, deviceId, threadId, ["acp_commit", "acp_handoff", "acp_move", "acp_restore"], now));

/**
 * Writes how it ended on the chat's session, lets the chat go on with a later message, and archives it unless its folder can be asked for again. No marker: there
 * was no worktree to say anything of.
 */
export const settleRetire = async (ctx: MutationCtx, session: Session, marker: RetireMarker | undefined): Promise<void> => {
    await patchRow(ctx.db, "acpSessions", session, {
        retire: marker,
        ...(session.stoppedBy === undefined && session.openFailed !== true && { stoppedBy: "app_stopped" as const }),
        ...(marker?.state === "removed" && { worktreeState: "removed" as const }),
    });

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: session.userId } });

    if (marker?.state !== "stayed" && thread !== null && thread.deleted !== true && thread.deletingAt === undefined && thread.status !== "archived") {
        await markThreadArchived(ctx, session.threadId);
    }
};

const removedMarker = (session: Session, marker: RetireMarker, found: { branch?: string; commit?: string } = {}): RetireMarker => {
    const branch = found.branch ?? marker.branch ?? session.worktreeBranch;
    const commit = found.commit ?? marker.commit;

    return {
        at: marker.at,
        ...(branch !== undefined && { branch }),
        ...(marker.callId !== undefined && { callId: marker.callId }),
        ...(commit !== undefined && { commit }),
        keptThreadId: marker.keptThreadId,
        state: "removed",
    };
};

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
        await settleRetire(ctx, session, removedMarker(session, marker, answer));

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
        await settleRetire(ctx, session, undefined);

        return;
    }

    const { branch = marker.branch, commit = marker.commit } = answer ?? {};

    await settleRetire(ctx, session, {
        ...marker,
        ...(branch !== undefined && { branch }),
        ...(commit !== undefined && { commit }),
        reason,
        state: FINISH_THERE.has(reason) ? "left" : "stayed",
    });
};

/** The computer reports a worktree removed whose answer was lost or came too late: the chat is told, and archived. One whose answer is still awaited waits for it. */
export const onRetiredWorktreeRemoved = async (ctx: MutationCtx, session: Session, now: number): Promise<void> => {
    const marker = retireOf(session, now);

    if (marker?.state === "stayed") {
        await settleRetire(ctx, session, removedMarker(session, marker));
    }
};
