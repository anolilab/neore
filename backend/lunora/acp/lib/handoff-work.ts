import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { BATCH } from "../../gdpr/batch";
import { patchRow } from "../../lib/patch";
import type { HandoffReason } from "./handoff-result";

/** How many of a chat's handoffs are read: each is a confirmed click, and only the newest ones matter. */
const ROWS_READ = 20;
/** Rows one read of an export takes. */
const EXPORT_PAGE = 100;

export type HandoffWork = Doc<"acpHandoffWork">;

/** What a start asks the computer to begin the chat's worktree with: the pushed branch by its id, and the two hashes the computer checks it by. */
export type HandoffStart = { id: string; repoKey: string; seal: string };

/** The click id of a handoff's switch, which its new session's id is made from: the same for every try. */
export const switchClickOf = (row: Pick<HandoffWork, "callId" | "requestId">): string => `handoff:${row.requestId}:${row.callId}`;

/** A chat's handoffs, the newest first. */
export const handoffsOfThread = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<HandoffWork[]> => {
    const { page } = await ctx.db.acpHandoffWork.findMany({ limit: ROWS_READ, orderBy: [{ _creationTime: "desc" }], where: { threadId } });

    return page;
};

/** Every handoff of these chats, the oldest first, for the person's export: {@link handoffsOfThread} stops at the newest ones. */
export const allHandoffsOf = async (ctx: Pick<QueryCtx, "db">, threadIds: Iterable<Id<"threads">>): Promise<HandoffWork[]> => {
    const found: HandoffWork[] = [];
    const distinct = new Set(threadIds);

    for (const threadId of distinct) {
        let cursor: string | undefined;

        do {
            const read = await ctx.db.acpHandoffWork.findMany({ cursor, limit: EXPORT_PAGE, orderBy: [{ _creationTime: "asc" }], where: { threadId } });

            found.push(...read.page);
            cursor = read.isDone ? undefined : (read.continueCursor ?? undefined);
        } while (cursor !== undefined);
    }

    return found;
};

/** The handoff of this call, when it is one of the chat's. */
export const handoffOfCall = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, callId: string): Promise<HandoffWork | undefined> => {
    const rows = await handoffsOfThread(ctx, threadId);

    return rows.find((row) => row.callId === callId);
};

export const failHandoff = async (
    ctx: Pick<MutationCtx, "db">,
    row: HandoffWork,
    reason: HandoffReason,
    now: number,
    { maybeOnRemote = false } = {},
): Promise<void> => {
    await patchRow(ctx.db, "acpHandoffWork", row, { reason, state: "failed", updatedAt: now, ...(maybeOnRemote && { maybeOnRemote }) });
};

const isTargetOf = (row: HandoffWork, where: { deviceId: Id<"devices">; folderId: string }): boolean =>
    row.targetDeviceId === where.deviceId && row.targetFolderId === where.folderId;

/**
 * What a start in this worktree must begin with, when the worktree is one that was to be made from another computer's work and no session has opened in it
 * yet: every start of the chat asks again until one does, so a first try that failed never leads to a worktree without the work.
 */
export const pendingHandoffStart = async (
    ctx: Pick<QueryCtx, "db">,
    where: { deviceId: Id<"devices">; folderId: string; threadId: Id<"threads">; worktreeId: string },
): Promise<HandoffStart | undefined> => {
    const rows = await handoffsOfThread(ctx, where.threadId);
    const row = rows.find((candidate) => candidate.worktreeId === where.worktreeId && isTargetOf(candidate, where) && candidate.state === "captured");

    return row?.seal === undefined ? undefined : { id: row.handoffId, repoKey: row.repoKey, seal: row.seal };
};

/** The agent opened in the worktree that was made from the work. */
export const markHandoffFetched = async (ctx: Pick<MutationCtx, "db">, session: Doc<"acpSessions">, now: number): Promise<void> => {
    const rows = await handoffsOfThread(ctx, session.threadId);
    const row = rows.find(
        (candidate) => candidate.state === "captured" && candidate.worktreeId === session.worktreeId && candidate.targetDeviceId === session.deviceId,
    );

    if (row) {
        await patchRow(ctx.db, "acpHandoffWork", row, { fetchedAt: now, state: "fetched", updatedAt: now });
    }
};

/**
 * An ordinary switch of a chat whose work no session has opened with yet. To another agent in the folder the work was to go to, the work still goes there
 * with the next start, and its row is returned. Anywhere else it is not brought in any more; its branch stays, and can be deleted.
 */
export const settlePendingHandoffs = async (
    ctx: Pick<MutationCtx, "db">,
    args: { deviceId: Id<"devices">; folderId: string; now: number; threadId: Id<"threads">; worktreeId: string | undefined },
): Promise<HandoffWork | undefined> => {
    const rows = await handoffsOfThread(ctx, args.threadId);
    let kept: HandoffWork | undefined;

    for (const row of rows) {
        if (row.state !== "captured") {
            continue;
        }

        if (row.worktreeId === args.worktreeId && isTargetOf(row, args)) {
            kept = row;
        } else {
            await failHandoff(ctx, row, "replaced", args.now);
        }
    }

    return kept;
};

/**
 * The worktree the chat had before a handoff that never opened, for a start anywhere but where the work was to go: the handoff's own was never made, and
 * holds nothing of the chat. `null` when `worktreeId` is no such handoff's.
 */
export const worktreeBeforeHandoff = async (
    ctx: Pick<QueryCtx, "db">,
    args: { deviceId: Id<"devices">; folderId: string; threadId: Id<"threads">; worktreeId: string },
): Promise<{ worktreeId: string | undefined } | null> => {
    const rows = await handoffsOfThread(ctx, args.threadId);
    const row = rows.find((candidate) => candidate.worktreeId === args.worktreeId);

    if (!row || row.fetchedAt !== undefined || isTargetOf(row, args)) {
        return null;
    }

    const before = await ctx.db.get("acpSessions", row.sessionId);

    return { worktreeId: before?.reopenInFolder === true ? undefined : before?.worktreeId };
};

/** One batch of a gone thread's hand-off rows. `true` when none are left. */
export const eraseHandoffsOfThreadBatch = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const { page } = await ctx.db.acpHandoffWork.findMany({ limit: BATCH, where: { threadId } });

    for (const row of page) {
        await ctx.db.delete("acpHandoffWork", row._id);
    }

    return page.length < BATCH;
};

export const eraseHandoffsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<void> => {
    let done = false;

    while (!done) {
        done = await eraseHandoffsOfThreadBatch(ctx, threadId);
    }
};
