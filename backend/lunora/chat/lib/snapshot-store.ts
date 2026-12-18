/**
 * The write surface of `chatSnapshots` / `chatSnapshotBodies`, kept apart from the procedures so `agent/threads.ts`, the account
 * erasure and the sweep can end snapshots without importing them.
 *
 * Reads never rely on these removals for correctness: an expired row is refused on every read, and a read re-checks the chat (locked,
 * trashed, deleted or temporary: refused) on its owner's shard. The removals reclaim rows.
 */
import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { sha256Hex } from "../../lib/crypto";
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
export const newSnapshotToken = (): string => [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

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

/** The snapshots of a chat, at most {@link SNAPSHOT_MAX_PER_THREAD} (the cap holds on the chat's own shard, so one page is all of them). */
export const snapshotsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">) => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({ consistency: "primary", limit: SNAPSHOT_MAX_PER_THREAD + 1, where: { threadId } });

    return page;
};

/**
 * Ends every snapshot of a chat that was locked, trashed, deleted or made temporary, in a job on this shard so the write that
 * triggered it spends one `.global()` read and no deletes; none is scheduled for a chat with no links. Meanwhile no read serves them
 * (`chat/snapshots.ts#threadStillShareable`).
 */
export const scheduleEndSnapshotsForThread = async (ctx: Pick<MutationCtx, "db" | "scheduler">, threadId: Id<"threads">): Promise<void> => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({ consistency: "primary", limit: 1, where: { threadId } });

    if (page.length > 0) {
        await runAfterOnShard(ctx.scheduler, 0, internal.chat.snapshots.endThreadSnapshots, { threadId }, currentShard() ?? ROOT_SHARD_KEY);
    }
};
