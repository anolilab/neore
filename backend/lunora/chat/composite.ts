import type { PaginationResult } from "lunorash/server";
import { signDocsForDisplay } from "../agent/display-media";
import { rowsForViewer } from "../agent/connector-state-shape";
import { orgReaderRowsBeforeUi, orgReaderUiMessage } from "../agent/org-reader-projection";
import { LunoraError, v } from "lunorash/server";
import { api } from "../_generated/api";

import type { Id } from "../_generated/dataModel";

/**
 * Composite Query Endpoints
 *
 * These queries consolidate multiple data fetches into single queries to reduce
 * the "thundering herd" problem where many parallel queries cause database contention
 * and timeouts. Each composite query performs one authentication check and then
 * fetches all related data in parallel using direct DB operations — zero runQuery overhead.
 */
// Types come from the modules that DECLARE them, not from the `agent/client`
// barrel. This began as a workaround — codegen appended `.js` to the directory
// module and emitted an unresolvable `../agent/client.js`. That is fixed; it now
// writes `../agent/client/index.js`.
//
// It is kept because it is the better shape regardless. Codegen records the
// module a type was resolved THROUGH, so importing via a barrel makes generated
// output depend on that re-export continuing to exist. Pointing at the
// declaration site removes the coupling. Values still come from the barrel;
// only type resolution matters here.
import { vThreadDocFields as vThreadDocumentFields } from "../agent/validators";
import type { ThreadDoc } from "../agent/validators";
import type { UIMessage } from "../agent/ui-messages";
import { listMessagesByThreadIdHandler, toUIMessages } from "../agent/client";
import { FOLLOWUP_CACHE_ROWS, newerFirst } from "../agent/followup-suggestions";
import { type StepUsage, sumStepUsage } from "../agent/message-cost";
import { type RedactedThread, redactThreadForPublicViewer, resolveThreadReadAccess, type ThreadPermission } from "../agent/thread-read-access";
import { getThreadListDataBatchHandler, readThreadRelationship, threadForViewer } from "../agent/threads";
import { liteAuthQuery } from "../lib/crpc";
import { systemDb } from "../lib/rls/scope";
import { isThreadLocked, throwThreadLocked } from "../lib/thread-lock";
import { viewRowsFor } from "./sensitive-terms-store";
import { readChildThreads } from "./lib/child-threads";
import { readThreadParticipants, type ThreadParticipants } from "./lib/thread-participants";
import { loadNsfwStatuses, type RedactedUIMessage, redactUIMessagesForPublicViewer } from "./lib/public-thread";
import { threadGateOutcome } from "./lib/thread-gate";
import { toolResultRowIds, trimToolOutputs } from "./tool-output-trim";
import { vGoalStatus, vGoalStopReason, vGoalVerdict } from "./goals/validators";
import type { ThreadTagColor } from "./tags/logic";
import { MAX_THREAD_TAGS_PER_USER } from "./tags/logic";
import { MAX_LENGTH } from "../lib/validators";
import { MAX_ACTIVE_PULL_REQUEST_WATCHES } from "../source-control/pr-watch";
import { MAX_RECURRING_TASKS_PER_USER } from "../tasks/logic";
import { collectResumableThreadIds } from "./lib/resumable-threads";

// Type definitions for composite query results
interface ThreadUsage {
    cachedInputTokens?: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    totalTokens: number;
}

interface FollowupSuggestions {
    lastMessageId?: string;
    suggestions: string[];
}

/**
 * The owner/grantee view, or a public thread's redacted one: an allow-listed
 * thread with no `userId` (what the web app reads as "send this viewer to
 * /thread/$token") and allow-listed messages. Both redacted shapes are
 * structural subsets of the full ones.
 */
type ThreadWithDataResult =
    | {
          messages: PaginationResult<UIMessage>;
          permission: ThreadPermission;
          suggestions: FollowupSuggestions;
          thread: ThreadDoc;
          usage: ThreadUsage;
      }
    | {
          messages: PaginationResult<RedactedUIMessage>;
          permission: "read";
          suggestions: FollowupSuggestions;
          thread: RedactedThread<ThreadDoc>;
          usage: ThreadUsage;
      };

/**
 * Composite query that returns thread + messages + usage + suggestions in one call.
 * All DB operations are inlined — zero runQuery validator round-trips.
 * Uses lightweight auth (JWT-only, zero DB reads for auth) for 60-80% faster auth.
 *
 * Previously did 4 runQuery calls (each internally doing another runQuery) = 7 validator
 * round-trips. Now performs all DB reads directly in a single transaction.
 */
export const getThreadWithData = liteAuthQuery
    .input({
        messageOpts: v.optional(v.object({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), numItems: v.number() })),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .query(async ({ args: { messageOpts, threadId, unlockProof }, ctx: context }): Promise<ThreadWithDataResult> => {
        const { userId } = context.user;

        // Owner or live grantee: everything. A public thread read without a grant
        // is the redacted view — the same allow-list as the share page.
        const access = await resolveThreadReadAccess(context, threadId, userId, unlockProof);

        if (access?.kind === "locked") {
            return throwThreadLocked();
        }

        if (!access) {
            throw new LunoraError("FORBIDDEN", "Access denied to this thread");
        }

        const { thread } = access;
        // Decided before the owner-only reads below: an organization reader is sent neither usage nor suggestions, so it costs neither.
        const organization = access.kind === "full" && access.via === "organization";
        const none = { page: [] };

        // All data fetches in parallel — zero runQuery overhead
        const [listedMessages, usageMessages, cachedRows] = await Promise.all([
            listMessagesByThreadIdHandler(context, {
                order: "desc" as const,
                paginationOpts: {
                    cursor: messageOpts?.cursor ?? null,
                    numItems: Math.max(1, Math.min(messageOpts?.numItems ?? 10, 10)),
                },
                statuses: ["success", "pending", "failed"],
                threadId: threadId as Id<"threads">,
                // Admitted above: a locked chat's page is empty without the proof this read was given.
                unlockProof,
            }),
            // Usage of up to the 1000 most recent rows that carry any (the walk
            // of `threadId_status_tool_order_stepOrder`, descending). Only
            // `usage` is read: a message row's content is most of its bytes.
            // The ORM facade rather than the legacy builder, which under
            // row-level security used to drop the SQL LIMIT and read the whole
            // thread (anolilab/lunora#822, fixed in `@lunora/server@alpha.145`).
            organization
                ? none
                : context.db.messages.findMany({
                      limit: 1000,
                      orderBy: [{ status: "desc" }, { tool: "desc" }, { order: "desc" }, { stepOrder: "desc" }, { _creationTime: "desc" }],
                      select: ["usage"],
                      where: { threadId: threadId as Id<"threads">, usage: { isNull: false } },
                  }),
            // Inline getCachedFollowupSuggestions: the thread's stored replies, newest picked below (one row per reply).
            organization ? none : context.db.followupSuggestions.findMany({ limit: FOLLOWUP_CACHE_ROWS, where: { threadId } }),
        ]);

        // A row masked in a shared thread is restored for its own author, and read as the label by anyone else (`viewRowsFor`); a
        // collaborator's own row is returned as stored, for the web to restore with `restoreOwnText`. An impersonating session reads
        // no person's terms.
        const rawMessages = {
            ...listedMessages,
            page: rowsForViewer(await viewRowsFor(context, context.user.impersonatedBy ? null : userId, listedMessages.page), userId),
        };

        // `Doc<"messages">[]` vs the parameter's wire shape: `toUIMessages`
        // is typed against rows whose branded ids have been widened to
        // `string` by an output validator, and these come straight from the
        // DB. Same mismatch as the GDPR export projections — not a real
        // incompatibility, but the two shapes are structurally distinct.
        // The first load of a thread: a large tool result the page does not paint is fetched on expand (`getToolOutput`).
        // An organization reader's private-tool parts are withheld on the stored rows, before the conversion that could derive text from them.
        const sourceRows = organization ? orgReaderRowsBeforeUi(rawMessages.page) : rawMessages.page;
        const uiPage = toUIMessages((await signDocsForDisplay(context, sourceRows as never, organization ? { chatOnly: threadId } : {})) as never);
        const messages: PaginationResult<UIMessage> = {
            ...rawMessages,
            page: access.kind === "full" ? trimToolOutputs(uiPage, threadId, toolResultRowIds(rawMessages.page)) : uiPage,
        };

        // An organization reader is sent the content: no author ids, usage, cost or memory counts on the messages, no token totals of the
        // owner's, and none of the owner's follow-up suggestions (as the public view).
        if (organization) {
            return {
                messages: { ...messages, page: messages.page.map((message) => orgReaderUiMessage(message)) },
                permission: access.permission,
                suggestions: { suggestions: [] },
                thread: threadForViewer(thread, userId),
                usage: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
            };
        }

        const summed = sumStepUsage(usageMessages.page.map((message) => message.usage as StepUsage | undefined));
        const usage: ThreadUsage = {
            cachedInputTokens: summed?.cachedInputTokens ?? 0,
            inputTokens: summed?.promptTokens ?? 0,
            outputTokens: summed?.completionTokens ?? 0,
            reasoningTokens: summed?.reasoningTokens ?? 0,
            totalTokens: summed?.totalTokens ?? 0,
        };

        // The newest reply's suggestions seed the composer; another reply's are read by its id when it is on screen. Only charged rows
        // are shown, and only while the owner's setting is on (a shared thread follows its owner's setting).
        // The owner's setting, read as the gate reads it (absent = on): the owner's row is not visible to a collaborator under RLS.
        const ownerSettings = await systemDb(context)
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", thread.userId))
            .unique();
        const cachedSuggestions =
            ownerSettings?.enableFollowupSuggestions === false ? undefined : cachedRows.page.filter((row) => row.charged !== false).toSorted(newerFirst)[0];
        const suggestions: FollowupSuggestions = cachedSuggestions
            ? { lastMessageId: cachedSuggestions.lastMessageId, suggestions: cachedSuggestions.suggestions }
            : { suggestions: [] };

        // publicThread = omit(thread, ["parentThreadIds"]) + projectId cast
        const threadDocument = threadForViewer(thread, userId);

        if (access.kind === "redacted") {
            // No usage or suggestions: token counts and follow-ups are the owner's.
            return {
                messages: { ...messages, page: redactUIMessagesForPublicViewer(messages.page, await loadNsfwStatuses(context, messages.page)) },
                permission: "read",
                suggestions: { suggestions: [] },
                thread: redactThreadForPublicViewer(threadDocument),
                usage: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
            };
        }

        return {
            messages,
            permission: access.permission,
            suggestions,
            thread: threadDocument,
            usage,
        };
    });

/**
 * What a split-view pane needs of its chat, in one read: the title, the goal,
 * the branch relationship and the child threads. Each field is what its own
 * procedure returns for the same caller and `unlockProof` (`getThread`,
 * `getThreadGoal`, `agent.threads.getThreadRelationship`, `getChildThreads`),
 * because it runs the same logic in this transaction (the relationship through
 * the shared `readThreadRelationship` helper).
 *
 * A locked chat without its proof shows the stub title `getThread` gives and
 * nothing else (null / []): the goal, the branches and the relationship are
 * its content. A parent the caller does not own makes `getChildThreads` throw
 * FORBIDDEN; here that one field is [] and the others are kept.
 */
export const getThreadPaneState = liteAuthQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.union(
            v.object({
                childThreads: v.array(
                    v.object({
                        ...vThreadDocumentFields,
                        branchPoint: v.optional(v.number()),
                        branchType: v.optional(
                            v.union(v.literal("branch"), v.literal("continuation"), v.literal("comparison"), v.literal("side"), v.literal("subagent")),
                        ),
                        createdAt: v.number(),
                    }),
                ),
                goal: v.union(
                    v.object({
                        costMicrodollars: v.number(),
                        createdAt: v.number(),
                        goalId: v.string(),
                        maxCostMicrodollars: v.number(),
                        maxRounds: v.number(),
                        round: v.number(),
                        startMessageId: v.string(),
                        status: vGoalStatus,
                        stopReason: v.optional(vGoalStopReason),
                        text: v.string(),
                        verdicts: v.array(vGoalVerdict),
                    }),
                    v.null(),
                ),
                relationship: v.union(
                    v.object({
                        _creationTime: v.number(),
                        _id: v.id("threadRelationships"),
                        branchPoint: v.optional(v.number()),
                        branchType: v.optional(
                            v.union(v.literal("branch"), v.literal("continuation"), v.literal("comparison"), v.literal("side"), v.literal("subagent")),
                        ),
                        createdAt: v.number(),
                        parentThreadId: v.id("threads"),
                        threadId: v.id("threads"),
                        userId: v.optional(v.string()),
                    }),
                    v.null(),
                ),
                title: v.optional(v.string()),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;
        const titled = await context.runQuery(api.chat.functions.getThread, { threadId, unlockProof });

        // The pane closes on a null title read (missing, deleted or unreadable): keep that signal and read nothing else.
        if (!titled) {
            return null;
        }

        const { title } = titled;
        const thread = await context.db.get("threads", threadId as Id<"threads">);
        const lockedOut =
            thread !== null && isThreadLocked(thread) && (await threadGateOutcome(context, { level: "read", threadId, unlockProof, userId })) !== "ok";

        if (lockedOut) {
            return { childThreads: [], goal: null, relationship: null, ...(title !== undefined && { title }) };
        }

        const [goal, relationship, childThreads] = await Promise.all([
            context.runQuery(api.chat.goals.functions.getThreadGoal, { threadId, unlockProof }),
            readThreadRelationship(context, userId, threadId as Id<"threads">, unlockProof),
            // A plain read, not a query: nesting one more query per child would hit Lunora's depth limit for a parent with many branches.
            readChildThreads(context, { parentThreadId: threadId as Id<"threads">, unlockProof, userId }).catch((error: unknown) => {
                if (error instanceof LunoraError && error.code === "FORBIDDEN") {
                    return [];
                }

                throw error;
            }),
        ]);

        return { childThreads, goal, relationship, ...(title !== undefined && { title }) };
    });

/** The most chats one `getThreadListData` page may ask for (the web and mobile lists ask for 100); bounds the per-request read work. */
const MAX_THREAD_LIST_PAGE = 200;

// Type definitions for thread list composite result
interface ThreadListDataResult {
    /** The person's chats that are in a collection, read apart from the page: a member can sit past it. Trashed members are left out. */
    collectedThreads: ThreadDoc[];
    /** Who else is in each of the caller's chats that is shared with someone: the first few people and the total. Absent chats are not shared. */
    participants: ThreadParticipants[];
    pinnedThreads: ThreadDoc[];
    relationships: {
        branchPoint?: number;
        branchType?: "branch" | "continuation";
        createdAt: number;
        parentThreadId: string;
        threadId: string;
    }[];
    // User-defined tags, in display order. Carried here rather than by a query
    // of their own so the thread list's first paint stays one request.
    tags: { _id: string; color: ThreadTagColor; name: string; order: number }[];
    temporaryThreads: PaginationResult<ThreadDoc>;
    /** The person's collections, oldest first: the sidebar's section headers. Only ever the caller's own (`where: { userId }`). */
    threadCollections: {
        _id: string;
        color: ThreadTagColor;
        createdAt: number;
        icon?: string;
        name: string;
        pinnedAt?: number;
        tinted?: boolean;
        updatedAt: number;
    }[];
    threadOrders: ThreadDoc[];
    threads: PaginationResult<ThreadDoc>;
}

/**
 * Composite query that returns all thread list data in one call.
 * Calls the exported handler directly — zero runQuery validator overhead.
 * Uses lightweight auth (JWT-only, zero DB reads for auth) for 60-80% faster auth.
 */
export const getThreadListData = liteAuthQuery
    .input({
        paginationOpts: v.optional(
            v.object({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), numItems: v.number().int().min(1).max(MAX_THREAD_LIST_PAGE) }),
        ),
    })
    .query(async ({ args: { paginationOpts }, ctx: context }): Promise<ThreadListDataResult> => {
        const { userId } = context.user;

        // Direct handler call — bypasses runQuery validator overhead
        const [listData, tags] = await Promise.all([
            getThreadListDataBatchHandler(context, {
                excludeTemporary: true,
                paginationOpts: paginationOpts ?? { cursor: null, numItems: 100 },
                userId,
            }),
            // ORM facade, not the legacy builder: see `getThreadListDataBatchHandler`.
            context.db.threadTags.findMany({
                limit: MAX_THREAD_TAGS_PER_USER,
                orderBy: [{ order: "asc" }, { _creationTime: "asc" }],
                where: { userId },
            }),
        ]);

        // The rows the sidebar draws (the page and temporary chats) of the caller's own list: a chat shared WITH the caller is not
        // in them, so its grants are never read. A locked chat's grantees stay behind its unlock proof, so it lists none.
        const listedIds: string[] = [];

        for (const row of [...listData.threads.page, ...listData.temporaryThreads.page]) {
            if (row.lockedAt === undefined || row.lockedAt === null) {
                listedIds.push(row._id as string);
            }
        }

        const participants = await readThreadParticipants(context, userId, listedIds, context.now);

        return {
            ...listData,
            participants,
            tags: tags.page.map((tag) => {
                return { _id: tag._id as string, color: tag.color, name: tag.name, order: tag.order };
            }),
        } as unknown as ThreadListDataResult;
    });

/**
 * The caller's chats that something will write to again: a recurring task that keeps one chat, or a running pull request watch
 * (`lib/resumable-threads.ts`). The sidebar marks a finished chat idle only when it is not in `threadIds`, and only while `complete`.
 * A query of its own: a watch's poll rewrites its row every few minutes, which would otherwise re-run the whole list read.
 */
export const getResumableThreadIds = liteAuthQuery
    .input({})
    .output(v.object({ complete: v.boolean(), threadIds: v.array(v.string()) }))
    .query(async ({ ctx: context }) => {
        const { userId } = context.user;
        // One row past each cap: reaching it says the read was cut short.
        const [tasks, links] = await Promise.all([
            context.db.tasks.findMany({ limit: MAX_RECURRING_TASKS_PER_USER + 1, where: { recurring: true, userId } }),
            context.db.pullRequestThreads.findMany({ limit: MAX_ACTIVE_PULL_REQUEST_WATCHES + 1, where: { userId, watchActive: true } }),
        ]);

        return collectResumableThreadIds({
            links: links.page.map((link) => {
                return { threadId: link.threadId as string, watchActive: link.watchActive };
            }),
            taskCap: MAX_RECURRING_TASKS_PER_USER,
            tasks: tasks.page,
            watchCap: MAX_ACTIVE_PULL_REQUEST_WATCHES,
        });
    });
