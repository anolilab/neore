/**
 * The chat module's erasure for account deletion (`gdpr/steps/deletion-steps.ts`
 * and `residual-deletion-steps.ts` call these). Plain functions over the caller's
 * `ctx`, so the deletes stay in the orchestrator's mutation and the writes are
 * the owner's. Batching follows `gdpr/batch.ts`.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { clearAwaitingInput } from "../agent/table-writes";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { dropGuestLinkRoutes } from "./lib/guest-link-store";
import { withoutSnapshotServerNames } from "./lib/removed-server-labels";
import { SNAPSHOT_MAX_PER_THREAD } from "./lib/snapshot";
import { deleteSnapshotRows, SNAPSHOT_REMOVAL_BATCH, SNAPSHOT_REMOVAL_DELETES } from "./lib/snapshot-store";
import { BATCH, type BatchResult, deleteParentsWithChildren } from "../gdpr/batch";

/**
 * Rows one erasure call deletes from the pin routes and owed restores together. Each delete counts as two global statements (a read and a
 * write), and each read as one, so a call makes at most 4 reads and 2 * ERASE_DRAIN_ROWS writes: {@link ERASE_DRAIN_WORST}, under the
 * Worker's 50-statement budget (`backend/AGENTS.md`). The drain repeats the call until it reports no more rows.
 */
export const ERASE_DRAIN_ROWS = 20;
export const ERASE_DRAIN_WORST = 4 + 2 * ERASE_DRAIN_ROWS;

/**
 * Owed restores one materialize call takes. Per row: one route read, one insert and one delete, each counted as two statements where a
 * write is involved, plus the page read, so {@link MATERIALIZE_WORST} stays under the 50-statement budget.
 */
export const MATERIALIZE_ROWS = 8;
export const MATERIALIZE_WORST = 1 + MATERIALIZE_ROWS * 5;

/**
 * The pin routes that name the user, as the collaborator who pinned or as the owner of the thread: a route names no one else, so
 * it goes with the account. The routes and the owed restores share one budget of {@link ERASE_DRAIN_ROWS} rows per call.
 */
export const eraseSharedPinRoutesBatch = async (ctx: MutationCtx, userId: string): Promise<{ hasMore: boolean }> => {
    let budget = ERASE_DRAIN_ROWS;
    let hasMore = false;

    for (const where of [{ userId }, { ownerId: userId }]) {
        const limit = budget;

        // Spent: the rest waits for the next call, and this one reports that rows may remain.
        if (limit === 0) {
            hasMore = true;
            break;
        }

        const { page } = await ctx.db.sharedPinRoutes.findMany({ consistency: "primary", limit, where });

        for (const route of page) {
            await ctx.db.delete("sharedPinRoutes", route._id);
        }

        budget -= page.length;
        hasMore ||= page.length === limit;
    }

    // Owed restores name the user the same way. This drain runs after the owner-shard sweeps, so each write that could need one has passed:
    // a row still here needs no route any more. It is never dropped before the sweeps, which turn it into a route (`materializePendingPinRoutesBatch`).
    for (const where of [{ userId }, { ownerId: userId }]) {
        const limit = budget;

        if (limit === 0) {
            hasMore = true;
            break;
        }

        const { page } = await ctx.db.pendingPinRestores.findMany({ consistency: "primary", limit, where });

        for (const row of page) {
            await ctx.db.delete("pendingPinRestores", row._id);
        }

        budget -= page.length;
        hasMore ||= page.length === limit;
    }

    return { hasMore };
};

/**
 * One batch of the owed restores (`pendingPinRestores`) that name the user as the collaborator, each made into its route where the route is not
 * already there. The owner-shard sweep that follows then finds the pins they lead to. The restore may not have run yet: the cron pass is a minute
 * behind the queue. The route it would write exists now, so its row is settled here. The route is looked up for its owner, so a route on a later
 * page of the collaborator's routes is found too.
 */
export const materializePendingPinRoutesBatch = async (ctx: MutationCtx, userId: string): Promise<{ hasMore: boolean }> => {
    const { page } = await ctx.db.pendingPinRestores.findMany({ consistency: "primary", limit: MATERIALIZE_ROWS, where: { userId } });

    for (const row of page) {
        if (row.ownerId !== userId) {
            const route = await ctx.db.sharedPinRoutes.findFirst({
                consistency: "primary",
                where: { ownerId: row.ownerId, threadId: row.threadId, userId },
            });

            if (route === null) {
                await ctx.db.insert("sharedPinRoutes", { createdAt: row.routeCreatedAt, ownerId: row.ownerId, threadId: row.threadId, userId });
            }
        }

        await ctx.db.delete("pendingPinRestores", row._id);
    }

    return { hasMore: page.length === MATERIALIZE_ROWS };
};

/**
 * One batch of the snapshot links the user owns or made (`chat/snapshots.ts`), as many as the call's global-statement budget allows; the
 * deletion workflow calls again while rows remain. A link a grantee made on the user's chat is the grantee's as well as the owner's, so
 * it goes with either account. Once no link is left, the bodies still named for the user go too (one whose link was never written; one whose
 * link a guest merge moved to another account is handed to that link's accounts instead of deleted), and then the places the user's made links
 * held that no link freed.
 */
export const eraseChatSnapshotsBatch = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const owned = await ctx.db.chatSnapshots.findMany({ consistency: "primary", limit: SNAPSHOT_REMOVAL_BATCH, where: { ownerId: userId } });
    const room = SNAPSHOT_REMOVAL_BATCH - owned.page.length;
    const made = room > 0 ? await ctx.db.chatSnapshots.findMany({ consistency: "primary", limit: room, where: { createdBy: userId } }) : { page: [] };
    const rows = new Map([...owned.page, ...made.page].map((row) => [row._id as string, row]));

    if (rows.size > 0) {
        await deleteSnapshotRows(ctx, [...rows.values()]);

        // Always another call: the one that finds no link left is the one that looks for bodies.
        return { hasMore: true };
    }

    const bodiesOwned = await ctx.db.chatSnapshotBodies.findMany({ consistency: "primary", limit: SNAPSHOT_REMOVAL_BATCH, where: { ownerId: userId } });
    const bodiesRoom = SNAPSHOT_REMOVAL_BATCH - bodiesOwned.page.length;
    const bodiesMade =
        bodiesRoom > 0 ? await ctx.db.chatSnapshotBodies.findMany({ consistency: "primary", limit: bodiesRoom, where: { createdBy: userId } }) : { page: [] };

    const bodies = new Map([...bodiesOwned.page, ...bodiesMade.page].map((row) => [row._id as string, row]));

    for (const body of bodies.values()) {
        // A body still naming the user can be the half of a pair a guest merge stopped between: the link already moved to the new account
        // (the merge patches the link first, then its body), the body left under the guest. Deleting it would leave that live link with no
        // content, so the body goes to the link's accounts instead (and no longer names the user, so the next batch does not find it again).
        // A link and its body are written with one expiry (`chat/snapshots.ts#createSnapshot`) and nothing moves either, so the link is
        // found by the `by_expiresAt` index and the body's id, without an index of its own.
        const link = await ctx.db.chatSnapshots.findFirst({ consistency: "primary", where: { bodyId: body._id, expiresAt: body.expiresAt } });

        if (link === null) {
            await ctx.db.delete("chatSnapshotBodies", body._id);
        } else {
            // Only a half that still names the user: the other is another account's, and a merge of it that landed since this read of the
            // link moved it already, so writing it back from the link read here would undo that.
            await ctx.db.patch("chatSnapshotBodies", body._id, {
                ...(body.createdBy === userId && { createdBy: link.createdBy }),
                ...(body.ownerId === userId && { ownerId: link.ownerId }),
            });
        }
    }

    if (bodies.size > 0) {
        return { hasMore: true };
    }

    // Last the maker's places (`chatSnapshotSlots`): a link's own are freed with it above, so these are the ones no link reached (a create
    // that stopped before its link) and the ones of links another account's erasure took. One delete each, counted twice: after the five reads before this,
    // a full page of `SNAPSHOT_REMOVAL_DELETES` stays inside the 50-statement budget (47).
    const slots = await ctx.db.chatSnapshotSlots.findMany({ consistency: "primary", limit: SNAPSHOT_REMOVAL_DELETES, where: { createdBy: userId } });

    for (const slot of slots.page) {
        await ctx.db.delete("chatSnapshotSlots", slot._id);
    }

    return { hasMore: slots.page.length >= SNAPSHOT_REMOVAL_DELETES };
};

/**
 * The links of a chat keep the runtime names their rows had when they were frozen: those of a deleted person's own MCP servers go from
 * them too. The live links only, at most one read and one write each.
 */
export const removeServerNamesFromSnapshots = async (
    ctx: MutationCtx,
    threadId: Id<"threads">,
    removed: { failedNames: ReadonlyArray<string>; serverNames: ReadonlyArray<string>; toolNames: ReadonlyArray<string> },
): Promise<void> => {
    // The cap a chat holds, and the one link a rollout can add above it. A write counts twice: 34 statements at the most.
    const { page } = await ctx.db.chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_MAX_PER_THREAD + 1,
        where: { expiresAt: { gt: ctx.now }, threadId },
    });

    for (const link of page) {
        const body = await ctx.db.chatSnapshotBodies.findFirst({ consistency: "primary", where: { _id: link.bodyId } });
        const messages = body && withoutSnapshotServerNames(body.messages, removed);

        if (body && messages) {
            await ctx.db.patch("chatSnapshotBodies", body._id, { messages });
        }
    }
};

/**
 * One batch of the user's pins, tags, collections and archived-chat retention rows (relationships, grants and passcodes are `agent/gdpr.ts`; goals go in batches with
 * the run state, {@link erasePersistentStreamsForUser}). The deletion workflow drains it (`gdpr/steps/deletion-steps.ts`), so no call
 * holds an unbounded set. A chat's `collectionId` goes with the chat.
 */
export const eraseThreadPinsAndTagsBatch = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const [pins, threadTags, threadCollections, retention] = await Promise.all([
        ctx.db
            .query("threadPins")
            .withIndex("by_user_and_thread", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("threadTags")
            .withIndex("by_user_and_order", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("threadCollections")
            .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("archivedChatRetention")
            .withIndex("by_user_state_noticeAt", (q) => q.eq("userId", userId))
            .take(BATCH),
    ]);

    await Promise.all([
        ...pins.map((p) => ctx.db.delete("threadPins", p._id)),
        ...threadTags.map((tag) => ctx.db.delete("threadTags", tag._id)),
        ...threadCollections.map((collection) => ctx.db.delete("threadCollections", collection._id)),
        ...retention.map((row) => ctx.db.delete("archivedChatRetention", row._id)),
    ]);

    return { hasMore: [pins, threadTags, threadCollections, retention].some((rows) => rows.length >= BATCH) };
};

/**
 * Tool-approval snapshots, requested secrets (ciphertext the user handed the
 * agent), sent ones (the agent handed the user) and goals, then a stream per reply and every chunk of it. The approval
 * snapshots carry the run's final system prompt, which can hold memory and
 * personalisation text; a goal carries the goal text and every verdict. One batch
 * of each per call.
 */
export const erasePersistentStreamsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const [streams, approvalRuns, secrets, sentSecrets, goals, guestMessages, guestLinks, skillRows, indexState] = await Promise.all([
        ctx.db
            .query("persistentStreams")
            .withIndex("by_userId_status", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_userId_status_createdAt", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("requestedSecrets")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("sentSecrets")
            .withIndex("by_userId_threadId_toolCallId", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("threadGoals")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .take(BATCH),
        // Text strangers left for the user, then the links that took it (the route to a link goes with `shardRoutes`' owner).
        ctx.db
            .query("threadGuestMessages")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("threadGuestLinks")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH),
        // The group-chat skill index and its state (`chat/group/skill-index.ts`): derived from the threads, which go in their own step.
        ctx.db
            .query("groupChatSkills")
            .withIndex("by_user_and_skill", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("groupChatSkillIndex")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .take(BATCH),
    ]);

    await Promise.all([
        ...approvalRuns.map(async (row) => await ctx.db.delete("toolApprovalRuns", row._id)),
        ...secrets.map(async (row) => await ctx.db.delete("requestedSecrets", row._id)),
        ...sentSecrets.map(async (row) => await ctx.db.delete("sentSecrets", row._id)),
        ...goals.map(async (row) => await ctx.db.delete("threadGoals", row._id)),
        ...guestMessages.map(async (row) => await ctx.db.delete("threadGuestMessages", row._id)),
        ...skillRows.map(async (row) => await ctx.db.delete("groupChatSkills", row._id)),
        ...indexState.map(async (row) => await ctx.db.delete("groupChatSkillIndex", row._id)),
    ]);

    // A link is removed only once no guest message can still reference it: a short batch of messages drained them all.
    // Otherwise the links wait for the next call, which `hasMore` below asks for.
    const messagesDrained = guestMessages.length < BATCH;

    if (messagesDrained) {
        await Promise.all(guestLinks.map(async (row) => await ctx.db.delete("threadGuestLinks", row._id)));
        // A route that fails to drop is logged, not thrown: a leftover route answers "not active", and the erasure must not stall on it.
        await dropGuestLinkRoutes(
            ctx,
            guestLinks.map((link) => link.linkHash),
        );
    }

    const streamsLeft = await deleteParentsWithChildren(
        streams,
        async (stream) =>
            await ctx.db
                .query("persistentChunks")
                .withIndex("by_streamId_seq", (q) => q.eq("streamId", stream._id))
                .take(BATCH),
        {
            child: (chunk) => ctx.db.delete("persistentChunks", chunk._id),
            parent: (stream) => ctx.db.delete("persistentStreams", stream._id),
        },
    );

    return {
        hasMore:
            streamsLeft ||
            approvalRuns.length >= BATCH ||
            secrets.length >= BATCH ||
            sentSecrets.length >= BATCH ||
            goals.length >= BATCH ||
            guestMessages.length >= BATCH ||
            skillRows.length >= BATCH ||
            indexState.length >= BATCH ||
            (messagesDrained && guestLinks.length >= BATCH),
    };
};

/** The decks a deleted person's replies made in somebody else's chat: they stay, without them (`agent/deleted-authors.ts`). */
export const pseudonymisePresentationsOf = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const presentations = await ctx.db
        .query("presentations")
        .withIndex("by_user_and_thread", (q) => q.eq("userId", userId))
        .take(BATCH);

    for (const row of presentations) {
        await ctx.db.patch("presentations", row._id, { userId: DELETED_USER_MARKER });
    }

    return { hasMore: presentations.length >= BATCH };
};

/** Requests one {@link eraseRequestsStartedBy} batch deletes: each holds the whole prompt its run was given. */
const REQUESTS_ERASED = 10;

/**
 * One batch of the requests that wait in somebody else's chat for a run the person started. Its continuation would run on their account, so
 * nothing can answer it once that is gone.
 */
export const eraseRequestsStartedBy = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const requests = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_startedBy", (q) => q.eq("startedBy", userId))
        .take(REQUESTS_ERASED);

    for (const request of requests) {
        await ctx.db.delete("toolApprovalRuns", request._id);

        if (request.status !== "pending") {
            continue;
        }

        const stillWaiting = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", request.threadId).eq("status", "pending"))
            .first();

        if (stillWaiting === null) {
            await clearAwaitingInput(ctx.db, request.threadId as Id<"threads">);
        }
    }

    return { hasMore: requests.length === REQUESTS_ERASED };
};

/** The user's presentations, each after its slides. */
export const erasePresentationsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const presentations = await ctx.db
        .query("presentations")
        .withIndex("by_user_and_thread", (q) => q.eq("userId", userId))
        .take(BATCH);

    const hasMore = await deleteParentsWithChildren(
        presentations,
        async (presentation) =>
            await ctx.db
                .query("presentationSlides")
                .withIndex("by_presentation_and_number", (q) => q.eq("presentationId", presentation._id))
                .take(BATCH),
        {
            child: (slide) => ctx.db.delete("presentationSlides", slide._id),
            parent: (presentation) => ctx.db.delete("presentations", presentation._id),
        },
    );

    return { hasMore };
};

/**
 * Deletes the pins that name each of the given documents, one batch per document, on the thread's shard where the document is. Returns
 * the ids of the documents whose pins are all gone; a document with more pins left than one batch is not in it, and the caller keeps it
 * for the next round.
 */
export const erasePinsNamingDocuments = async (ctx: MutationCtx, documents: ReadonlyArray<Doc<"documents">>): Promise<Set<string>> => {
    const drained = new Set<string>();
    // One budget for the whole call: a call deletes at most one batch of pins across every document, so its transaction stays bounded.
    let budget = BATCH;

    for (const documentRow of documents) {
        if (budget === 0) {
            break;
        }

        const take = budget;
        const pins = await ctx.db
            .query("threadPins")
            .withIndex("by_thread_and_document", (q) => q.eq("threadId", documentRow.threadId).eq("documentId", documentRow._id))
            .take(take);

        for (const pin of pins) {
            await ctx.db.delete("threadPins", pin._id);
        }

        budget -= pins.length;

        if (pins.length < take) {
            drained.add(documentRow._id);
        }
    }

    return drained;
};

/**
 * A deleted thread takes its pins, the secrets the agent handed over in it and the collaborator routes that name it: all sit on the thread owner's shard (the routes in the
 * global table), so the owner's hard delete removes them. One batch of each per call, so no call grows with the thread: the caller
 * repeats it while `hasMore` (the thread's delete chain, `agent/threads.ts`, reschedules itself).
 */
export const eraseThreadPinsAndRoutesBatch = async (
    ctx: MutationCtx,
    threadId: Id<"threads">,
    { rows = ERASE_DRAIN_ROWS }: { rows?: number } = {},
): Promise<BatchResult> => {
    const pins = await ctx.db
        .query("threadPins")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    for (const pin of pins) {
        await ctx.db.delete("threadPins", pin._id);
    }

    // A secret the agent handed over in the chat goes with it, before its 24 hours: the card that could open it is gone.
    const sentSecrets = await ctx.db
        .query("sentSecrets")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    for (const secret of sentSecrets) {
        await ctx.db.delete("sentSecrets", secret._id);
    }

    // `rows` is the part of this call's global budget the caller has not already spent (the first page of a purge ends the chat's
    // organization share first): none left means no global read at all, and the next call drains the rest.
    if (rows <= 0) {
        return { hasMore: true };
    }

    // The routes and the owed restores are global statements, so they share the erasure drain's budget (`ERASE_DRAIN_ROWS`, one call's
    // reads and writes stay under the Worker's 50-statement limit). The owed restores take what the routes leave.
    const { page } = await ctx.db.sharedPinRoutes.findMany({ consistency: "primary", limit: rows, where: { threadId } });

    for (const route of page) {
        await ctx.db.delete("sharedPinRoutes", route._id);
    }

    // An owed restore names the thread, and so it goes with the thread: there is no route left for it to write.
    const left = rows - page.length;
    let owedFull = false;

    if (left > 0) {
        const { page: owed } = await ctx.db.pendingPinRestores.findMany({ consistency: "primary", limit: left, where: { threadId } });

        for (const row of owed) {
            await ctx.db.delete("pendingPinRestores", row._id);
        }

        owedFull = owed.length === left;
    }

    // A full routes page means the budget went to routes and more may remain; the owed restores are read only if the budget was not spent.
    return { hasMore: pins.length >= BATCH || sentSecrets.length >= BATCH || page.length === rows || owedFull };
};
