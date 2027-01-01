/**
 * Locking a thread with a passcode: set, unlock, change, lock again, remove.
 *
 * Every procedure here is OWNER-only and uses `requireOwnedThreadIgnoringLock`,
 * because these are exactly the calls that must work on a locked thread without
 * its proof. A wrong passcode is a RESULT (`ok: false`), not a thrown error, so
 * the failure count it writes commits. Throwing would roll it back and let
 * guessing run unthrottled.
 */

import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { throwThreadNotFound } from "../lib/error-helpers";
import { patchRow } from "../lib/patch";
import { hashPasscode, isAcceptablePasscode, isThreadLocked, mintUnlockProof, newPasscodeEpoch, PASSCODE_MAX_LENGTH, verifyPasscode } from "../lib/thread-lock";

import { scheduleGranteeRedaction } from "../notifications/locked-redact";

import { withdrawGuestLinksForThread } from "../chat/lib/guest-link-store";
import { deleteDraftsOfThread } from "../drafts/store";
import { scheduleEndSnapshotsForThread, snapshotsEndedAtFor } from "../chat/lib/snapshot-store";
import { scheduleFileLinkBackfill } from "./file-link-backfill";
import { deleteThreadSummaries } from "./thread-summaries";
import { fileAttachInFlight, fileAttachInThread } from "./file-attach-claim";
import { followupDispatchInFlight } from "./followup-suggestions";
import { rememberDispatchInFlight } from "../memory/remember-dispatch";
import { wakeLeaseHeld } from "../source-control/pr-watch-wake-lease";
import { clearRecordedTitleAnswers, titleDispatchInFlight } from "./thread-title";
import { passcodeHashOf, readPasscodeRow, type PasscodeRow, unlockSecret } from "./thread-passcode";
import { requireOwnedThreadIgnoringLock } from "./thread-read-access";
import { threadIsShared } from "./live-grant";
import { endShareForLock } from "./org-share";

const vPasscode = v.string().max(PASSCODE_MAX_LENGTH);

const vLockResult = v.object({
    expiresAt: v.optional(v.number()),
    ok: v.boolean(),
    proof: v.optional(v.string()),
    retryAfterMs: v.optional(v.number()),
});

/**
 * Failed attempts are free up to 4, then the wait doubles from 30 s, capped at 1 h.
 * Lives on the passcode row, so it is per user and per thread.
 */
export const backoffMs = (failedAttempts: number): number => (failedAttempts < 5 ? 0 : Math.min(30_000 * 2 ** (failedAttempts - 5), 60 * 60_000));

/** Verifies a passcode against the row and records the attempt. Writes, returns the verdict. */
export const checkPasscode = async (context: MutationCtx, row: PasscodeRow, passcode: string, now: number): Promise<{ ok: boolean; retryAfterMs?: number }> => {
    if (row.lockoutUntil !== undefined && row.lockoutUntil > now) {
        return { ok: false, retryAfterMs: row.lockoutUntil - now };
    }

    if (await verifyPasscode(passcode, passcodeHashOf(row))) {
        if (row.failedAttempts !== 0 || row.lockoutUntil !== undefined) {
            await patchRow(context.db, "threadPasscodes", row, { failedAttempts: 0, lockoutUntil: undefined });
        }

        return { ok: true };
    }

    const failedAttempts = row.failedAttempts + 1;
    const wait = backoffMs(failedAttempts);

    await patchRow(context.db, "threadPasscodes", row, { failedAttempts, lockoutUntil: wait > 0 ? now + wait : undefined });

    return { ok: false, retryAfterMs: wait > 0 ? wait : undefined };
};

/**
 * The pattern of `setThreadPermissionMode` and the guest-link writes: an admin acting as the owner sets, re-locks, changes or
 * removes no passcode. Locking also withdraws the chat's guest link and held notes. `unlockThread` stays open: it changes
 * nothing about the chat, only proves the passcode for reading, and reads are not guarded.
 */
const refuseImpersonation = (impersonatedBy: string | null | undefined, refused: string): void => {
    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", `${refused} while impersonating`);
    }
};

const requireLockedRow = async (context: MutationCtx, threadId: Id<"threads">) => {
    const row = await readPasscodeRow(context.db, threadId);

    if (!row) {
        return throwThreadNotFound();
    }

    return row;
};

export const enableThreadLock = authMutation
    .use(rateLimit("threadLock/unlock"))
    .input({
        passcode: vPasscode,
        threadId: v.id("threads"),
    })
    .output(vLockResult)
    .mutation(async ({ args: { passcode, threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat cannot be locked");

        const { userId } = context.user;
        const { now } = context;

        if (!isAcceptablePasscode(passcode)) {
            throw new LunoraError("BAD_REQUEST", "The passcode must be between 6 and 200 characters.");
        }

        const thread = await requireOwnedThreadIgnoringLock(context, threadId, userId);

        if (thread.deleted === true) {
            return throwThreadNotFound();
        }

        if (isThreadLocked(thread)) {
            throw new LunoraError("CONFLICT", "This chat is already locked.");
        }

        // A title model request for this chat is being sent while it is still unlocked: the lock waits for it, so no prompt of a locked
        // chat ever reaches a title model (`agent/thread-title.ts`). The request is answered within seconds.
        if (await titleDispatchInFlight(context, threadId)) {
            throw new LunoraError("CONFLICT", "A title is being generated for this chat. Try again in a moment.");
        }

        // A follow-up model request for this chat is being sent: the lock waits for it, so no message of a locked chat reaches a model
        // (`agent/followup-suggestions.ts`). The request is answered within seconds.
        if (await followupDispatchInFlight(context, threadId)) {
            throw new LunoraError("CONFLICT", "A suggestion is being generated for this chat. Try again in a moment.");
        }

        // A remember request's extractor call for this chat is being sent: the lock waits for it, so no prompt of a locked chat reaches
        // the extractor (`memory/remember-dispatch.ts`). The call is answered within seconds.
        if (await rememberDispatchInFlight(context, threadId)) {
            throw new LunoraError("CONFLICT", "A memory is being saved from this chat. Try again in a moment.");
        }

        // A pull request watch's wake turn is claimed for this chat: the lock waits for it, so no message of a locked chat reaches a
        // model (`source-control/pr-watch-wake-lease.ts`). It is held from the claim until the turn ends, or lapses if the job dies.
        if (await wakeLeaseHeld(context, userId, threadId, now)) {
            throw new LunoraError("CONFLICT", "A pull request watch is waking this chat. Try again in a moment.");
        }

        // A file attach of this user is in flight: a file the attach read from this chat must not be locked out from under it
        // (`agent/file-attach-claim.ts`). The attach holds its claim for the length of one send or edit.
        if (await fileAttachInFlight(context, userId)) {
            throw new LunoraError("CONFLICT", "A file is being attached to a chat. Try again in a moment.");
        }

        // An attach into THIS chat, from anyone (a collaborator's send or edit), is in flight: the lock waits for its save.
        // Its claim is taken on this shard in the same transaction as the access check (`agent/file-attach-thread.ts`).
        if (await fileAttachInThread(context, threadId)) {
            throw new LunoraError("CONFLICT", "A file is being attached to this chat. Try again in a moment.");
        }

        if (thread.isPublic === true) {
            throw new LunoraError("BAD_REQUEST", "Stop sharing this chat before you lock it.");
        }

        // A grant, or an organization share (its field alone decides, `live-grant.ts#threadIsShared`): a lock never lands over one.
        if (await threadIsShared(context, thread)) {
            throw new LunoraError("BAD_REQUEST", "Remove shared access before you lock this chat.");
        }

        const epoch = newPasscodeEpoch();
        const { hash, iterations, salt } = await hashPasscode(passcode);

        await context.db.insert("threadPasscodes", {
            createdAt: now,
            epoch,
            failedAttempts: 0,
            hash,
            iterations,
            salt,
            threadId,
            updatedAt: now,
            userId,
        });
        // `snapshotsEndedAt` is the durable end of its snapshot links: removing the passcode later makes the chat shareable again, but
        // the links of this stretch stay dead (`chat/snapshots.ts#threadStillShareable`), whether or not the job below has run. Taken
        // after the passcode hash (about 0.6 s, with the shard free to run other requests), not at the mutation's start: a link whose
        // review passed in that gap is made at a time after `now` and must still fall at or before the stamp.
        // repo-rule-disable-next-line date-now-in-transaction -- read after the passcode hash on purpose, so it is later than `ctx.now`: a link whose review passed in that gap must fall at or before the stamp
        const endedAt = snapshotsEndedAtFor(thread, Math.max(now, Date.now()));

        await patchRow(context.db, "threads", thread, { lockedAt: now, snapshotsEndedAt: endedAt, updatedAt: now });
        // A locked chat is shared with no one, and a share whose shard commit failed (a row and a card with no field) must not outlive it.
        await endShareForLock(context, thread._id);
        // A locked chat refuses every guest post: a link already given out is withdrawn with its notes.
        await withdrawGuestLinksForThread(context, thread._id);
        // The job reclaims the rows of the links that ended.
        await scheduleEndSnapshotsForThread(context, thread._id, endedAt);
        // Condensed copies of its content made before the lock are not kept (`thread-summaries.ts`).
        await deleteThreadSummaries(context, threadId);
        // Text typed in it and not sent is not kept on the server any more (`drafts/`).
        await deleteDraftsOfThread(context, threadId);
        // Nor are title answers recorded for a run whose write has not settled (`agent/thread-title.ts`).
        await clearRecordedTitleAnswers(context, threadId);
        // Index the chat's attachments; until the walk stamps the row, the file gate scans its messages.
        await scheduleFileLinkBackfill(context, threadId, userId);
        // Former collaborators' notifications for this chat stop showing its title (`notifications/locked-redact.ts`).
        await scheduleGranteeRedaction(context, threadId, userId);

        const { expiresAt, proof } = await mintUnlockProof({ epoch, threadId, userId }, unlockSecret(), now);

        context.log.event("agent.enable_thread_lock", { locked: true });

        return { expiresAt, ok: true, proof };
    });

export const unlockThread = authMutation
    .use(rateLimit("threadLock/unlock"))
    .input({
        passcode: vPasscode,
        threadId: v.id("threads"),
    })
    .output(vLockResult)
    .mutation(async ({ args: { passcode, threadId }, ctx: context }) => {
        const { userId } = context.user;
        const { now } = context;
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, userId);

        if (!isThreadLocked(thread)) {
            return { ok: true };
        }

        const row = await requireLockedRow(context, threadId);
        const verdict = await checkPasscode(context, row, passcode, now);

        if (!verdict.ok) {
            return { ok: false, retryAfterMs: verdict.retryAfterMs };
        }

        const { expiresAt, proof } = await mintUnlockProof({ epoch: row.epoch, threadId, userId }, unlockSecret(), now);

        context.log.event("agent.unlock_thread", { unlocked: true });

        return { expiresAt, ok: true, proof };
    });

/** "Lock now": rotates the epoch, so every proof minted so far stops working. */
export const lockThread = authMutation
    .use(rateLimit("threadLock/unlock"))
    .input({ threadId: v.id("threads") })
    .output(vLockResult)
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat cannot be locked");

        const { userId } = context.user;
        const { now } = context;
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, userId);

        if (!isThreadLocked(thread)) {
            return { ok: true };
        }

        const row = await requireLockedRow(context, threadId);

        // `lockedAt` moves too: a stream or background run started under the earlier proof is "created before the lock" and stops (`lockedAfterCreation`).
        await patchRow(context.db, "threadPasscodes", row, { epoch: newPasscodeEpoch(), updatedAt: now });
        // The cutoff only moves forward (`enableThreadLock` stamps a time taken after its passcode hash, later than this mutation's `now`).
        const snapshotsEndedAt = snapshotsEndedAtFor(thread, now);

        await patchRow(context.db, "threads", thread, { lockedAt: now, snapshotsEndedAt, updatedAt: now });
        // A locked chat refuses every guest post: a link already given out is withdrawn with its notes.
        await withdrawGuestLinksForThread(context, thread._id);
        // Links made before this lock end with it (`snapshotsEndedAt`); the job reclaims their rows.
        await scheduleEndSnapshotsForThread(context, thread._id, snapshotsEndedAt);

        const backfillScheduled = row.filesIndexedAt === undefined;

        if (backfillScheduled) {
            await scheduleFileLinkBackfill(context, threadId, userId);
        }

        context.log.event("agent.lock_thread", { backfillScheduled, epochRotated: true });

        return { ok: true };
    });

export const changeThreadPasscode = authMutation
    .use(rateLimit("threadLock/unlock"))
    .input({
        currentPasscode: vPasscode,
        newPasscode: vPasscode,
        threadId: v.id("threads"),
    })
    .output(vLockResult)
    .mutation(async ({ args: { currentPasscode, newPasscode, threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat's passcode cannot be changed");

        const { userId } = context.user;
        const { now } = context;
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, userId);

        if (!isThreadLocked(thread)) {
            throw new LunoraError("BAD_REQUEST", "This chat has no passcode to change.");
        }

        if (!isAcceptablePasscode(newPasscode)) {
            throw new LunoraError("BAD_REQUEST", "The passcode must be between 6 and 200 characters.");
        }

        const row = await requireLockedRow(context, threadId);
        const verdict = await checkPasscode(context, row, currentPasscode, now);

        if (!verdict.ok) {
            return { ok: false, retryAfterMs: verdict.retryAfterMs };
        }

        // A new salt AND a new epoch: the old hash and every proof minted under it are dead.
        const epoch = newPasscodeEpoch();
        const { hash, iterations, salt } = await hashPasscode(newPasscode);

        await patchRow(context.db, "threadPasscodes", row, { epoch, failedAttempts: 0, hash, iterations, lockoutUntil: undefined, salt, updatedAt: now });
        await patchRow(context.db, "threads", thread, { lockedAt: now, updatedAt: now });

        const { expiresAt, proof } = await mintUnlockProof({ epoch, threadId, userId }, unlockSecret(), now);

        context.log.event("agent.change_thread_passcode", { changed: true });

        return { expiresAt, ok: true, proof };
    });

/** Removes the passcode. Needs the passcode itself, so a live session alone cannot strip the lock. */
export const removeThreadPasscode = authMutation
    .use(rateLimit("threadLock/unlock"))
    .input({
        passcode: vPasscode,
        threadId: v.id("threads"),
    })
    .output(vLockResult)
    .mutation(async ({ args: { passcode, threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat's passcode cannot be removed");

        const { userId } = context.user;
        const { now } = context;
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, userId);

        if (!isThreadLocked(thread)) {
            return { ok: true };
        }

        const row = await requireLockedRow(context, threadId);
        const verdict = await checkPasscode(context, row, passcode, now);

        if (!verdict.ok) {
            return { ok: false, retryAfterMs: verdict.retryAfterMs };
        }

        await context.db.delete("threadPasscodes", row._id);
        await patchRow(context.db, "threads", thread, { lockedAt: undefined, updatedAt: now });

        context.log.event("agent.remove_thread_passcode", { removed: true });

        return { ok: true };
    });

/**
 * A branch of a locked chat is locked too. The branch gets the parent's passcode
 * (same hash, salt and iteration count, so the same passcode opens it) under a
 * NEW epoch: a proof for the parent does not open the branch, and the branch
 * needs its own unlock. Called by `branchThread` after the branch is created and
 * before any message is copied, so no content lands in an unlocked branch.
 */
export const inheritPasscodeHandler = async (ctx: MutationCtx, args: { sourceThreadId: Id<"threads">; targetThreadId: Id<"threads"> }): Promise<null> => {
    const source = await readPasscodeRow(ctx.db, args.sourceThreadId);
    const target = await ctx.db.get("threads", args.targetThreadId);

    if (!source || !target) {
        throw new LunoraError("INTERNAL", "The locked chat's passcode is missing; the branch was not created.");
    }

    const now = Date.now();

    const ownerId = target.userId ?? source.userId;

    await ctx.db.insert("threadPasscodes", {
        createdAt: now,
        epoch: newPasscodeEpoch(),
        failedAttempts: 0,
        hash: source.hash,
        iterations: source.iterations,
        salt: source.salt,
        threadId: args.targetThreadId,
        updatedAt: now,
        userId: ownerId,
    });
    const endedAt = snapshotsEndedAtFor(target, now);

    await patchRow(ctx.db, "threads", target, { lockedAt: now, snapshotsEndedAt: endedAt, updatedAt: now });
    // A locked chat is shared with no one: a branch that inherits the lock carries no organization share.
    await endShareForLock(ctx, target._id);
    await withdrawGuestLinksForThread(ctx, target._id);
    await scheduleEndSnapshotsForThread(ctx, target._id, endedAt);
    await scheduleFileLinkBackfill(ctx, args.targetThreadId, ownerId);

    return null;
};

export const inheritThreadPasscode = internalMutation
    .input({ sourceThreadId: v.id("threads"), targetThreadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => await inheritPasscodeHandler(ctx, args));

/** Removes a thread's passcode rows: the cleanup when a branch cannot be completed. */
export const dropPasscodeRowsHandler = async (ctx: MutationCtx, args: { threadId: Id<"threads"> }): Promise<null> => {
    const rows = await ctx.db
        .query("threadPasscodes")
        .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
        .collect();

    for (const row of rows) {
        await ctx.db.delete("threadPasscodes", row._id);
    }

    return null;
};

export const dropThreadPasscodeRows = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => await dropPasscodeRowsHandler(ctx, args));
