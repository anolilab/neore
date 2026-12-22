/**
 * A chat shared with its whole organization, read-only.
 *
 * An explicit grant, like a `threadAccess` row: membership alone grants nothing. A share is two things that agree: the thread's
 * `orgSharedWith` and marker `orgShareId` (on the owner's shard), and ONE immutable `threadShares` row carrying the same marker as
 * its `shareId` (`.global()`, which the shard gate and the routing read). A row is inserted once and never updated; a re-share writes
 * a NEW marker and inserts a NEW row; an earlier marker's row grants nothing from then on and is swept once old (an unshare
 * deletes it at once). So a row can only be deleted by its own
 * `shareId`, which no newer share shares, and no delete has to be conditional.
 * (The one write a row ever gets is an account merge moving `ownerId` to the surviving account: `shareId` and `orgSharedAt` stay as they were,
 * so the marker still matches the thread afterwards.)
 *
 * `setThreadOrgShare` writes the field (a new marker) and inserts the row in ONE mutation. The row is `.global()` (D1), so if the
 * shard transaction fails after the insert the row stays; it names a marker no thread will ever hold, grants nothing, and the
 * sweep removes it once it is old. Admission needs the field, a row with the same marker, the organization and both memberships to
 * agree; every other state grants nothing.
 *
 * STATE TABLE (field = the thread's marker `F`; row = a `threadShares` row with marker `R`; "old" = older than `SHARE_GRACE_MS`):
 *
 * | field | row            | age                   | meaning                       | admit | sweep (per shard)        | prune / erase  | revoke / unshare |
 * | ----- | -------------- | --------------------- | ----------------------------- | ----- | ------------------------ | -------------- | ---------------- |
 * | F     | R = F          | any                   | shared                        | yes   | keeps both               | deletes row    | row, then field  |
 * | F     | none           | field young (< grace) | a share being written         | no    | keeps the field          | nothing to do  | clears field     |
 * | F     | none           | field old             | revoked or its row was pruned | no    | clears the field (by F)  | nothing to do  | clears field     |
 * | F     | R != F         | row old               | row of an earlier share (a re-share leaves it) | no | deletes the row | deletes row | deletes row |
 * | F     | R != F         | row young             | row of a share in flight      | no    | keeps it                 | deletes row    | deletes row      |
 * | none  | R (any)        | row old               | orphan: its field never came  | no    | deletes the row          | deletes row    | deletes row      |
 * | none  | R (any)        | row young             | row written before its field  | no    | keeps it (field in flight) | deletes row  | deletes row      |
 * | none  | none           | -                     | not shared                    | no    | -                        | -              | -                |
 *
 * The sweep only ever ENDS things: it never writes or rewrites a row. A share whose field commit failed leaves an orphan row that is
 * swept; one whose row insert failed fails the whole mutation (the field rolls back with it). "Is this chat shared" for the lock,
 * device tools and private chat is the FIELD alone (`live-grant.ts#threadIsShared`): a field with no row is shared and grants no one
 * anything, and a row with no field is not shared at all.
 *
 * Membership is read at each use, never taken from the session: `liteAuthQuery` carries no active organization, and an
 * ex-member must lose access on their next call whatever any cache holds.
 */
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { LunoraError } from "lunorash/server";
import { patchRow } from "../lib/patch";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isThreadLocked } from "../lib/thread-lock";
import { systemDb } from "../lib/rls/scope";
import { SYSTEM_ACTOR } from "../sharing-history/events";
import { recordSharingEvent } from "../sharing-history/record";
import { ensureShareCard, findShareCard } from "./share-card";
import { type StoredRow, storedRows } from "../lib/stored-row";

type Reader = Pick<QueryCtx, "db">;

/** Whether `userId` is a member of `organizationId`, past row-level security. */
export const isOrgMember = async (ctx: Reader, organizationId: string, userId: string, { primary = false }: { primary?: boolean } = {}): Promise<boolean> =>
    (await systemDb(ctx).member.findFirst({ ...(primary && { consistency: "primary" as const }), where: { organizationId, userId } })) !== null;

/** Rows one thread's revoke reads: the share's own row, and any left by earlier shares or an interrupted commit. */
export const THREAD_ROWS = 10;

/** The share rows of a chat (the current share's, and any orphans), read on the primary past row-level security. */
export const rowsOfThread = async (
    ctx: Reader,
    threadId: Id<"threads">,
    { newestFirst = false, primary = true }: { newestFirst?: boolean; primary?: boolean } = {},
): Promise<StoredRow<Doc<"threadShares">>[]> => {
    const { page } = await systemDb(ctx).threadShares.findMany({
        ...(primary && { consistency: "primary" as const }),
        limit: THREAD_ROWS,
        // The newest first, for a reader that must find the CURRENT share among older rows (another organization's included).
        ...(newestFirst && { orderBy: [{ orgSharedAt: "desc" as const }] }),
        where: { threadId },
    });

    return storedRows(page);
};

/**
 * Takes the share's field and marker off the thread. With `ifShareId` (the marker of the share being ended), only if the thread still
 * carries that marker, read here in the owner's own transaction: a share written since carries a fresh one, and a stale clear is then
 * a no-op.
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
 * Ends a chat's organization share: its rows, each deleted by its own id (an immutable row, so a newer share's row is never the one
 * read), then the field. A chat whose field is unset has nothing to end, so on the paths every chat takes (trash, delete, temporary,
 * stateless) this returns after the thread read it needs anyway, with no read of the `.global()` table; any orphan row it leaves is
 * the sweep's. `force` is for the owner's explicit unshare, which removes whatever rows it finds.
 *
 * A share that really ended writes one row of the sharing history (`sharing-history/record.ts`), two more statements, counted below.
 *
 * Returns the `.global()` statements it planned, counted as the repo counts them (a read is one, a delete is two): a caller that
 * also drains global rows in the same invocation (the first page of a purge) takes the rest of its 50-statement budget from this.
 */
export const revokeOrgShare = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    threadId: Id<"threads">,
    {
        actor,
        force = false,
        onRowsRead,
        record = true,
    }: {
        /** Who ended it, for the sharing history: the person who chose to. Absent, the end is the system's (a lock, a trash, a delete, a refile). */
        actor?: { actorId: string; viaAdmin?: boolean };
        force?: boolean;
        /** Told how many of the chat's rows the one page read held: a full page ({@link THREAD_ROWS}) means more may remain. */ onRowsRead?: (
            count: number,
        ) => void;
        /** False where no history row is wanted: the erasure of an account, whose rows the erase step pseudonymises. */
        record?: boolean;
    } = {},
): Promise<number> => {
    const thread = await ctx.db.get("threads", threadId);

    // A thread already deleted (the last page of a purge) has no field to read: its rows are looked up and removed as a backstop.
    if (!force && thread !== null && thread.orgSharedWith === undefined) {
        return 0;
    }

    let statements = 0;
    const deleted = new Set<string>();

    // The current share's row first, found by its marker: a chat re-shared many times may hold more rows than one page of the chat's rows.
    if (thread?.orgShareId !== undefined) {
        const { page } = await systemDb(ctx).threadShares.findMany({ consistency: "primary", limit: 2, where: { shareId: thread.orgShareId } });

        statements += 1;

        for (const row of storedRows(page)) {
            await ctx.db.delete("threadShares", row._id);
            deleted.add(row._id);
            statements += 2;
        }
    }

    const rows = await rowsOfThread(ctx, threadId);

    statements += 1;
    onRowsRead?.(rows.length);

    const remaining = rows.filter((candidate) => !deleted.has(candidate._id));

    for (const row of remaining) {
        await ctx.db.delete("threadShares", row._id);
        statements += 2;
    }

    await clearOrgSharedField(ctx, threadId);

    // One row in the history, only for a share that really ended: the thread's field named an organization when it was read above. The
    // chat's remaining rows of earlier or half-written shares are no share. One more `.global()` write, two statements.
    if (record && thread?.orgSharedWith !== undefined && thread.userId !== undefined) {
        await recordSharingEvent(ctx, {
            actorId: actor?.actorId ?? SYSTEM_ACTOR,
            itemId: threadId,
            itemKind: "thread",
            kind: "thread.org_unshared",
            organizationId: thread.orgSharedWith,
            ownerId: thread.userId,
            viaAdmin: actor?.viaAdmin,
        });
        statements += 2;
    }

    return statements;
};

/**
 * Ends every trace of an organization share the chat's own field no longer vouches for, where the chat stops being shareable (the
 * lock): the share rows by `threadId` whatever the field says, and the card's title. A share whose shard commit failed leaves a row and a
 * titled card in D1 with no field and no card gate (`writeOrgShare` inserts both before the commit), and `revokeOrgShare`'s early
 * return (no field, nothing to end) would leave them until the sweep: the list of the organization would show the row, with the title,
 * of a chat that is now locked. A lock is refused over a grant, so only a pending invite can still reference the card: it then KEEPS
 * the card with its title off and the gate set, and the card's own trigger brings the title back on unlock; with no reference the card goes.
 * The card is deleted through the unguarded database when its owner is not the thread's (a merged guest's: the thread on this shard proves
 * the owner, as `ensureShareCard` does). Returns the `.global()` statements planned (a read is 1, a delete 2).
 */
export const endShareForLock = async (ctx: Pick<MutationCtx, "db" | "now" | "scheduler">, threadId: Id<"threads">): Promise<number> => {
    let rowsRead = 0;
    let statements = await revokeOrgShare(ctx, threadId, {
        force: true,
        onRowsRead: (count) => {
            rowsRead = count;
        },
    });
    const thread = await ctx.db.get("threads", threadId);

    if (thread === null) {
        return statements;
    }

    // The inline pass ends one page of rows; a full page may have left more (a chat re-shared that often), which the drain ends a page at a time,
    // as after a refile. The lock's own work stays one page.
    if (rowsRead >= THREAD_ROWS && thread.userId !== undefined) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.drainThreadShareRows, { threadId }, thread.userId);
    }

    const card = await findShareCard(ctx, threadId);

    statements += 1;

    if (card === null) {
        return statements;
    }

    const pending = await systemDb(ctx).threadInvites.findFirst({
        consistency: "primary",
        where: { expiresAt: { gte: ctx.now }, status: "pending", threadId },
    });

    statements += 1;

    if (pending !== null) {
        // The thread is locked by now, so the card is made from it without a title; the gate lets the unlock's sync restore it.
        await ensureShareCard(ctx, thread);
        statements += 2;

        return statements;
    }

    await (card.ownerId === thread.userId ? ctx.db : systemDb(ctx)).delete("threadShareCards", card._id);
    statements += 2;

    if (thread.shareCard !== undefined) {
        await patchRow(ctx.db, "threads", thread, { shareCard: undefined });
    }

    return statements;
};

/**
 * How old a row or a field's marker must be before the sweep may end it for want of its other half. A shard commit takes seconds and
 * the row is inserted moments before it, so ten minutes is far longer than any share in flight, and a leftover waits at most that
 * long (plus the sweep's interval) to go.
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
 * Shares the chat with `organizationId`: a fresh marker in the thread's field, and a new row carrying it, in this one mutation.
 * Rows of earlier markers are NOT deleted here: the row is `.global()` (D1) and does not roll back with the shard, so deleting the
 * old one inside a mutation whose commit then fails would leave the old marker in the field with its row gone. An earlier row
 * matches no marker and grants nothing; the row sweep deletes it once it is old, and an unshare deletes the current row and up to a page of the others at once (the rest wait for the sweep). See the state table.
 *
 * The thread is read AGAIN here, on the owner's shard and in the transaction that writes: a lock, a trash, a temporary or a
 * stateless setting that landed after the caller read its copy is refused, so a share is never written over one.
 */
export const writeOrgShare = async (ctx: Pick<MutationCtx, "db" | "now">, threadId: Id<"threads">, organizationId: string): Promise<void> => {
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

    const shareId = newShareMarker(ctx.now);

    await patchRow(ctx.db, "threads", thread, { orgSharedWith: organizationId, orgShareId: shareId });
    await ctx.db.insert("threadShares", { organizationId, orgPermission: "read", orgSharedAt: ctx.now, ownerId: thread.userId, shareId, threadId });
    // The chat's card, for the lists (`share-card.ts`): it decorates, so a failure here fails the share rather than leave it untitled.
    await ensureShareCard(ctx, thread);
};

/**
 * Which of `owners` are members of `organizationId`, from one read. `member` is not unique on (organization, user), so duplicate rows
 * can fill the page and push another owner's row out of it: a full page therefore answers `complete: false`, and the caller keeps the
 * shares of every owner not returned (it only deletes on a page that was not full, where a missing owner really is not a member).
 */
export const membersAmong = async (
    ctx: Reader,
    organizationId: string,
    owners: string[],
    { primary = true }: { primary?: boolean } = {},
): Promise<{ complete: boolean; present: Set<string> }> => {
    const limit = owners.length * 2;
    const { page } = await systemDb(ctx).member.findMany({
        ...(primary && { consistency: "primary" as const }),
        limit,
        where: { organizationId, userId: { in: owners } },
    });

    return { complete: page.length < limit, present: new Set(storedRows(page).map((member) => member.userId)) };
};
