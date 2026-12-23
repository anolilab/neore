/**
 * What a collaborator (a `write` grantee who is not the thread's owner) may not do to the owner's live reply: stop it, or
 * close a request the owner has to answer. A new way to end or replace a run asks the same question and uses these.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { OWNER_RUN_CODE } from "./owner-guard-codes";
import { isOwnersRequest, latestTurnRows, openRequestsOfLatestTurn } from "./tool-approval-claim";
import { pendingApprovalCutoff } from "./tool-approval-cleanup";

/** How many of the owner's pending requests the send gate reads: a thread has a handful, the bound is for a runaway one. */
const OPEN_REQUEST_READ = 20;

export const OWNER_RUN_MESSAGE = "The owner's reply is running. Only they can stop it.";

/** A stop that would end a run of the owner's, asked by someone else: refused whole, nothing stopped. */
export const throwOwnerRun = (): never => {
    throw new LunoraError("CONFLICT", OWNER_RUN_MESSAGE, { data: { code: OWNER_RUN_CODE } });
};

/** Whether `error` is the `OWNER_RUN` refusal, by its code on `data` or, where a nested call dropped `data`, by its message. */
export const isOwnerRunError = (error: unknown): boolean => {
    const { code, data } = (error ?? {}) as { code?: unknown; data?: { code?: unknown } };

    return data?.code === OWNER_RUN_CODE || (code === "CONFLICT" && error instanceof Error && error.message === OWNER_RUN_MESSAGE);
};

/**
 * Runs a nested stop (`ctx.runMutation(…)`) and, when it refused with `OWNER_RUN`, throws the refusal again from the calling
 * procedure with its code on `data`. A nested call is a separate transaction and its error may reach the caller without `data`;
 * the client words the refusal by that code, so the procedure the client called says it itself.
 */
export const keepOwnerRunCode = async <T>(stop: () => Promise<T>): Promise<T> => {
    try {
        return await stop();
    } catch (error) {
        if (isOwnerRunError(error)) {
            return throwOwnerRun();
        }

        throw error;
    }
};

/** Whether a run row is the owner's: it names them, or it names no one (an old legacy row), which counts as theirs. */
export const isOwnersRun = (row: { userId?: string }, ownerId: string): boolean => row.userId === undefined || row.userId === ownerId;

/** Whether any of the legacy (app edit) rows is the owner's: the one rule the stop mutations and the stop's own decision share. */
export const anyOwnersRun = (rows: ReadonlyArray<{ userId?: string }>, ownerId: string): boolean => rows.some((row) => isOwnersRun(row, ownerId));

/**
 * The owner whose runs and requests are protected from `callerId`: the thread's owner when the caller is someone else, `undefined`
 * when the caller is the owner, no one is named, or the thread has no owner. Every place that asks "is this someone else's call on
 * the owner's thread" asks it here.
 */
export const protectedOwnerOf = (thread: { userId?: string } | null | undefined, callerId: string | undefined): string | undefined =>
    callerId !== undefined && thread?.userId !== undefined && thread.userId !== callerId ? thread.userId : undefined;

/**
 * Whether any of `streams` is a reply the owner started. A tool-approval continuation is created under the owner's id whoever's
 * turn it continues, so its starter is read from the answered request that created it (`config.startedBy`); a stream with no such
 * request is its own first run, and its `userId` is its starter.
 */
export const anyOwnersStream = async (
    ctx: Pick<QueryCtx, "db">,
    streams: ReadonlyArray<Pick<Doc<"persistentStreams">, "_id" | "threadId" | "userId">>,
    ownerId: string,
): Promise<boolean> => {
    for (const stream of streams) {
        if (!isOwnersRun(stream, ownerId)) {
            continue;
        }

        const continuation =
            stream.userId === undefined
                ? undefined
                : await ctx.db
                      .query("toolApprovalRuns")
                      .withIndex("by_threadId_streamId", (q) => q.eq("threadId", stream.threadId).eq("streamId", stream._id))
                      .first();

        if (!continuation || isOwnersRequest(continuation, ownerId)) {
            return true;
        }
    }

    return false;
};

/**
 * Whether an app edit generating through the legacy table is the owner's: any live row of the thread, or only those at
 * `order` (the prompt a by-message stop names).
 */
export const ownerLegacyRunLive = async (
    ctx: Pick<MutationCtx, "db">,
    args: { order?: number; ownerId: string; threadId: Id<"threads"> },
): Promise<boolean> => {
    const { order, ownerId, threadId } = args;
    const live = await ctx.db
        .query("streamingMessages")
        .withIndex("threadId_state_order_stepOrder", (q) =>
            order === undefined
                ? q.eq("threadId", threadId).eq("stateKind", "streaming")
                : q.eq("threadId", threadId).eq("stateKind", "streaming").eq("order", order),
        )
        .take(100);

    return anyOwnersRun(live, ownerId);
};

/**
 * A stop a person presses (`callerId` set) throws `OWNER_RUN` when they are not the thread's owner and any run it would end is
 * the owner's: one of `streams` (persistent), or an app edit through the legacy table (`legacyScope`: every live edit of the
 * thread, or those at one prompt's order; absent when the caller stops no edit). Decided before the first write, over both
 * tables, so a refusal leaves everything running. Returns the protected owner (see `protectedOwnerOf`) for the rest of the stop,
 * which leaves what that person waits on alone; `undefined` for the owner and for an internal caller (no `callerId`).
 */
export const protectedOwnerFor = async (
    ctx: Pick<MutationCtx, "db">,
    args: {
        callerId: string | undefined;
        legacyScope?: "all" | number;
        streams: ReadonlyArray<Pick<Doc<"persistentStreams">, "_id" | "threadId" | "userId">>;
        threadId: Id<"threads">;
    },
): Promise<string | undefined> => {
    const { callerId, legacyScope, streams, threadId } = args;

    if (callerId === undefined) {
        return undefined;
    }

    const thread = await ctx.db.get("threads", threadId);
    const ownerId = protectedOwnerOf(thread, callerId);

    if (
        ownerId !== undefined &&
        ((await anyOwnersStream(ctx, streams, ownerId)) ||
            (legacyScope !== undefined && (await ownerLegacyRunLive(ctx, { ownerId, threadId, ...(legacyScope !== "all" && { order: legacyScope }) }))))
    ) {
        throwOwnerRun();
    }

    return ownerId;
};

/** The thread's live replies (queued or running): a thread has a handful, the bound is for a runaway one. */
const liveRepliesOf = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<Doc<"persistentStreams">[]> => {
    const { page } = await ctx.db.persistentStreams.findMany({
        limit: OPEN_REQUEST_READ,
        where: { status: { in: ["pending", "streaming"] }, threadId },
    });

    return page;
};

/** Whether a live reply of the thread is one the owner started (a group turn is one run, so this is whether the turn is theirs). */
export const ownerRunLive = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, ownerId: string): Promise<boolean> =>
    await anyOwnersStream(ctx, await liveRepliesOf(ctx, threadId), ownerId);

/**
 * Whether the owner has a request open that only they can answer: a tool request, question or secret card that is still
 * pending, inside its answer window and on the thread's latest turn (a request the conversation has moved past is stale and
 * holds nothing), or their own reply waiting out a usage limit (by itself or by hand: a newer reply would end it at the resume).
 * A collaborator's send is refused while it is, for as long as the request stays open: at most its answer window
 * (`PENDING_APPROVAL_TTL_MS`, 7 days). Only the owner answering it, or the window ending, lifts it.
 */
export const ownerRequestOpen = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Pick<Doc<"threads">, "_id" | "activeLeafMessageId" | "userId">,
    now: number,
): Promise<boolean> => {
    const { userId: ownerId } = thread;

    // A thread row always names its owner; one that does not has no one whose request could be open.
    if (ownerId === undefined) {
        return false;
    }

    // Newest first: plain approvals the conversation moved past stay pending until their expiry, and the one on the latest turn must be read.
    const pending = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", thread._id).eq("status", "pending").gte("createdAt", pendingApprovalCutoff(now)))
        .order("desc")
        .take(OPEN_REQUEST_READ);
    const owners = pending.filter((run) => isOwnersRequest(run, ownerId));

    if (owners.length > 0) {
        const open = openRequestsOfLatestTurn(await latestTurnRows(ctx, thread._id, thread.activeLeafMessageId));

        if (owners.some((run) => open.has(run.approvalId))) {
            return true;
        }
    }

    // Any live reply of theirs that waits out a usage limit, whether it resumes by itself (a job is queued for the reset) or waits for
    // them: a newer reply from someone else would supersede it at the resume and end it.
    const live = await liveRepliesOf(ctx, thread._id);

    return await anyOwnersStream(
        ctx,
        // A reply the owner paused holds nobody off: a send moves past it. One paused while waiting out a limit still does until the reset.
        live.filter((stream) => stream.pause !== undefined && (stream.pauseHeld !== true || stream.pause.retryAt > now)),
        ownerId,
    );
};
