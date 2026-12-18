/**
 * The write surface of `chatSnapshots` / `chatSnapshotBodies`, kept apart from the procedures so `agent/threads.ts`, the account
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
import { SNAPSHOT_MAX_PER_THREAD } from "./snapshot";

/** Links one sweep or erasure batch removes: a read, then two deletes per link, each counted twice, stays under the 50-statement budget. */
export const SNAPSHOT_REMOVAL_BATCH = 10;

export const SNAPSHOT_TOKEN_MAX_LENGTH = 128;

/** The token's SHA-256 is all that is stored. */
export const hashSnapshotToken = async (token: string): Promise<string> => await sha256Hex(token);

/** 256 random bits as hex: unguessable, and URL-safe without encoding. */
export const newSnapshotToken = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

/** Each row's body, then the row, one at a time (a body with no row is unreachable, a row with no body reads as not found). */
export const deleteSnapshotRows = async (
    ctx: Pick<MutationCtx, "db">,
    rows: ReadonlyArray<{ _id: Id<"chatSnapshots">; bodyId: Id<"chatSnapshotBodies"> }>,
): Promise<void> => {
    const db = systemDb(ctx);

    for (const row of rows) {
        await db.delete("chatSnapshotBodies", row.bodyId);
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
 * The links of a chat made at or before `endedAt` (the moment its sharing ended), a page of at most {@link SNAPSHOT_MAX_PER_THREAD}
 * + 1. The cutoff is in the query, not a filter after it: a link made since (the chat was restored or unlocked and shared again)
 * must neither be removed nor fill the page, or "a full page means more" would stop being true.
 */
export const snapshotsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">, endedAt: number) => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_MAX_PER_THREAD + 1,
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
