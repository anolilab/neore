/**
 * Erasure and export of the sharing history (`sharingEvents`).
 *
 * Account erasure PSEUDONYMISES: the account's id in a row becomes `deleted-user`, and the row stays for the other people it
 * involves. That is minimisation within the 12-month retention, not erasure of the event: the item id, the time and the other party can
 * still point at a person in a small organization. A row that then names no live person (actor, subject and owner all erased, or
 * `system`) is deleted. The rows hold no name, title, e-mail address, token or text, so there is nothing else to blank.
 *
 * Budget: each call stays inside the Worker's 50 D1 statements: three reads and at most 6 rows a column at 2 statements a write.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import type { BatchResult } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { SYSTEM_ACTOR } from "./events";

const historyLogger = logger.scope("sharing-history");

/** Rows one column's pass reads and rewrites per call. */
export const ERASE_ROWS_PER_COLUMN = 6;

/** Rows one organization-erase call deletes before it schedules itself again. */
export const ORGANIZATION_ERASE_PAGE = 10;

/** Rows one page of the export reads. */
export const EXPORT_PAGE = 100;

const COLUMNS = ["actorId", "subjectId", "ownerId"] as const;

type Column = (typeof COLUMNS)[number];

const WHERE_BY_COLUMN = {
    actorId: (userId: string) => {
        return { actorId: userId };
    },
    ownerId: (userId: string) => {
        return { ownerId: userId };
    },
    subjectId: (userId: string) => {
        return { subjectId: userId };
    },
} as const satisfies Record<Column, (userId: string) => object>;

/** Whether an id still names a person: not erased, not the system. */
const namesPerson = (id: string | undefined): boolean => id !== undefined && id !== DELETED_USER_MARKER && id !== SYSTEM_ACTOR;

/**
 * One batch of the user's rows in the history, read before any write: for each column that can name them, the row's id there becomes
 * {@link DELETED_USER_MARKER}, or the row goes when no other live person is left in it. A rewritten row stops matching, so the drain ends.
 */
export const anonymiseSharingEventsBatch = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    let hasMore = false;

    for (const column of COLUMNS) {
        const where = WHERE_BY_COLUMN[column](userId);
        const { page } = await ctx.db.sharingEvents.findMany({ consistency: "primary", limit: ERASE_ROWS_PER_COLUMN, where });

        for (const row of page) {
            const others = COLUMNS.filter((other) => other !== column).map((other) => row[other]);

            if (others.some((id) => namesPerson(id))) {
                await ctx.db.patch("sharingEvents", row._id, { [column]: DELETED_USER_MARKER } as Record<Column, string>);
            } else {
                await ctx.db.delete("sharingEvents", row._id);
            }
        }

        hasMore ||= page.length >= ERASE_ROWS_PER_COLUMN;
    }

    return { hasMore };
};

/** One batch of {@link anonymiseSharingEventsBatch}, drained by the deletion workflow after the account's chats and links are gone. */
export const anonymiseSharingEvents = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => await anonymiseSharingEventsBatch(ctx, userId));

/** A deleted organization's history: a page a call, rescheduled while a full page was read. Safe to run twice. */
export const eraseSharingEventsOfOrganization = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page } = await ctx.db.sharingEvents.findMany({ consistency: "primary", limit: ORGANIZATION_ERASE_PAGE, where: { organizationId } });

        for (const row of page) {
            await ctx.db.delete("sharingEvents", row._id);
        }

        if (page.length >= ORGANIZATION_ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.sharing_history.gdpr.eraseSharingEventsOfOrganization, { organizationId });
        }

        return null;
    });

/** A deleted project's history: a page a call, rescheduled while a full page was read. Safe to run twice. */
export const eraseSharingEventsOfProject = internalMutation
    .input({ projectId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { projectId }, ctx }) => {
        const { page } = await ctx.db.sharingEvents.findMany({ consistency: "primary", limit: ORGANIZATION_ERASE_PAGE, where: { projectId } });

        for (const row of page) {
            await ctx.db.delete("sharingEvents", row._id);
        }

        if (page.length >= ORGANIZATION_ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.sharing_history.gdpr.eraseSharingEventsOfProject, { projectId });
        }

        return null;
    });

/** Queues {@link eraseSharingEventsOfOrganization} from better-auth's delete route. Never throws: the 12-month sweep is the backstop. */
export const queueOrganizationSharingEventsErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.sharing_history.gdpr.eraseSharingEventsOfOrganization, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        historyLogger.error("Queueing a deleted organization's sharing history removal failed", { error, organizationId });
    }
};

/**
 * One page of the rows where the user is the actor (`role: "actor"`) or the subject, for the data export. The other person is only
 * "another member": their name is not the user's to receive. A row where the user is both is exported once, as the actor. Never an id
 * of another person, a title, an address or a token.
 */
export const listSharingEventsForExport = internalQuery
    .input({
        cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
        role: v.union(v.literal("actor"), v.literal("subject")),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    at: v.number(),
                    itemId: v.string(),
                    itemKind: v.string(),
                    kind: v.string(),
                    levelFrom: v.optional(v.string()),
                    levelTo: v.optional(v.string()),
                    otherParty: v.optional(v.literal("another member")),
                    role: v.union(v.literal("actor"), v.literal("subject")),
                    viaAdmin: v.optional(v.boolean()),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx }) => {
        const result = await ctx.db.sharingEvents.findMany({
            consistency: "primary",
            cursor: args.cursor,
            limit: EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: args.role === "actor" ? { actorId: args.userId } : { subjectId: args.userId },
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page
                .filter((row) => args.role === "actor" || row.actorId !== args.userId)
                .map((row) => {
                    const other = args.role === "actor" ? row.subjectId : row.actorId;

                    return {
                        at: row.at,
                        itemId: row.itemId,
                        itemKind: row.itemKind,
                        kind: row.kind,
                        role: args.role,
                        ...(row.levelFrom !== undefined && { levelFrom: row.levelFrom }),
                        ...(row.levelTo !== undefined && { levelTo: row.levelTo }),
                        ...(namesPerson(other) && other !== args.userId && { otherParty: "another member" as const }),
                        ...(row.viaAdmin === true && { viaAdmin: true }),
                    };
                }),
        };
    });
