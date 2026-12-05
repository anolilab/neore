/**
 * A chat shared with its whole organization, read-only.
 *
 * An explicit grant, like a `threadAccess` row: membership alone grants nothing. Two stores hold a share, in one order:
 * the thread's `orgSharedWith` and marker `orgShareId` (on the owner's shard), then the `threadShares` row (`.global()`, which the
 * shard gate and the routing read), written by a job once the field has committed. Unsharing deletes the row, then the field.
 *
 * INVARIANT: a row exists only while the field is set. The FIELD alone decides "is this chat shared" for the checks that refuse
 * what a shared chat may not do (lock, device tools, private chat); a field with no row is shared and grants no one anything,
 * which is the state any failure leaves. Admission needs both, naming the same share (the same marker).
 *
 * Membership is read at each use, never taken from the session: `liteAuthQuery` carries no active organization, and an
 * ex-member must lose access on their next call whatever any cache holds.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { LunoraError } from "lunorash/server";
import { internal } from "../_generated/internal";
import { patchRow } from "../lib/patch";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isThreadLocked } from "../lib/thread-lock";
import { systemDb } from "../lib/rls/scope";
import { type StoredRow, storedRow, storedRows } from "../lib/stored-row";

type Reader = Pick<QueryCtx, "db">;

/** The thread's share row, or `null`. `primary` for a decision that enforces a removal: a replica may still hold a deleted row. */
export const readOrgShare = async (
    ctx: Reader,
    threadId: Id<"threads">,
    { primary = false }: { primary?: boolean } = {},
): Promise<StoredRow<Doc<"threadShares">> | null> =>
    storedRow(await systemDb(ctx).threadShares.findFirst({ ...(primary && { consistency: "primary" as const }), where: { threadId } }));

/** Whether `userId` is a member of `organizationId`, past row-level security. */
export const isOrgMember = async (ctx: Reader, organizationId: string, userId: string, { primary = false }: { primary?: boolean } = {}): Promise<boolean> =>
    (await systemDb(ctx).member.findFirst({ ...(primary && { consistency: "primary" as const }), where: { organizationId, userId } })) !== null;

/** The share row of a chat, read past row-level security for the delete below. */
const sharesOf = async (ctx: Reader, threadId: Id<"threads">) => {
    const { page } = await systemDb(ctx).threadShares.findMany({ consistency: "primary", limit: 4, where: { threadId } });

    return storedRows(page);
};

/**
 * Deletes a share row read earlier, in ONE statement that names the row and the marker it was read with
 * (`DELETE ... WHERE id = ? AND shareId = ?`): a share written since patches the same row with a fresh marker and survives, where
 * a read followed by a delete by id would remove it. Returns whether this call deleted the row.
 */
export const deleteShareRowIfSame = async (ctx: Pick<MutationCtx, "db">, row: { _id: Id<"threadShares">; shareId?: string | null }): Promise<boolean> => {
    const { deleted } = await ctx.db.deleteWhere("threadShares", { _id: row._id, shareId: row.shareId ?? { isNull: true } });

    return deleted > 0;
};

/**
 * Takes the share's field and marker off the thread. With `ifShareId` (the marker of the share a queued job deleted), only if the
 * thread still carries that marker, read here in the owner's own transaction: a share written since carries a fresh one, and a
 * stale clear is then a no-op, so a row never ends up without its field.
 */
export const clearOrgSharedField = async (
    ctx: Pick<MutationCtx, "db">,
    threadId: Id<"threads">,
    options: { ifShareId?: string } | undefined = undefined,
): Promise<void> => {
    const thread = await ctx.db.get("threads", threadId);

    if (thread?.orgSharedWith === undefined || (options !== undefined && thread.orgShareId !== options.ifShareId)) {
        return;
    }

    await patchRow(ctx.db, "threads", thread, { orgSharedWith: undefined, orgShareId: undefined });
};

/**
 * Ends a chat's organization share, in the order that fails closed: the row first, then the field. Under the invariant (a row exists
 * only while the field is set) a chat whose field is unset has nothing to end, so on the paths every chat takes (trash, delete,
 * temporary, stateless) it returns after the thread read it needs anyway, with no read of the `.global()` row. `force` is for the
 * owner's explicit unshare, which repairs a share whatever state it finds.
 */
export const revokeOrgShare = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, { force = false }: { force?: boolean } = {}): Promise<void> => {
    if (!force) {
        const thread = await ctx.db.get("threads", threadId);

        // A thread already deleted (the last page of a purge) has no field to read: its rows are looked up and removed as a backstop.
        if (thread !== null && thread.orgSharedWith === undefined) {
            return;
        }
    }

    const rows = await sharesOf(ctx, threadId);

    for (const row of rows) {
        await ctx.db.delete("threadShares", row._id);
    }

    await clearOrgSharedField(ctx, threadId);
};

/**
 * The retries of {@link finishOrgShare}: after the first attempt, waits of 1, 2, 4 and 8 seconds, so the whole window is about 15
 * seconds plus the time the scheduler takes to deliver each attempt.
 */
export const FINISH_RETRY = { backoff: "exponential", baseMs: 1000, maxAttempts: 5, maxMs: 60_000 } as const;

/**
 * How old a field-only share must be before the field sweep may call its field stranded. Between the field's commit and
 * `finishOrgShare` a share is legitimately field-only, retries included (about 15 seconds, {@link FINISH_RETRY}); ten minutes is
 * forty times that, so a share still waiting for its row is never cleared, and a field that really lost its row waits at most
 * ten minutes more for the sweep that finds it.
 */
export const SHARE_GRACE_MS = 10 * 60 * 1000;

/** A fresh share marker, carrying the time of the share (`<ms>.<uuid>`): the field has no timestamp of its own. */
export const newShareMarker = (now: number): string => `${String(now)}.${crypto.randomUUID()}`;

/** How long ago a share marker was made; infinite for one that carries no time, which is older than any grace. */
export const shareMarkerAge = (marker: string | undefined, now: number): number => {
    const at = Number(marker?.split(".", 1)[0]);

    return Number.isFinite(at) ? now - at : Infinity;
};

/**
 * Shares the chat with `organizationId`: writes the field and its fresh marker on the owner's shard, and schedules the row
 * ({@link finishOrgShare}) with the same transaction. The row is therefore written only once the field has COMMITTED: a
 * transaction that fails after this call rolls the field back and schedules nothing, so no row is left without its field; a job
 * that then fails leaves the field alone, which grants nothing and which the field sweep repairs. The row is `.global()` (D1), and
 * a write to it inside a shard transaction would not roll back with it.
 *
 * The thread is read AGAIN here, on the owner's shard and in the transaction that writes: a lock, a trash, a temporary or a
 * stateless setting that landed after the caller read its copy is refused, so a share is never written over one.
 */
export const writeOrgShare = async (ctx: Pick<MutationCtx, "db" | "now" | "scheduler">, threadId: Id<"threads">, organizationId: string): Promise<void> => {
    const thread = await ctx.db.get("threads", threadId);

    if (!thread?.userId || thread.deleted === true || thread.deletingAt !== undefined || thread.isTemporary === true || thread.statelessMode === true) {
        throw new LunoraError("BAD_REQUEST", "A deleted, temporary or stateless chat cannot be shared with an organization.");
    }

    if (isThreadLocked(thread)) {
        throw new LunoraError("BAD_REQUEST", "A locked chat cannot be shared. Unlock it first.");
    }

    // The organization the caller validated must still be the chat's: a refile that landed meanwhile revoked the old share, and
    // this write must not bring it back.
    if (thread.organizationId !== organizationId) {
        throw new LunoraError("CONFLICT", "This chat was filed under another organization meanwhile. Try again.");
    }

    // A fresh marker with every write, in the field and (later) in the row: a clear queued for an earlier share finds another and does nothing.
    const shareId = newShareMarker(ctx.now);

    await patchRow(ctx.db, "threads", thread, { orgSharedWith: organizationId, orgShareId: shareId });
    await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.finishOrgShare, { organizationId, shareId, threadId }, thread.userId, FINISH_RETRY);
};

/**
 * Ends the share carrying `shareId`: its row (only a row with this marker, in one conditional statement), then the field, and the
 * field only while it still carries this marker. A newer share's row and field are never touched.
 */
const dropShare = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, shareId: string): Promise<void> => {
    const written = await readOrgShare(ctx, threadId, { primary: true });

    if (written?.shareId === shareId) {
        await deleteShareRowIfSame(ctx, written);
    }

    await clearOrgSharedField(ctx, threadId, { ifShareId: shareId });
};

/**
 * The second half of sharing, run after the field committed (`writeOrgShare`): the row, carrying the field's marker. It writes
 * nothing unless the thread still carries that very marker and organization: an unshare, a refile or a newer share in between
 * has taken the field, and a row for it would outlive it. An earlier row (a re-share) is rewritten in place, its thread key being unique.
 */
export const finishOrgShare = async (
    ctx: Pick<MutationCtx, "db">,
    { organizationId, shareId, threadId }: { organizationId: string; shareId: string; threadId: Id<"threads"> },
    now: number,
): Promise<boolean> => {
    const thread = await ctx.db.get("threads", threadId);

    if (!thread?.userId || thread.orgShareId !== shareId || thread.orgSharedWith !== organizationId) {
        return false;
    }

    // The chat must still be one the share was allowed for (the refusals `setThreadOrgShare` makes): the sweep re-runs this step for a
    // share whose row never came, long after it was made, and the chat may have changed state since.
    if (
        thread.organizationId !== organizationId ||
        thread.deleted === true ||
        thread.deletingAt !== undefined ||
        thread.isTemporary === true ||
        thread.statelessMode === true ||
        thread.runner === "host" ||
        isThreadLocked(thread)
    ) {
        await dropShare(ctx, threadId, shareId);

        return false;
    }

    const ownerId = thread.userId;
    const existing = await readOrgShare(ctx, threadId, { primary: true });

    if (existing?.shareId === shareId) {
        // A retry of this very step: the row is already this share's, and its revision and time stay as the first run left them.
    } else if (existing) {
        await ctx.db.patch("threadShares", existing._id, { organizationId, ownerId, revision: existing.revision + 1, shareId, updatedAt: now });
    } else {
        await ctx.db.insert("threadShares", {
            organizationId,
            orgPermission: "read",
            orgSharedAt: now,
            ownerId,
            revision: 1,
            shareId,
            threadId,
            updatedAt: now,
        });
    }

    // After the write, on the owner's shard and the primary: the global row is not fenced against a revoke that landed between the
    // check above and the insert, nor against an owner or organization that went meanwhile. A share that no longer holds has its
    // row removed (only a row carrying THIS marker: a newer share's row is never touched), so every order ends clean. A revoke
    // after this recheck deletes the row itself; the daily sweep and the membership check at each read are the backstop.
    const again = await ctx.db.get("threads", threadId);
    const holds =
        again?.orgShareId === shareId &&
        again.orgSharedWith === organizationId &&
        (await isOrgMember(ctx, organizationId, ownerId, { primary: true })) &&
        (await organizationExists(ctx, organizationId));

    if (!holds) {
        await dropShare(ctx, threadId, shareId);

        return false;
    }

    return true;
};

/** Whether the organization still exists, past row-level security and on the primary. */
const organizationExists = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<boolean> =>
    (await systemDb(ctx).organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } })) !== null;
