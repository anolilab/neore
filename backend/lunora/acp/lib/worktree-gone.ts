import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { claimFence, claimRow, recordClaimResult, releaseClaim } from "../../lib/claim-once";
import { patchRow } from "../../lib/patch";
import { isHostRunThread } from "./host-thread";

/**
 * A chat deleted for good takes its session rows with it, and a computer asks about a worktree by the id alone: with the rows gone,
 * "the chat was deleted" and "no chat ever had this" would read the same, and only the first may lead to a removal. So the delete leaves one
 * short record per worktree (an `idempotencyClaims` row, scope `worktree-gone`, key `<deviceId>:<worktreeId>`, tagged with the owner): it
 * holds no title, path or branch, only that the worktree's chat is gone and since when: the time it was moved to the trash when it was (its `result`),
 * else the claim's own `claimedAt`, so a chat that sat in the trash for a day before it was deleted for good does not start its week over.
 *
 * The record's `result` names the chat it is for (and the time it went to the trash, when it did). Two chats of one computer can carry the same short
 * worktree id (in different folders): the second delete finds the first one's record, marks it ambiguous, and the computer is told `unknown` for it
 * from then on, never the first chat's time.
 *
 * It lapses after {@link WORKTREE_GONE_TTL_MS}, is dropped when the computer reports the worktree removed, and goes with the account.
 */
const SCOPE = "worktree-gone";

/** Long enough that a computer that is off for weeks still learns of it when it next asks; the claim purge reclaims it afterwards. */
export const WORKTREE_GONE_TTL_MS = 120 * 24 * 60 * 60 * 1000;

const keyOf = (deviceId: string, worktreeId: string): string => `${deviceId}:${worktreeId}`;

/** The sessions of one chat read per page for their worktrees: a chat has a handful, one per agent switch or `/clear`. */
const SESSIONS_READ = 50;

/** The pages of them one delete reads (500 sessions), so a delete's first page stays bounded. */
const SESSION_PAGES = 10;

/** What the record's `result` holds. */
interface GoneRecord {
    ambiguous?: boolean;
    thread?: string;
    trashedAt?: number;
}

const encode = (record: GoneRecord): string => JSON.stringify(record);

const decode = (result: string | undefined): GoneRecord => {
    try {
        const parsed: unknown = JSON.parse(result ?? "");

        return typeof parsed === "object" && parsed !== null ? (parsed as GoneRecord) : {};
    } catch {
        return {};
    }
};

/**
 * Records that the chat is being deleted for good, for each worktree its sessions started. Called with the delete's first page, while the
 * session rows still exist; a repeated call keeps the first record, so the time is the delete's own. A session whose worktree never came up
 * (`failed`) has no folder to clean and records nothing.
 */
export const recordWorktreesGone = async (
    ctx: Pick<MutationCtx, "db">,
    thread: Pick<Doc<"threads">, "_id" | "deletedAt" | "runner" | "userId">,
): Promise<void> => {
    const { userId } = thread;

    // Only a coding agent's thread has worktrees, and only a thread with an owner can name whose they are.
    if (userId === undefined || !isHostRunThread(thread)) {
        return;
    }

    const recorded = new Set<string>();
    let cursor: string | undefined;

    for (let pages = 0; pages < SESSION_PAGES; pages += 1) {
        const { continueCursor, isDone, page } = await ctx.db.acpSessions.findMany({ cursor, limit: SESSIONS_READ, where: { threadId: thread._id } });

        for (const session of page) {
            if (session.worktreeId === undefined || session.worktreeState === "failed" || session.userId !== userId) {
                continue;
            }

            const key = keyOf(session.deviceId as string, session.worktreeId);

            if (recorded.has(key)) {
                continue;
            }

            recorded.add(key);
            await recordOne(ctx, key, userId, thread);
        }

        if (isDone) {
            return;
        }

        cursor = continueCursor ?? undefined;
    }
};

/** The record of one worktree: this chat's, or, when another chat's is already there, that one marked as shared by two. */
const recordOne = async (ctx: Pick<MutationCtx, "db">, key: string, userId: string, thread: Pick<Doc<"threads">, "_id" | "deletedAt">): Promise<void> => {
    const claimedAt = await claimFence(ctx, SCOPE, key, { ttlMs: WORKTREE_GONE_TTL_MS, userId });

    if (claimedAt !== null) {
        await recordClaimResult(
            ctx,
            SCOPE,
            key,
            claimedAt,
            encode({ thread: String(thread._id), ...(thread.deletedAt !== undefined && { trashedAt: thread.deletedAt }) }),
        );

        return;
    }

    const row = await claimRow(ctx, SCOPE, key);
    const earlier = decode(row?.result);

    // A repeated call for the same chat keeps its first record. Another chat under the same id cannot be told apart from it: the id says nothing sure.
    if (row !== null && row.userId === userId && earlier.thread !== String(thread._id) && earlier.ambiguous !== true) {
        await patchRow(ctx.db, "idempotencyClaims", row, { result: encode({ ...earlier, ambiguous: true }) });
    }
};

/** When the worktree's chat was deleted for good, or `null` when no record says so (or it is another account's). */
export const worktreeGoneAt = async (ctx: Pick<QueryCtx, "db">, deviceId: string, worktreeId: string, userId: string): Promise<number | null> => {
    const row = await claimRow(ctx, SCOPE, keyOf(deviceId, worktreeId));

    if (row === null || row.userId !== userId) {
        return null;
    }

    const record = decode(row.result);

    // Two chats under this id: which one the computer's folder belongs to is not known.
    if (record.ambiguous === true) {
        return null;
    }

    const trashed = Number(record.trashedAt);

    // The time it went to the trash, when that is known and not later than the delete (a time ahead of the claim is not believed).
    return Number.isFinite(trashed) && trashed > 0 && trashed <= row.claimedAt ? trashed : row.claimedAt;
};

/** The computer says the folder is gone: the record has done its work. */
export const forgetWorktreeGone = async (ctx: Pick<MutationCtx, "db">, deviceId: string, worktreeId: string): Promise<void> => {
    await releaseClaim(ctx, SCOPE, keyOf(deviceId, worktreeId));
};
