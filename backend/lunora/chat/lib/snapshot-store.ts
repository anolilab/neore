/**
 * The write surface of `chatSnapshots` / `chatSnapshotBodies` / `chatSnapshotSlots`, kept apart from the procedures so `agent/threads.ts`, the account
 * erasure and the sweep can end snapshots without importing them.
 *
 * Reads never rely on these removals for correctness: an expired row is refused on every read, and a read re-checks the chat (locked,
 * trashed, deleted or temporary: refused, and a link made before its sharing last ended: refused) on its owner's shard. The removals
 * reclaim rows.
 */
import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { bytesToHex, sha256Hex } from "../../lib/crypto";
import { systemDb } from "../../lib/rls/scope";
import { currentShard, ROOT_SHARD_KEY } from "../../lib/shard-context";
import { runAfterOnShard } from "../../lib/shard-scheduler";

/** Deletes a link takes: its body, its place, its row (`deleteSnapshotRows`, in that order). */
export const SNAPSHOT_DELETES_PER_LINK = 3;

/**
 * Links one sweep or erasure batch removes: each takes {@link SNAPSHOT_DELETES_PER_LINK} deletes, each counted twice (a `.global()`
 * delete reads, then writes), so seven links are 42 of the invocation's 50 `.global()` statements, and the one or two reads that find
 * them 44.
 */
export const SNAPSHOT_REMOVAL_BATCH = 7;

/** Rows one call may delete, a link's deletes counted: the room a sweep or erasure page of bodies and places is sized by. */
export const SNAPSHOT_REMOVAL_DELETES = SNAPSHOT_REMOVAL_BATCH * SNAPSHOT_DELETES_PER_LINK;

export const SNAPSHOT_TOKEN_MAX_LENGTH = 128;

/** The token's SHA-256 is all that is stored. */
export const hashSnapshotToken = async (token: string): Promise<string> => await sha256Hex(token);

/** 256 random bits as hex: unguessable, and URL-safe without encoding. */
export const newSnapshotToken = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Each row's body, then its place, then the row, one at a time. The `.global()` deletes are not one transaction, so the order decides
 * what a failure part-way leaves, and the row goes LAST because it is the only record of the other two (the body's id, the place's id):
 * whatever stops the removal leaves a row that a revoke, the sweep, the end of the chat's sharing or an erasure still finds and runs
 * again, never a place or a body that nothing names.
 *
 * - After the body: the row reads as not found (no content), keeps its place and is retried whole.
 * - After the place: the row holds none of the maker's places any more, so the cap counts it against the range (`snapshot-slots.ts`), and
 *   a deleted place's id is never given to another link, so nothing else can claim that place by mistake. A retry finds the row.
 *
 * A body or a place already gone (a create took the place once its link had lapsed; a retry) is a delete of nothing.
 */
export const deleteSnapshotRows = async (
    ctx: Pick<MutationCtx, "db">,
    rows: ReadonlyArray<{ _id: Id<"chatSnapshots">; bodyId: Id<"chatSnapshotBodies">; slotId?: Id<"chatSnapshotSlots"> }>,
): Promise<void> => {
    const db = systemDb(ctx);

    for (const row of rows) {
        await db.delete("chatSnapshotBodies", row.bodyId);

        if (row.slotId !== undefined) {
            await db.delete("chatSnapshotSlots", row.slotId);
        }

        await db.delete("chatSnapshots", row._id);
    }
};

/**
 * The cutoff to stamp on a chat whose sharing ends at `at` (`threads.snapshotsEndedAt`): never earlier than one already stamped, since a
 * write that ran later can carry an earlier clock reading (a lock stamps a time taken after its passcode hash). The caller stamps this
 * value AND hands the same one to {@link scheduleEndSnapshotsForThread}.
 */
export const snapshotsEndedAtFor = (thread: { snapshotsEndedAt?: number }, at: number): number => Math.max(at, thread.snapshotsEndedAt ?? 0);

/**
 * The links of a chat made at or before `endedAt` (the moment its sharing ended), a page of at most {@link SNAPSHOT_REMOVAL_BATCH}
 * + 1: the job removes the first batch and, when the page is longer, runs again. The cutoff is in the query, not a filter after it:
 * a link made since (the chat was restored or unlocked and shared again) must neither be removed nor fill the page, or "a longer page
 * means more" would stop being true.
 */
export const snapshotsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, endedAt: number) => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_REMOVAL_BATCH + 1,
        where: { createdAt: { lte: endedAt }, threadId },
    });

    return page;
};

/**
 * Reclaims the links of a chat whose sharing ended at `endedAt` (locked, trashed, deleted or made temporary), in a job on this shard
 * so the write that triggered it spends one `.global()` read and no deletes; none is scheduled for a chat with no such links. The
 * job takes only links made at or before `endedAt`, in every page, so one made after the chat became shareable again survives it.
 *
 * The job is not what ends a link: the write that ended sharing also stamps `threads.snapshotsEndedAt` with the same `endedAt`,
 * and a read refuses a link made at or before it (`chat/snapshots.ts#threadStillShareable`) whether or not this has run.
 */
export const scheduleEndSnapshotsForThread = async (ctx: Pick<MutationCtx, "db" | "scheduler">, threadId: Id<"threads">, endedAt: number): Promise<void> => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({ consistency: "primary", limit: 1, where: { createdAt: { lte: endedAt }, threadId } });

    if (page.length > 0) {
        await runAfterOnShard(ctx.scheduler, 0, internal.chat.snapshots.endThreadSnapshots, { endedAt, threadId }, currentShard() ?? ROOT_SHARD_KEY);
    }
};
