/**
 * Erasure and export of a project's team notes (`projectNotes`, `projectNoteState`, `projectNoteGrants`).
 *
 * What happens to the notes:
 *
 * - A project is deleted, or its owner's account is: the project's notes, grants and state row all go. A project delete marks the
 *   state row (`deletingAt`), deletes the project, then queues {@link eraseProjectNotes}; a daily sweep finishes one a failure
 *   left. An owner's erasure removes every row of theirs by `ownerId` once no project of theirs is left.
 * - A member's account is erased: their pending suggestions, the notes and decisions they wrote that are retired, and their grants
 *   are deleted, text included; their accepted notes and decisions stay with the text, their id replaced by "" and `authorGone`
 *   set (a reader sees "a former member"). The text may name the person, which is why an author can retire their own notes at
 *   any time before leaving: retiring one pulls it from every reader, and erasing the account removes it.
 *
 * Budget: every call stays inside the Worker's 50 `.global()` statements, planned at 25 or fewer: a page read (1) and at most
 * {@link ERASE_PAGE} rows at 2 statements a write or delete, after at most five empty reads of earlier phases.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import type { BatchResult } from "../gdpr/batch";
import { RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { logger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { DELETION_MARKER_TTL_MS } from "../projects/repositories";
import { teamNotesCacheName } from "./cache";

const noteLogger = logger.scope("project-notes");

/** Rows one erase call deletes or rewrites. */
export const ERASE_PAGE = 10;

/** State rows one sweep page looks at: 1 read + 5 x (project read + at most a guarded patch of 3) = 21. */
const SWEEP_PAGE = 5;

/** Rows one page of the export reads. */
export const EXPORT_PAGE = 50;

/**
 * Marks the state row of a project whose delete is about to remove the project row: writes refuse from then on, and a sweep
 * finishes the erase when the delete fails after the row went. Returns whether it marked one: nothing to mark means the project
 * never had team notes, and the delete queues no erase.
 */
export const markProjectNotesErasing = async (ctx: MutationCtx, projectId: Id<"projects">): Promise<boolean> => {
    const state = await ctx.db.projectNoteState.findFirst({ consistency: "primary", where: { projectId } });

    if (state === null) {
        return false;
    }

    await ctx.db.patch("projectNoteState", state._id, { deletingAt: ctx.now });

    return true;
};

type Scope = { projectId: Id<"projects"> } | { ownerId: string };

/** One page of the rows of `scope`: notes first, then grants, then the state row. `hasMore` is false once all are gone. */
const erasePage = async (ctx: MutationCtx, scope: Scope): Promise<BatchResult> => {
    const notes = await ctx.db.projectNotes.findMany({ consistency: "primary", limit: ERASE_PAGE, where: scope });

    if (notes.page.length > 0) {
        for (const row of notes.page) {
            await ctx.db.delete("projectNotes", row._id);
        }

        return { hasMore: true };
    }

    const grants = await ctx.db.projectNoteGrants.findMany({ consistency: "primary", limit: ERASE_PAGE, where: scope });

    if (grants.page.length > 0) {
        for (const row of grants.page) {
            await ctx.db.delete("projectNoteGrants", row._id);
        }

        return { hasMore: true };
    }

    const states = await ctx.db.projectNoteState.findMany({ consistency: "primary", limit: ERASE_PAGE, where: scope });

    // A run's cached copies of the text go before the state rows that name their projects (`load.ts`).
    if (states.page.length > 0) {
        const cached = await ctx.db.actionCache.findMany({
            limit: ERASE_PAGE,
            where: { name: { in: states.page.map((row) => teamNotesCacheName(row.projectId)) } },
        });

        if (cached.page.length > 0) {
            for (const row of cached.page) {
                await ctx.db.delete("actionCache", row._id);
            }

            return { hasMore: true };
        }
    }

    for (const row of states.page) {
        await ctx.db.delete("projectNoteState", row._id);
    }

    return { hasMore: states.page.length > 0 };
};

/** One page of the notes, grants and state of a deleted project, rescheduled until nothing is left. Safe to run twice. */
export const eraseProjectNotes = internalMutation
    .input({ projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args: { projectId }, ctx }) => {
        // A project that is still there is not erased: a delete that failed after queueing this would otherwise leave a live project
        // with no notes. Its state row is unmarked by the sweep.
        if (await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: projectId } })) {
            return null;
        }

        const { hasMore } = await erasePage(ctx, { projectId });

        if (hasMore) {
            await ctx.scheduler.runAfter(0, internal.project_notes.gdpr.eraseProjectNotes, { projectId });
        }

        return null;
    });

/**
 * One batch of the user's rows, drained by the deletion workflow once their projects are gone. In order: everything of the
 * projects they owned (by `ownerId`), their own grants, then the notes they wrote in other people's projects, each page of which
 * is a few reads and at most {@link ERASE_PAGE} writes. A suggestion and a retired row are deleted; an accepted note keeps its text with the author
 * link set to "", the value `authorGone` rows already hold. `updatedById` and `retiredById` are cleared on
 * the same row when they name the user: in a project the user does not own, only an author changes or retires their own note,
 * and the owner's rows are deleted above.
 */
export const eraseProjectNotesForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const owned = await erasePage(ctx, { ownerId: userId });

    if (owned.hasMore) {
        return { hasMore: true };
    }

    const grants = await ctx.db.projectNoteGrants.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { userId } });

    if (grants.page.length > 0) {
        for (const row of grants.page) {
            await ctx.db.delete("projectNoteGrants", row._id);
        }

        return { hasMore: true };
    }

    const written = await ctx.db.projectNotes.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { authorId: userId } });

    for (const row of written.page) {
        if (row.status === "suggested" || row.status === "retired") {
            await ctx.db.delete("projectNotes", row._id);
        } else {
            await ctx.db.patch("projectNotes", row._id, {
                authorGone: true,
                authorId: "",
                ...(row.updatedById === userId && { updatedById: "" }),
                ...(row.retiredById === userId && { retiredById: "" }),
            });
        }
    }

    return { hasMore: written.page.length > 0 };
};

/** One batch of {@link eraseProjectNotesForUser}, a step of the deletion workflow. */
export const deleteUserProjectNotes = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => await eraseProjectNotesForUser(ctx, userId));

/**
 * Daily backstop for a project delete that failed after marking: a state row marked longer than a delete can take is unmarked
 * while its project is there (the delete failed before the row went), and its notes erased once the project is gone. A project
 * that cannot be read keeps its rows. One page per run; the next is scheduled.
 */
export const sweepUnfinishedProjectNoteErasures = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const page = await ctx.db.projectNoteState.findMany({
            consistency: "primary",
            cursor: args.cursor ?? null,
            limit: SWEEP_PAGE,
            where: { deletingAt: { gt: 0, lt: ctx.now - DELETION_MARKER_TTL_MS } },
        });
        let queued = 0;

        for (const row of page.page) {
            let project: Doc<"projects"> | null;

            try {
                project = await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: row.projectId } });
            } catch (error) {
                noteLogger.error("Reading a project during the team notes sweep failed; its notes are kept", { error, projectId: row.projectId });

                continue;
            }

            if (project) {
                await ctx.db.patchIf("projectNoteState", row._id, { patch: { deletingAt: 0 }, where: { deletingAt: row.deletingAt ?? null } });
            } else {
                await ctx.scheduler.runAfter(0, internal.project_notes.gdpr.eraseProjectNotes, { projectId: row.projectId });
                queued += 1;
            }
        }

        if (queued > 0) {
            noteLogger.info("Queued the erasure of the team notes of deleted projects", { queued });
        }

        if (!page.isDone && page.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.project_notes.gdpr.sweepUnfinishedProjectNoteErasures, { cursor: page.continueCursor });
        }

        return null;
    });

/**
 * One page of what the person set or was given for a project's team notes, for the export's records (`gdpr/records-section.ts`): the
 * level, the project, the organization and when, with `role` saying whether they are the project's owner (they set it for a member) or the
 * member it was set for. Never the other person's id: an owner's list does not name the members. A grant of `hidden` that was set for the
 * person is left out: hiding a project's notes from a member includes hiding that the project has any (the notes' own `hidden` rule), and an
 * export must not say so.
 */
export const collectProjectNoteGrantsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.projectNoteGrants.findMany({
            ...(cursor !== undefined && cursor !== null && { cursor }),
            limit: RECORD_PAGE_ROWS,
            where: { OR: [{ ownerId: userId }, { level: { ne: "hidden" }, userId }] },
        });

        return {
            cursor: page.isDone ? null : (page.continueCursor ?? null),
            rows: page.page.map((row) => {
                return {
                    id: row._id,
                    level: row.level,
                    organizationId: row.organizationId,
                    projectId: row.projectId,
                    role: row.ownerId === userId ? "owner" : "member",
                    updatedAt: row.updatedAt,
                };
            }),
        };
    });
