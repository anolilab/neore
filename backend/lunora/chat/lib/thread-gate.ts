/**
 * The one answer every chat path gives about a locked thread.
 *
 * - `ok` — the caller may use the thread at the level asked for.
 * - `locked` — the caller owns it, but the passcode proof is missing, stale or
 *   from an earlier epoch. Callers answer THREAD_LOCKED so the client can ask.
 * - `denied` — anything else, including every non-owner of a locked thread.
 *
 * Actions cannot read `ctx.db`, so they ask `internal.chat.functions.gateThreadAction`,
 * which calls {@link threadGateOutcome} and hands back the outcome.
 */

import type { Id } from "../../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../../_generated/server";
import { resolveThreadReadAccess, meetsThreadPermission, type ThreadPermission, type ThreadReadAccess } from "../../agent/thread-read-access";
import { throwThreadNotFound, throwUnauthorized } from "../../lib/error-helpers";
import { isThreadLocked, throwThreadLocked, toLockedThreadStub } from "../../lib/thread-lock";

export type ThreadGateOutcome = "denied" | "locked" | "ok";

export interface ThreadGateArgs {
    /**
     * An organization reader (`via: "organization"`) is admitted only by a procedure that projects what it returns
     * (`agent/org-reader-projection.ts`) and says so here. Every other gate refuses one: pins, goals, workers, side questions and
     * the rest are the owner's and their collaborators', not part of the chat's content.
     */
    allowOrganization?: boolean;
    level: ThreadPermission;
    /** Read the grant from the primary. A write that relies on the grant passes it, so a replica's stale grant cannot admit it. */
    primary?: boolean;
    threadId: Id<"threads">;
    unlockProof: string | null | undefined;
    userId: string;
}

/** The gate's answer for an access decision already made, so a procedure that needs the decision itself asks it once. */
export const gateOutcomeOf = (access: ThreadReadAccess, level: ThreadPermission, allowOrganization = false): ThreadGateOutcome => {
    if (access?.kind === "locked") {
        return "locked";
    }

    if (access?.kind !== "full" || !meetsThreadPermission(access.permission, level) || (access.via === "organization" && !allowOrganization)) {
        return "denied";
    }

    return "ok";
};

export const threadGateOutcome = async (context: Pick<QueryContext, "db">, args: ThreadGateArgs): Promise<ThreadGateOutcome> =>
    gateOutcomeOf(
        await resolveThreadReadAccess(context, args.threadId, args.userId, args.unlockProof, { primary: args.primary }),
        args.level,
        args.allowOrganization === true,
    );

/**
 * Throws THREAD_LOCKED for a locked thread and returns for `ok`. A denial is
 * UNAUTHORIZED with `deniedMessage`, or NOT_FOUND when none is given, so the
 * caller cannot tell a thread it may not reach from one that does not exist.
 */
export const throwUnlessGranted = (outcome: ThreadGateOutcome, deniedMessage?: string): void => {
    if (outcome === "locked") {
        throwThreadLocked();
    } else if (outcome === "denied") {
        if (deniedMessage === undefined) {
            throwThreadNotFound();
        }

        throwUnauthorized(deniedMessage);
    }
};

/**
 * True when the thread was locked at or after a row was created. Every request that
 * writes into a locked thread must first verify the passcode proof, so a row
 * created after the lock was written under a proof; a lock at or newer than the row
 * means the proof that started the row may predate the lock, and nothing may
 * continue on it. Equal timestamps fail closed: a lock and a row in the same
 * millisecond cannot be ordered. Used for stream rows (`createStreamWithMessage`
 * runs only after the gate) and for background jobs that carry a stream id.
 */
export const lockedAfterCreation = (thread: { lockedAt?: number | null }, createdAt: number): boolean =>
    isThreadLocked(thread) && (thread.lockedAt ?? 0) >= createdAt;

/**
 * True when a stream's thread was locked after the stream was created. A missing
 * stream answers true: nothing is read from it. Pass the stream row you already
 * have, so the caller reads it once.
 */
export const streamLockedAfterStart = async (ctx: QueryContext, stream: { _creationTime: number; threadId: string } | null): Promise<boolean> => {
    if (!stream) {
        return true;
    }

    // One indexed read by id, not an un-hinted `db.get`, which probes every table
    // when the id is not in the shard's local set.
    const thread = await ctx.db.threads.findFirst({ where: { _id: stream.threadId as Id<"threads"> } });

    return thread !== null && lockedAfterCreation(thread, stream._creationTime);
};

/**
 * A thread row as a list shows it: a locked row becomes its stub, anything else
 * passes through. The stub drops the content keys, so the typed row is only as
 * complete as the output validators allow (they all treat those keys as optional).
 */
export const threadRowForList = <T extends { _creationTime: number; _id: string; lockedAt?: number | null; status: string }>(thread: T): T =>
    isThreadLocked(thread) ? (toLockedThreadStub(thread) as unknown as T) : thread;
