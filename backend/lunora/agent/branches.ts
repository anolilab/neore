import type { PaginationResult } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx as MutationContext, type QueryCtx as QueryContext } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { throwBadRequest, throwForbidden, throwThreadNotFound } from "../lib/error-helpers";
import { regenerateParentOf, syncActiveAgent } from "./agent-switch";
import { agentSwitchOf } from "./agent-switch-logic";
import type { ByteMeter } from "./branch-rows";
import {
    childrenOf,
    contextPathIds,
    descendFrom,
    FORK_READ_BYTES,
    getThreadRow,
    isPathTooLong,
    loadActivePath,
    parentOf,
    pathPageBefore,
    pathTooLongError,
    resolveLeafRow,
    resolveLeafRowBounded,
    walkPath,
} from "./branch-rows";
import type { MessageBranch } from "./branch-tree";
import { BRANCH_ROOT, forkEnd, groupPathRows, messageRowsOf } from "./branch-tree";
import { endActiveGoals } from "../chat/goals/rows";
import { addMessagesHandler, getMaxMessage } from "./messages";
import { deleteVectorRow } from "./table-writes";
import { requireOwnedThread } from "./thread-read-access";
import type { VectorTableName } from "./vector/tables";
import { isLockedWithoutProof } from "./thread-passcode";
import { type ReplyContent, rewriteReplyText } from "./reply-edit";
import { extractText, FORK_PATH_SLICE_MAX, isTool } from "./shared";
import type { Message } from "./validators";
import { vMessage } from "./validators";
import { patchRow } from "../lib/patch";
import { dropSummariesFromEdit } from "./thread-summaries";
import { MAX_LENGTH } from "../lib/validators";

/**
 * In-thread branching — the procedures, and the active-path page the message
 * lists serve. The tree model is `branch-tree.ts`; the walk they all read
 * through is `branch-rows.ts`.
 */

/** The rows `lastSettledMessageId` reads at a time, newest first. */
const SETTLED_SCAN_PAGE = 200;

/** The most pages one `lastSettledMessageId` call reads (5000 rows): the total work of the scan is bounded, not only each page. */
const SETTLED_SCAN_MAX_PAGES = 25;

/** The rows `resolveForkEnd` reads at a time, and the most pages it reads (5000 rows, as the settled scan): its work is bounded, not only each page. */
const FORK_END_PAGE = SETTLED_SCAN_PAGE;
const FORK_END_MAX_PAGES = SETTLED_SCAN_MAX_PAGES;

const BRANCH_CURSOR_PREFIX = "branch:";

/** A page that runs up to a pinned `endCursor` stops here if that row has left the path. */
const MAX_PINNED_PAGE_ROWS = 500;

const parseBranchCursor = (cursor: string | null | undefined): string | undefined =>
    cursor?.startsWith(BRANCH_CURSOR_PREFIX) ? cursor.slice(BRANCH_CURSOR_PREFIX.length) || undefined : undefined;

/**
 * The replies the switcher offers under `parent` (`null` = the top level): its children, with each agent-switch
 * divider replaced by what hangs under it. A regenerate after a switch hangs its reply under a divider
 * (`regenerateParentOf`), and the divider is no alternative to show — the reply under it is. A divider
 * with nothing under it yet stays in the list.
 */
const alternativesUnder = async (context: QueryContext, threadId: Id<"threads">, parent: Doc<"messages"> | null): Promise<Doc<"messages">[]> => {
    const alternatives: Doc<"messages">[] = [];
    const children = await childrenOf(context, threadId, parent);

    for (const child of children) {
        const below = agentSwitchOf(child) ? await alternativesUnder(context, threadId, child) : [];

        alternatives.push(...(below.length > 0 ? below : [child]));
    }

    return alternatives;
};

const isPrompt = (row: Doc<"messages">): boolean => (row.message as { role?: string } | undefined)?.role === "user";

/**
 * The alternatives `row` is one of: those under its nearest ancestor that is not a divider, of the same kind
 * as `row`. A prompt sent after a switch hangs under the divider too, and it is the next turn, not a version
 * of a reply regenerated there.
 */
const siblingsOf = async (context: QueryContext, threadId: Id<"threads">, row: Doc<"messages">, parent: Doc<"messages"> | null): Promise<Doc<"messages">[]> => {
    let anchor = parent;

    while (anchor && agentSwitchOf(anchor)) {
        anchor = await parentOf(context, threadId, anchor);
    }

    const alternatives = await alternativesUnder(context, threadId, anchor);

    return alternatives.filter((alternative) => isPrompt(alternative) === isPrompt(row));
};

/**
 * One page of the thread's ACTIVE path, newest first, or `null` for a thread
 * that never branched — which keeps the caller on its linear index scan.
 *
 * Walks up from the leaf (`branch-rows.ts`), so a page costs about its own
 * size in reads however large the thread is. Cursors name the row the next
 * page starts at (`branch:<messageId>`): the path only ever grows at the leaf,
 * so a pinned `endCursor` still yields neither gaps nor duplicates. A cursor
 * from before the thread branched cannot be mapped and ends the list; the
 * first page re-runs reactively and hands out new ones.
 */
export const listActivePathPage = async (
    context: QueryContext,
    thread: Pick<Doc<"threads">, "_id" | "activeLeafMessageId">,
    paginationOptions: { cursor: string | null; endCursor?: string; numItems: number },
    unlockProof?: string | null,
    // Callers that never show the switcher (the prompt outline) skip one sibling read per row.
    withSiblings = true,
): Promise<(PaginationResult<Doc<"messages">> & { branches: Map<string, MessageBranch> }) | null> => {
    if (!thread.activeLeafMessageId) {
        return null;
    }

    // A locked thread's path is its content: without the proof it reads as unbranched
    // (`null`), and the caller's linear read is refused the same way.
    if (await isLockedWithoutProof(context, thread._id as Id<"threads">, unlockProof)) {
        return null;
    }

    const threadId = thread._id;
    const branches = new Map<string, MessageBranch>();
    const done = { branches, continueCursor: "", isDone: true, page: [] };
    const cursorId = paginationOptions.cursor === null ? undefined : parseBranchCursor(paginationOptions.cursor);

    if (paginationOptions.cursor !== null && !cursorId) {
        return done;
    }

    const start = cursorId ? await getThreadRow(context, threadId, cursorId) : await resolveLeafRow(context, threadId, thread.activeLeafMessageId);

    if (!start) {
        return done;
    }

    const stopAtId = parseBranchCursor(paginationOptions.endCursor);
    const { next, rows } = await walkPath(context, threadId, start, {
        limit: stopAtId ? MAX_PINNED_PAGE_ROWS : paginationOptions.numItems,
        stopAtId,
    });

    // Each row's parent is the row after it in the walk; the last row's is
    // `next` (`null` = top level). Siblings are that parent's children.
    if (withSiblings) {
        await Promise.all(
            rows.map(async (row, index) => {
                const siblings = await siblingsOf(context, threadId, row, rows[index + 1] ?? next);
                const position = siblings.findIndex((sibling) => sibling._id === row._id);

                if (siblings.length > 1 && position !== -1) {
                    branches.set(row._id, {
                        count: siblings.length,
                        index: position,
                        siblingIds: siblings.map((sibling) => sibling._id as string),
                    });
                }
            }),
        );
    }

    return { branches, continueCursor: next ? `${BRANCH_CURSOR_PREFIX}${next._id}` : "", isDone: next === null, page: rows };
};

/** Hands each UI message on a branch point its sibling position, for the switcher. */
export const withBranchInfo = <M extends { branch?: MessageBranch; id: string }>(messages: M[], branches: Map<string, MessageBranch> | undefined): M[] => {
    if (branches && branches.size > 0) {
        for (const message of messages) {
            const branch = branches.get(message.id);

            if (branch) {
                message.branch = branch;
            }
        }
    }

    return messages;
};

/**
 * The ids an agent may read as history for `promptMessageId`, or `null` for an
 * unbranched thread, where every row already is history.
 */
export const getContextPathIds = internalQuery
    .input({ promptMessageId: v.id("messages"), threadId: v.id("threads") })
    .output(v.union(v.null(), v.array(v.string())))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread?.activeLeafMessageId) {
            return null;
        }

        const prompt = await ctx.db.get("messages", args.promptMessageId);

        if (!prompt || prompt.threadId !== args.threadId) {
            return null;
        }

        return await contextPathIds(ctx, args.threadId, prompt);
    });

const vForkTarget = { index: v.optional(v.number()), messageId: v.optional(v.string()), threadId: v.id("threads") };

/**
 * The thread's ACTIVE path, top first, cut after the last row a fork at
 * `messageId` (or, legacy, at display position `index`) copies — so an
 * off-path sibling or a tool row never shifts it — plus that message's display
 * position. With neither, the whole path (a thread-level fork). Empty when the
 * target is not on the path.
 */
const loadForkPath = async (
    context: QueryContext,
    args: { index?: number; messageId?: string; threadId: Id<"threads"> },
): Promise<{ index: number; rows: Doc<"messages">[] }> => {
    const thread = await context.db.get("threads", args.threadId);

    if (!thread) {
        return { index: -1, rows: [] };
    }

    const path = await loadActivePath(context, args.threadId, thread.activeLeafMessageId);
    let target: { index: number } | { messageId: string } | undefined;

    if (args.messageId !== undefined) {
        target = { messageId: args.messageId };
    } else if (args.index !== undefined) {
        target = { index: args.index };
    }

    const end = forkEnd(
        path.map((row) => {
            return { _id: row._id as string, order: row.order, role: (row.message as { role?: string } | undefined)?.role };
        }),
        target,
    );

    if (!end) {
        return { index: -1, rows: [] };
    }

    return { index: end.index, rows: path.slice(0, path.findIndex((row) => row._id === end.endId) + 1) };
};

type ForkPathRow = { _id: string; order: number; role?: string };

const toForkPathRow = (row: Doc<"messages">): ForkPathRow => {
    return { _id: row._id as string, order: row.order, role: (row.message as { role?: string } | undefined)?.role };
};

/** The newest row of the path a fork reads: the leaf of a branched thread (descended in bounded steps), else its last row in storage order. */
const forkPathStart = async (context: QueryContext, thread: Doc<"threads">): Promise<Doc<"messages"> | null> =>
    thread.activeLeafMessageId ? await resolveLeafRowBounded(context, thread._id, thread.activeLeafMessageId) : await getMaxMessage(context, thread._id);

/**
 * One page of that path, newest first, from `from`. A thread that never branched is read in storage order, every row, parents ignored: as
 * `loadActivePath` reads it for the readers that cut at the same row (`getForkContextIds`), a retry's explicit parent included. A branched
 * one follows its parent links. `meter` bounds the page by the stored bytes it reads too (`FORK_READ_BYTES`), so a page of rows near
 * the 2 MB maximum ends early; `next` is then the first row not returned.
 */
const readForkPathPage = async (
    context: QueryContext,
    thread: Doc<"threads">,
    from: Doc<"messages">,
    pageSize: number,
    meter: ByteMeter,
): Promise<{ next: Doc<"messages"> | null; rows: Doc<"messages">[] }> => {
    if (thread.activeLeafMessageId) {
        return await walkPath(context, thread._id, from, { limit: pageSize, meter });
    }

    return await pathPageBefore(context, thread._id, from, { limit: pageSize, meter });
};

/**
 * One page of the path a fork ends on, newest first, as the three fields `forkEnd` reads: from `fromMessageId` (the path's newest row when
 * absent), `pageSize` rows. `next` is where the following page starts, `null` past the top. Its caller pages it (`forkEndByPaging`), so one
 * query never reads more than a page however long the chat is.
 */
export const forkEndPage = internalQuery
    .input({ fromMessageId: v.optional(v.id("messages")), pageSize: v.optional(v.number()), threadId: v.id("threads") })
    .output(
        v.object({
            next: v.union(v.null(), v.id("messages")),
            rows: v.array(v.object({ _id: v.id("messages"), order: v.number(), role: v.optional(v.string()) })),
        }),
    )
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread) {
            return { next: null, rows: [] };
        }

        const from = args.fromMessageId ? await getThreadRow(ctx, args.threadId, args.fromMessageId) : await forkPathStart(ctx, thread);

        if (!from) {
            return { next: null, rows: [] };
        }

        const { next, rows } = await readForkPathPage(ctx, thread, from, Math.max(Math.floor(args.pageSize ?? FORK_END_PAGE), 1), {
            limit: FORK_READ_BYTES,
            used: 0,
        });

        return {
            next: next?._id ?? null,
            rows: rows.map((row) => {
                return { ...toForkPathRow(row), _id: row._id };
            }),
        };
    });

/**
 * Where a fork ends, read a bounded number of rows at a time: the path newest first, `pageSize` rows a page and at most `maxPages`
 * pages, keeping only the three fields `forkEnd` reads between pages. A path past that ceiling throws `pathTooLongError` — never a
 * `null`, which reads as "the target is not on the path". The display position is counted from the top, so the walk goes there.
 */
const forkEndOnActivePath = async (
    context: QueryContext,
    args: { index?: number; maxPages?: number; messageId?: string; pageSize?: number; threadId: Id<"threads"> },
): Promise<{ endId: Id<"messages">; index: number } | null> => {
    const thread = await context.db.get("threads", args.threadId);

    if (!thread) {
        return null;
    }

    const pageSize = Math.max(Math.floor(args.pageSize ?? FORK_END_PAGE), 1);
    let from = await forkPathStart(context, thread);
    const newestFirst: ForkPathRow[] = [];
    // One transaction reads every page, so one meter counts them all: a path whose rows pass the budget before it ends is as
    // unanswerable as one past the page ceiling (a typed error), where the platform would otherwise fail the read itself.
    const meter: ByteMeter = { limit: FORK_READ_BYTES, used: 0 };
    let pages = 0;

    while (from !== null) {
        if (pages >= (args.maxPages ?? FORK_END_MAX_PAGES) || meter.used >= meter.limit) {
            throw pathTooLongError();
        }

        pages += 1;

        const { next, rows } = await readForkPathPage(context, thread, from, pageSize, meter);

        newestFirst.push(...rows.map((row) => toForkPathRow(row)));
        from = next;
    }

    let target: { index: number } | { messageId: string } | undefined;

    if (args.messageId !== undefined) {
        target = { messageId: args.messageId };
    } else if (args.index !== undefined) {
        target = { index: args.index };
    }

    const end = forkEnd(newestFirst.toReversed(), target);

    return end ? { endId: end.endId as Id<"messages">, index: end.index } : null;
};

/**
 * Where a fork ends (`branchThread`): the last row it copies, and the display
 * position to record as `branchPoint`. `null` when the target is not on the
 * path or the thread is empty. Reads at most `FORK_END_PAGE * FORK_END_MAX_PAGES` rows.
 */
export const resolveForkEnd = internalQuery
    // `pageSize` and `maxPages` are the read's bounds; the defaults are the constants above, and a test passes smaller ones.
    .input({ ...vForkTarget, maxPages: v.optional(v.number()), pageSize: v.optional(v.number()) })
    .output(v.union(v.null(), v.object({ endId: v.id("messages"), index: v.number() })))
    .query(async ({ args, ctx }) => await forkEndOnActivePath(ctx, args));

/**
 * One page of the displayed path a branched thread is copied along, newest first: from `fromMessageId` (the path's end, the displayed
 * leaf, when absent) up through its parents, at most `limit` rows. `next` is where the following page starts (`null` past the top), and
 * `branched` says whether the thread has a displayed path at all (an unbranched one is copied by cursor instead). The copy resolves the
 * path once by paging this, so a batch reads only its own rows and never the whole thread with its inactive branches. Rows after
 * `upToAndIncludingMessageId` (past where the copy ends) are walked but not returned.
 */
export const forkPathSlice = internalQuery
    .input({
        fromMessageId: v.optional(v.id("messages")),
        limit: v.number(),
        // The most steps a thread whose stored leaf is gone is walked from the top (`resolveLeafRowBounded`); a test passes a small one.
        maxLeafSteps: v.optional(v.number()),
        threadId: v.id("threads"),
        upToAndIncludingMessageId: v.optional(v.id("messages")),
    })
    .output(v.object({ branched: v.boolean(), ids: v.array(v.id("messages")), next: v.union(v.null(), v.id("messages")) }))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);
        const branched = args.fromMessageId !== undefined || Boolean(thread?.activeLeafMessageId);
        const leafId = thread?.activeLeafMessageId;
        let start: Awaited<ReturnType<typeof getThreadRow>> = null;

        if (args.fromMessageId) {
            start = await getThreadRow(ctx, args.threadId, args.fromMessageId);
        } else if (leafId) {
            // A stored leaf that is gone is found by a bounded walk from the top, never by loading the thread with its inactive branches.
            start = await resolveLeafRowBounded(ctx, args.threadId, leafId, args.maxLeafSteps);
        }

        if (!start) {
            return { branched, ids: [], next: null };
        }

        const end = args.upToAndIncludingMessageId ? await getThreadRow(ctx, args.threadId, args.upToAndIncludingMessageId) : null;
        const { next, rows } = await walkPath(ctx, args.threadId, start, { limit: Math.min(Math.max(Math.floor(args.limit), 1), FORK_PATH_SLICE_MAX) });

        return {
            branched,
            ids: rows.filter((row) => !end || row.order <= end.order).map((row) => row._id),
            next: next?._id ?? null,
        };
    });

/**
 * The last finished reply on the thread's active path, or `null` when there is none: where a fork that must not carry a
 * reply in flight or one that failed ends (`createSideChat`). The unit is the displayed message (`groupPathRows`),
 * because a fork at a row keeps the whole message it belongs to. A message is finished when its last row succeeded and
 * is a user message or an assistant message with no tool call; a tool result, or an assistant row that still holds a
 * tool call, means the reply is mid-way, so the fork ends at the message before it. A message earlier on the path whose
 * tool call never got a settled result (an interrupted run) is never copied either: the fork ends before it.
 * The scan reads at most `SETTLED_SCAN_MAX_PAGES` pages: a path longer than that gives `null` (no fork end), so one call never
 * does unbounded work. `null` then also reads as "nothing settled" to a caller that cannot tell the two apart; one that must (a side
 * chat, which refuses an empty chat and a too-long one differently) passes `refuseTooLong`, and gets the typed `PAYLOAD_TOO_LARGE`
 * instead when the scan (or the descent to the leaf) ran out of its bounds.
 */
export const lastSettledMessageId = internalQuery
    // `pageSize` and `maxPages` are the scan's bounds; the defaults are the constants above, and a test passes smaller ones.
    .input({ maxPages: v.optional(v.number()), pageSize: v.optional(v.number()), refuseTooLong: v.optional(v.boolean()), threadId: v.id("threads") })
    .output(v.union(v.null(), v.string()))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread) {
            return null;
        }

        let leaf: Doc<"messages"> | null;

        try {
            leaf = thread.activeLeafMessageId
                ? await resolveLeafRowBounded(ctx, args.threadId, thread.activeLeafMessageId)
                : await getMaxMessage(ctx, args.threadId);
        } catch (error) {
            // A path too long to find the leaf of is as unknown as one too long to scan: no fork end.
            if (isPathTooLong(error) && args.refuseTooLong !== true) {
                return null;
            }

            throw error;
        }

        // Newest first, one bounded page at a time: only the ids below are kept between pages, never the rows.
        // A call is answered by a settled result anywhere on the path: an approved call's result is stored after it, in a message
        // of its own. A result is never older than its call, so by the time a call is read every result that answers it was read.
        const answered = new Set<string | undefined>();
        let settledId: string | null = null;
        // The oldest displayed message of a page may continue on the next one: held back (newest row first) until the rest arrives.
        let held: Doc<"messages">[] = [];
        let from = leaf;
        let pages = 0;

        while (from !== null) {
            // The whole path is read, because an older unanswered call cuts the fork below a newer settled reply. When the budget runs
            // out first the answer is unknown, and no fork end is better than one that might carry an unfinished call: `null`.
            if (pages >= (args.maxPages ?? SETTLED_SCAN_MAX_PAGES)) {
                if (args.refuseTooLong === true) {
                    throw pathTooLongError();
                }

                return null;
            }

            pages += 1;

            const { next, rows } = await walkPath(ctx, args.threadId, from, { limit: args.pageSize ?? SETTLED_SCAN_PAGE });
            // A row with no message body is not a reply and is read by nothing below: dropped before any scan touches its message.
            const chunk = [...held, ...rows.filter((row) => row.message !== undefined)].toReversed();
            const groups = groupPathRows(
                chunk.map((row) => {
                    return { _id: row._id as string, order: row.order, role: (row.message as { role?: string } | undefined)?.role, row };
                }),
            );

            held =
                next === null
                    ? []
                    : (groups
                          .shift()
                          ?.map((entry) => entry.row)
                          .toReversed() ?? []);

            for (const group of groups.toReversed()) {
                const parts = group
                    .filter((entry) => entry.row.status === "success")
                    .flatMap((entry) => {
                        // A row with no message body has no tool parts, so it reads as empty rather than throwing.
                        const content = (entry.row.message as { content?: unknown } | undefined)?.content;

                        return Array.isArray(content) ? (content as { toolCallId?: string; type?: string }[]) : [];
                    });

                for (const part of parts) {
                    if (part.type === "tool-result") {
                        answered.add(part.toolCallId);
                    }
                }

                // A message holding a tool call that never reached a settled result (an interrupted run): a fork ends before it,
                // whatever finished message follows, so what was found newer than it is dropped and the scan goes on below it.
                if (parts.some((part) => part.type === "tool-call" && !answered.has(part.toolCallId))) {
                    settledId = null;
                    continue;
                }

                const last = group.at(-1)?.row;

                // A row with no message body is not a prompt or a finished reply, so it is skipped rather than read as one.
                if (
                    settledId === null &&
                    last !== undefined &&
                    last.status === "success" &&
                    !last.tool &&
                    last.message !== undefined &&
                    !isTool(last.message as Message)
                ) {
                    settledId = last._id as string;
                }
            }

            from = next;
        }

        return settledId;
    });

/**
 * Every row a fork at `branchPoint` copied, top first — the parent's side of a
 * branch relationship, cut exactly where `branchThread` cut it.
 */
export const getForkContextIds = internalQuery
    .input(vForkTarget)
    .output(v.array(v.id("messages")))
    .query(async ({ args, ctx }) => {
        const { rows } = await loadForkPath(ctx, args);

        return rows.map((row) => row._id);
    });

/** The highest `order` in the thread, `-1` when it is empty. */
export const getMaxOrder = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.number())
    .query(async ({ args, ctx }) => {
        const last = await getMaxMessage(ctx, args.threadId);

        return last?.order ?? -1;
    });

/**
 * Points the thread at `messageId` without descending: a reply generated for
 * it afterwards is its latest child and so lands on the displayed path. Used
 * by regenerate, where the new reply does not exist yet. A regenerate of the
 * newest turn that runs on a switched agent (`runModel`) points at a divider
 * under the prompt instead, so the branch keeps that agent (`regenerateParentOf`).
 */
export const setActiveLeaf = internalMutation
    .input({ messageId: v.id("messages"), runModel: v.optional(v.string().max(MAX_LENGTH.short)), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await setActiveLeafHandler(ctx, args);

        return null;
    });

/** `setActiveLeaf`'s body, so the harness can drive it. */
export const setActiveLeafHandler = async (
    ctx: MutationContext,
    args: { messageId: Id<"messages">; runModel?: string; threadId: Id<"threads"> },
): Promise<void> => {
    const thread = await ctx.db.get("threads", args.threadId);
    const leafId = thread ? await regenerateParentOf(ctx, thread, args.messageId, args.runModel) : args.messageId;

    await ctx.db.patch("threads", args.threadId, { activeLeafMessageId: leafId });
    await syncActiveAgent(ctx, args.threadId, leafId);
};

/**
 * Saves an edited prompt as a SIBLING of the original — same parent, the
 * original and its replies untouched — and makes it the active leaf.
 */
export const saveEditedSibling = internalMutation
    .input({
        fileIds: v.optional(v.array(v.id("chatFiles"))),
        message: vMessage,
        originalMessageId: v.id("messages"),
        userId: v.string(),
    })
    .output(v.id("messages"))
    .mutation(async ({ args, ctx }) => await saveEditedSiblingHandler(ctx, args));

/** `saveEditedSibling`'s body, shared with the local-model path (`chat/local-models.ts`). */
export const saveEditedSiblingHandler = async (
    ctx: MutationContext,
    args: { fileIds?: Id<"chatFiles">[]; message: Message; originalMessageId: Id<"messages">; userId: string },
): Promise<Id<"messages">> => {
    const original = await ctx.db.get("messages", args.originalMessageId);

    if (!original) {
        return throwBadRequest("Message not found");
    }

    const threadId = original.threadId as Id<"threads">;

    // An edit rewrites the prompt a goal was working from: the goal does not carry over to the new branch.
    await endActiveGoals(ctx, threadId, "superseded");

    const parent = await parentOf(ctx, threadId, original);
    const { messages } = await addMessagesHandler(ctx, {
        fromUser: true,
        messages: [{ fileIds: args.fileIds, message: args.message, status: "success" }],
        parentMessageId: parent?._id ?? BRANCH_ROOT,
        threadId,
        userId: args.userId,
    });
    const saved = messages[0];

    if (!saved) {
        return throwBadRequest("Failed to save the edited message");
    }

    const savedId = saved._id as Id<"messages">;

    await ctx.db.patch("threads", threadId, { activeLeafMessageId: savedId });
    await syncActiveAgent(ctx, threadId, savedId);

    return savedId;
};

/** The stored `message` of a row, typed for the reply helpers. */
const messageOf = (row: Doc<"messages">): { content: ReplyContent; role: string } | undefined =>
    row.message as { content: ReplyContent; role: string } | undefined;

/**
 * Replaces the visible text of an assistant reply, in place: no model call, no
 * credit charge, and no row is inserted, so a repeated save writes nothing new.
 * The reply is the displayed message containing `messageId` (`messageRowsOf`),
 * which keeps sibling replies that share its `order` untouched. Tool calls,
 * reasoning and media stay as they were (`reply-edit.ts`).
 */
export const editAssistantReply = authMutation
    .use(rateLimit("chat/update"))
    .input({
        messageId: v.string().max(MAX_LENGTH.id),
        text: v.string().max(MAX_LENGTH.document),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await editAssistantReplyHandler(ctx, { ...args, userId: ctx.user.userId });

        ctx.log.event("agent.edit_assistant_reply", { threadId: args.threadId });

        return null;
    });

/** `editAssistantReply`'s body, with the caller passed in so the harness can drive it. */
export const editAssistantReplyHandler = async (
    ctx: MutationContext,
    args: { messageId: string; text: string; threadId: Id<"threads">; unlockProof?: string; userId: string },
): Promise<null> => {
    const thread = await ctx.db.get("threads", args.threadId);

    if (!thread) {
        return throwThreadNotFound();
    }

    // The same owner-only rule as editing a prompt (`/chat/edit`).
    if (thread.userId !== args.userId) {
        throwForbidden("Cannot modify another user's thread");
    }

    // Lock-aware: a locked thread's reply text is not editable without its proof.
    await requireOwnedThread(ctx, args.threadId, args.userId, args.unlockProof);

    const text = args.text.trim();

    if (!text) {
        return throwBadRequest("The reply text is empty");
    }

    const path = await loadActivePath(ctx, args.threadId, thread.activeLeafMessageId);
    const pathRows = path.map((row) => {
        return { _id: row._id as string, doc: row, order: row.order, role: messageOf(row)?.role };
    });
    const reply = messageRowsOf(pathRows, args.messageId)?.map((entry) => entry.doc);

    if (!reply) {
        return throwBadRequest("Message is not on the displayed path");
    }

    if (reply.some((row) => row.status !== "success")) {
        return throwBadRequest("The reply has not finished");
    }

    const changes = rewriteReplyText(
        reply.map((row) => {
            return { content: messageOf(row)?.content ?? "", role: messageOf(row)?.role ?? "" };
        }),
        text,
    );

    if (!changes) {
        return throwBadRequest("This message has no text to edit");
    }

    for (const [index, row] of reply.entries()) {
        const content = changes[index];

        if (content === undefined) {
            continue;
        }

        const message = { ...messageOf(row), content } as Message;
        // `text` is the search copy of the message; a row hidden from search has none, and stays so.
        const patch: { embeddingId?: undefined; message: Message; text?: string } = { message };

        if (row.text !== undefined) {
            patch.text = extractText(message);
        }

        // The stored vector embeds the old text, so it would surface the old reply in search.
        if (row.embeddingId) {
            await deleteVectorRow(ctx.db, row.embeddingId as Id<VectorTableName>);
            patch.embeddingId = undefined;
        }

        await patchRow(ctx.db, "messages", row, patch);
    }

    // A summary covering the edited turns may quote the old text, and a run under way has read it (`thread-summaries.ts`).
    await dropSummariesFromEdit(ctx, args.threadId, Math.min(...reply.map((row) => row.order)));

    return null;
};

/**
 * The sibling switcher. Stores the leaf reached from `messageId` by latest
 * child, so the stored leaf is a real leaf and later replies extend it.
 */
export const switchBranch = authMutation
    .use(rateLimit("chat/update"))
    .input({
        messageId: v.string().max(MAX_LENGTH.id),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId !== ctx.user.userId) {
            throwForbidden("Cannot modify another user's thread");
        }

        await requireOwnedThread(ctx, args.threadId, ctx.user.userId, args.unlockProof);

        const target = await getThreadRow(ctx, args.threadId, args.messageId);

        if (!target) {
            return throwBadRequest("Message is not part of this thread");
        }

        const leaf = await descendFrom(ctx, args.threadId, target);

        await ctx.db.patch("threads", args.threadId, { activeLeafMessageId: leaf._id });
        await syncActiveAgent(ctx, args.threadId, leaf._id);

        ctx.log.event("agent.switch_branch", { leafFound: true, threadId: args.threadId });

        return null;
    });
