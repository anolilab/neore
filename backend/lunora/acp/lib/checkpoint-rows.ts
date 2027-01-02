/**
 * The cloud's half of a file checkpoint: one row per turn (`acpCheckpoints`), written from the `checkpoint` events a computer posts, and the clearing of
 * the one place a list of paths can sit, a dry run's call output.
 *
 * Nothing here holds a path, a tree id or file content. A state is a status, the fixed reason it was not recorded and a file count; the checkpoint is
 * named by a random id the computer minted. The list of relative paths a dry run returns is the call's `output` only (`restore-result.ts`), and every
 * function below that takes a plan away does so by blanking that output.
 */
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { patchDeviceCall } from "../../devices/lib/call-writes";
import { patchRow } from "../../lib/patch";
import { noteShardDueOrRetry } from "../../lib/shard-housekeeping";
import type { vHostEvent } from "../validators";
import { CHECKPOINT_KEEP_MS, CHECKPOINTS_PER_THREAD } from "./constants";

type Event = Infer<typeof vHostEvent>;
type CheckpointEvent = Extract<Event, { kind: "checkpoint" }>;

/** Rows read or removed in one go by the sweeps below. */
const BATCH = 200;

/** The reasons a state may carry (`vCheckpointStateRecord`): the computer's fixed tokens. */
const NOT_RECORDED_REASONS: ReadonlySet<string> = new Set([
    "disabled",
    "git_missing",
    "too_large",
    "too_slow",
    "unreadable",
    "unsupported_platform",
    "worktree_unsupported",
]);

type StoredReason = NonNullable<Doc<"acpCheckpoints">["after"]>["reason"];

/** The fixed reason of an event's word: any word that is not one of the computer's fixed tokens reads as `unreadable`. */
export const fixedReasonOf = (reason: string): StoredReason => (NOT_RECORDED_REASONS.has(reason) ? (reason as StoredReason) : "unreadable");

/** What a state holds, from the event: a status, the fixed reason, a count. */
const stateOf = (event: CheckpointEvent): NonNullable<Doc<"acpCheckpoints">["after"]> => {
    return {
        status: event.status,
        ...(event.reason !== undefined && { reason: fixedReasonOf(event.reason) }),
        ...(event.fileCount !== undefined && { fileCount: event.fileCount }),
    };
};

/**
 * Records one state of a turn's checkpoint. `before` makes the row (a replay of the same id writes nothing); `after` fills it in, and only for the row
 * of this very turn, thread and owner: an id the backend never saw, or one that belongs to another turn, is dropped. The caller has already compared the
 * device with the thread's owner and session (`applyTurnPost`), so the row's owner and place are those of the session, never the event's.
 */
export const recordCheckpointEvent = async (
    ctx: MutationCtx,
    args: { event: CheckpointEvent; messageId: string; session: Doc<"acpSessions">; turnId: string },
    now: number,
): Promise<void> => {
    const { event, messageId, session, turnId } = args;
    const existing = await ctx.db.acpCheckpoints.findFirst({ where: { checkpointId: event.id } });

    if (event.state === "before") {
        // One row per turn: a replay of the id, or a second id for the same prompt, writes nothing, so a prompt never names two checkpoints.
        if (existing || (await ctx.db.acpCheckpoints.findFirst({ where: { messageId, threadId: session.threadId } }))) {
            return;
        }

        // lunora-advisor-exempt owner_field_from_args_not_auth -- a helper, not a procedure: the owner is the session's, read from the verified device's thread
        await ctx.db.insert("acpCheckpoints", {
            before: stateOf(event),
            capturedAt: now,
            checkpointId: event.id,
            deviceId: session.deviceId,
            folderId: session.folderId,
            messageId,
            sessionId: session._id,
            state: "ready",
            threadId: session.threadId,
            turnId,
            userId: session.userId,
            ...(session.worktreeId !== undefined && { worktreeId: session.worktreeId }),
        });

        // The shard is woken when this row expires (the earliest due time stays armed), so a shard its owner stops using still removes it: the daily
        // housekeeping visit ends 30 days after the last activity, which is when the last row expires.
        await noteShardDueOrRetry(ctx, now + CHECKPOINT_KEEP_MS + 1);

        // The newest `CHECKPOINTS_PER_THREAD` stay: one row is added at a time, so at most one goes.
        const { page: oldest } = await ctx.db.acpCheckpoints.findMany({
            limit: CHECKPOINTS_PER_THREAD + 1,
            orderBy: [{ capturedAt: "asc" }],
            where: { threadId: session.threadId },
        });
        const [dropped] = oldest;

        if (dropped && oldest.length > CHECKPOINTS_PER_THREAD) {
            await clearPlansOf(ctx, [dropped]);
            await ctx.db.delete("acpCheckpoints", dropped._id);
        }

        return;
    }

    if (
        !existing ||
        existing.userId !== session.userId ||
        existing.threadId !== session.threadId ||
        existing.turnId !== turnId ||
        existing.after !== undefined
    ) {
        return;
    }

    await ctx.db.patch("acpCheckpoints", existing._id, { after: stateOf(event) });
};

/** Blanks a dry run's output: the list of paths it carried is gone. A call that is no restore, or has none, is left as it is. */
export const clearRestorePlanOutput = async (ctx: Pick<MutationCtx, "db">, callId: Id<"deviceCalls">): Promise<void> => {
    const call = await ctx.db.deviceCalls.findFirst({ where: { _id: callId } });

    if (call?.toolName === "acp_restore" && call.output !== undefined && call.output !== "") {
        await patchDeviceCall(ctx, call._id, { output: "" });
    }
};

/** Clears the plan output of every checkpoint row in `rows` that has one asked for. */
const clearPlansOf = async (ctx: Pick<MutationCtx, "db">, rows: ReadonlyArray<Doc<"acpCheckpoints">>): Promise<void> => {
    for (const row of rows) {
        if (row.planCallId !== undefined) {
            await clearRestorePlanOutput(ctx, row.planCallId);
        }
    }
};

/** A computer was removed: any list of paths its dry runs left unread goes with it, now and not at the ten-minute mark. */
export const clearPlansOfDevice = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">): Promise<void> => {
    let cursor: string | undefined;

    do {
        const page = await ctx.db.acpCheckpoints.findMany({ cursor, limit: BATCH, where: { deviceId } });

        await clearPlansOf(ctx, page.page);
        cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
    } while (cursor !== undefined);
};

/** One batch of a gone thread's checkpoint rows, and any unread list of paths with them. `true` when none are left. */
export const eraseCheckpointsOfThreadBatch = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const { page } = await ctx.db.acpCheckpoints.findMany({ limit: BATCH, where: { threadId } });

    await clearPlansOf(ctx, page);

    for (const row of page) {
        await ctx.db.delete("acpCheckpoints", row._id);
    }

    return page.length < BATCH;
};

/** A thread is gone for good: its checkpoint rows are deleted, and any unread list of paths with them. */
export const eraseCheckpointsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<void> => {
    let done = false;

    while (!done) {
        done = await eraseCheckpointsOfThreadBatch(ctx, threadId);
    }
};

/**
 * The retention of the rows: a checkpoint older than `CHECKPOINT_KEEP_MS` is the computer's own to prune and no restore is offered from it, so the row goes
 * with it. A pass removes at most `BATCH` and answers whether more are left, and otherwise when the earliest row still held expires (the shard is woken
 * then), so the shard tick and the daily sweep both call it as they are.
 */
export const sweepOldCheckpoints = async (ctx: Pick<MutationCtx, "db">, now: number): Promise<{ hasMore: boolean; nextWakeAt?: number }> => {
    const { page } = await ctx.db.acpCheckpoints.findMany({
        limit: BATCH,
        orderBy: [{ capturedAt: "asc" }],
        where: { capturedAt: { lt: now - CHECKPOINT_KEEP_MS } },
    });

    await clearPlansOf(ctx, page);

    for (const row of page) {
        await ctx.db.delete("acpCheckpoints", row._id);
    }

    if (page.length >= BATCH) {
        return { hasMore: true };
    }

    const { page: remaining } = await ctx.db.acpCheckpoints.findMany({ limit: 1, orderBy: [{ capturedAt: "asc" }] });
    const [earliest] = remaining;

    // A row goes once it is older than the keep, which is a millisecond past `capturedAt + keep`.
    return earliest === undefined ? { hasMore: false } : { hasMore: false, nextWakeAt: earliest.capturedAt + CHECKPOINT_KEEP_MS + 1 };
};

/** What a finished restore changes on its row: the state moves to `restored` once files were put back, wholly or in part. */
export const recordRestoreEnd = async (
    ctx: Pick<MutationCtx, "db">,
    checkpointId: string,
    userId: string,
    last: NonNullable<Doc<"acpCheckpoints">["lastRestore"]>,
    restored: boolean,
): Promise<void> => {
    const row = await ctx.db.acpCheckpoints.findFirst({ where: { checkpointId } });

    if (row && row.userId === userId) {
        // A restore of the files leaves no block of the turn "undone": they are as before the turn, every one of them.
        await patchRow(ctx.db, "acpCheckpoints", row, { lastRestore: last, ...(restored && { state: "restored" as const, undoneBlocks: [] }) });
    }
};

/** How many blocks of one turn are remembered as undone, the latest kept. */
const MAX_UNDONE_BLOCKS = 500;

/** A block was undone, or with `redo` put back: only what the page offers changes, since the computer keeps its own record of it. */
export const recordBlockEnd = async (ctx: Pick<MutationCtx, "db">, checkpointId: string, userId: string, block: string, redo: boolean): Promise<void> => {
    const row = await ctx.db.acpCheckpoints.findFirst({ where: { checkpointId } });

    if (row && row.userId === userId) {
        const others = (row.undoneBlocks ?? []).filter((id) => id !== block);

        await patchRow(ctx.db, "acpCheckpoints", row, { undoneBlocks: redo ? others : [...others, block].slice(-MAX_UNDONE_BLOCKS) });
    }
};
