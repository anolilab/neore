import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { authQuery } from "../lib/crpc";
import { inBatches } from "../lib/id-batches";
import { MAX_LENGTH } from "../lib/validators";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_DEVICES_PER_USER } from "../devices/lib/constants";
import { readableProjectRows } from "../projects/functions";
import { forViewer } from "../projects/machine-location";
import { ARCHIVED_SEARCH_MAX_QUERY, archivedPageSize, archivedQueryTerms, matchesArchivedQuery } from "./archived-threads-logic";

/** The most host sessions one read of a batch of chats takes: a chat opens one per clear or switch. Past it, the rest are neither shown nor searched. */
const SESSIONS_PER_READ = 1000;

/** One archived chat as the Settings list shows it. A locked chat is a stub, as in every list: its id, when it was archived, and the lock. */
const vArchivedThreadRow = v.object({
    archivedAt: v.optional(v.number()),
    computerName: v.optional(v.string()),
    folder: v.optional(v.string()),
    /** The person kept it from the deletion of old archived chats (`archive-retention.ts`). */
    isKept: v.optional(v.boolean()),
    isLocked: v.boolean(),
    projectTitle: v.optional(v.string()),
    threadId: v.string(),
    title: v.optional(v.string()),
});

/** The projects the page's chats sit in that `userId` may read, as they may see them (an owner's folder and computer are theirs alone). */
const readProjects = async (ctx: QueryCtx, userId: string, ids: ReadonlyArray<Id<"projects">>) => {
    const { rows } = await readableProjectRows(ctx, ids, userId, { measure: false });

    return new Map(rows.map((project) => [project._id, forViewer(project, userId)] as const));
};

/** Which of the page's chats ran on a computer: their sessions, by thread. Only host-run chats have one. */
const readSessions = async (ctx: Pick<QueryCtx, "db">, userId: string, ids: ReadonlyArray<Id<"threads">>) => {
    const pages = await Promise.all(
        inBatches(ids).map(async (batch) => await ctx.db.acpSessions.findMany({ limit: SESSIONS_PER_READ, where: { threadId: { in: batch }, userId } })),
    );
    const byThread = new Map<string, Doc<"acpSessions">[]>();
    const sessions = pages.flatMap(({ page }) => page);

    for (const session of sessions) {
        byThread.set(session.threadId, [...(byThread.get(session.threadId) ?? []), session]);
    }

    return byThread;
};

/**
 * The caller's archived chats, walked newest created first within each `deleted` value (a chat restored from the trash carries
 * `false` and leads; one never trashed has none), each page ordered by when it was archived, optionally narrowed by a search over
 * the title, the project's name, the folder and the computer's name.
 *
 * Bounded by design: one call reads at most `ARCHIVED_PAGE_MAX` archived rows from the `by_user_and_status` walk (one statement,
 * in the index's own order, so no sort of the whole archive), then the projects (one D1 statement per 90, and the caller's
 * memberships for projects of other people), the host sessions and the kept marks (one read per 90 each) of exactly those rows,
 * and the caller's few devices. A match is decided in memory, so a search over a long archive is a walk of such pages: `continueCursor` and `isDone`
 * say whether older archived chats were left unread, and `scanned` how many this call looked at.
 */
export const listArchivedThreads = authQuery
    .input({
        paginationOpts: v.optional(v.object({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), numItems: v.number() })),
        query: v.optional(v.string().max(ARCHIVED_SEARCH_MAX_QUERY)),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(vArchivedThreadRow),
            scanned: v.number(),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const terms = archivedQueryTerms(args.query);
        const limit = archivedPageSize(args.paginationOpts?.numItems);
        // `by_user_and_status` with every key the same way, which the index serves as it is stored; a mixed order makes D1 sort
        // every archived row before it takes a page. Chats in the trash are stepped over in the index, never returned.
        const threads = await ctx.db.threads.findMany({
            cursor: args.paginationOpts?.cursor ?? null,
            limit,
            orderBy: [{ status: "desc" }, { deleted: "desc" }, { _creationTime: "desc" }],
            where: { OR: [{ deleted: { isNull: true } }, { deleted: false }], status: "archived", userId },
        });
        // A chat whose delete has started is gone from every list.
        const live = threads.page.filter((thread) => thread.deletingAt === undefined && thread.isTemporary !== true);
        const open = live.filter((thread) => !isThreadLocked(thread));
        const projectIds = [...new Set(open.flatMap((thread) => (thread.projectId === undefined ? [] : [thread.projectId])))];
        const hostIds = open.filter((thread) => thread.runner === "host").map((thread) => thread._id);
        const [projects, sessions, devices, retention] = await Promise.all([
            readProjects(ctx, userId, projectIds),
            readSessions(ctx, userId, hostIds),
            ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, where: { userId } }),
            Promise.all(
                inBatches(live.map((thread) => thread._id)).map(
                    async (batch) => await ctx.db.archivedChatRetention.findMany({ limit: batch.length, where: { state: "kept", threadId: { in: batch } } }),
                ),
            ),
        ]);
        const keptIds = new Set(retention.flatMap(({ page }) => page.map((row) => row.threadId as string)));
        const deviceNames = new Map(devices.page.map((device) => [device._id as string, device.name] as const));

        const rows = live.flatMap((thread) => {
            // Nothing a locked chat holds or where it sits is compared or returned: a search cannot tell any of it from a guess.
            if (isThreadLocked(thread)) {
                return terms.length > 0
                    ? []
                    : [
                          {
                              ...(thread.archivedAt !== undefined && { archivedAt: thread.archivedAt }),
                              ...(keptIds.has(thread._id) && { isKept: true }),
                              isLocked: true,
                              threadId: thread._id as string,
                          },
                      ];
            }

            const project = thread.projectId === undefined ? undefined : projects.get(thread.projectId);
            const threadSessions = sessions.get(thread._id as string) ?? [];
            const folders = [project?.path, ...threadSessions.map((session) => session.folderLabel)].filter((folder): folder is string => folder !== undefined);
            const computers = [project?.machineId, ...threadSessions.map((session) => session.deviceId)]
                .map((deviceId) => (deviceId === undefined ? undefined : deviceNames.get(deviceId as string)))
                .filter((name): name is string => name !== undefined);

            if (!matchesArchivedQuery({ computers, folders, projectTitle: project?.title, title: thread.title }, terms)) {
                return [];
            }

            return [
                {
                    ...(thread.archivedAt !== undefined && { archivedAt: thread.archivedAt }),
                    ...(computers[0] !== undefined && { computerName: computers[0] }),
                    ...(folders[0] !== undefined && { folder: folders[0] }),
                    ...(keptIds.has(thread._id) && { isKept: true }),
                    isLocked: false,
                    ...(project !== undefined && { projectTitle: project.title }),
                    threadId: thread._id as string,
                    ...(thread.title !== undefined && { title: thread.title }),
                },
            ];
        });

        // Within the page, what was archived most recently leads.
        rows.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));

        return { continueCursor: threads.continueCursor, isDone: threads.isDone, page: rows, scanned: threads.page.length };
    });
