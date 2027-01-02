/**
 * The sweep behind `chat/archive-retention.ts`: it announces archived chats that are due, and deletes the announced ones a week later.
 * Off unless the person or an organization's owner turned it on. Runs in the shard's housekeeping (`lib/shard-housekeeping.ts`).
 *
 * Two steps that never meet in one transaction:
 *
 * 1. {@link sweepArchivedChats} finds chats that are due, writes ONE notice with their number, and in the same transaction one
 *    `announced` row per chat. A notice that was not written leaves no row, and a chat without a row is never deleted. At most one
 *    notice a day; what one leaves out is announced by the next, with a week of its own.
 * 2. {@link deleteAnnouncedChat}, a job of its own per chat, deletes one. It asks every rule again: first the global rows, then this
 *    shard's, and it starts the delete in the transaction that read them, so a pin, a message or the setting switched off since the
 *    scan wins.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { cancelModelRequests, modelRequestInFlight } from "../agent/model-requests";
import { beginThreadDelete, removeThreadRelationship } from "../agent/threads";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimOnce } from "../lib/claim-once";
import { currentUserShard } from "../lib/shard-context";
import { deleteThreadShardRoutes } from "../lib/shard-routes";
import { MAX_LENGTH } from "../lib/validators";
import { notify } from "../notifications/notify";
import { dueOf, notKeptOf, readArchivedPage } from "./archive-retention";
import { noticeState, quietSince, RETENTION_NOTICE_MS, RETENTION_OFF, retentionWindowOf } from "./lib/archive-retention-logic";
import {
    hasOrganizationRetention,
    keptByOthers,
    keptHere,
    readAutomationThreadIds,
    readOrganizationRetention,
    readOwnRetention,
    type RetentionReader,
    retentionReader,
} from "./lib/archive-retention-store";

const HOUR_MS = 60 * 60 * 1000;

/** Chats one sweep deletes. The rest wait for the next one, an hour later. */
export const RETENTION_DELETE_BATCH = 20;

/** Time between the delete jobs of one sweep, so a batch of long chats does not land on the shard at once. */
const DELETE_SPACING_MS = 5000;

/** Chats whose week is over that one sweep looks at, to pick the batch from. */
const RIPE_READ = 200;

/** Chats one notice announces. */
export const RETENTION_ANNOUNCE_BATCH = 200;

/**
 * Archived rows one scan reads before it goes on in a job of its own. A page is one read of up to 90 ids for each `.global()` table asked
 * (invites, grants, snapshots, projects), so three pages, two statements for each organization and the notice stay inside the 50 of one call.
 */
const SCAN_PAGES = 3;
const SCAN_PAGE_ROWS = 90;
const SCAN_PAUSE_MS = 10_000;

/** One scan of the archive, and so one notice at most, in this long. Under a day: a quiet shard is visited once every 24 hours. */
const SCAN_INTERVAL_MS = 23 * HOUR_MS;

/** Where the notice leads: the archived chats in Settings, with what is announced, "keep" on each, and the setting itself. */
export const RETENTION_NOTICE_LINK = "/dashboard/settings/chat/archived";

const DELETE_SCOPE = "archived-retention-delete";
const SCAN_SCOPE = "archived-retention-scan";

/** Hands the chats whose week is over to a job each, at most a batch of them an hour. The job decides; this only finds candidates. */
const scheduleDeletes = async (ctx: MutationCtx, userId: string): Promise<number> => {
    const ripe = await ctx.db
        .query("archivedChatRetention")
        .withIndex("by_user_state_noticeAt", (q) =>
            q
                .eq("userId", userId)
                .eq("state", "announced")
                .lte("noticeAt", ctx.now - RETENTION_NOTICE_MS),
        )
        .order("asc")
        .take(RIPE_READ);

    if (ripe.length === 0 || !(await claimOnce(ctx, DELETE_SCOPE, userId, HOUR_MS))) {
        return 0;
    }

    const batch = ripe.toSorted((left, right) => (left.deleteTriedAt ?? 0) - (right.deleteTriedAt ?? 0)).slice(0, RETENTION_DELETE_BATCH);

    for (const [index, row] of batch.entries()) {
        await ctx.db.patch("archivedChatRetention", row._id, { deleteTriedAt: ctx.now });
        await ctx.scheduler.runAfter(index * DELETE_SPACING_MS, internal.chat.archive_retention_sweep.deleteAnnouncedChat, {
            rowId: row._id,
            threadId: row.threadId,
        });
    }

    return batch.length;
};

/** The chats of `threads` that no standing notice covers yet. A void notice is thrown away here, so its chat can be announced again. */
const withoutNotice = async (ctx: MutationCtx, threads: ReadonlyArray<Doc<"threads">>, reader: RetentionReader): Promise<Doc<"threads">[]> => {
    const open: Doc<"threads">[] = [];

    for (const thread of threads) {
        const row = await ctx.db
            .query("archivedChatRetention")
            .withIndex("by_threadId", (q) => q.eq("threadId", thread._id))
            .first();

        if (!row) {
            open.push(thread);
            continue;
        }

        if (row.state !== "announced") {
            continue;
        }

        const stands =
            row.noticeAt !== undefined &&
            row.quietSince !== undefined &&
            noticeState({ noticeAt: row.noticeAt, quietSince: row.quietSince }, thread, await reader.windowOf(thread), ctx.now) !== "void";

        if (!stands) {
            await ctx.db.delete("archivedChatRetention", row._id);
            open.push(thread);
        }
    }

    return open;
};

/**
 * Writes the notice for `threads`, then their rows. Nothing is written when the notice is not: no notice, no delete. `scanAt` names the
 * scan, so one of its jobs delivered twice writes no second notice.
 */
const announce = async (ctx: MutationCtx, userId: string, scanAt: number, threads: ReadonlyArray<Doc<"threads">>): Promise<number> => {
    const notificationId = await notify(ctx, {
        dedupeKey: `archived-chats:${String(scanAt)}`,
        link: RETENTION_NOTICE_LINK,
        title: String(threads.length),
        type: "archived_chats",
        userId,
    });

    if (notificationId === null) {
        return 0;
    }

    for (const thread of threads) {
        await ctx.db.insert("archivedChatRetention", {
            noticeAt: ctx.now,
            notificationId,
            quietSince: quietSince(thread),
            state: "announced",
            threadId: thread._id,
            userId,
        });
    }

    return threads.length;
};

/** Looks for due chats from `cursor` on, and announces what it finds. An archive with none in the pages it reads goes on in a job. */
const announceDue = async (ctx: MutationCtx, userId: string, scanAt: number, cursor: string | null): Promise<number> => {
    const reader = retentionReader(ctx, userId, await readOwnRetention(ctx, userId));
    const found: Doc<"threads">[] = [];
    let from = cursor;

    for (let page = 0; page < SCAN_PAGES; page += 1) {
        const { continueCursor, isDone, threads } = await readArchivedPage(ctx, userId, from, SCAN_PAGE_ROWS);

        found.push(...(await notKeptOf(ctx, userId, await withoutNotice(ctx, await dueOf(ctx, reader, threads), reader))));

        if (isDone || continueCursor === null || found.length >= RETENTION_ANNOUNCE_BATCH) {
            from = null;
            break;
        }

        from = continueCursor;
    }

    if (found.length > 0) {
        return await announce(ctx, userId, scanAt, found.slice(0, RETENTION_ANNOUNCE_BATCH));
    }

    if (from !== null) {
        await ctx.scheduler.runAfter(SCAN_PAUSE_MS, internal.chat.archive_retention_sweep.continueArchivedScan, { cursor: from, scanAt });
    }

    return 0;
};

/** Whether anything could give one of the person's chats a window. Asked before the archive is read, so a person with none costs next to nothing. */
const hasAnyWindow = async (ctx: MutationCtx, userId: string): Promise<boolean> => {
    const own = await readOwnRetention(ctx, userId);

    return own.kind === "days" || (own.kind === "off" && (await hasOrganizationRetention(ctx, userId)));
};

/** The housekeeping entry: deletes at most once an hour, and a look for chats to announce at most once a day. */
export const sweepArchivedChats = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (!userId || (await isAccountDeletionUnderway(ctx, userId))) {
            return null;
        }

        const scheduled = await scheduleDeletes(ctx, userId);
        const isScanDue = await claimOnce(ctx, SCAN_SCOPE, userId, SCAN_INTERVAL_MS);
        const announced = isScanDue && (await hasAnyWindow(ctx, userId)) ? await announceDue(ctx, userId, ctx.now, null) : 0;

        if (scheduled > 0 || announced > 0) {
            ctx.log.event("chat.archived_retention_sweep", { announced, scheduled });
        }

        return null;
    });

/** Goes on with a scan that found nothing to announce in the pages it read. */
export const continueArchivedScan = internalMutation
    .input({ cursor: v.string().max(MAX_LENGTH.cursor), scanAt: v.number() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        if (userId && !(await isAccountDeletionUnderway(ctx, userId))) {
            const announced = await announceDue(ctx, userId, args.scanAt, args.cursor);

            if (announced > 0) {
                ctx.log.event("chat.archived_retention_sweep", { announced, scheduled: 0 });
            }
        }

        return null;
    });

/**
 * Deletes one announced chat, or finds a reason not to. Everything is asked here, whatever the sweep saw:
 *
 * - the row is still there, `announced`, for this chat and this person;
 * - who the chat is shared with, its project and the organization's policy, from the primary;
 * - then, read last and only from this shard: the setting, the chat's own row, the notice, and every row that keeps a chat.
 *
 * The delete starts in this same transaction, and an error in it takes everything back: the chat stays, and the next sweep asks again. A
 * reason to keep the chat also removes the row, so the chat needs a new notice and a new week before it can go.
 */
export const deleteAnnouncedChat = internalMutation
    .input({ rowId: v.id("archivedChatRetention"), threadId: v.id("threads") })
    .output(v.union(v.literal("deleted"), v.literal("kept"), v.literal("later")))
    .mutation(async ({ args: { rowId, threadId }, ctx }) => {
        const userId = currentUserShard();
        const seen = await ctx.db.get("threads", threadId);

        if (!userId || !seen || seen.userId !== userId) {
            return "kept";
        }

        // Global rows first: these reads leave the shard, so other writes can land meanwhile.
        const [others, organization] = await Promise.all([
            keptByOthers(ctx, [seen]),
            seen.organizationId ? readOrganizationRetention(ctx, userId, seen.organizationId) : RETENTION_OFF,
        ]);

        // From here on only this shard is read, up to the first write of the delete.
        const [row, thread, own, automations, underway] = await Promise.all([
            ctx.db.get("archivedChatRetention", rowId),
            ctx.db.get("threads", threadId),
            readOwnRetention(ctx, userId),
            readAutomationThreadIds(ctx, userId),
            isAccountDeletionUnderway(ctx, userId),
        ]);

        if (row?.state !== "announced" || row.threadId !== threadId || row.userId !== userId || row.noticeAt === undefined || row.quietSince === undefined) {
            return "kept";
        }

        // Moved to another organization while the globals were read: that one's policy was not asked.
        const sameSpace = thread?.organizationId === seen.organizationId && thread?.projectId === seen.projectId;
        const window = sameSpace ? retentionWindowOf(own, organization) : undefined;
        const state = thread ? noticeState({ noticeAt: row.noticeAt, quietSince: row.quietSince }, thread, window, ctx.now) : "void";

        if (state === "waiting") {
            return "later";
        }

        if (!thread || state === "void" || underway || others.has(threadId) || (await keptHere(ctx, thread, automations))) {
            await ctx.db.delete("archivedChatRetention", rowId);

            return "kept";
        }

        // The delete refuses while a model request is being sent for the chat: the next sweep tries again.
        if ((await modelRequestInFlight(ctx, threadId)) !== null) {
            return "later";
        }

        await cancelModelRequests(ctx, threadId);

        await ctx.db.delete("archivedChatRetention", rowId);
        await beginThreadDelete(ctx, threadId);

        // As the person's own delete does (`chat/functions.ts#deleteThread`): the branch link and the share routes go with the chat, and the
        // delete is on record.
        await removeThreadRelationship(ctx, threadId);
        await ctx.db.insert("documentHistory", {
            attribution: { action: "delete", source: "retention" },
            // The column takes no `null`; readers check `isDeleted` (`lib/document-history.ts`).
            doc: {},
            documentId: threadId,
            isDeleted: true,
            oldDoc: thread,
            organizationId: thread.organizationId,
            tableName: "threads",
            ts: ctx.now,
            userId,
        });
        await deleteThreadShardRoutes(ctx, thread, threadId);

        ctx.log.event("chat.archived_retention_delete", { days: window?.days });

        return "deleted";
    });
