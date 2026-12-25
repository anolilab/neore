/**
 * What the archived-chat retention reads: the window that holds for a chat, and why a chat is kept whatever its age. The rules are in
 * `archive-retention-logic.ts`, the procedures in `chat/archive-retention.ts`, the sweep in `chat/archive-retention-sweep.ts`.
 *
 * Every read here fails towards keeping the chat. A policy or a membership that cannot be read is an unreadable setting, which gives no
 * window; a list that was cut short is not evidence that a chat is missing from it, so it keeps every chat it was asked about.
 *
 * Reads of `.global()` tables (policies, memberships, projects, invites, grants) come first and the shard's own rows after them, so
 * what a deleting mutation decided on is the shard as it is at the moment it writes ({@link keptByOthers}, then {@link keptHere}).
 *
 * The `.global()` ones go past row-level security (`systemDb`): it hides a chat's invites and grants, and the policy of an organization
 * the person is not in at the moment, from the person's own query, and a hidden row must not read as "nobody else has this chat". Only the
 * decision leaves this file, never one of those rows.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { isTombstonedGrant } from "../../agent/live-grant";
import { getMemberByOrganizationAndUser, getMembersByUserId } from "../../auth/lib/better-auth-queries";
import { readPolicyState } from "../../auth/lib/organization-policy";
import { inBatches } from "../../lib/id-batches";
import { logger } from "../../lib/logger";
import { systemDb } from "../../lib/rls/scope";
import { storedRow, storedRows } from "../../lib/stored-row";
import { wakeLeaseHeld } from "../../source-control/pr-watch-wake-lease";
import { activeGoalsOf, hasLiveStream } from "../goals/rows";
import {
    RETENTION_OFF,
    RETENTION_UNREADABLE,
    type RetentionSetting,
    retentionSettingOf,
    type RetentionWindow,
    retentionWindowOf,
} from "./archive-retention-logic";
import { pendingApprovalCutoff } from "./tool-approval-cleanup";

type Reader = Pick<QueryCtx, "db" | "now">;
type Thread = Doc<"threads">;

const retentionLogger = logger.scope("archived-chat-retention");

/** The person's own setting, from this shard. */
export const readOwnRetention = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<RetentionSetting> => {
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    return retentionSettingOf(settings?.deleteArchivedAfterDays, settings?.deleteArchivedChangedAt);
};

/**
 * What an organization's policy says for `userId`'s chats filed under it. Off for a person who is no member (any more): such a chat is
 * theirs alone. A membership or policy that cannot be read, or a stored document that no longer parses, is unreadable, never off.
 */
export const readOrganizationRetention = async (ctx: Pick<QueryCtx, "db">, userId: string, organizationId: string): Promise<RetentionSetting> => {
    try {
        const db = systemDb(ctx);
        const [member, found] = await Promise.all([
            getMemberByOrganizationAndUser({ db } as QueryCtx, organizationId, userId, "primary"),
            db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } }),
        ]);
        const row = storedRow(found);

        if (member === null || row === null) {
            return RETENTION_OFF;
        }

        const state = readPolicyState(row.document);

        return state.kind === "policy" ? retentionSettingOf(state.policy.retention?.archivedDays, row.retentionChangedAt) : RETENTION_UNREADABLE;
    } catch (error: unknown) {
        retentionLogger.warn("An organization's retention could not be read; none of its chats are deleted", { error, organizationId });

        return RETENTION_UNREADABLE;
    }
};

/**
 * Whether an organization the person is in has a window at all, in two statements: what the sweep asks before it reads the archive of a person
 * who chose none. A read that fails says no, and then nothing is looked for.
 */
export const hasOrganizationRetention = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    try {
        const members = await getMembersByUserId(ctx as QueryCtx, userId);

        if (members.length === 0) {
            return false;
        }

        const { page } = await ctx.db.organizationPolicies.findMany({ where: { organizationId: { in: members.map((member) => member.organizationId) } } });

        return page.some((row) => {
            const state = readPolicyState(row.document);

            return state.kind === "policy" && state.policy.retention !== undefined;
        });
    } catch (error: unknown) {
        retentionLogger.warn("The person's organizations could not be read; no archived chat is announced", { error });

        return false;
    }
};

export interface RetentionReader {
    /** The window that holds for the chat, `undefined` when nothing may delete it. */
    windowOf: (thread: Pick<Thread, "organizationId">) => Promise<RetentionWindow | undefined>;
}

/** The windows of one person's chats, each organization read once. */
export const retentionReader = (ctx: Pick<QueryCtx, "db">, userId: string, own: RetentionSetting): RetentionReader => {
    const organizations = new Map<string, Promise<RetentionSetting>>();

    return {
        windowOf: async ({ organizationId }) => {
            if (!organizationId) {
                return retentionWindowOf(own, RETENTION_OFF);
            }

            let read = organizations.get(organizationId);

            if (!read) {
                read = readOrganizationRetention(ctx, userId, organizationId);
                organizations.set(organizationId, read);
            }

            return retentionWindowOf(own, await read);
        },
    };
};

/** Rows one read of invites or grants takes for a batch of chats. A full read may be cut short, so it counts every chat of the batch as shared. */
const SHARES_PER_READ = 500;

const idsOf = (threads: ReadonlyArray<Pick<Thread, "_id">>): string[] => threads.map((thread) => thread._id as string);

/** The chats of `threads` that somebody else can open: a live grant, an invite that can still be accepted, or a snapshot link that works. */
const sharedWithPeople = async (ctx: Reader, threads: ReadonlyArray<Thread>): Promise<Set<string>> => {
    const db = systemDb(ctx);
    const shared = new Set<string>();

    const batches = inBatches(threads.map((thread) => thread._id));

    for (const batch of batches) {
        const [invites, grants, snapshots] = await Promise.all([
            db.threadInvites.findMany({
                consistency: "primary",
                limit: SHARES_PER_READ,
                where: { expiresAt: { gt: ctx.now }, status: "pending", threadId: { in: batch } },
            }),
            db.threadAccess.findMany({ consistency: "primary", limit: SHARES_PER_READ, where: { threadId: { in: batch } } }),
            db.chatSnapshots.findMany({ consistency: "primary", limit: SHARES_PER_READ, where: { expiresAt: { gt: ctx.now }, threadId: { in: batch } } }),
        ]);

        if ([invites, grants, snapshots].some(({ page }) => page.length >= SHARES_PER_READ)) {
            for (const id of batch) {
                shared.add(id as string);
            }

            continue;
        }

        for (const { threadId } of [...invites.page, ...snapshots.page]) {
            shared.add(threadId as string);
        }

        for (const grant of storedRows(grants.page)) {
            if (!isTombstonedGrant(grant) && (grant.expiresAt === undefined || grant.expiresAt > ctx.now)) {
                shared.add(grant.threadId as string);
            }
        }
    }

    return shared;
};

/** The chats of `threads` in a project that is pinned, as auto-archive leaves those alone too. A project that cannot be found pins nothing. */
const inPinnedProjects = async (ctx: Reader, threads: ReadonlyArray<Thread>): Promise<Set<string>> => {
    const db = systemDb(ctx);
    const projectIds = [...new Set(threads.flatMap((thread) => (thread.projectId === undefined ? [] : [thread.projectId])))];
    const pages = await Promise.all(
        inBatches(projectIds).map(async (batch) => await db.projects.findMany({ consistency: "primary", limit: batch.length, where: { _id: { in: batch } } })),
    );
    const pinned = new Set(pages.flatMap(({ page }) => storedRows(page).flatMap((project) => (project.pinnedAt === undefined ? [] : [project._id as string]))));

    return new Set(idsOf(threads.filter((thread) => thread.projectId !== undefined && pinned.has(thread.projectId as string))));
};

/**
 * The chats of `threads` kept by rows other people's requests write too: shared with a person, or in a pinned project. A read that
 * fails keeps all of them.
 */
export const keptByOthers = async (ctx: Reader, threads: ReadonlyArray<Thread>): Promise<Set<string>> => {
    if (threads.length === 0) {
        return new Set();
    }

    try {
        const [shared, pinned] = await Promise.all([sharedWithPeople(ctx, threads), inPinnedProjects(ctx, threads)]);

        return new Set([...shared, ...pinned]);
    } catch (error: unknown) {
        retentionLogger.warn("Who a chat is shared with could not be read; none of these chats are deleted", { chats: threads.length, error });

        return new Set(idsOf(threads));
    }
};

/** Tasks and triggers one person's check reads. A list this long was cut short, and then every chat counts as named by one of them. */
const AUTOMATIONS_READ = 500;

/** A task in one of these states goes on, or can be sent back, in the chat it ran in last. */
const OPEN_TASK_STATUSES = ["queued", "running", "needs_review", "blocked", "failed"] as const;

/**
 * The chats a task or a trigger of the person goes back to: a recurring task's last chat, the chat of a task that is not finished, and
 * a chat a trigger watches, or a trigger or a recurring task checks first. `undefined` when a list was cut short.
 */
export const readAutomationThreadIds = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<Set<string> | undefined> => {
    const [recurring, triggers, ...open] = await Promise.all([
        ctx.db
            .query("tasks")
            .withIndex("by_user_and_recurring", (q) => q.eq("userId", userId).eq("recurring", true))
            .take(AUTOMATIONS_READ),
        ctx.db
            .query("triggers")
            .withIndex("by_userId_organizationId", (q) => q.eq("userId", userId))
            .take(AUTOMATIONS_READ),
        ...OPEN_TASK_STATUSES.map(
            async (status) =>
                await ctx.db
                    .query("tasks")
                    .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", status))
                    .take(AUTOMATIONS_READ),
        ),
    ]);

    if ([recurring, triggers, ...open].some((rows) => rows.length >= AUTOMATIONS_READ)) {
        return undefined;
    }

    const ids = new Set([recurring, ...open].flat().flatMap((task) => (task.lastRunThreadId === undefined ? [] : [task.lastRunThreadId])));

    for (const trigger of triggers) {
        if (trigger.eventSource?.kind === "thread") {
            ids.add(trigger.eventSource.threadId);
        }
    }

    // Only a recurring task checks first.
    const checking = [...triggers, ...recurring];

    for (const { precheck } of checking) {
        const sources = precheck?.sources ?? [];

        for (const source of sources) {
            if (source.kind === "thread") {
                ids.add(source.threadId);
            }
        }
    }

    return ids;
};

/** Pull request links read per chat. One more than this many keeps the chat: an open link may sit past them. */
const PULL_REQUEST_LINKS_READ = 100;

const hasOpenPullRequest = async (ctx: Reader, userId: string, threadId: Id<"threads">): Promise<boolean> => {
    const links = await ctx.db
        .query("pullRequestThreads")
        .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId).eq("threadId", threadId))
        .take(PULL_REQUEST_LINKS_READ + 1);

    // A link whose state was never read counts as open: a chat is never deleted on a guess.
    return links.length > PULL_REQUEST_LINKS_READ || links.some((link) => link.state !== "closed" && link.state !== "merged");
};

const waitsOnPerson = async (ctx: Reader, threadId: Id<"threads">): Promise<boolean> =>
    (await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", threadId).eq("status", "pending").gte("createdAt", pendingApprovalCutoff(ctx.now)))
        .first()) !== null;

/** A guest link that is still open, or a note a guest left that nobody dismissed. */
const hasGuests = async (ctx: Reader, threadId: Id<"threads">): Promise<boolean> =>
    (await ctx.db
        .query("threadGuestLinks")
        .withIndex("by_thread_expiresAt", (q) => q.eq("threadId", threadId).gt("expiresAt", ctx.now))
        .first()) !== null ||
    (await ctx.db
        .query("threadGuestMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .first()) !== null;

const LIVE_RUN_STATUSES = ["queued", "running", "awaiting"] as const;

/** Delegated work under way: a sub-agent this chat waits for, or one that is working in it. */
const hasDelegatedWork = async (ctx: Reader, threadId: Id<"threads">): Promise<boolean> => {
    for (const status of LIVE_RUN_STATUSES) {
        const [started, working] = await Promise.all([
            ctx.db
                .query("subAgentRuns")
                .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", threadId).eq("status", status))
                .first(),
            ctx.db
                .query("subAgentRuns")
                .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", threadId).eq("status", status))
                .first(),
        ]);

        if (started !== null || working !== null) {
            return true;
        }
    }

    return false;
};

/** A sub-agent's own chat, while the chat that started it is there: that chat shows it as a part of itself. */
const belongsToParent = async (ctx: Reader, threadId: Id<"threads">): Promise<boolean> => {
    const link = await ctx.db
        .query("threadRelationships")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .first();

    return link?.branchType === "subagent" && (await ctx.db.get("threads", link.parentThreadId)) !== null;
};

/** Coding-agent sessions read per chat. One with more is kept: a busy one may sit past them. */
const HOST_SESSIONS_READ = 100;

/** A coding agent's turn on a paired computer that has not ended. */
const hasBusyHost = async (ctx: Reader, threadId: Id<"threads">): Promise<boolean> => {
    const sessions = await ctx.db
        .query("acpSessions")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .take(HOST_SESSIONS_READ + 1);

    return sessions.length > HOST_SESSIONS_READ || sessions.some((session) => session.status === "busy" || session.status === "starting");
};

/** The chat's retention row, if it has one: announced, or kept by the person. */
export const readRetentionRow = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<Doc<"archivedChatRetention"> | null> =>
    await ctx.db
        .query("archivedChatRetention")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .first();

/**
 * Whether this shard's rows keep the chat whatever its age. Reads nothing global, so a mutation that asks this last decides on the
 * shard as it stands when it writes. `automations` is {@link readAutomationThreadIds}'s answer.
 */
export const keptHere = async (ctx: Reader, thread: Thread, automations: ReadonlySet<string> | undefined): Promise<boolean> => {
    const { _id: threadId, userId } = thread;

    if (userId === undefined || automations === undefined || automations.has(threadId as string)) {
        return true;
    }

    // Open to anyone with its public link, shared with an organization, or the chat a messenger conversation goes on in.
    if (
        thread.isPublic === true ||
        thread.publicAccessToken !== undefined ||
        thread.orgSharedWith !== undefined ||
        thread.externalThreadId !== undefined ||
        thread.messengerConnectionId !== undefined
    ) {
        return true;
    }

    const retention = await readRetentionRow(ctx, threadId);

    if (retention?.state === "kept") {
        return true;
    }

    const goals = await activeGoalsOf(ctx, threadId);

    return (
        goals.length > 0 ||
        (await hasLiveStream(ctx, threadId)) ||
        (await waitsOnPerson(ctx, threadId)) ||
        (await hasOpenPullRequest(ctx, userId, threadId)) ||
        (await wakeLeaseHeld(ctx, userId, threadId, ctx.now)) ||
        (await hasGuests(ctx, threadId)) ||
        (await hasDelegatedWork(ctx, threadId)) ||
        (await belongsToParent(ctx, threadId)) ||
        (await hasBusyHost(ctx, threadId))
    );
};

/** Removes the chat's retention row: with the chat when it is deleted for good, by whatever path. */
export const deleteRetentionRow = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<void> => {
    const row = await readRetentionRow(ctx, threadId);

    if (row) {
        await ctx.db.delete("archivedChatRetention", row._id);
    }
};
