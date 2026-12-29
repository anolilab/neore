/**
 * The sidebar as the owner's agent may read and arrange it (`chat/tools/arrange-chats.ts`): the owner's own lasting root chats of the
 * space the run's chat is in, by title, and the moves a person has on them: pin, file in a collection, snooze, archive, and back.
 *
 * Everything is decided here, never trusted from the tool. The run's chat must be the owner's alone (`requestedChatRefusal`), or the
 * titles would reach whoever reads it. A locked chat is neither listed nor moved, and an id that is not one of the owner's chats in
 * this space answers `gone`, so the answer is no oracle for which ids exist. Moves go through the writes the sidebar itself uses.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { holdsOnlyOwnersWords } from "../agent/others-words";
import { patchThread, setThreadSnooze } from "../agent/table-writes";
import { markThreadArchived } from "../agent/threads";
import { authQuery } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { snoozeUntilPullRequestChange } from "../source-control/pr-snooze";
import { archiveSkipOf, fileThreads, insertCollection, listUserCollections, requireOwnedCollection } from "./collections/functions";
import type { ChatMove, MoveRefusal } from "./lib/arrange-chats-input";
import { arrangeProblem, MAX_CHATS_PER_MOVE, MAX_LISTED_CHATS, MAX_MOVES } from "./lib/arrange-chats-input";
import { parseFollowUpInstant } from "./lib/follow-up-time";
import { requestedChatRefusal } from "./lib/private-chat";
import { isSnoozeInRange, SNOOZE_NO_END } from "./lib/thread-state-logic";

/** Chats one read takes, newest activity first, before the ones the list leaves out are dropped. */
const CHATS_PER_READ = 400;
/** Reads one call makes when it looks for a title: the 2,000 newest chats. A plain list needs one. */
const READS_FOR_A_TITLE = 5;

type RunChat = Doc<"threads">;
type ThreadPage = { continueCursor: string | null; isDone: boolean; page: unknown[] };

/** The run's own chat, when it may read and move the owner's others: a cloud chat that is theirs alone. */
const runChatOf = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, userId: string, now: number): Promise<RunChat | undefined> => {
    const thread = await ctx.db.get("threads", threadId);

    return thread === null || thread.runner === "host" || (await requestedChatRefusal(ctx, thread, userId, now)) !== undefined ? undefined : thread;
};

/** The ids among `threadIds` that hang under another chat (a branch, side chat, continuation or sub-agent child): no rows of their own. */
const childIdsOf = async (ctx: Pick<QueryCtx, "db">, threadIds: ReadonlyArray<Id<"threads">>): Promise<Set<string>> => {
    if (threadIds.length === 0) {
        return new Set();
    }

    const { page } = await ctx.db.threadRelationships.findMany({ limit: threadIds.length * 4, where: { threadId: { in: [...threadIds] } } });

    return new Set(page.map((relationship) => relationship.threadId as string));
};

/** Whether the chat is a row of the owner's sidebar this run may name. Children are the caller's check: they take a read of their own. */
const isListable = (thread: Doc<"threads">, run: RunChat, userId: string): boolean =>
    thread.userId === userId &&
    (thread.organizationId ?? undefined) === (run.organizationId ?? undefined) &&
    thread.deleted !== true &&
    thread.deletingAt === undefined &&
    thread.isTemporary !== true &&
    !isThreadLocked(thread);

/** Whether a run in this chat is offered the two tools. Read at the start of an interactive run; a failed read offers nothing. */
export const sidebarToolsOffered = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { threadId, userId }, ctx }) => (await runChatOf(ctx, threadId, userId, ctx.now)) !== undefined);

/** How the list names a snooze that has not ended: by its time, or by what ends it. */
const snoozeAsListed = (thread: Pick<Doc<"threads">, "snoozePullRequestSince">, until: number) => {
    if (thread.snoozePullRequestSince !== undefined) {
        return "until_pull_request_changes" as const;
    }

    return until === SNOOZE_NO_END ? ("until_woken" as const) : until;
};

const vListedChat = v.object({
    archived: v.optional(v.literal(true)),
    collectionId: v.optional(v.string()),
    id: v.string(),
    lastActivityAt: v.number(),
    pinned: v.optional(v.literal(true)),
    snoozed: v.optional(v.union(v.literal("until_pull_request_changes"), v.literal("until_woken"), v.number())),
    title: v.string(),
});

const vSidebarFields = {
    chats: v.array(vListedChat),
    collections: v.array(v.object({ id: v.string(), name: v.string() })),
    /** Older chats, or more that match, were not read. */
    truncated: v.boolean(),
    unavailable: v.optional(v.literal("not_private")),
};

/**
 * The listing with whether a listed title is of a chat that does not hold only the owner's words (`holdsOnlyOwnersWords`): a grantee may
 * have renamed it, or a model titled it from another person's words; or a listed collection was named by the agent from such a chat. The tool marks its run's chat and hands the model the listing alone.
 */
const vSidebarRead = v.object({ ...vSidebarFields, othersTitles: v.optional(v.literal(true)) });

/** What the model is handed: the listing alone. */
export type SidebarListing = Omit<Infer<typeof vSidebarRead>, "othersTitles">;

export const listSidebarChats = internalQuery
    .input({
        archived: v.optional(v.boolean()),
        threadId: v.id("threads"),
        titleContains: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(vSidebarRead)
    .query(async ({ args: { archived = false, threadId, titleContains, userId }, ctx }) => {
        const run = await runChatOf(ctx, threadId, userId, ctx.now);

        if (run === undefined) {
            return { chats: [], collections: [], truncated: false, unavailable: "not_private" as const };
        }

        const wanted = titleContains?.trim().toLocaleLowerCase() ?? "";
        const matching: Doc<"threads">[] = [];
        let cursor: string | null = null;
        let isComplete = false;

        for (let read = 0; read < (wanted === "" ? 1 : READS_FOR_A_TITLE) && !isComplete && matching.length <= MAX_LISTED_CHATS; read += 1) {
            const { continueCursor, isDone, page }: ThreadPage = await ctx.db.threads.findMany({
                cursor,
                limit: CHATS_PER_READ,
                orderBy: [{ updatedAt: "desc" }],
                where: { organizationId: run.organizationId ?? { isNull: true }, status: archived ? "archived" : { ne: "archived" }, userId },
            });

            cursor = continueCursor;
            isComplete = isDone;
            matching.push(
                ...(page as unknown as Doc<"threads">[]).filter(
                    (thread) => isListable(thread, run, userId) && (wanted === "" || thread.title?.toLocaleLowerCase().includes(wanted) === true),
                ),
            );
        }

        const [children, collections] = await Promise.all([
            childIdsOf(
                ctx,
                matching.map((thread) => thread._id),
            ),
            listUserCollections(ctx, userId),
        ]);
        const roots = matching.filter((thread) => !children.has(thread._id));
        const listed = roots.slice(0, MAX_LISTED_CHATS);

        return {
            ...((listed.some((thread) => !holdsOnlyOwnersWords(thread)) || collections.some((collection) => collection.nameByOthersAt !== undefined)) && {
                othersTitles: true as const,
            }),
            chats: listed.map((thread) => {
                const until = thread.snoozedUntil ?? 0;

                return {
                    ...(archived && { archived: true as const }),
                    ...(thread.collectionId !== undefined && { collectionId: thread.collectionId as string }),
                    id: thread._id as string,
                    lastActivityAt: Math.max(thread.lastReplyAt ?? 0, thread.updatedAt ?? 0, thread._creationTime),
                    ...(typeof thread.pinnedAt === "number" && { pinned: true as const }),
                    ...(until > ctx.now && { snoozed: snoozeAsListed(thread, until) }),
                    title: thread.title ?? "",
                };
            }),
            collections: collections.map((collection) => {
                return { id: collection._id as string, name: collection.name };
            }),
            truncated: roots.length > MAX_LISTED_CHATS || !isComplete,
        };
    });

/**
 * What an `arrangeChats` call names, for its approval card: the ids mean nothing to a person. Only what the call would move in this chat;
 * anything else is left out, and the card says it is not available. A locked chat, which stays where it is, comes without its title.
 */
export const describeArrangement = authQuery
    .input({
        chatIds: v.array(v.string().max(MAX_LENGTH.id)).max(MAX_MOVES * MAX_CHATS_PER_MOVE),
        collectionIds: v.array(v.string().max(MAX_LENGTH.id)).max(MAX_MOVES),
        threadId: v.id("threads"),
    })
    .output(
        v.object({
            chats: v.array(v.object({ id: v.string(), isLocked: v.boolean(), title: v.string() })),
            collections: v.array(v.object({ id: v.string(), name: v.string() })),
        }),
    )
    .query(async ({ args: { chatIds, collectionIds, threadId }, ctx }) => {
        const { userId } = ctx.user;
        const run = await runChatOf(ctx, threadId, userId, ctx.now);

        if (run === undefined) {
            return { chats: [], collections: [] };
        }

        const ids = [...new Set(chatIds)].flatMap((id) => ctx.db.normalizeId("threads", id) ?? []) as Id<"threads">[];
        const [chats, children, collections] = await Promise.all([
            ids.length === 0 ? undefined : ctx.db.threads.findMany({ limit: ids.length, where: { _id: { in: ids }, userId } }),
            childIdsOf(ctx, ids),
            collectionIds.length === 0 ? [] : listUserCollections(ctx, userId),
        ]);
        const named = (chats?.page ?? []) as unknown as Doc<"threads">[];

        return {
            chats: named
                .filter((thread) => !children.has(thread._id) && (isThreadLocked(thread) || isListable(thread, run, userId)))
                .map((thread) => {
                    const isLocked = isThreadLocked(thread);

                    return { id: thread._id as string, isLocked, title: isLocked ? "" : (thread.title ?? "") };
                }),
            collections: collections
                .filter((collection) => collectionIds.includes(collection._id))
                .map((collection) => {
                    return { id: collection._id as string, name: collection.name };
                }),
        };
    });

const vMove = v.object({
    chatIds: v.array(v.string().max(MAX_LENGTH.id)),
    collectionId: v.optional(v.string().max(MAX_LENGTH.id)),
    move: v.union(
        v.literal("archive"),
        v.literal("file"),
        v.literal("pin"),
        v.literal("restore"),
        v.literal("snooze"),
        v.literal("unfile"),
        v.literal("unpin"),
        v.literal("wake"),
    ),
    newCollection: v.optional(v.object({ color: v.optional(v.string()), name: v.string().max(MAX_LENGTH.short) })),
    until: v.optional(v.string().max(MAX_LENGTH.short)),
    untilPullRequestChange: v.optional(v.boolean()),
});

const vArranged = v.object({
    /** Collections made for a move, in the order they were made. */
    createdCollectionIds: v.array(v.string()),
    moved: v.number(),
    problem: v.optional(v.string()),
    refused: v.array(v.object({ chatId: v.string(), move: v.string(), reason: v.string() })),
    status: v.union(v.literal("arranged"), v.literal("refused")),
});

export type ArrangeResult = Infer<typeof vArranged>;

const refusedWhole = (problem: string): ArrangeResult => {
    return { createdCollectionIds: [], moved: 0, problem, refused: [], status: "refused" };
};

/** When a snooze ends: the time the move names, already checked by `arrangeProblem`, or never. */
const snoozeEnd = (until: string | undefined): number => (until === undefined ? SNOOZE_NO_END : (parseFollowUpInstant(until) ?? 0));

/** The chats among `chatIds` that this run may move, by id. */
const listableRowsOf = async (
    ctx: Pick<QueryCtx, "db">,
    run: RunChat,
    userId: string,
    chatIds: ReadonlyArray<string>,
): Promise<Map<string, Doc<"threads">>> => {
    const ids = chatIds.flatMap((id) => ctx.db.normalizeId("threads", id) ?? []) as Id<"threads">[];

    if (ids.length === 0) {
        return new Map();
    }

    const [{ page }, children] = await Promise.all([ctx.db.threads.findMany({ limit: ids.length, where: { _id: { in: ids } } }), childIdsOf(ctx, ids)]);
    const listable = (page as unknown as Doc<"threads">[]).filter((thread) => isListable(thread, run, userId) && !children.has(thread._id));

    return new Map(listable.map((thread) => [thread._id as string, thread]));
};

/** One move on one chat that is the owner's own row. Answers why it was left alone, if it was. */
const applyToChat = async (
    ctx: MutationCtx,
    userId: string,
    thread: Doc<"threads">,
    { move, until, untilPullRequestChange }: ChatMove,
): Promise<MoveRefusal | undefined> => {
    const isArchived = thread.status === "archived";

    switch (move) {
        case "archive": {
            const skip = await archiveSkipOf(ctx, userId, thread._id);

            if (skip === undefined) {
                await markThreadArchived(ctx, thread._id);
            }

            return skip;
        }
        case "pin":
        case "unpin": {
            if (isArchived) {
                return "already_archived";
            }

            // As the sidebar's own pin, but a chat pinned already keeps its place among the pinned.
            if ((move === "pin") !== (typeof thread.pinnedAt === "number")) {
                await patchRow(ctx.db, "threads", thread, { pinnedAt: move === "pin" ? ctx.now : undefined });
            }

            return undefined;
        }
        case "restore": {
            if (!isArchived) {
                return "not_archived";
            }

            await patchThread(ctx.db, thread._id, { status: "active", updatedAt: ctx.now });

            return undefined;
        }
        case "snooze":
        case "wake": {
            if (isArchived) {
                return "already_archived";
            }

            if (untilPullRequestChange === true) {
                const outcome = await snoozeUntilPullRequestChange(ctx, thread, ctx.now);

                if (outcome === "no_open_pull_request") {
                    return outcome;
                }

                return outcome === "applied" ? undefined : "newer_choice";
            }

            const end = move === "wake" ? undefined : snoozeEnd(until);

            return (await setThreadSnooze(ctx.db, thread, end, ctx.now)) ? undefined : "newer_choice";
        }
        default: {
            return undefined;
        }
    }
};

/** The collection a `file` move names, or makes. Throws, in words for the person, when there is none to file in. */
const collectionOf = async (
    ctx: MutationCtx,
    run: RunChat,
    userId: string,
    { collectionId, newCollection }: ChatMove,
): Promise<{ id: Id<"threadCollections">; isNew: boolean }> => {
    if (newCollection !== undefined) {
        // The model named it in this chat, which may have taken in another person's words: a later listing hands the name on as theirs.
        const byOthers = !holdsOnlyOwnersWords(run);

        return { id: await insertCollection(ctx, userId, { byOthers, color: newCollection.color ?? "gray", name: newCollection.name }), isNew: true };
    }

    const id = ctx.db.normalizeId("threadCollections", collectionId ?? "") as Id<"threadCollections"> | null;

    if (id === null) {
        throw new LunoraError("NOT_FOUND", "Collection not found");
    }

    await requireOwnedCollection(ctx, id, userId);

    return { id, isNew: false };
};

/** Makes the moves of one approved call, in order and in one transaction. A chat that cannot be moved is left and named; the rest go on. */
export const arrangeSidebar = internalMutation
    .input({ moves: v.array(vMove).max(MAX_MOVES), threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(vArranged)
    .mutation(async ({ args: { threadId, userId, ...args }, ctx }) => {
        const moves = args.moves as ChatMove[];
        const problem = arrangeProblem(moves);

        if (problem !== undefined) {
            return refusedWhole(problem);
        }

        if (moves.some(({ until }) => !isSnoozeInRange(snoozeEnd(until), ctx.now))) {
            return refusedWhole("A snooze must end in the future, within a year.");
        }

        // The chat may have been shared or locked while the card waited.
        const run = await runChatOf(ctx, threadId, userId, ctx.now);

        if (run === undefined) {
            return refusedWhole("Chats can be arranged only from a chat that is the person's alone.");
        }

        const refused: ArrangeResult["refused"] = [];
        const createdCollectionIds: string[] = [];
        let moved = 0;

        for (const step of moves) {
            const { move } = step;
            const ids = [...new Set(step.chatIds)];
            const rows = await listableRowsOf(ctx, run, userId, ids);
            const refuse = (chatId: string, reason: MoveRefusal): void => {
                refused.push({ chatId, move, reason });
            };

            for (const id of ids) {
                if (!rows.has(id)) {
                    refuse(id, "gone");
                }
            }

            if (move === "file" || move === "unfile") {
                const threadIds: Id<"threads">[] = [];

                // Before a collection is made for them, or one would be left empty.
                for (const [id, thread] of rows) {
                    if (move === "file" && thread.statelessMode === true) {
                        refuse(id, "stateless");
                    } else {
                        threadIds.push(thread._id);
                    }
                }

                if (threadIds.length === 0) {
                    continue;
                }

                try {
                    const target = move === "file" ? await collectionOf(ctx, run, userId, step) : undefined;
                    const filed = await fileThreads(ctx, userId, threadIds, target?.id ?? null);

                    if (target?.isNew === true) {
                        createdCollectionIds.push(target.id);
                    }

                    moved += filed.applied.length;

                    for (const { code, threadId: id } of filed.refused) {
                        refuse(id, code);
                    }
                } catch (error) {
                    // A rule of the collections (a taken name, the ceiling, one that is gone), checked before anything was written.
                    if (!(error instanceof LunoraError)) {
                        throw error;
                    }

                    for (const id of threadIds) {
                        refused.push({ chatId: id, move, reason: error.message });
                    }
                }

                continue;
            }

            for (const [id, thread] of rows) {
                const reason = await applyToChat(ctx, userId, thread, step);

                if (reason === undefined) {
                    moved += 1;
                } else {
                    refuse(id, reason);
                }
            }
        }

        ctx.log.event("chat.agent_arranged", { moved, moves: moves.length, refused: refused.length });

        return { createdCollectionIds, moved, refused, status: "arranged" as const };
    });
