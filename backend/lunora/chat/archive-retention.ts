/**
 * Deleting archived chats after a time the person, or an organization's owner, chose. Off unless one of them turned it on. The rules
 * are in `lib/archive-retention-logic.ts`, what they read in `lib/archive-retention-store.ts`; this file is what the settings page asks:
 * what a window would delete, the setting itself, what is announced, and "keep this chat".
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { authAction, authMutation, authQuery, internalQuery, rateLimit } from "../lib/crpc";
import { callOnShard } from "../lib/cross-shard";
import { throwForbidden, throwThreadNotFound } from "../lib/error-helpers";
import { patchRow } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isRetentionDue, noticeState, RETENTION_NOTICE_MS, RETENTION_OFF, type RetentionSetting } from "./lib/archive-retention-logic";
import {
    keptByOthers,
    keptHere,
    readAutomationThreadIds,
    readOrganizationRetention,
    readOwnRetention,
    readRetentionRow,
    type RetentionReader,
    retentionReader,
} from "./lib/archive-retention-store";
import { callerRestrictsFull } from "./lib/new-chat-mode";

type Reader = Pick<QueryCtx, "db" | "now">;

const vRetentionDays = v.union(v.literal(30), v.literal(90), v.literal(365));

/** Archived chats one call reads. A longer archive is walked by its cursor. */
const ARCHIVED_ROWS_PER_CALL = 100;

/** Announced chats one list call returns. */
const SCHEDULED_ROWS_PER_CALL = 50;

/**
 * One page of the person's archived chats, trashed ones left out: the walk of `by_user_and_status` that the settings list makes
 * (`archived-threads.ts`), so no call sorts the whole archive.
 */
export const readArchivedPage = async (
    ctx: Reader,
    userId: string,
    cursor: string | null,
    limit: number = ARCHIVED_ROWS_PER_CALL,
): Promise<{ continueCursor: string | null; isDone: boolean; threads: Doc<"threads">[] }> => {
    const { continueCursor, isDone, page } = await ctx.db.threads.findMany({
        cursor,
        limit,
        orderBy: [{ status: "desc" }, { deleted: "desc" }, { _creationTime: "desc" }],
        where: { OR: [{ deleted: { isNull: true } }, { deleted: false }], status: "archived", userId },
    });

    return { continueCursor, isDone, threads: page };
};

/** The chats of `threads` that are due by their own window. */
export const dueOf = async (ctx: Pick<QueryCtx, "now">, reader: RetentionReader, threads: ReadonlyArray<Doc<"threads">>): Promise<Doc<"threads">[]> => {
    const due: Doc<"threads">[] = [];

    for (const thread of threads) {
        if (isRetentionDue(thread, await reader.windowOf(thread), ctx.now)) {
            due.push(thread);
        }
    }

    return due;
};

/** The chats of `due` that nothing keeps. */
export const notKeptOf = async (ctx: Reader, userId: string, due: ReadonlyArray<Doc<"threads">>): Promise<Doc<"threads">[]> => {
    if (due.length === 0) {
        return [];
    }

    const others = await keptByOthers(ctx, due);
    const automations = await readAutomationThreadIds(ctx, userId);
    const deletable: Doc<"threads">[] = [];

    for (const thread of due) {
        if (!others.has(thread._id) && !(await keptHere(ctx, thread, automations))) {
            deletable.push(thread);
        }
    }

    return deletable;
};

/** The chats of `threads` that are due by their own window and that nothing keeps. */
const deletableOf = async (ctx: Reader, userId: string, reader: RetentionReader, threads: ReadonlyArray<Doc<"threads">>): Promise<Doc<"threads">[]> =>
    await notKeptOf(ctx, userId, await dueOf(ctx, reader, threads));

const vRetentionPreview = v.object({
    continueCursor: v.union(v.string(), v.null()),
    /** Chats of this page that would go, the locked ones included. */
    count: v.number(),
    isDone: v.boolean(),
    /** How many of them are locked: they are counted and never titled. */
    locked: v.number(),
    /** The others, by the person's own title. */
    titles: v.array(v.object({ threadId: v.string(), title: v.optional(v.string()) })),
});

/**
 * What choosing `days` would delete of the caller's archived chats as they are now, one page of the archive a call. The confirm step of
 * the setting adds the pages up before anything is switched on. An organization whose own window is shorter is counted by that one.
 */
export const previewArchivedRetention = authQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), days: vRetentionDays })
    .output(vRetentionPreview)
    .query(async ({ args: { cursor, days }, ctx }) => {
        const { userId } = ctx.user;
        const own: RetentionSetting = { days, kind: "days", since: ctx.now };
        const { continueCursor, isDone, threads } = await readArchivedPage(ctx, userId, cursor ?? null);
        const deletable = await deletableOf(ctx, userId, retentionReader(ctx, userId, own), threads);
        const open = deletable.filter((thread) => !isThreadLocked(thread));

        return {
            continueCursor,
            count: deletable.length,
            isDone,
            locked: deletable.length - open.length,
            titles: open.map((thread) => {
                return { threadId: thread._id as string, ...(thread.title !== undefined && { title: thread.title }) };
            }),
        };
    });

/**
 * Turns the deletion of the caller's own archived chats on (30, 90 or 365 days) or off. Turning it on, or changing the window, is the
 * person's own decision: an admin acting as them or an app's session is refused. Anyone may turn it off, and that stops at once what was
 * already announced: the deleting mutation reads this row again, and every notice from before the change is void.
 */
export const setArchivedRetention = authMutation
    .use(rateLimit("settings/update"))
    .input({ days: v.union(vRetentionDays, v.null()) })
    .output(v.null())
    .mutation(async ({ args: { days }, ctx }) => {
        const { userId } = ctx.user;

        if (days !== null && (await callerRestrictsFull(ctx))) {
            throw new LunoraError("FORBIDDEN", "Deleting archived chats cannot be turned on from an impersonated or grant session");
        }

        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();
        const stored = settings?.deleteArchivedAfterDays ?? 0;

        // The same choice again is no change: it must not void the notices that already stand for it.
        if (stored === (days ?? 0)) {
            return null;
        }

        const change = { deleteArchivedAfterDays: days ?? 0, deleteArchivedChangedAt: ctx.now };

        if (settings) {
            await patchRow(ctx.db, "userSettings", settings, change);
        } else {
            await ctx.db.insert("userSettings", { ...change, userId });
        }

        ctx.log.event("chat.set_archived_retention", { days: days ?? 0 });

        return null;
    });

/**
 * What decides about the caller's archived chats: their own choice, and the window of the organization they are in now, which their
 * settings page shows beside it. `unreadable` is a stored value that cannot be used; nothing is deleted while it stands.
 */
export const getArchivedRetention = authQuery
    .input({})
    .output(
        v.object({
            organizationDays: v.optional(vRetentionDays),
            ownDays: v.optional(vRetentionDays),
            unreadable: v.boolean(),
        }),
    )
    .query(async ({ ctx }) => {
        const { activeOrganization, userId } = ctx.user;
        const own = await readOwnRetention(ctx, userId);
        const organization = activeOrganization ? await readOrganizationRetention(ctx, userId, activeOrganization.id) : RETENTION_OFF;

        return {
            unreadable: own.kind === "unreadable" || organization.kind === "unreadable",
            ...(own.kind === "days" && { ownDays: own.days }),
            ...(organization.kind === "days" && { organizationDays: organization.days }),
        };
    });

/**
 * The caller's chats that a standing notice says will go, soonest first: where the notice leads, and where a chat can be kept. A locked
 * chat is named by its id alone. A notice that no longer stands is left out, as nothing is deleted on it.
 */
export const listScheduledArchivedChats = authQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    /** The earliest moment it can be deleted; the sweep comes by after it. */
                    deletesAt: v.number(),
                    isLocked: v.boolean(),
                    threadId: v.string(),
                    title: v.optional(v.string()),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor }, ctx }) => {
        const { userId } = ctx.user;
        const reader = retentionReader(ctx, userId, await readOwnRetention(ctx, userId));
        const announced = await ctx.db
            .query("archivedChatRetention")
            .withIndex("by_user_state_noticeAt", (q) => q.eq("userId", userId).eq("state", "announced"))
            .order("asc")
            .paginate({ cursor: cursor ?? null, numItems: SCHEDULED_ROWS_PER_CALL });
        const page: { deletesAt: number; isLocked: boolean; threadId: string; title?: string }[] = [];

        for (const { noticeAt, quietSince, threadId } of announced.page) {
            const thread = await ctx.db.get("threads", threadId);

            if (!thread || noticeAt === undefined || quietSince === undefined) {
                continue;
            }

            if (noticeState({ noticeAt, quietSince }, thread, await reader.windowOf(thread), ctx.now) === "void") {
                continue;
            }

            const isLocked = isThreadLocked(thread);

            page.push({
                deletesAt: noticeAt + RETENTION_NOTICE_MS,
                isLocked,
                threadId: threadId as string,
                ...(!isLocked && thread.title !== undefined && { title: thread.title }),
            });
        }

        return { continueCursor: announced.continueCursor, isDone: announced.isDone, page };
    });

/**
 * Keeps one of the caller's chats from ever being deleted by this, or takes that back. Keeping replaces a standing notice. After it is
 * taken back the chat has none, so it is announced again, with a new week, before it can go.
 */
export const keepArchivedChat = authMutation
    .use(rateLimit("chat/update"))
    .input({ keep: v.boolean(), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args: { keep, threadId }, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const thread = await ctx.db.get("threads", threadId);

        // The same answer for a chat that is gone and one that is someone else's.
        if (thread?.userId !== userId) {
            return throwThreadNotFound();
        }

        if (!keep && impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A kept chat cannot be released while impersonating");
        }

        const row = await readRetentionRow(ctx, threadId);

        if (row && (!keep || row.state === "announced")) {
            await ctx.db.delete("archivedChatRetention", row._id);
        }

        if (keep && row?.state !== "kept") {
            await ctx.db.insert("archivedChatRetention", { state: "kept", threadId, userId });
        }

        ctx.log.event("chat.keep_archived_chat", { keep });

        return null;
    });

/** One page of the user's retention rows, for the data export (`gdpr/steps.ts#collectConversations`), which reads pages until `isDone`. */
export const listRetentionForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ noticeAt: v.optional(v.number()), state: v.union(v.literal("announced"), v.literal("kept")), threadId: v.string() })),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db
            .query("archivedChatRetention")
            .withIndex("by_user_state_noticeAt", (q) => q.eq("userId", userId))
            .paginate({ cursor, numItems: ARCHIVED_ROWS_PER_CALL });

        return {
            continueCursor,
            isDone,
            page: page.map(({ noticeAt, state, threadId }) => {
                return { state, threadId: threadId as string, ...(noticeAt !== undefined && { noticeAt }) };
            }),
        };
    });

/** One member's archived chats of an organization that `days` would delete, as a number. Runs on the member's own shard. */
export const countMemberArchivedChats = internalQuery
    .input({
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        days: vRetentionDays,
        organizationId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), count: v.number(), isDone: v.boolean() }))
    .query(async ({ args: { cursor, days, organizationId, userId }, ctx }) => {
        const { continueCursor, isDone, threads } = await readArchivedPage(ctx, userId, cursor ?? null);
        const window = { days, since: ctx.now };
        const reader: RetentionReader = { windowOf: async (thread) => (thread.organizationId === organizationId ? window : undefined) };

        const deletable = await deletableOf(ctx, userId, reader, threads);

        return { continueCursor, count: deletable.length, isDone };
    });

/**
 * Members one preview call counts, up to twice as many in the last one, and the pages of one member's archive it reads: together the
 * calls one action makes stay bounded.
 */
const MEMBERS_PER_CALL = 20;
const PAGES_PER_MEMBER = 5;

/** Preview calls one organization can take. Members past them are not counted, and the page says so. */
const MAX_MEMBER_PAGES = 50;

/**
 * One group of the organization's members, for its owner only; `null` for anyone else. The groups are fixed and never overlap, and one
 * with fewer than `MEMBERS_PER_CALL` members joins the group before it, so no `page` a caller names counts a few members apart from the rest.
 */
export const retentionPreviewMembers = internalQuery
    .input({ organizationId: v.string().max(MAX_LENGTH.id), page: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ more: v.boolean(), userIds: v.array(v.string()) })))
    .query(async ({ args: { organizationId, page, userId }, ctx }) => {
        const caller = await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary");

        if (caller?.role !== "owner") {
            return null;
        }

        // A part of a page would start its group in the middle of another.
        if (!Number.isSafeInteger(page) || page < 0 || page >= MAX_MEMBER_PAGES) {
            throw new LunoraError("BAD_REQUEST", "Unknown page");
        }

        const start = page * MEMBERS_PER_CALL;
        // Through the group after this one: only when that one is full is this one not the last.
        const limit = start + 2 * MEMBERS_PER_CALL;
        const { page: members } = await ctx.db.member.findMany({ limit, orderBy: [{ userId: "asc" }], where: { organizationId } });
        const userIds = members.slice(start).map((member) => member.userId);

        if (members.length >= limit) {
            return { more: true, userIds: userIds.slice(0, MEMBERS_PER_CALL) };
        }

        // Fewer than a full group past the first one: they were counted with the group before.
        return { more: false, userIds: page > 0 && userIds.length < MEMBERS_PER_CALL ? [] : userIds };
    });

/**
 * What choosing `days` for the caller's active organization would delete of its members' archived chats, as one number a call: no title,
 * no member, no breakdown below {@link retentionPreviewMembers}' groups. The owner's confirm step adds the calls up, `nextPage` by
 * `nextPage`. `incomplete`: somebody could not be counted, or only in part, so the page says "at least" instead of showing a number that is
 * too low as the whole.
 */
export const previewOrganizationArchivedRetention = authAction
    .use(rateLimit("settings/update"))
    .input({ days: vRetentionDays, page: v.optional(v.number()) })
    .output(v.object({ count: v.number(), incomplete: v.boolean(), nextPage: v.optional(v.number()) }))
    .action(async ({ args: { days, page = 0 }, ctx }) => {
        const organizationId = ctx.user.activeOrganization?.id;
        const members = organizationId
            ? await ctx.runQuery(internal.chat.archive_retention.retentionPreviewMembers, {
                  organizationId,
                  page,
                  userId: ctx.user.userId,
              })
            : null;

        if (!organizationId || !members) {
            return throwForbidden("Only organization owners can see what a retention would delete");
        }

        const counted = await Promise.all(
            members.userIds.map(async (userId) => {
                let cursor: string | undefined;
                let count = 0;

                try {
                    for (let index = 0; index < PAGES_PER_MEMBER; index += 1) {
                        const read: { continueCursor: string | null; count: number; isDone: boolean } = await callOnShard(
                            internal.chat.archive_retention.countMemberArchivedChats,
                            { days, organizationId, userId, ...(cursor !== undefined && { cursor }) },
                            { shardKey: userId },
                        );

                        count += read.count;

                        if (read.isDone || read.continueCursor === null) {
                            return { complete: true, count };
                        }

                        cursor = read.continueCursor;
                    }
                } catch {
                    // One member's shard that does not answer leaves that member uncounted, not the whole preview unanswered.
                }

                return { complete: false, count };
            }),
        );
        const isLastPage = page + 1 >= MAX_MEMBER_PAGES;

        return {
            count: counted.reduce((sum, member) => sum + member.count, 0),
            incomplete: counted.some((member) => !member.complete) || (members.more && isLastPage),
            ...(members.more && !isLastPage && { nextPage: page + 1 }),
        };
    });
