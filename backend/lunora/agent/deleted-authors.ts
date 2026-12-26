/**
 * What a person wrote in other people's chats, once their account goes: the words stay, because they are part of somebody else's chat, and
 * nothing in the row says whose they were (`DELETED_USER_MARKER`; the clients show "Deleted user"). The names of their own MCP servers go
 * from their tool calls too (`chat/lib/removed-server-labels.ts`; the clients show "Tool").
 *
 * A shared chat lives on its owner's shard, with everything its collaborators write and run there. Two ways lead back to it:
 * - the account erasure follows the invites the person accepted ({@link pseudonymiseAuthorOnOwnerShards}); an invite outlives the access it gave;
 * - once a day each shard in use looks for authors that have no account any more ({@link sweepGoneAuthors}): one erased before the erasure did
 *   this, or a row written after its last pass.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { handOverBrowserSessions } from "../browser/gdpr";
import { eraseRequestsStartedBy, erasePersistentStreamsForUser, pseudonymisePresentationsOf, removeServerNamesFromSnapshots } from "../chat/gdpr";
import { withoutRunBy } from "../chat/lib/media-run-stamp";
import { type RemovedCalls, type RemovedNames, withoutNames, withoutOwnServerNames, withoutOwnServerResults } from "../chat/lib/removed-server-labels";
import type { BatchResult } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { SWEEP_CALL_BUDGET } from "../gdpr/owner-sweep";
import { claimOnce } from "../lib/claim-once";
import { callOnShard } from "../lib/cross-shard";
import { patchRow } from "../lib/patch";
import { currentUserShard } from "../lib/shard-context";
import { mergedGuestTarget } from "../lib/shard-routes";
import { MAX_LENGTH } from "../lib/validators";
import { eraseThreadVariablesForUser } from "../prompts/gdpr";
import { handOverSandboxSessions } from "../sandbox/gdpr";
import { eraseSkillInvocationsForUser } from "../skills/gdpr";
import { withoutConnectorStates } from "./connector-state-shape";
import { eraseStreamingMessagesForUser } from "./gdpr";
import { deleteVectorRow } from "./table-writes";
import { STOPPED_RUN_SETTLE_MS } from "./thread-streaming";
import type { VectorTableName } from "./vector/tables";

const DAY_MS = 24 * 60 * 60 * 1000;

const rowBytes = (row: unknown): number => new TextEncoder().encode(JSON.stringify(row)).byteLength;

/** Messages read at once, and the bytes one batch rewrites before it leaves the rest to the next: a row reaches 2 MB, a transaction reads 32. */
const MESSAGES_PER_READ = 4;
const MESSAGE_BATCH_BYTES = 8 * 1024 * 1024;

/** Rows one job of the daily check looks at again for names left behind: a row reaches 2 MB, a transaction reads 32. */
const LEFT_PAGE = 2;

/** Rows read after a call for its results, a few at a time: they are saved at later steps of the same turn. */
const TURN_ROWS = 100;
const TURN_PAGE = 2;
const TURN_BYTES = 4 * 1024 * 1024;

/** What a batch took out of the rows of each chat, for what was copied from them (`scrubSnapshotNames`). */
type RemovedByThread = Map<string, RemovedNames>;

const removedOf = (removed: RemovedByThread, threadId: string): RemovedNames => {
    const noted = removed.get(threadId) ?? { failedTexts: new Set<string>(), serverNames: new Set<string>(), toolNames: new Set<string>() };

    removed.set(threadId, noted);

    return noted;
};

/** A job a chat: its links alone are up to 34 global statements. */
const scrubSnapshotsOf = async (ctx: MutationCtx, removed: RemovedByThread): Promise<void> => {
    for (const [threadId, { failedTexts, serverNames, toolNames }] of removed) {
        if (failedTexts.size === 0 && serverNames.size === 0 && toolNames.size === 0) {
            continue;
        }

        await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.scrubSnapshotNames, {
            failedTexts: [...failedTexts],
            serverNames: [...serverNames],
            threadId,
            toolNames: [...toolNames],
        });
    }
};

/** {@link removeServerNamesFromSnapshots}, on the chat owner's shard. Safe to repeat. */
export const scrubSnapshotNames = internalMutation
    .input({
        failedTexts: v.sensitive(v.array(v.string())),
        serverNames: v.sensitive(v.array(v.string())),
        threadId: v.string().max(MAX_LENGTH.id),
        toolNames: v.sensitive(v.array(v.string())),
    })
    .output(v.null())
    .mutation(async ({ args: { failedTexts, serverNames, threadId, toolNames }, ctx }) => {
        await removeServerNamesFromSnapshots(ctx, threadId as Id<"threads">, { failedTexts, serverNames, toolNames });

        return null;
    });

const contentOf = (row: Doc<"messages">): unknown => (row.message as { content?: unknown } | undefined)?.content;

/** Takes out of `open` the calls that `content` holds a part of `type` for. */
const closeCalls = (open: RemovedCalls, content: unknown, type: "tool-call" | "tool-result"): void => {
    if (!Array.isArray(content)) {
        return;
    }

    for (const part of content as { toolCallId?: string; type?: string }[]) {
        if (part.type === type && part.toolCallId !== undefined) {
            open.delete(part.toolCallId);
        }
    }
};

/** Cleans the results of `calls` in the rows after `row`, also where another person's row holds one. Returns the bytes read. */
const withoutResultNames = async (ctx: MutationCtx, row: Doc<"messages">, calls: RemovedCalls, removed: RemovedNames): Promise<number> => {
    // The calls still waiting for their result.
    const open = new Map(calls);
    let after = row.stepOrder;
    let bytes = 0;

    closeCalls(open, contentOf(row), "tool-result");

    for (let read = 0; read < TURN_ROWS && bytes < TURN_BYTES && open.size > 0; read += TURN_PAGE) {
        const later = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", row.threadId).eq("order", row.order).gt("stepOrder", after))
            .take(TURN_PAGE);

        for (const other of later) {
            after = other.stepOrder;
            bytes += rowBytes(other);
            // Another call under the same id (a sibling reply, a provider that repeats ids): what follows answers that one.
            closeCalls(open, contentOf(other), "tool-call");

            const results = withoutOwnServerResults(contentOf(other), open, removed);

            closeCalls(open, contentOf(other), "tool-result");

            if (results) {
                await patchRow(ctx.db, "messages", other, { message: { ...(other.message as { content?: unknown }), content: results } });
            }
        }

        if (later.length < TURN_PAGE) {
            break;
        }
    }

    return bytes;
};

/**
 * Takes the names of the person's own MCP servers out of one of their rows, and out of the results of its calls (an approved call's
 * result is saved under the chat's owner). Returns what the row itself has to change, and the bytes read besides it.
 */
const withoutServerNames = async (
    ctx: MutationCtx,
    row: Doc<"messages">,
    removed: RemovedByThread,
): Promise<{ bytes: number; changes: { error?: string; message?: unknown; warnings?: undefined } | undefined }> => {
    const names = removedOf(removed, row.threadId);
    const { calls, content } = withoutOwnServerNames(contentOf(row), names);
    const serverNames = [...calls.values()].flatMap((call) => call.serverNames);
    const error = row.error === undefined ? undefined : withoutNames(row.error, serverNames);
    // A model call's warnings can name a tool it was offered and never called. Diagnostics: dropped rather than rewritten.
    const warnings = JSON.stringify(row.warnings ?? []);
    const isWarningNamed = withoutNames(warnings, serverNames) !== warnings;
    const bytes = calls.size > 0 ? await withoutResultNames(ctx, row, calls, names) : 0;

    const changes = {
        ...(content && { message: { ...(row.message as { content?: unknown }), content } }),
        ...(error !== row.error && { error }),
        ...(isWarningNamed && { warnings: undefined }),
    };

    return { bytes, changes: Object.keys(changes).length > 0 ? changes : undefined };
};

/**
 * Takes the person out of one message: their id, the mask, the words kept for their own prompt search, what only they were shown, and
 * the names of their servers. Returns the bytes read besides the row.
 */
const pseudonymiseMessage = async (ctx: MutationCtx, stale: Doc<"messages">, userId: string, removed: RemovedByThread): Promise<number> => {
    // Read again: the rewrite of a call earlier in the batch can have changed this row.
    const row = (await ctx.db.get("messages", stale._id)) ?? stale;
    const { bytes, changes } = await withoutServerNames(ctx, row, removed);

    if (row.embeddingId) {
        await deleteVectorRow(ctx.db, row.embeddingId as Id<VectorTableName>);
    }

    await patchRow(ctx.db, "messages", row, {
        ...changes,
        embeddingId: undefined,
        // The marker, never unset: the row still holds placeholders, and a row with no mask owner is shown as it is stored.
        ...(row.maskOwner === userId && { maskOwner: DELETED_USER_MARKER }),
        ...(row.providerMetadata !== undefined && { providerMetadata: withoutConnectorStates(withoutRunBy(row.providerMetadata)) }),
        retrievedMemories: undefined,
        typedText: undefined,
        userId: DELETED_USER_MARKER,
    });

    return bytes;
};

/**
 * Rewrites the rows `read` answers, a few at a time and always from the start: a rewritten row has left the range. A rewrite can read
 * more rows than its own, so the budget is looked at after each.
 */
const rewriteAll = async (read: () => Promise<Doc<"messages">[]>, rewrite: (row: Doc<"messages">) => Promise<number>): Promise<BatchResult> => {
    let bytes = 0;

    while (bytes < MESSAGE_BATCH_BYTES) {
        const rows = await read();

        for (const row of rows) {
            bytes += rowBytes(row);
            bytes += await rewrite(row);

            if (bytes >= MESSAGE_BATCH_BYTES) {
                return { hasMore: true };
            }
        }

        if (rows.length < MESSAGES_PER_READ) {
            return { hasMore: false };
        }
    }

    return { hasMore: true };
};

const pseudonymiseMessages = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const removed: RemovedByThread = new Map();
    const result = await rewriteAll(
        async () =>
            await ctx.db
                .query("messages")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .take(MESSAGES_PER_READ),
        async (row) => await pseudonymiseMessage(ctx, row, userId, removed),
    );

    await scrubSnapshotsOf(ctx, removed);

    return result;
};

/** The person's mask on rows that are somebody else's: the owner's edit of a masked prompt keeps it (`branches.ts#saveEditedSibling`). */
const pseudonymiseMasks = async (ctx: MutationCtx, userId: string): Promise<BatchResult> =>
    await rewriteAll(
        async () =>
            await ctx.db
                .query("messages")
                .withIndex("by_maskOwner", (q) => q.eq("maskOwner", userId))
                .take(MESSAGES_PER_READ),
        async (row) => {
            await ctx.db.patch("messages", row._id, { maskOwner: DELETED_USER_MARKER });

            return 0;
        },
    );

/** The canvas documents their replies made in the chat, and the versions they wrote: part of the chat, as the messages are. */
const pseudonymiseDocuments = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const documents = await ctx.db
        .query("documents")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MESSAGES_PER_READ);
    const versions = await ctx.db
        .query("documentVersions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MESSAGES_PER_READ);

    for (const row of documents) {
        await ctx.db.patch("documents", row._id, { userId: DELETED_USER_MARKER });
    }

    for (const row of versions) {
        await ctx.db.patch("documentVersions", row._id, { userId: DELETED_USER_MARKER });
    }

    return { hasMore: documents.length === MESSAGES_PER_READ || versions.length === MESSAGES_PER_READ };
};

/** One step after the other, each to its end before the next begins, so one call is one bounded batch. */
const STEPS: ReadonlyArray<(ctx: MutationCtx, userId: string, ownerId: string) => Promise<BatchResult>> = [
    // What their runs left beside the messages: nobody reads it once the reply is saved.
    erasePersistentStreamsForUser,
    eraseStreamingMessagesForUser,
    eraseRequestsStartedBy,
    // A chat's live browser and computer are whoever's turn it is: they become the owner's. The ended ones go.
    handOverBrowserSessions,
    handOverSandboxSessions,
    eraseSkillInvocationsForUser,
    eraseThreadVariablesForUser,
    pseudonymiseDocuments,
    pseudonymisePresentationsOf,
    pseudonymiseMessages,
    pseudonymiseMasks,
];

/** One batch of everything on `ownerId`'s shard that names `userId` as the author of something in its chats. Never for the owner. */
export const pseudonymiseAuthorBatch = async (ctx: MutationCtx, userId: string, ownerId: string): Promise<BatchResult> => {
    for (const step of STEPS) {
        const { hasMore } = await step(ctx, userId, ownerId);

        if (hasMore) {
            return { hasMore };
        }
    }

    return { hasMore: false };
};

/** Live replies one call names: a person has one or two running. */
const LIVE_PER_CALL = 5;

/**
 * {@link pseudonymiseAuthorBatch} on a chat owner's shard, for {@link pseudonymiseAuthorOnOwnerShards}. Nothing is touched while a reply of the
 * person runs there, which it names to be stopped, nor while a stopped one still saves the words it owed (`isSettling`): the run learns of its
 * stop from its stream, so one taken away before then would go on, and leave an empty reply.
 */
export const pseudonymiseAuthorOnShard = internalMutation
    .input({ ownerId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean(), isSettling: v.boolean(), live: v.array(v.object({ messageId: v.string(), threadId: v.string() })) }))
    .mutation(async ({ args: { ownerId, userId }, ctx }) => {
        const { page: live } = await ctx.db.persistentStreams.findMany({
            limit: LIVE_PER_CALL,
            where: { status: { in: ["pending", "streaming"] }, userId },
        });

        if (live.length > 0) {
            return {
                hasMore: true,
                isSettling: false,
                live: live.map(({ messageId, threadId }) => {
                    return { messageId, threadId };
                }),
            };
        }

        const { page: settling } = await ctx.db.persistentStreams.findMany({ limit: 1, where: { stoppedAt: { gt: ctx.now - STOPPED_RUN_SETTLE_MS }, userId } });

        if (settling.length > 0) {
            return { hasMore: false, isSettling: true, live: [] };
        }

        return { ...(await pseudonymiseAuthorBatch(ctx, userId, ownerId)), isSettling: false, live: [] };
    });

/** Accepted invites one action reads: each names up to two ids on one owner's shard, and each pair costs at least one of its calls. */
const JOINED_PER_ACTION = 10;

/**
 * The chats of others the account joined, a page of accepted invites at a time, with every id its rows there can carry: the account's own, and
 * that of the guest it was when it accepted. A person writes in another's chat only by an invite (`chat/sharing.ts#acceptThreadInvite`).
 */
export const listJoinedChats = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), limit: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ authorId: v.string(), ownerId: v.string() })),
        }),
    )
    .query(async ({ args: { cursor, limit, userId }, ctx }) => {
        const result = await ctx.db.threadInvites.findMany({ consistency: "primary", cursor: cursor ?? undefined, limit, where: { acceptedBy: userId } });
        const joined = new Map<string, { authorId: string; ownerId: string }>();

        for (const { acceptedAs, ownerId } of result.page) {
            // Their own chats go with their account.
            if (!ownerId || ownerId === userId) {
                continue;
            }

            for (const authorId of [userId, acceptedAs ?? userId]) {
                joined.set(`${ownerId}:${authorId}`, { authorId, ownerId });
            }
        }

        return { continueCursor: result.continueCursor ?? null, isDone: result.isDone, page: [...joined.values()] };
    });

/**
 * One page of the owner shards the person wrote on, for the deletion workflow, which passes `cursor` back in. Out of calls, it answers the same
 * page again: what it finished there costs one call to pass. `isSettling`: a shard was left as it is, for a reply that was just stopped there;
 * the workflow comes back for it.
 */
export const pseudonymiseAuthorOnOwnerShards = internalAction
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), hasMore: v.boolean(), isSettling: v.boolean() }))
    .action(async ({ args: { cursor, userId }, ctx }) => {
        const joined = await ctx.runQuery(internal.agent.deleted_authors.listJoinedChats, { cursor, limit: JOINED_PER_ACTION, userId });
        // The read above is the first.
        let calls = 1;
        let isAnySettling = false;

        for (const { authorId, ownerId } of joined.page) {
            let more = true;

            while (more) {
                // Room for this batch and for the stops it can ask for.
                if (calls + 1 + LIVE_PER_CALL > SWEEP_CALL_BUDGET) {
                    return { cursor, hasMore: true, isSettling: isAnySettling };
                }

                const { hasMore, isSettling, live } = await callOnShard(
                    internal.agent.deleted_authors.pseudonymiseAuthorOnShard,
                    { ownerId, userId: authorId },
                    { shardKey: ownerId },
                );

                calls += 1;

                for (const { messageId, threadId } of live) {
                    await callOnShard(
                        internal.chat.streaming.persistent.library.stopActiveForThread,
                        { messageId, onlyNamed: true, threadId },
                        { shardKey: ownerId },
                    );
                    calls += 1;
                }

                isAnySettling ||= isSettling;
                more = hasMore;
            }
        }

        return { cursor: joined.isDone ? null : joined.continueCursor, hasMore: !joined.isDone, isSettling: isAnySettling };
    });

/** Whether `userId` is an account that is gone, and not a guest who lives on as another account. */
const isGoneAuthor = async (ctx: MutationCtx, userId: string): Promise<boolean> => {
    const accountExists = async (id: string): Promise<boolean> =>
        (await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", id) } })) !== null;

    if ((await accountExists(userId)) || (await mergedGuestTarget(ctx, userId)) !== null) {
        return false;
    }

    const [invite, route] = await Promise.all([
        ctx.db.threadInvites.findFirst({ consistency: "primary", where: { acceptedAs: userId } }),
        ctx.db.startClaimRoutes.findFirst({ consistency: "primary", where: { userId } }),
    ]);

    for (const now of [invite?.acceptedBy, route?.accountId]) {
        if (now !== undefined && now !== userId && (await accountExists(now))) {
            return false;
        }
    }

    return true;
};

/** People one job looks up: up to seven D1 reads each, within the invocation's statements. */
const PEOPLE_PER_JOB = 6;

/** The next person after `after`, in the order of the ids, whom a message names as its author, or as the one whose terms mask it. */
const nextNamed = async (ctx: MutationCtx, by: "author" | "mask", after: string): Promise<string | undefined> => {
    const messages = ctx.db.query("messages");
    const row = await (
        by === "author" ? messages.withIndex("by_userId", (q) => q.gt("userId", after)) : messages.withIndex("by_maskOwner", (q) => q.gt("maskOwner", after))
    ).first();

    return by === "author" ? row?.userId : row?.maskOwner;
};

/**
 * One page of the rows that already name nobody: those rewritten before the server names went too still hold them. Returns where the
 * next page starts, or `null` at the end.
 */
const removeLeftServerNames = async (ctx: MutationCtx, cursor: string | null): Promise<string | null> => {
    const { continueCursor, isDone, page } = await ctx.db
        .query("messages")
        .withIndex("by_userId", (q) => q.eq("userId", DELETED_USER_MARKER))
        .paginate({ cursor, numItems: LEFT_PAGE });
    const removed: RemovedByThread = new Map();

    for (const stale of page) {
        const row = (await ctx.db.get("messages", stale._id)) ?? stale;
        const { changes } = await withoutServerNames(ctx, row, removed);

        if (changes) {
            await patchRow(ctx.db, "messages", row, changes);
        }
    }

    await scrubSnapshotsOf(ctx, removed);

    return isDone ? null : continueCursor;
};

/**
 * One stretch of the people this shard's messages name, authors first and then masks, from `after`; then, a page a job, the rows that
 * already name nobody. Safe to repeat: a rewritten row names nobody.
 */
export const pseudonymiseGoneAuthors = internalMutation
    .input({ after: v.optional(v.string().max(MAX_LENGTH.cursor)), by: v.optional(v.union(v.literal("author"), v.literal("mask"), v.literal("removed"))) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const ownerId = currentUserShard();

        if (ownerId === undefined) {
            return null;
        }

        if (args.by === "removed") {
            const next = await removeLeftServerNames(ctx, args.after ?? null);

            if (next !== null) {
                await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after: next, by: "removed" });
            }

            return null;
        }

        let by = args.by ?? "author";
        let after = args.after ?? "";

        for (let looked = 0; looked < PEOPLE_PER_JOB; looked += 1) {
            const userId = await nextNamed(ctx, by, after);

            if (userId === undefined) {
                if (by === "mask") {
                    // Once a month, as it reads every such row: for those rewritten before the server names went, and a result saved after its call was.
                    if (await claimOnce(ctx, "gone-authors-server-names", ownerId, 30 * DAY_MS, ownerId)) {
                        await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { by: "removed" });
                    }

                    return null;
                }

                by = "mask";
                after = "";

                continue;
            }

            if (userId !== ownerId && userId !== DELETED_USER_MARKER && (await isGoneAuthor(ctx, userId))) {
                const { hasMore } = await pseudonymiseAuthorBatch(ctx, userId, ownerId);

                // One batch a transaction: the next job looks again at the same person, or goes on past them.
                await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after: hasMore ? after : userId, by });

                return null;
            }

            after = userId;
        }

        await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, { after, by });

        return null;
    });

/** Once a day per shard in use (`lib/shard-housekeeping.ts`: one idle for a month waits until its owner is back), queues {@link pseudonymiseGoneAuthors}. */
export const sweepGoneAuthors = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const ownerId = currentUserShard();

        if (ownerId !== undefined && (await claimOnce(ctx, "gone-authors", ownerId, DAY_MS, ownerId))) {
            await ctx.scheduler.runAfter(0, internal.agent.deleted_authors.pseudonymiseGoneAuthors, {});
        }

        return null;
    });
