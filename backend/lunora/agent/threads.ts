import type { InferArgs } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx as MutationContext, type QueryCtx as QueryContext } from "../_generated/server";
import { query } from "../lib/crpc";
import { claimThreadPurge, markThreadPurged, releaseThreadPurgeClaim } from "./grant-revision";
import { getAuthUserIdentity } from "../auth";
import { deleteAcpRowsOfThread } from "../acp/lib/thread-rows";
import { deleteCodingAgentRunsOfThread } from "../coding-agents/gdpr";
import { deleteBrowserSessionsOfThread, deleteHumanChecksOfThread } from "../browser/gdpr";
import { ERASE_DRAIN_ROWS, eraseThreadPinsAndRoutesBatch } from "../chat/gdpr";
import { deleteFollowRowsOfThread } from "../chat/follows/functions";
import { dropQueuedSteersForThread } from "../chat/lib/steer-cleanup";
import { revokeGuestLinksForThread, withdrawGuestLinksForThread } from "../chat/lib/guest-link-store";
import { MAX_COLLECTED_THREADS_READ, MAX_COLLECTIONS_PER_USER } from "../chat/collections/logic";
import { capSearchTerms, matchesPhrases, phraseTermsOf } from "../chat/lib/search-terms";
import { isChildRunThread, ownChatsFirst } from "../chat/lib/typed-chat-kind";
import { scheduleEndSnapshotsForThread, snapshotsEndedAtFor } from "../chat/lib/snapshot-store";
import { cancelModelRequests, refuseWhileModelRequestInFlight } from "./model-requests";
import { threadSharedWithOthers } from "./live-grant";
import { revokeOrgShare, THREAD_ROWS } from "./org-share";
import { endShareCard } from "./share-card";
import { revokeThreadGrants } from "./sharing";
import { deleteThreadSecrets } from "../chat/lib/secret-requests";
import { deleteToolApprovalRunsForThread } from "../chat/lib/tool-approval-cleanup";
import { deleteGoalsForThread, endActiveGoals, hasLiveStream } from "../chat/goals/rows";
import { deleteRetentionRow } from "../chat/lib/archive-retention-store";

/**
 * Thread operations.
 * Migrated from `@neore/backend-agent` component.
 */
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { tombstoneStartClaimsOfThread } from "../chat/start-claim";
import { omit } from "../lib/collections";
import { assert } from "../lib/error-helpers";
import { patchById, patchRow, withoutUndefined } from "../lib/patch";
import { paginationOptionsValidator, MAX_LENGTH } from "../lib/validators";
import { endHostThread, restoreHostThread } from "../acp/lib/thread-removed";
import { recordSessionGone } from "../acp/lib/session-over";
import { recordWorktreesGone } from "../acp/lib/worktree-gone";
import { stopWakeJobs } from "../devices/lib/jobs";
import { settleOwedMergesOf } from "../source-control/pr-thread-links";
import { groupFingerprint } from "../chat/group/fingerprint";
import { threadOwnerCustomized, threadSharedPrivately } from "../chat/group/shared";
import { threadUsageOf } from "./message-cost";
import { BRANCH_CURSOR_PREFIX } from "./branches";
import { deleteMessage, listMessagesByThreadIdHandler } from "./messages";
import { deleteChatFileLinksForThread } from "./files";
import { deleteStreamsPageForThreadId } from "./streams";
import { isThreadLocked, throwThreadLocked, toLockedThreadStub } from "../lib/thread-lock";
import { meetsThreadPermission, redactThreadForPublicViewer, resolveThreadReadAccess, type ThreadPermission } from "./thread-read-access";
import { type ThreadDoc, vPaginationResult, vThreadCreateFields, vThreadDoc as vThreadDocument, vThreadPatchFields, vThreadStatus } from "./validators";
import { systemDb } from "../lib/rls/scope";
import { readPasscodeRow } from "./thread-passcode";
import { deleteKnowledgeLinksOfThread } from "../knowledge/gdpr";
import { deleteDocumentsOfThread } from "./thread-documents";
import { deleteSuggestionsOfThread } from "./thread-suggestions";
import { deleteDecksOfThread } from "../chat/slides/thread-decks";
import { deleteVariablesOfThread } from "../prompts/thread-variables";
import { deleteSandboxSessionsOfThread } from "../sandbox/gdpr";
import { deleteSkillInvocationsOfThread } from "../skills/gdpr";
import { clearAwaitingInput, patchThread } from "./table-writes";
import { deleteMcpEventsOfThread, hasMcpEventsOfThread } from "../public-api/events-log";
import { runAfterOnShard, runAfterWithRetry } from "../lib/shard-scheduler";
import { leaseLapsed } from "../plugins/held-install";
import { deleteIssueLinksOfThread } from "../source-control/issue-links";
import { deletePullRequestLinksOfThread, setLinksThreadDeleted } from "../source-control/pr-thread-links";
import { refuseWhileWaking, wakeLeaseHeld } from "../source-control/pr-watch-wake-lease";
import { recordSharingEvent } from "../sharing-history/record";
import { deleteThreadSummaries } from "./thread-summaries";
import { deleteDraftsOfThread } from "../drafts/store";
import { CLEANUP_RETRY } from "./thread-search-triggers";
import { isInOrganizationScope, SEARCH_INTERNAL_FIELDS } from "./thread-search-plan";

export const publicThread = (thread: Doc<"threads">): ThreadDoc => {
    // The palette-search vector ids are internal (`agent/thread-search.ts`): no client reads them.
    // The owed-merge flag and its saved scan place are the sweep's bookkeeping (`source-control/pr-state.ts`): no client reads them.
    // The suggestion grant-removal hold (and a request lease an older version wrote here) is server bookkeeping too (`agent/followup-suggestions.ts`).
    const result = omit(thread, [
        "parentThreadIds",
        // The run counter is a stop's bookkeeping (`agent/table-writes.ts#takeThreadRunSeq`): no client reads it.
        "runSeq",
        ...SEARCH_INTERNAL_FIELDS,
        "followupDispatch",
        "followupRevoke",
        "lastRunFailedAt",
        "mergeOwed",
        "mergeOwedScan",
        "shareCard",
        // When sharing last ended: the snapshot read's bookkeeping (`chat/snapshots.ts#threadStillShareable`), no client reads it.
        "snapshotsEndedAt",
        // Whether the chat holds only its owner's words: read by the server alone (`agent/others-words.ts`).
        "othersWordsAt",
        "wordsMarkVersion",
    ]);

    // `vThreadDoc` types `projectId` as a plain string, and `Id<"projects">` is a
    // branded `string`, so the widening needs no cast — the branch stays only to
    // narrow away the `undefined` the optional column carries.
    if (result.projectId) {
        return {
            ...result,
            projectId: result.projectId satisfies string,
        } as unknown as ThreadDoc;
    }

    return result as unknown as ThreadDoc;
};

/**
 * Unread, snooze and "needs you" belong to the thread's OWNER, as does the organization a temporary chat was started in; the
 * row is shared with grantees, who must not see (or act on) them. Reads that can reach a grantee return the row through here.
 */
const OWNER_STATE_KEYS = [
    "awaitingInput",
    "capOrganizationId",
    // The id of one of the owner's private collections (`chat/collections/`): no one else may learn that it exists.
    "collectionId",
    // The servers the owner turned off for this chat (`chat/thread-servers.ts`): their choice of accounts, not a reader's to see.
    "disabledConnectors",
    // Which agent the owner runs, and on which of their computers.
    "hostAgentKey",
    "hostAgentLabel",
    "hostDeviceId",
    "inputNeededUntil",
    "keepAfterMerge",
    "lastReplyAt",
    "lastViewedAt",
    "permissionMode",
    "pinnedGoal",
    "pullRequestEventAt",
    "snoozeChosenAt",
    "snoozedUntil",
    "snoozePullRequestSince",
    "snoozeWake",
] as const;

export const threadForViewer = (thread: Doc<"threads">, viewerId: string | undefined): ThreadDoc => {
    const isOwner = thread.userId !== undefined && thread.userId === viewerId;

    // The plugin install a group chat came from is the owner's bookkeeping, as for a skill (`getSkill`): a viewer sees neither id.
    const viewed = publicThread(isOwner ? thread : (omit(thread, [...OWNER_STATE_KEYS, "pluginInstallId", "pluginMarker"]) as Doc<"threads">));

    // Whether the last run failed is the owner's alone to read (`publicThread` omits it for every other read): the owner's browser
    // sends their queued messages while the chat is off screen, and a failed reply holds them (`offscreen-queue.ts`). The status
    // itself goes back to `active` a second after the end, so this mark is all that remains of it.
    return isOwner && thread.lastRunFailedAt !== undefined ? { ...viewed, lastRunFailedAt: thread.lastRunFailedAt } : viewed;
};

/**
 * One row of a LIST. A locked thread is its stub (metadata only, no title,
 * summary, tags or share token); lists take no proof, so they never open one.
 */
export const listThreadItem = (thread: Doc<"threads">): ThreadDoc =>
    isThreadLocked(thread) ? (toLockedThreadStub(publicThread(thread)) as unknown as ThreadDoc) : publicThread(thread);

/** The full row, unchecked — shared by both procedures below, which differ only in who may see it. */
const getThreadRow = async (ctx: QueryContext, threadId: Id<"threads">) => await ctx.db.get("threads", threadId);

/**
 * Whether the thread is shared beyond its owner: a grant still in force, an organization share, or a public link (whose readers
 * are anonymous and never restore a masked row). Writers of a shared thread mask their text with the author's terms before it is
 * stored (`chat/lib/shared-thread-mask.ts`); a private thread keeps its text as it is.
 */
export const isThreadSharedWithOthers = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const thread = await getThreadRow(ctx, args.threadId);

        if (!thread) {
            return false;
        }

        return thread.isPublic === true || (await threadSharedWithOthers(ctx, thread, thread.userId ?? "", ctx.now));
    });

/**
 * Server-side twin of `getThread`: the FULL row, no caller check.
 *
 * For code that has already authorized the thread or acts on its owner's behalf
 * — actions, scheduled jobs, HTTP routes, the agent loop. Those often run with
 * no user identity, where `getThread` answers `null` for a private thread and
 * the redacted shape for a public one.
 */
export const getThreadInternal = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.from(v.union(vThreadDocument, v.null())))
    .query(async ({ args, ctx }) => {
        const thread = await getThreadRow(ctx, args.threadId);

        return thread ? publicThread(thread) : null;
    });

export const getThread = query
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.from(v.union(vThreadDocument, v.null())))
    .query(async ({ args, ctx }) => {
        // Owner or live grantee: the full row. Anyone else: a public thread's
        // redacted shape (no owner id, system prompt, org/team ids), else nothing.
        // The owner of a locked thread without a proof gets the stub: its title
        // is not the redacted shape's to carry.
        const identity = await getAuthUserIdentity(ctx);
        const access = await resolveThreadReadAccess(ctx, args.threadId, identity?.userId, args.unlockProof);

        if (!access) {
            return null;
        }

        if (access.kind === "locked") {
            return toLockedThreadStub(publicThread(access.thread)) as unknown as ThreadDoc;
        }

        return access.kind === "full" ? threadForViewer(access.thread, identity?.userId) : redactThreadForPublicViewer(publicThread(access.thread));
    });

const listThreadsByUserIdArgs = {
    excludeTemporary: v.optional(v.boolean()),
    order: v.optional(v.union(v.literal("asc"), v.literal("desc"))),
    organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())), // null = personal space, undefined = all
    paginationOpts: v.optional(paginationOptionsValidator),
    status: v.optional(vThreadStatus),
    teamId: v.optional(v.string().max(MAX_LENGTH.id)), // Filter by team within organization
    userId: v.optional(v.string().max(MAX_LENGTH.id)),
};

/** A thread the sidebar list leaves out: a trashed one, and a temporary one when the caller excludes them. */
const isHiddenFromThreadList = (thread: Pick<Doc<"threads">, "deleted" | "isTemporary">, excludeTemporary: boolean | undefined): boolean =>
    Boolean(thread.deleted) || (excludeTemporary === true && Boolean(thread.isTemporary));

/** Lists one user's threads. WHOSE is the caller's decision — see the two procedures below. */
const listThreadsForUserHandler = async (ctx: QueryContext, args: InferArgs<typeof listThreadsByUserIdArgs>, resolvedUserId: string) => {
    // Determine which index to use based on filters
    const isUseTeamFilter = args.teamId !== undefined;
    const isUseOrgFilter = args.organizationId !== undefined;

    const direction = args.order ?? "desc";
    const paginationOptions = args.paginationOpts ?? { cursor: null, numItems: 100 };

    // The ORM facade, not the legacy builder: under row-level security the
    // legacy `paginate` used to read the caller's whole index range and slice
    // it in memory (fixed in `@lunora/server@alpha.145`, anolilab/lunora#822). Each branch spells out the
    // index walk it replaces.
    const page = { cursor: paginationOptions.cursor, limit: paginationOptions.numItems };
    let threads;

    if (isUseTeamFilter) {
        // `by_user_and_team`
        threads = await ctx.db.threads.findMany({
            ...page,
            orderBy: [{ teamId: direction }, { _creationTime: direction }],
            where: { teamId: args.teamId, userId: resolvedUserId },
        });
    } else if (isUseOrgFilter) {
        // `by_user_and_organization`; `null` is the personal space, an unset column.
        threads = await ctx.db.threads.findMany({
            ...page,
            orderBy: [{ organizationId: direction }, { _creationTime: direction }],
            where: { organizationId: args.organizationId === null ? { isNull: true } : args.organizationId, userId: resolvedUserId },
        });
    } else {
        // `by_user_and_status`
        threads = await ctx.db.threads.findMany({
            ...page,
            orderBy: [{ status: direction }, { deleted: direction }, { _creationTime: direction }],
            where: { userId: resolvedUserId },
        });
    }

    // Filter by status if provided, filter out deleted and optionally temporary threads
    const filteredPage = threads.page
        .filter((t) => {
            if (isHiddenFromThreadList(t, args.excludeTemporary)) {
                return false;
            }

            if (args.status !== undefined) {
                return t.status === args.status;
            }

            return true;
        })
        .map((t) => listThreadItem(t as unknown as Doc<"threads">));

    return { continueCursor: threads.continueCursor, isDone: threads.isDone, page: filteredPage };
};

export const listThreadsByUserId = query
    .input(listThreadsByUserIdArgs)
    .output(v.from(vPaginationResult(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        // Require authentication — callers may only list their own threads
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return { continueCursor: "", isDone: true, page: [] };
        }

        // If a userId was provided, verify it matches the authenticated caller
        if (args.userId && args.userId !== identity.userId) {
            return { continueCursor: "", isDone: true, page: [] };
        }

        // Use the authenticated user's ID when none is provided
        return await listThreadsForUserHandler(ctx, args, args.userId ?? identity.userId);
    });

/**
 * Server-side twin of `listThreadsByUserId` for code that has already decided
 * whose threads to read and runs with no identity (the GDPR export workflow).
 * The public query answers such callers with an empty page.
 */
export const listThreadsByUserIdInternal = internalQuery
    .input({ ...listThreadsByUserIdArgs, userId: v.string() })
    .output(v.from(vPaginationResult(vThreadDocument)))
    .query(async ({ args, ctx }) => await listThreadsForUserHandler(ctx, args, args.userId));

export const createThread = internalMutation
    .input(vThreadCreateFields)
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const insertedId = await ctx.db.insert("threads", {
            createdAt: ctx.now,
            ...args,
            status: "active",
        });
        const threadId = insertedId as Id<"threads">;
        const thread = (await ctx.db.get("threads", threadId))!;

        // Insert into aggregates if applicable
        return publicThread(thread);
    });

export const threadFieldsSupportingPatch = [
    "botId" as const,
    "title" as const,
    "summary" as const,
    "status" as const,
    "awaitingInput" as const,
    "autoModel" as const,
    "lastReplyAt" as const,
    "userId" as const,
    "model" as const,
    "tags" as const,
    "category" as const,
    "pinnedAt" as const,
    "order" as const,
    "enabledFeatures" as const,
    "reasoningEffort" as const,
    "statelessMode" as const,
    "customSystemPrompt" as const,
    "dictationLanguage" as const,
    "language" as const,
    "mode" as const,
    "isPublic" as const,
    "publicAccessToken" as const,
    "createdBy" as const,
    "updatedAt" as const,
    "projectId" as const,
    "organizationId" as const,
    "teamId" as const,
    "multiChat" as const,
    "deleted" as const,
    "deletedAt" as const,
    "isTemporary" as const,
] as const;

export type ThreadFieldsSupportingPatch = (typeof threadFieldsSupportingPatch)[number];

export const updateThread = internalMutation
    .input({
        /** The run failed in place: a snoozed thread wakes in this same write (`patchThread`). */
        failed: v.optional(v.boolean()),
        /** A run's status write (its end or its pause): a chat archived meanwhile stays archived (`patchThread`). */
        keepArchived: v.optional(v.boolean()),
        /** A question the thread waits on stays what it waits on: an approval does not overwrite it (a sub-agent's pause). */
        keepQuestion: v.optional(v.boolean()),
        patch: v.object({ ...vThreadPatchFields }),
        threadId: v.id("threads"),
    })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);

        const { awaitingInput, ...rest } = args.patch;
        const keptQuestion = args.keepQuestion === true && awaitingInput === "approval" && oldThread.awaitingInput === "question";

        // The run-state rules (a pause ending, a pause or failure waking a snooze) live in `patchThread`.
        await patchThread(ctx.db, args.threadId, keptQuestion ? rest : args.patch, { failed: args.failed, keepArchived: args.keepArchived });

        // A chat filed under another organization, stateless or temporary is no longer the one the share was made for.
        const refiled = args.patch.organizationId !== undefined && args.patch.organizationId !== oldThread.organizationId;

        if (args.patch.statelessMode === true || args.patch.isTemporary === true || refiled) {
            // A refile ends the share rows by `threadId` whatever the field says: a share whose shard commit failed left a row the
            // field never named, which would otherwise stay listed for the old organization until the sweep.
            let rowsRead = 0;

            await revokeOrgShare(ctx, args.threadId, {
                force: refiled,
                onRowsRead: (count) => {
                    rowsRead = count;
                },
            });

            // The inline pass ends one page of rows. Only a full page can have left more (a chat re-shared more often than that), and only
            // then is the drain queued, so a refile of a chat with few rows or none does no further work. The forced read itself stays: a share
            // whose shard commit failed leaves a row with no field and no card gate, so a never-set field does not prove there is no row.
            if (refiled && rowsRead >= THREAD_ROWS && oldThread.userId !== undefined) {
                await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.drainThreadShareRows, { threadId: args.threadId }, oldThread.userId);
            }
        }

        // Text typed in its box was kept under the rules of where it was (`drafts/`); the device that typed it keeps its copy.
        if (args.patch.isTemporary === true || refiled) {
            await deleteDraftsOfThread(ctx, args.threadId);
        }

        const newThread = (await ctx.db.get("threads", args.threadId))!;

        // Update aggregates
        // Handle thread orders aggregate
        return publicThread(newThread);
    });

/**
 * A continuation the user stopped answers no request any more: the pause it was resumed from ends with it. A newer
 * run on the thread owns `awaitingInput` now (it may have paused again), so it is left alone then.
 */
export const endStoppedPause = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (!(await hasLiveStream(ctx, args.threadId))) {
            await clearAwaitingInput(ctx.db, args.threadId);
        }

        return null;
    });

export const searchThreadTitles = query
    .input({
        limit: v.number(),
        query: v.string().max(MAX_LENGTH.long),
        userId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
    })
    .output(v.from(v.array(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return [];
        }

        // Force scope to authenticated user; ignore caller-supplied userId
        const scopedUserId = identity.userId;
        const threads = await ctx.db
            .query("threads")
            .withSearchIndex("title", (q) => q.search("title", capSearchTerms(args.query)).eq("userId", scopedUserId))
            .take(args.limit);

        // A locked thread's title is its content: it is never a hit.
        return threads.filter((t) => !isThreadLocked(t)).map((item) => publicThread(item));
    });

/** The archive write itself, shared by manual archive and the auto-archive sweep (`auto-archive.ts`). */
export const markThreadArchived = async (context: MutationContext, threadId: Id<"threads">): Promise<void> => {
    const thread = await context.db.get("threads", threadId);

    await context.db.patch("threads", threadId, {
        archivedAt: context.now,
        status: "archived",
        updatedAt: context.now,
    });

    // Every archive is final for the chat: its owed merges settle with it, so reopening the chat cannot archive it again for them.
    if (thread?.userId !== undefined) {
        await settleOwedMergesOf(context, thread.userId, threadId, context.now);
    }

    // A guest link is for a thread in use: archiving withdraws it and what guests left on it.
    await withdrawGuestLinksForThread(context, threadId);
};

export const archiveThread = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);
        await markThreadArchived(ctx, args.threadId);
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        // Update aggregate - status changed
        return publicThread(newThread);
    });

export const unarchiveThread = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);
        await ctx.db.patch("threads", args.threadId, {
            status: "active",
            updatedAt: ctx.now,
        });
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        return publicThread(newThread);
    });

export const deleteAllForThreadIdSync = internalAction
    .input({ limit: v.optional(v.number()), threadId: v.id("threads") })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        let cursor: string | undefined;

        while (true) {
            const result: DeleteThreadReturns = await ctx.runMutation(internal.agent.threads._deletePageForThreadId, {
                cursor,
                limit: args.limit,
                threadId: args.threadId,
            });

            if (result.isDone) {
                break;
            }

            cursor = result.cursor ?? undefined;
        }
        await ctx.runAction(internal.agent.streams.deleteAllStreamsForThreadIdSync, {
            threadId: args.threadId,
        });

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });

/** What stands for the place of a delete's later pages: they are told from the first by it, and each reads from the start (`deletePageForThreadIdHandler`). */
const CONTINUED = "continued";

const deleteThreadArgs = {
    // Never passed as null; jobs an older version scheduled carry one, and were refused for it: they are a later page.
    cursor: v.optional(v.union(v.string(), v.null())),
    deltaCursor: v.optional(v.string()),
    limit: v.optional(v.number()),
    messagesDone: v.optional(v.boolean()),
    pinsDone: v.optional(v.boolean()),
    streamOrder: v.optional(v.number()),
    streamsDone: v.optional(v.boolean()),
    threadId: v.id("threads"),
};

type DeleteThreadArgs = InferArgs<typeof deleteThreadArgs>;
const deleteThreadReturns = {
    cursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
};

type DeleteThreadReturns = InferArgs<typeof deleteThreadReturns>;

/** Writes a chat's purge mark once its deletion has begun (scheduled by the first delete page, so only a committed delete marks it). */
export const markThreadDeleting = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const thread = await context.db.get("threads", args.threadId);

        // A chat that is live again (no deletion state) is not marked; one already gone is marked, as the purge would.
        if (thread && thread.deletingAt === undefined) {
            return null;
        }

        await markThreadPurged(context, args.threadId);

        return null;
    });

export const _deletePageForThreadId = internalMutation
    .input(deleteThreadArgs)
    .output(v.from(v.object(deleteThreadReturns)))
    .mutation(async ({ args, ctx }) => await orUndoDeleteStart(ctx, args.threadId, async () => await deletePageForThreadIdHandler(ctx, args)));

/** What a purge page spent of the invocation's global budget before the caller's own global work: its claim and the organization share's revoke. */
interface PageUsage {
    shareStatements: number;
}

export const deleteAllForThreadIdAsync = internalMutation
    .input({
        ...deleteThreadArgs,
        // False from a plugin update: a kept group is detached alone, as the plugin's skills it names usually stay in the plugin.
        // Unset or true (uninstall) detaches those skills with it.
        detachSkills: v.optional(v.boolean()),
        // With `pluginInstallId`, checked on the first page only (the point of no return): the install must still be at this generation,
        // and, when `expectedGroupFingerprint` is given, the group's fields must still match it (`chat/group/fingerprint.ts`).
        // A mismatch keeps the group as a message does. Later pages never stop.
        expectedGroupFingerprint: v.optional(v.string()),
        pluginGeneration: v.optional(v.number()),
        // Set only by a plugin uninstall, which drives every page itself: the first call rechecks, in its transaction, that the group
        // is still the plugin's and still empty, and detaches and keeps it otherwise (`kept`). An incomplete page returns its
        // continuation (`next`) for the caller to pass back, so one party owns the pagination until the thread row is gone; the pages after that go
        // to the scheduled chain, so a caller that dies then leaves nothing behind.
        // Ordinary deletes leave it unset and keep their scheduled chain.
        pluginInstallId: v.optional(v.string()),
    })
    .output(
        v.object({
            isDone: v.boolean(),
            kept: v.optional(v.boolean()),
            next: v.optional(
                v.object({
                    cursor: v.optional(v.string()),
                    deltaCursor: v.optional(v.string()),
                    messagesDone: v.boolean(),
                    pinsDone: v.boolean(),
                    streamOrder: v.optional(v.number()),
                    streamsDone: v.boolean(),
                }),
            ),
        }),
    )
    .mutation(async ({ args, ctx }) => await orUndoDeleteStart(ctx, args.threadId, async () => await deleteThreadPass(ctx, args)));

/** What {@link deleteAllForThreadIdAsync} takes: the page, and a plugin uninstall's or update's conditions for its first one. */
type DeletePassArgs = DeleteThreadArgs & {
    detachSkills?: boolean;
    expectedGroupFingerprint?: string;
    pluginGeneration?: number;
    pluginInstallId?: string;
};

interface DeletePassReturns {
    isDone: boolean;
    kept?: boolean;
    next?: { cursor?: string; deltaCursor?: string; messagesDone: boolean; pinsDone: boolean; streamOrder?: number; streamsDone: boolean };
}

/** One pass of a chat's delete ({@link deleteAllForThreadIdAsync}): a page of its messages, its streams and its pins, then what is found by the chat alone. */
async function deleteThreadPass(ctx: MutationContext, args: DeletePassArgs): Promise<DeletePassReturns> {
    if (args.pluginInstallId !== undefined && args.cursor === undefined && !args.messagesDone) {
        const group = await ctx.db.get("threads", args.threadId);

        if (!group || group.pluginInstallId !== args.pluginInstallId) {
            return { isDone: true, kept: true };
        }

        const message = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", args.threadId))
            .first();

        // A pin keeps the group as a message does: its deletion would need a second page after the thread row has gone.
        const pin = message
            ? undefined
            : await ctx.db
                  .query("threadPins")
                  .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
                  .first();

        let fenced = false;

        if (args.pluginGeneration !== undefined) {
            const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { _id: args.pluginInstallId as Id<"pluginInstalls"> } });

            // Before any write, the keeping of a busy group included (it clears the marker and detaches skills): a caller that lost the
            // install writes nothing, and the action that took it over decides this group.
            if (!install || install.generation !== args.pluginGeneration || leaseLapsed(install)) {
                return { isDone: true, kept: true };
            }

            // A plugin update also keeps a group that gained a private share since it judged the group.
            fenced =
                !message &&
                !pin &&
                args.expectedGroupFingerprint !== undefined &&
                (groupFingerprint(group) !== args.expectedGroupFingerprint || (await threadSharedPrivately(ctx, args.threadId, group)));

            // An uninstall (no fingerprint) keeps a chat the owner customized between its claim and this delete.
            fenced ||= !message && !pin && args.expectedGroupFingerprint === undefined && (await threadOwnerCustomized(ctx, args.threadId, group));
        }

        if (message || pin || fenced) {
            // Loaded lazily, as the sub-agent module above: the group and the plugin skills it names are detached together.
            if (args.detachSkills === false) {
                await ctx.db.patch("threads", args.threadId, { pluginInstallId: "", pluginMarker: "" });
            } else {
                const { detachKeptGroup } = await import("../plugins/uninstall");

                await detachKeptGroup(ctx, args.threadId, args.pluginInstallId);
            }

            return { isDone: true, kept: true };
        }
    }

    let messagesResult: { cursor: null | string | undefined; isDone: boolean } = {
        cursor: args.cursor,
        isDone: args.messagesDone ?? false,
    };

    const usage: PageUsage = { shareStatements: 0 };

    if (!args.messagesDone) {
        messagesResult = await deletePageForThreadIdHandler(ctx, args, usage);
    }

    // Asked again on every pass, also once the streams were done: a run that ended meanwhile can have left one.
    const streamResult = await deleteStreamsPageForThreadId(ctx, { threadId: args.threadId });

    const messagesAndStreamsDone = messagesResult.isDone && streamResult.isDone;
    // Every deletion of a thread, single, bulk or hard, comes through here: its pins and the routes to it go too (`chat/gdpr.ts`).
    // One batch per pass, after the messages and streams, so a heavily pinned thread never empties in one transaction.
    let pinsDone = args.pinsDone ?? false;

    if (messagesAndStreamsDone && !pinsDone) {
        // The first page ended the chat's organization share first; the pin routes take the rest of this call's global budget (a
        // delete counts two statements, so the rows the share spent come off the drain's), and later calls drain what is left.
        const { hasMore } = await eraseThreadPinsAndRoutesBatch(ctx, args.threadId, { rows: ERASE_DRAIN_ROWS - Math.ceil(usage.shareStatements / 2) });

        pinsDone = !hasMore;
    }

    const isDone = messagesAndStreamsDone && pinsDone;

    if (isDone) {
        // The thread is fully gone, so its expiry marker goes with it. Until now the
        // cron leases the marker (`deleteExpiredTemporaryChats`), so it is still here
        // only while a chain is running or has died.
        const markers = await ctx.db
            .query("temporaryThreads")
            .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
            .collect();

        await Promise.all(markers.map((marker) => ctx.db.delete("temporaryThreads", marker._id)));

        // The passcode row of a deleted locked chat goes with it (the hash has no other use).
        const passcode = await readPasscodeRow(ctx.db, args.threadId);

        if (passcode) {
            await ctx.db.delete("threadPasscodes", passcode._id);
        }

        await deleteThreadSummaries(ctx, args.threadId);
        // What was typed in its box and never sent (`drafts/`).
        await deleteDraftsOfThread(ctx, args.threadId);
        await deleteRetentionRow(ctx, args.threadId);

        // Its saved send claims hold its thread and message ids: they must not outlive it, but each claim stays as a "gone" record.
        if (await tombstoneStartClaimsOfThread(ctx, args.threadId)) {
            await runAfterWithRetry(ctx.scheduler, 0, internal.chat.start_claim.tombstoneStartClaims, { threadId: args.threadId }, CLEANUP_RETRY);
        }

        // A chat deleted for good without passing the trash keeps no grant either, nor any grant's revision.
        // The purge's first page ended the organization share (and set `deletingAt`, which sharing refuses), so the grants'
        // revoke does not end it again: that would spend global statements this page has already planned for the pin routes.
        await revokeThreadGrants(ctx, args.threadId, { purge: true, shareEnded: true });
    } else if (args.pluginInstallId === undefined || messagesResult.isDone) {
        // A plugin caller that drives the pages itself hands the rest to this chain once the thread row is gone: its leftovers (streams,
        // pins, the isDone cleanup) are found by nothing else, and a caller that died after this page would never come back to them.
        // It reports done: what is left no longer belongs to the plugin, and it continues without `pluginInstallId`.
        // Retried without a cap, as the other cleanups are: once the thread row is gone nothing else would find what is left.
        await runAfterWithRetry(
            ctx.scheduler,
            0,
            internal.agent.threads.deleteAllForThreadIdAsync,
            {
                // Absent, never null: the arguments of a job are validated, and one refused is retried without end.
                cursor: messagesResult.cursor ?? undefined,
                messagesDone: messagesResult.isDone,
                pinsDone,
                streamsDone: streamResult.isDone,
                threadId: args.threadId,
            },
            CLEANUP_RETRY,
        );

        return { isDone: args.pluginInstallId !== undefined };
    } else {
        return {
            isDone,
            next: {
                cursor: messagesResult.cursor ?? undefined,
                deltaCursor: streamResult.deltaCursor ?? undefined,
                messagesDone: messagesResult.isDone,
                pinsDone,
                streamOrder: streamResult.streamOrder ?? undefined,
                streamsDone: streamResult.isDone,
            },
        };
    }

    return { isDone };
}

/**
 * Runs a pass of a chat's delete, and takes back that the delete began when the pass fails and none before it had committed. The claim is a
 * `.global()` row, which outlives the rolled back pass. The stamp is taken back as well, because a caller that catches the failure of a nested
 * call and commits keeps what the call wrote: a chat left with the stamp and no delete running would be closed to everyone it is shared with.
 */
const orUndoDeleteStart = async <T>(context: MutationContext, threadId: Id<"threads">, pass: () => Promise<T>): Promise<T> => {
    const before = await context.db.get("threads", threadId);

    try {
        return await pass();
    } catch (error) {
        if (before !== null && before.deletingAt === undefined) {
            try {
                const thread = await context.db.get("threads", threadId);

                if (thread !== null && thread.deletingAt !== undefined) {
                    await patchRow(context.db, "threads", thread, { deletingAt: undefined });
                }

                // Also when the row went before the pass failed: it comes back with the rollback. A caller that swallows the failure instead
                // runs the delete again (`chat/functions.ts#deleteThreads`), which marks the chat.
                await releaseThreadPurgeClaim(context, threadId);
            } catch {
                // The database is what failed: the claim lapses by itself.
            }
        }

        throw error;
    }
};

async function deletePageForThreadIdHandler(context: MutationContext, args: DeleteThreadArgs, usage?: PageUsage): Promise<DeleteThreadReturns> {
    // A coding agent's live turn and session end before the first page of messages goes: the ingest keeps taking
    // posts into the thread until the session is ended, and a paged delete leaves it standing for several calls.
    if (args.cursor === undefined) {
        // The first deletion-state write. A model request's claim is checked in this same transaction (the thread's own shard), so the
        // delete refuses rather than removing the chat under it. Once the thread is marked deleting, no claim can start.
        await refuseWhileModelRequestInFlight(context, args.threadId);

        const host = await context.db.get("threads", args.threadId);

        // A pull request watch is waking this chat: the delete waits, as it does for a suggestion (`source-control/pr-watch-wake-lease.ts`).
        if (host?.userId !== undefined && (await wakeLeaseHeld(context, host.userId, args.threadId, context.now))) {
            throw new LunoraError("CONFLICT", "This chat is being woken. Try again in a moment.");
        }

        await cancelModelRequests(context, args.threadId);

        let claimStatements = 0;

        if (host) {
            // Before the thread is marked: an invite redeemed on another shard finds the claim from the moment the deletion can be seen.
            claimStatements = await claimThreadPurge(context, args.threadId);
            // The thread is going from here on, whatever page the delete is on: no sub-agent's result posts into it.
            await context.db.patch("threads", args.threadId, { deletingAt: context.now });
            // The claim above becomes the purge mark by a job this page schedules, which runs only if the page commits: a page that
            // throws leaves the chat live, and its claim is released or lapses.
            await runAfterWithRetry(context.scheduler, 0, internal.agent.threads.markThreadDeleting, { threadId: args.threadId }, CLEANUP_RETRY);
            await endHostThread(context, host, context.now);
            // Nor does a command on a computer go on that would wake it.
            await stopWakeJobs(context, args.threadId, context.now);

            // The sessions that link a worktree to this chat go with it: the computer's cleanup is told the chat is gone before they do.
            await recordWorktreesGone(context, host);
            // And the agent that may still run for it is told to end.
            await recordSessionGone(context, host);

            // A sub-agent waiting on this thread's request, or one this thread delegated, ends with it. Loaded lazily, as
            // every reader of the sub-agent module from the chat path.
            const { endSubAgentRunsOfDeletedThread } = await import("../sub-agents/functions");

            await endSubAgentRunsOfDeletedThread(context, args.threadId, host.userId);
        }

        // A goal's review queued between pages would read a half-deleted transcript, charge and open another round.
        await endActiveGoals(context, args.threadId, "user");

        // Nobody reads a chat being deleted for good: its organization share ends on the first page, not the last, so a long or failed
        // purge never leaves it shared. The final page ends it again (`revokeThreadGrants`), which is a no-op by then.
        const spent = (await revokeOrgShare(context, args.threadId)) + (await endShareCard(context, args.threadId));

        if (usage !== undefined) {
            usage.shareStatements = spent + claimStatements;
        }
    }

    // From the start on every page: what a page read is gone, and a message saved or finished since may stand ahead of where it ended.
    const messages = await context.db
        .query("messages")
        .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", args.threadId))
        .paginate({
            cursor: null,
            numItems: args.limit ?? 100,
        });

    // One at a time: parallel deletes lose `chatFiles` refcount decrements.
    for (const m of messages.page as unknown as Doc<"messages">[]) {
        await deleteMessage(context, m);
    }

    if (messages.isDone) {
        // Approval snapshots hold the run's system prompt; they go with the thread.
        await deleteToolApprovalRunsForThread(context, args.threadId);

        // So do the values `requestSecret` saved for its replies: nobody can spend them once the thread is gone.
        await deleteThreadSecrets(context, { threadId: args.threadId });

        // A goal is about this thread; a queued review or round must find it ended, not point at a deleted chat.
        await deleteGoalsForThread(context, args.threadId);

        // One batch of links per call. While links remain this page reports "not done" and the
        // chain re-runs it, so the thread row (deleted last) and its links never outlive a partial delete.
        if (await deleteChatFileLinksForThread(context, args.threadId)) {
            return { cursor: CONTINUED, isDone: false };
        }

        // The thread's guest links and their notes, one batch per call as the file links above;
        // their routes go in a job that runs once the page commits.
        if (!(await revokeGuestLinksForThread(context, args.threadId))) {
            return { cursor: CONTINUED, isDone: false };
        }

        // The row is deleted last, so every link made so far ends with it; no stamp is needed on a row that goes.
        await scheduleEndSnapshotsForThread(context, args.threadId, context.now);

        // Steered messages still waiting on a run of this thread have nobody left to take them.
        // Here, after every batched removal (file links, guest links): this page re-runs once per batch.
        await dropQueuedSteersForThread(context, args.threadId);

        // The follow rows of the thread (`chat/follows/functions.ts`), one batch per call; the thread goes once none are left.
        if (!(await deleteFollowRowsOfThread(context, args.threadId))) {
            return { cursor: CONTINUED, isDone: false };
        }

        // The sites its runs asked the person to clear (`browser/human-check.ts`), one batch per call as the rows above.
        if (!(await deleteHumanChecksOfThread(context, args.threadId))) {
            return { cursor: CONTINUED, isDone: false };
        }

        // Its canvas documents, slide decks, the variable values typed into its prompts and the replies suggested from its text, one batch
        // of each per call as the rows above. Then what its runs left in other modules: browser and sandbox sessions with their logs, the
        // links to knowledge collections and the log of skills run in it.
        const work = [
            await deleteDocumentsOfThread(context, args.threadId),
            await deleteDecksOfThread(context, args.threadId),
            await deleteVariablesOfThread(context, args.threadId),
            await deleteSuggestionsOfThread(context, args.threadId),
            // A coding agent's sessions, checkpoints and hand-off state; the first page recorded the sessions as gone, so a late open makes no chat.
            await deleteAcpRowsOfThread(context, args.threadId),
            await deleteCodingAgentRunsOfThread(context, args.threadId),
            await deleteBrowserSessionsOfThread(context, args.threadId),
            await deleteSandboxSessionsOfThread(context, args.threadId),
            await deleteKnowledgeLinksOfThread(context, args.threadId),
            await deleteSkillInvocationsOfThread(context, args.threadId),
        ];

        if (work.includes(false)) {
            return { cursor: CONTINUED, isDone: false };
        }

        const thread = await context.db.get("threads", args.threadId);

        if (thread) {
            // The thread's Events (`public-api/events-log.ts`), one batch per call; the thread goes once none are left.
            if (thread.userId !== undefined && !(await deleteMcpEventsOfThread(context, thread.userId, args.threadId))) {
                return { cursor: CONTINUED, isDone: false };
            }

            // The pull requests it was attached to or opened name it; a link to a deleted thread is a dead one.
            await deletePullRequestLinksOfThread(context, thread.userId, args.threadId);
            await deleteIssueLinksOfThread(context, thread.userId, args.threadId);

            // Remove from aggregates before deleting
            await context.db.delete("threads", args.threadId);
        }

        // The temporary-chat marker goes with the thread on EVERY delete path.
        // Only the expiry cron removed it, so a temporary chat deleted any other
        // way left a marker the cron then kept finding for a thread that no
        // longer existed.
        const markers = await context.db
            .query("temporaryThreads")
            .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
            .collect();

        await Promise.all(markers.map((marker) => context.db.delete("temporaryThreads", marker._id)));
    }

    return {
        cursor: CONTINUED,
        isDone: messages.isDone,
    };
}

/**
 * Starts the delete of a chat inside the caller's own transaction, so what the caller read to decide on it still holds when the chat is
 * marked as going. The first page runs here with a single message, as the caller has spent `.global()` statements of its own;
 * `deleteAllForThreadIdAsync` goes on from it in the scheduled chain every other delete uses.
 */
export const beginThreadDelete = async (ctx: MutationContext, threadId: Id<"threads">): Promise<void> => {
    await orUndoDeleteStart(ctx, threadId, async () => {
        const { cursor, isDone } = await deletePageForThreadIdHandler(ctx, { limit: 1, threadId });

        await runAfterWithRetry(
            ctx.scheduler,
            0,
            internal.agent.threads.deleteAllForThreadIdAsync,
            { cursor: cursor ?? undefined, messagesDone: isDone, threadId },
            CLEANUP_RETRY,
        );
    });
};

// Thread pinning functions
export const pinThread = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);
        await ctx.db.patch("threads", args.threadId, {
            pinnedAt: ctx.now,
            updatedAt: ctx.now,
        });
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        return publicThread(newThread);
    });

export const unpinThread = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);
        await patchRow(ctx.db, "threads", oldThread, {
            pinnedAt: undefined,
            updatedAt: ctx.now,
        });
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        return publicThread(newThread);
    });

/**
 * A user's pinned threads, from `by_user_and_pinned_deleted`. A never-trashed thread has `deleted` unset, not
 * `false`, so each is its own range read. An `OR` on `deleted` matches no index and would scan every thread.
 */
const pinnedThreadsFor = async (context: QueryContext, userId: string): Promise<Doc<"threads">[]> => {
    const [trashedFalse, neverTrashed] = await Promise.all([
        context.db.threads.findMany({
            limit: 100,
            orderBy: [{ pinnedAt: "asc" }, { _creationTime: "asc" }],
            where: { deleted: false, pinnedAt: { gte: 0 }, userId },
        }),
        context.db.threads.findMany({
            limit: 100,
            orderBy: [{ pinnedAt: "asc" }, { _creationTime: "asc" }],
            where: { deleted: { isNull: true }, pinnedAt: { gte: 0 }, userId },
        }),
    ]);

    return [...trashedFalse.page, ...neverTrashed.page]
        .toSorted((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) || a._creationTime - b._creationTime)
        .slice(0, 100);
};

export const listPinnedThreads = query
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.from(v.array(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity || identity.userId !== args.userId) {
            return [];
        }

        const threads = await pinnedThreadsFor(ctx, args.userId);

        return threads.filter((t) => t.pinnedAt !== undefined).map((item) => listThreadItem(item));
    });

// Thread order functions
export const updateThreadOrder = internalMutation
    .input({
        order: v.number(),
        threadId: v.id("threads"),
    })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);
        await ctx.db.patch("threads", args.threadId, {
            order: args.order,
            updatedAt: ctx.now,
        });
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        // Update thread counts aggregate
        // Update thread orders aggregate
        return publicThread(newThread);
    });

export const listThreadOrders = query
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.from(v.array(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity || identity.userId !== args.userId) {
            return [];
        }

        // Own rows only (identity checked above); `count()` cannot run behind row-level security.
        const count = await systemDb(ctx).threads.count({ userId: args.userId });

        if (count === 0) {
            return [];
        }

        const MAX_ORDERED_THREADS = 500;
        const threads: Doc<"threads">[] = [];

        const orderedRows = await ctx.db
            .query("threads")
            .withIndex("by_user_and_order", (q) => q.eq("userId", args.userId))
            .order("asc")
            .take(MAX_ORDERED_THREADS);

        for (const threadRow of orderedRows) {
            const thread = threadRow;

            if (thread && !thread.deleted && thread.order !== undefined) {
                threads.push(thread);
            }

            if (threads.length >= MAX_ORDERED_THREADS) {
                break;
            }
        }

        return threads.map((item) => listThreadItem(item));
    });

// Thread visibility functions
export const updateThreadVisibility = internalMutation
    .input({
        /** Who changed it, for the sharing history: this mutation has no session. Both writers (`chat/sharing.ts`, `chat/functions.ts`) pass the caller. */
        actorId: v.string(),
        isPublic: v.optional(v.boolean()),
        publicAccessToken: v.optional(v.sensitive(v.string())),
        threadId: v.id("threads"),
        /** The caller ran as an administrator acting as the user. */
        viaAdmin: v.optional(v.boolean()),
    })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        assert(thread, `Thread ${args.threadId} not found`);

        // A locked chat's content is not shared. Unsharing (`isPublic: false`,
        // no token) stays allowed.
        if (isThreadLocked(thread) && (args.isPublic === true || args.publicAccessToken !== undefined)) {
            throw new LunoraError("BAD_REQUEST", "A locked chat cannot be shared. Unlock it first.");
        }

        // A pull request watch is writing to this chat: it is not made public until it is done (`source-control/pr-watch-wake-lease.ts`).
        if ((args.isPublic === true || args.publicAccessToken !== undefined) && thread.userId !== undefined) {
            await refuseWhileWaking(ctx, thread.userId, args.threadId);
        }

        // An absent token REMOVES the stored one — making a thread private must
        // revoke its old link, not leave it valid.
        await patchRow(ctx.db, "threads", thread, {
            isPublic: args.isPublic,
            publicAccessToken: args.publicAccessToken,
            updatedAt: ctx.now,
        });
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        // The public link going on (a new token each time) or off, once, where the flag is written: both writers come through here. Going
        // private is a change only when the chat was public or held a token. Never the token.
        if (thread.userId !== undefined && (args.isPublic === true || thread.isPublic === true || thread.publicAccessToken !== undefined)) {
            await recordSharingEvent(ctx, {
                actorId: args.actorId,
                itemId: args.threadId,
                itemKind: "thread",
                kind: args.isPublic === true ? "thread.made_public" : "thread.made_private",
                ownerId: thread.userId,
                viaAdmin: args.viaAdmin,
            });
        }

        return publicThread(newThread);
    });

// Internal: it returns the whole thread row (owner id, system prompt, org/team
// ids). The anonymous share page reads `chat_sharing.getPublicThread`, which
// projects an allow-list instead.
export const getThreadByPublicToken = internalQuery
    .input({ publicAccessToken: v.sensitive(v.string()) })
    .output(v.from(v.union(vThreadDocument, v.null())))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db
            .query("threads")
            .withIndex("by_publicAccessToken", (q) => q.eq("publicAccessToken", args.publicAccessToken))
            .first();

        if (!thread || !thread.isPublic || thread.deleted || thread.deletingAt !== undefined || isThreadLocked(thread)) {
            return null;
        }

        return publicThread(thread);
    });

// Soft delete functions
export const softDeleteThread = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        // Checked in the same transaction as the trash write: a model request's claim held here refuses the trash (see the delete writer).
        await refuseWhileModelRequestInFlight(ctx, args.threadId);

        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);

        // A pull request watch is waking this chat: the trash waits, as it does for a suggestion (`source-control/pr-watch-wake-lease.ts`).
        if (oldThread.userId !== undefined && (await wakeLeaseHeld(ctx, oldThread.userId, args.threadId, ctx.now))) {
            throw new LunoraError("CONFLICT", "This chat is being woken. Try again in a moment.");
        }

        await cancelModelRequests(ctx, args.threadId);

        // `snapshotsEndedAt` is the durable end of the chat's snapshot links: a restore makes it shareable again but never
        // revives the links of this stretch (`chat/snapshots.ts#threadStillShareable`), whether or not the job below has run.
        const snapshotsEndedAt = snapshotsEndedAtFor(oldThread, ctx.now);

        await ctx.db.patch("threads", args.threadId, {
            deleted: true,
            deletedAt: ctx.now,
            snapshotsEndedAt,
            updatedAt: ctx.now,
        });

        // The chat's run and approval events go with it, as its delete removes them: a poll that passed a hidden event has moved its
        // cursor on, so a restored chat could never get it back. One batch here; the rest by a scheduled batch (`deleteTrashedThreadEvents`).
        if (oldThread.userId !== undefined && !(await deleteMcpEventsOfThread(ctx, oldThread.userId, args.threadId))) {
            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.public_api.events.deleteTrashedThreadEvents,
                { threadId: args.threadId, userId: oldThread.userId },
                oldThread.userId,
            );
        }

        await setLinksThreadDeleted(ctx, oldThread.userId, args.threadId, true);
        // A coding agent's turn does not outlive the thread it writes into, nor does a goal.
        await endHostThread(ctx, oldThread, ctx.now);
        await stopWakeJobs(ctx, args.threadId, ctx.now);
        await endActiveGoals(ctx, args.threadId, "user");
        await withdrawGuestLinksForThread(ctx, args.threadId);
        // Nor does a public snapshot of it: the job reclaims the rows of the links the stamp above ended.
        await scheduleEndSnapshotsForThread(ctx, args.threadId, snapshotsEndedAt);
        // A deleted chat is no one else's to read, its memories' quotes included.
        await revokeThreadGrants(ctx, args.threadId);
        const newThread = (await ctx.db.get("threads", args.threadId))!;

        // Remove from aggregates when soft deleted
        return publicThread(newThread);
    });

export const restoreThread = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.object({ before: v.from(vThreadDocument), restored: v.boolean(), thread: v.from(vThreadDocument) }))
    .mutation(async ({ args, ctx }) => {
        const oldThread = await ctx.db.get("threads", args.threadId);

        assert(oldThread, `Thread ${args.threadId} not found`);

        // A chat that is already live is not restored again: an overlapping restore reports `restored: false`, so only one of them
        // records the restore in history.
        if (oldThread.deleted !== true) {
            return { before: publicThread(oldThread), restored: false, thread: publicThread(oldThread) };
        }

        // A chat's events go with the trash, but the trash's leftover batches may not have run. A restored chat must not show them, so
        // restore refuses while any remain: `undoDeleteThread` drains them first, in its own transaction. The drain removes every event of
        // the trashed chat, including any recorded while it sat in the trash, so none survives a restore.
        if (oldThread.userId !== undefined && (await hasMcpEventsOfThread(ctx, oldThread.userId, args.threadId))) {
            throw new LunoraError("CONFLICT", "This chat's activity is still being cleared from the trash. Try restoring it again in a moment.");
        }

        await patchRow(ctx.db, "threads", oldThread, {
            deleted: false,
            deletedAt: undefined,
            updatedAt: ctx.now,
        });

        await setLinksThreadDeleted(ctx, oldThread.userId, args.threadId, false);

        // The session the delete ended, if this is a coding agent's thread, can take turns again.
        if (oldThread.deleted) {
            await restoreHostThread(ctx, oldThread, ctx.now);
        }

        const newThread = (await ctx.db.get("threads", args.threadId))!;

        // Re-add to aggregates when restored
        return { before: publicThread(oldThread), restored: true, thread: publicThread(newThread) };
    });

// Thread settings update
export const updateThreadSettings = internalMutation
    .input({
        patch: v.object({
            autoModel: v.optional(v.boolean()),
            customSystemPrompt: v.optional(v.string()),
            dictationLanguage: v.optional(v.string()),
            enabledFeatures: v.optional(v.array(v.string())),
            language: v.optional(v.string()),
            mode: v.optional(v.union(v.literal("text"), v.literal("image"), v.literal("video"))),
            model: v.optional(v.string()),
            reasoningEffort: v.optional(v.number()),
            statelessMode: v.optional(v.boolean()),
        }),
        threadId: v.id("threads"),
    })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        assert(thread, `Thread ${args.threadId} not found`);

        // Strip explicit `undefined` before patching.
        //
        // Lunora's generated api emits a nested `v.optional()` as a REQUIRED key of
        // type `T | undefined`, so a caller that wants to
        // set one field is pushed into passing `undefined` for the other seven.
        // Spreading those into `ctx.db.patch` would clear fields the caller never
        // mentioned — a partial update that silently is not partial.
        const patch = Object.fromEntries(Object.entries(args.patch).filter(([, value]) => value !== undefined));

        await ctx.db.patch("threads", args.threadId, { ...patch, updatedAt: ctx.now });

        // A stateless chat is shared with no one: the organization share ends with the setting (`agent/org-share.ts`).
        if (patch["statelessMode"] === true) {
            await revokeOrgShare(ctx, args.threadId);
        }

        const newThread = (await ctx.db.get("threads", args.threadId))!;

        return publicThread(newThread);
    });

// Thread relationship functions
export const createThreadRelationship = internalMutation
    .input({
        branchPoint: v.optional(v.number()),
        branchType: v.optional(v.union(v.literal("branch"), v.literal("continuation"), v.literal("comparison"), v.literal("side"))),
        parentThreadId: v.id("threads"),
        threadId: v.id("threads"),
        userId: v.optional(v.string()),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // If userId not provided, look it up from the thread
        let { userId } = args;

        if (!userId) {
            const thread = await ctx.db.get("threads", args.threadId);

            userId = thread?.userId ?? undefined;
        }

        await ctx.db.insert("threadRelationships", {
            branchPoint: args.branchPoint ?? 0,
            branchType: args.branchType ?? "branch",
            createdAt: ctx.now,
            parentThreadId: args.parentThreadId,
            threadId: args.threadId,
            userId,
        });

        return null;
    });

/**
 * The branch relationship of a thread, for its OWNER only (null for anyone else,
 * an anonymous caller or a missing thread). A locked chat's parent id and branch
 * point say where it came from, so they need its proof. Plain function over
 * `ctx.db` so other modules read it in their own transaction.
 */
export const readThreadRelationship = async (
    ctx: Pick<QueryContext, "db">,
    userId: string | null | undefined,
    threadId: Id<"threads">,
    unlockProof: string | null | undefined,
) => {
    if (!userId) {
        return null;
    }

    const thread = await ctx.db.get("threads", threadId);

    if (!thread || thread.userId !== userId) {
        return null;
    }

    if (isThreadLocked(thread)) {
        const access = await resolveThreadReadAccess(ctx, threadId, userId, unlockProof);

        if (access?.kind !== "full") {
            return null;
        }
    }

    return ctx.db
        .query("threadRelationships")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .unique();
};

export const getThreadRelationship = query
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(
        v.union(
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
    )
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        return readThreadRelationship(ctx, identity?.userId, args.threadId, args.unlockProof);
    });

export const getChildThreads = query
    .input({ parentThreadId: v.id("threads") })
    .output(
        v.array(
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
        ),
    )
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return [];
        }

        const thread = await ctx.db.get("threads", args.parentThreadId);

        if (!thread || thread.userId !== identity.userId) {
            return [];
        }

        const relationships = await ctx.db
            .query("threadRelationships")
            .withIndex("by_parent_and_thread", (q) => q.eq("parentThreadId", args.parentThreadId))
            .take(200);

        return relationships;
    });

/** Removes the link of a branch, side chat or sub-agent chat to the chat it came from. */
export const removeThreadRelationship = async (ctx: Pick<MutationContext, "db">, threadId: Id<"threads">): Promise<void> => {
    const relationship = await ctx.db
        .query("threadRelationships")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .unique();

    if (relationship) {
        await ctx.db.delete("threadRelationships", relationship._id);
    }
};

export const deleteThreadRelationship = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await removeThreadRelationship(ctx, args.threadId);

        return null;
    });

export const listAllThreadRelationships = internalQuery
    .input({ userId: v.optional(v.string()) })
    .output(
        v.array(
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
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const MAX_RELATIONSHIPS = 1000;

        if (args.userId) {
            return await ctx.db
                .query("threadRelationships")
                .withIndex("by_userId", (q) => q.eq("userId", args.userId!))
                .order("desc")
                .take(MAX_RELATIONSHIPS);
        }

        return await ctx.db.query("threadRelationships").order("desc").take(MAX_RELATIONSHIPS);
    });

export const getThreadListDataBatch = query
    .input({
        excludeTemporary: v.optional(v.boolean()),
        paginationOpts: v.optional(paginationOptionsValidator),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity || identity.userId !== args.userId) {
            return { continueCursor: "" as string, isDone: true, pinnedThreads: [], pins: [], relationships: [], temporaryThreads: [], threads: [] };
        }

        return getThreadListDataBatchHandler(ctx, args);
    });

/**
 * Direct handler for batch thread list data.
 * Exported for hot-path queries to bypass runQuery validator overhead.
 */
export const getThreadListDataBatchHandler = async (
    context: QueryContext,
    args: { excludeTemporary?: boolean; paginationOpts?: { cursor: string | null; numItems: number }; userId: string },
) => {
    const paginationOptions = args.paginationOpts ?? { cursor: null, numItems: 100 };
    const excludeTemporary = args.excludeTemporary ?? true;
    const { userId } = args;
    const now = Date.now();

    // Every read goes through the ORM facade, not the legacy `query().withIndex()`
    // builder. Under row-level security the legacy builder used to drop the SQL
    // LIMIT, so each `take(n)` read the user's WHOLE index range (fixed in
    // `@lunora/server@alpha.145`, anolilab/lunora#822). The facade compiles the
    // policy into SQL and keeps the limit. The orderings
    // are the old index walks spelled out. None depends on another, so all seven
    // run at once. `chat/read-cost.test.ts` pins the statement and row counts.
    const [threadsResult, temporaryThreadRecords, pinnedThreadsRaw, ordered, relationships, collections, collected] = await Promise.all([
        // 1. The page (`by_user_and_status_createdAt`, descending): newest CREATED first, so an
        //    imported chat sits where its source was created. Rows from before `createdAt`
        //    existed have it unset, which SQLite sorts below every value: they follow the
        //    stamped rows, newest `_creationTime` first. The client sorts the loaded rows by
        //    `createdAt ?? _creationTime`, so only a page boundary can show the mix out of order.
        context.db.threads.findMany({
            cursor: paginationOptions.cursor,
            limit: paginationOptions.numItems,
            orderBy: [{ status: "desc" }, { deleted: "desc" }, { createdAt: "desc" }, { _creationTime: "desc" }],
            where: { userId },
        }),
        // 2. Live temporary threads (`by_userId_expiresAt`).
        context.db.temporaryThreads.findMany({
            limit: 200,
            orderBy: [{ expiresAt: "asc" }, { _creationTime: "asc" }],
            where: { expiresAt: { gt: now }, userId },
        }),
        // 3. Pinned (`by_user_and_pinned_deleted`).
        pinnedThreadsFor(context, userId),
        // 4. Manual order (`by_user_and_order`), ordered threads only. The old
        //    walk also took the never-ordered rows (NULL sorts first) and dropped
        //    them after the limit, so they could crowd ordered ones out. No
        //    `count()` first: an empty result says the same for a statement less.
        context.db.threads.findMany({
            limit: 500,
            orderBy: [{ order: "asc" }, { _creationTime: "asc" }],
            where: { order: { isNull: false }, userId },
        }),
        // 5. Branch/continuation relationships (`by_userId`).
        context.db.threadRelationships.findMany({
            limit: 200,
            orderBy: [{ _creationTime: "asc" }],
            where: { userId },
        }),
        // 6. The person's collections (`by_user_and_createdAt`): a few rows, the list's section headers.
        context.db.threadCollections.findMany({
            limit: MAX_COLLECTIONS_PER_USER,
            orderBy: [{ createdAt: "asc" }, { _creationTime: "asc" }],
            where: { userId },
        }),
        // 7. Their collected chats (`by_user_and_collection`): a member can sit past the page, so it is read on its own. Trashed
        //    and temporary members are dropped below, after the read, as the page's are; every collection full is exactly this limit.
        context.db.threads.findMany({
            limit: MAX_COLLECTED_THREADS_READ,
            orderBy: [{ collectionId: "asc" }, { _creationTime: "asc" }],
            where: { collectionId: { isNull: false }, userId },
        }),
    ]);

    if (collected.page.length >= MAX_COLLECTED_THREADS_READ) {
        context.log.event("chat.collected_threads_full", { rows: collected.page.length });
    }

    const filteredPage = threadsResult.page
        .filter((t) => {
            if (t.deleted) {
                return false;
            }

            if (excludeTemporary && t.isTemporary) {
                return false;
            }

            return true;
        })
        .map((t) => listThreadItem(t as unknown as Doc<"threads">));

    // One read for every temporary thread, not a `get` each — an un-hinted
    // `get` probes every table. Kept in the records' expiry order.
    const temporaryThreadIds = temporaryThreadRecords.page.map((record) => record.threadId);
    const { page: temporaryThreadRows } =
        temporaryThreadIds.length === 0 ? { page: [] } : await context.db.threads.findMany({ where: { _id: { in: temporaryThreadIds } } });
    const temporaryThreadsById = new Map(temporaryThreadRows.map((thread) => [thread._id as string, thread as unknown as Doc<"threads">]));
    const temporaryThreads = temporaryThreadIds
        .map((threadId) => temporaryThreadsById.get(threadId))
        .filter((t): t is Doc<"threads"> => t !== undefined && !t.deleted)
        .map((item) => listThreadItem(item));

    const pinnedThreads = pinnedThreadsRaw.filter((t) => t.pinnedAt !== undefined).map((item) => listThreadItem(item as unknown as Doc<"threads">));

    const threadOrders: ThreadDoc[] = [];

    for (const thread of ordered.page) {
        if (!thread.deleted && thread.order !== undefined) {
            threadOrders.push(listThreadItem(thread as unknown as Doc<"threads">));
        }
    }

    return {
        // As the page's rows are: a chat made temporary after it was filed is in the temporary list, not here as well.
        collectedThreads: collected.page
            .filter((t) => !t.deleted && !(excludeTemporary && t.isTemporary))
            .map((t) => listThreadItem(t as unknown as Doc<"threads">)),
        pinnedThreads,
        relationships: relationships.page.map((r) => {
            return {
                branchPoint: r.branchPoint,
                branchType: r.branchType,
                createdAt: r.createdAt,
                parentThreadId: r.parentThreadId as string,
                threadId: r.threadId as string,
            };
        }),
        temporaryThreads: {
            continueCursor: "",
            isDone: true,
            page: temporaryThreads,
        },
        threadCollections: collections.page.map((collection) => {
            return {
                _id: collection._id as string,
                color: collection.color,
                createdAt: collection.createdAt,
                ...(collection.icon !== undefined && { icon: collection.icon }),
                name: collection.name,
                ...(collection.pinnedAt !== undefined && { pinnedAt: collection.pinnedAt }),
                ...(collection.tinted === true && { tinted: true }),
                updatedAt: collection.updatedAt,
            };
        }),
        threadOrders,
        threads: { continueCursor: threadsResult.continueCursor, isDone: threadsResult.isDone, page: filteredPage },
    };
};

/**
 * The full row for the owner or a live grantee, else `null`. `isPublic` grants
 * nothing here: callers (the agent loop) act on the raw row, and a public
 * thread's only non-member view is the redacted one.
 */
export const getThreadWithAccess = internalQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.optional(v.string()),
    })
    .query(async ({ args, ctx }) => {
        const access = await resolveThreadReadAccess(ctx, args.threadId, args.userId, args.unlockProof);

        // The raw row is for a caller that acts on the chat: an organization reader's access is to read its content.
        if (access?.kind !== "full" || access.thread.deleted || access.via === "organization") {
            return null;
        }

        return threadForViewer(access.thread, args.userId);
    });

/**
 * The same answer as {@link checkThreadAccessBatchHandler}, and HOW the access was granted (`via`): for an action that must refuse
 * an organization reader (it runs a model on the chat), which only the access decision knows.
 */
export const checkThreadAccessBatch = internalQuery
    .input({
        requiredPermission: v.optional(v.union(v.literal("read"), v.literal("write"), v.literal("admin"))),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .query(async ({ args, ctx }) => {
        const access = await resolveThreadReadAccess(ctx, args.threadId, args.userId);

        if (access?.kind !== "full" || !meetsThreadPermission(access.permission, args.requiredPermission ?? "read")) {
            return { hasAccess: false as const, permission: null, thread: null, via: null };
        }

        return { hasAccess: true as const, permission: access.permission, thread: threadForViewer(access.thread, args.userId), via: access.via };
    });

/**
 * Direct handler for batch thread access check.
 * Exported for hot-path queries to bypass runQuery validator overhead.
 *
 * Only FULL access (owner or live grantee) counts — every caller hands the raw
 * row or raw messages on, so a public thread's redacted view is not access here.
 */
export const checkThreadAccessBatchHandler = async (
    context: QueryContext,
    args: { primary?: boolean; requiredPermission?: ThreadPermission; threadId: Id<"threads">; unlockProof: string | null | undefined; userId: string },
) => {
    // `primary`: for a caller about to write on the strength of the grant (a snapshot link), so a withdrawn grant a replica still holds is not access.
    const access = await resolveThreadReadAccess(context, args.threadId, args.userId, args.unlockProof, { primary: args.primary === true });

    if (access?.kind !== "full" || !meetsThreadPermission(access.permission, args.requiredPermission ?? "read")) {
        return { hasAccess: false as const, permission: null, thread: null };
    }

    return { hasAccess: true as const, permission: access.permission, thread: threadForViewer(access.thread, args.userId) };
};

/** Index hits one title and summary search reads before the thread rules, once it has widened past its `limit`. */
const THREAD_SEARCH_WINDOW_MAX = 400;

export const searchThreadsByTitleAndSummary = query
    .input({
        /** Temporary chats stay out unless `false`; absent is `true` (the list's own default is to keep them). */
        excludeTemporary: v.optional(v.boolean()),
        limit: v.number(),
        /** As the list takes it: `null` is the personal space, a string that organization, absent every context. */
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        query: v.string().max(MAX_LENGTH.long),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.from(v.array(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity || identity.userId !== args.userId) {
            return [];
        }

        const searched = capSearchTerms(args.query);
        const phrases = phraseTermsOf(args.query);
        // The rule of the list the short-query scan reads: the same trashed, temporary and organization filters.
        const excludeTemporary = args.excludeTemporary ?? true;
        const listed = (t: Doc<"threads">) =>
            !isHiddenFromThreadList(t, excludeTemporary) && isInOrganizationScope(t, args.organizationId) && !isThreadLocked(t);

        // The indexes filter by owner only, so the rules above run on the hits after the index has cut its best `window`. Hits of other
        // organizations can fill that window and hide the caller's own, and so can the chats of sub-agents: widen it while the person's own survivors are short of `limit` and an index
        // may hold more, as `searchMessages` does.
        let window = args.limit;

        while (true) {
            const [titleMatches, summaryMatches] = await Promise.all([
                ctx.db
                    .query("threads")
                    .withSearchIndex("title", (q) => q.search("title", searched).eq("userId", args.userId))
                    .take(window),
                ctx.db
                    .query("threads")
                    .withSearchIndex("summary", (q) => q.search("summary", searched).eq("userId", args.userId))
                    .take(window),
            ]);

            // Deduplicate by _id, title matches first
            const seen = new Set<string>();
            const combined: Doc<"threads">[] = [];

            for (const t of titleMatches) {
                if (!listed(t) || !matchesPhrases(t.title, phrases)) {
                    continue;
                }

                seen.add(t._id);
                combined.push(t);
            }

            for (const t of summaryMatches) {
                if (!seen.has(t._id) && listed(t) && matchesPhrases(t.summary, phrases)) {
                    combined.push(t);
                }
            }

            const indexExhausted = titleMatches.length < window && summaryMatches.length < window;

            // Only the person's own chats fill the page: the ones their sub-agents ran in come after them.
            const isFull = combined.filter((t) => !isChildRunThread(t)).length >= args.limit;

            if (isFull || indexExhausted || window >= THREAD_SEARCH_WINDOW_MAX) {
                return ownChatsFirst(combined, isChildRunThread)
                    .slice(0, args.limit)
                    .map((item) => publicThread(item));
            }

            window = Math.min(window * 4, THREAD_SEARCH_WINDOW_MAX);
        }
    });

// Temporary threads functions
export const createTemporaryThread = internalMutation
    .input({
        /**
         * The organization the chat was started in. A temporary chat is not filed under it (it stays off that organization's
         * list), so it is kept on the thread for the permission cap alone (`threads.capOrganizationId`).
         */
        capOrganizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        expiresAt: v.number(),
        retentionHours: v.optional(v.number()),
        threadId: v.id("threads"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await insertTemporaryThread(ctx, args);

        return null;
    });

/** A thread made temporary, in the caller's transaction (`createThreadWithInitialMessage` creates one as temporary). */
export const insertTemporaryThread = async (
    ctx: MutationContext,
    args: { capOrganizationId?: string; expiresAt: number; retentionHours?: number; threadId: Id<"threads"> },
): Promise<void> => {
    const thread = await ctx.db.get("threads", args.threadId);

    await ctx.db.insert("temporaryThreads", {
        expiresAt: args.expiresAt,
        retentionHours: args.retentionHours,
        threadId: args.threadId,
        userId: thread?.userId,
    });

    let snapshotsEndedAt = ctx.now;

    // Denormalize isTemporary onto thread for efficient filtering
    if (thread) {
        // `snapshotsEndedAt`: a link made before it never serves the chat again, even if the chat is later made permanent.
        snapshotsEndedAt = snapshotsEndedAtFor(thread, ctx.now);
        await ctx.db.patch("threads", args.threadId, {
            isTemporary: true,
            snapshotsEndedAt,
            ...(args.capOrganizationId && { capOrganizationId: args.capOrganizationId }),
        });
        // A temporary chat is shared with no one: its organization share ends with it (`agent/org-share.ts`).
        await revokeOrgShare(ctx, args.threadId);
    }

    // What is typed in a temporary chat stays on the device (`drafts/functions.ts`), what was kept before included.
    await deleteDraftsOfThread(ctx, args.threadId);
    // A temporary chat takes no guest posts: a link already given out is withdrawn with its notes, as archiving does.
    await withdrawGuestLinksForThread(ctx, args.threadId);
    await scheduleEndSnapshotsForThread(ctx, args.threadId, snapshotsEndedAt);
};

export const getTemporaryThreads = query
    .input({
        // The caller's clock, for the expiry filter below. A query must not read it.
        now: v.number(),
        paginationOpts: v.optional(paginationOptionsValidator),
        userId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.from(vPaginationResult(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return { continueCursor: "", isDone: true, page: [], pageStatus: null, splitCursor: null };
        }

        // Always scope to authenticated user; ignore caller-supplied userId
        const scopedUserId = identity.userId;
        const { now } = args;

        const allTemporaryThreadRecords = await ctx.db
            .query("temporaryThreads")
            .order("desc")
            .paginate(args.paginationOpts ?? { cursor: null, numItems: 100 });

        const nonExpiredRecords = allTemporaryThreadRecords.page.filter((record) => record.expiresAt > now);

        const threadIds = nonExpiredRecords.map((r) => r.threadId as Id<"threads">);
        const threadsForFilter = await Promise.all(threadIds.map((id) => ctx.db.get("threads", id)));
        const userThreadIds = new Set(
            threadsForFilter.filter((t): t is Doc<"threads"> => t !== null && (t as Doc<"threads">).userId === scopedUserId).map((t) => t._id),
        );
        const filteredRecords = nonExpiredRecords.filter((r) => userThreadIds.has(r.threadId));

        const threads = await Promise.all(filteredRecords.map((record) => ctx.db.get("threads", record.threadId as Id<"threads">)));
        const validThreads = threads.filter((t): t is Doc<"threads"> => t !== null && !(t as Doc<"threads">).deleted);

        return {
            ...allTemporaryThreadRecords,
            page: validThreads.map((item) => listThreadItem(item)),
        };
    });

export const getTemporaryThread = query
    .input({ threadId: v.id("threads") })
    .output(
        v.union(
            v.object({
                _creationTime: v.number(),
                _id: v.id("temporaryThreads"),
                expiresAt: v.number(),
                retentionHours: v.optional(v.number()),
                threadId: v.id("threads"),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return null;
        }

        // Ownership check: only the thread owner sees the expiration row.
        // Otherwise expiresAt becomes a side-channel oracle for any thread id.
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread || thread.userId !== identity.userId) {
            return null;
        }

        const temporaryThread = await ctx.db
            .query("temporaryThreads")
            .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
            .unique();

        return temporaryThread;
    });

export const updateTemporaryThread = internalMutation
    .input({
        expiresAt: v.number(),
        retentionHours: v.optional(v.number()),
        threadId: v.id("threads"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const temporaryThread = await ctx.db
            .query("temporaryThreads")
            .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
            .unique();

        if (!temporaryThread) {
            throw new LunoraError("NOT_FOUND", "Temporary thread not found");
        }

        await ctx.db.patch(
            "temporaryThreads",
            temporaryThread._id,
            withoutUndefined({
                expiresAt: args.expiresAt,
                retentionHours: args.retentionHours,
            }),
        );

        return null;
    });

export const getTemporaryThreadsByThreadIds = query
    .input({ threadIds: v.array(v.id("threads")) })
    .output(v.record(v.id("threads"), v.number()))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return {};
        }

        // Ownership filter: only return expiration data for threads owned by
        // the caller. Without this, a caller can submit arbitrary thread ids
        // and learn which exist as temporary plus their expiration timestamps.
        const ownedThreadIds = new Set<string>();

        await Promise.all(
            args.threadIds.map(async (threadId) => {
                const thread = await ctx.db.get("threads", threadId);

                if (thread && thread.userId === identity.userId) {
                    ownedThreadIds.add(threadId);
                }
            }),
        );

        const expiresAtMap = new Map<string, number>();

        const results = await Promise.all(
            args.threadIds
                .filter((id) => ownedThreadIds.has(id))
                .map((threadId) =>
                    ctx.db
                        .query("temporaryThreads")
                        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
                        .unique(),
                ),
        );

        for (const temporaryThread of results) {
            if (temporaryThread) {
                expiresAtMap.set(temporaryThread.threadId, temporaryThread.expiresAt);
            }
        }

        return Object.fromEntries(expiresAtMap);
    });

/**
 * Where a lasting chat made from `source` (a saved temporary chat, or a branch) goes. One started in an organization is filed
 * under it while the owner is still a member, as a lasting chat started there is, so it keeps that organization's cap. Once the
 * owner has left, filing it there would hide it from every list they can open: it stays in their personal list and keeps the
 * cap through `capOrganizationId`. Membership is read from the primary, as the other left-member checks are.
 */
const placeLastingChat = async (
    ctx: MutationContext | QueryContext,
    source: Pick<Doc<"threads">, "capOrganizationId" | "organizationId" | "userId">,
): Promise<{ capOrganizationId?: string; organizationId?: string }> => {
    if (source.organizationId) {
        return { organizationId: source.organizationId };
    }

    if (!source.capOrganizationId) {
        return {};
    }

    const member = source.userId ? await getMemberByOrganizationAndUser(ctx, source.capOrganizationId, source.userId, "primary") : null;

    return member ? { organizationId: source.capOrganizationId } : { capOrganizationId: source.capOrganizationId };
};

/** `placeLastingChat` for an action that makes a lasting chat from a thread (`chat/functions.ts#branchThread`). */
export const lastingChatPlacement = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.object({ capOrganizationId: v.optional(v.string()), organizationId: v.optional(v.string()) }))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        return thread ? await placeLastingChat(ctx, thread) : {};
    });

export const convertTemporaryToPermanent = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const temporaryThread = await ctx.db
            .query("temporaryThreads")
            .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
            .unique();

        if (!temporaryThread) {
            throw new LunoraError("NOT_FOUND", `Temporary thread ${args.threadId} not found`);
        }

        const thread = await ctx.db.get("threads", args.threadId);
        const placement = thread ? await placeLastingChat(ctx, thread) : {};

        await ctx.db.delete("temporaryThreads", temporaryThread._id);
        await patchById(ctx.db, "threads", args.threadId, { capOrganizationId: undefined, isTemporary: undefined, ...placement });

        return null;
    });

export const moveThreadToProject = internalMutation
    .input({
        projectId: v.id("projects"),
        threadId: v.id("threads"),
    })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        assert(thread, `Thread ${args.threadId} not found`);

        const project = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        assert(project, `Project ${args.projectId} not found`);
        await ctx.db.patch("threads", args.threadId, {
            projectId: args.projectId,
            updatedAt: ctx.now,
        });

        const updatedThread = (await ctx.db.get("threads", args.threadId))!;

        return publicThread(updatedThread);
    });

export const removeThreadFromProject = internalMutation
    .input({
        threadId: v.id("threads"),
    })
    .output(v.from(vThreadDocument))
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        assert(thread, `Thread ${args.threadId} not found`);
        await patchRow(ctx.db, "threads", thread, {
            projectId: undefined,
            updatedAt: ctx.now,
        });

        const updatedThread = (await ctx.db.get("threads", args.threadId))!;

        return publicThread(updatedThread);
    });

export const getExpiredTemporaryThreadIds = internalQuery
    .input({ now: v.number() })
    .output(v.array(v.id("threads")))
    .query(async ({ args, ctx }) => {
        // Limit batch size since results are processed via scheduler in batches
        const expiredTemporaryThreads = await ctx.db
            .query("temporaryThreads")
            .withIndex("by_expiresAt", (q) => q.lt("expiresAt", args.now))
            .take(200);

        return expiredTemporaryThreads.map((temporaryThread) => temporaryThread.threadId);
    });

/** The rows one usage read sums. */
const USAGE_PAGE_ROWS = 100;

/**
 * The token counts of one page of a thread's rows, newest first, from `cursor` (one `getThreadWithData` or an earlier page handed
 * out). The thread view sums its first page itself and adds the rest from here, after first paint, so opening a chat never reads
 * its history. A page ends before `stopAtMessageId`, a row the caller has counted already: when new messages push rows off the
 * first page, only those are read, and `reachedCounted` says the page ended there. `newestMessageId` is what the caller passes as
 * that row the next time.
 */
export const getThreadUsage = query
    .input({
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        stopAtMessageId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.object({
            cachedInputTokens: v.number(),
            continueCursor: v.union(v.string(), v.null()),
            inputTokens: v.number(),
            isDone: v.boolean(),
            newestMessageId: v.optional(v.string()),
            outputTokens: v.number(),
            reachedCounted: v.boolean(),
            reasoningTokens: v.number(),
            totalTokens: v.number(),
        }),
    )
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);
        const nothing = {
            cachedInputTokens: 0,
            continueCursor: null,
            inputTokens: 0,
            isDone: true,
            outputTokens: 0,
            reachedCounted: false,
            reasoningTokens: 0,
            totalTokens: 0,
        };

        // The readers `getThreadWithData` sends a usage total to: the owner and a person with a grant, no organization or public reader.
        const access = await resolveThreadReadAccess(ctx, args.threadId, identity?.userId, args.unlockProof);

        if (access?.kind === "locked") {
            return throwThreadLocked();
        }

        // A cursor of the active path (an older client read it from `getThreadWithData`) is none of these rows': it counts nothing.
        if (access?.kind !== "full" || access.via === "organization" || args.cursor?.startsWith(BRANCH_CURSOR_PREFIX)) {
            return nothing;
        }

        const listed = await listMessagesByThreadIdHandler(ctx, {
            order: "desc",
            paginationOpts: { cursor: args.cursor ?? null, numItems: USAGE_PAGE_ROWS },
            threadId: args.threadId,
            unlockProof: args.unlockProof,
        });
        const counted = args.stopAtMessageId === undefined ? -1 : listed.page.findIndex((row) => row._id === args.stopAtMessageId);
        const rows = counted === -1 ? listed.page : listed.page.slice(0, counted);

        return {
            ...threadUsageOf(rows),
            continueCursor: listed.continueCursor,
            isDone: listed.isDone || counted !== -1,
            reachedCounted: counted !== -1,
            ...(rows[0] && { newestMessageId: rows[0]._id as string }),
        };
    });
