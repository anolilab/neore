/**
 * Background work of the team notes that is not erasure.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { bumpNoteRevision } from "./notes";

/**
 * Rows one re-stamp call reads and rewrites: 1 project read + 1 page read + 2 per patch, and on the last page the state read and
 * the revision's bump = 24 of the invocation's 50 `.global()` statements.
 */
const RESTAMP_PAGE = 9;

/**
 * Rewrites the organization copy of a project's notes after the owner turned the notes on for a project that moved: a page of the
 * project's rows a call, in order, rescheduled with the cursor while the page was full, and the revision moved once the last is
 * done: what a run or a paired computer was told meanwhile lacked the rows still to come. A row whose copy already is the project's is
 * left alone, so it is idempotent and also finishes rows an earlier, cut-short re-stamp left behind a second move. A project that
 * moved again meanwhile is left to the call that move queued.
 */
export const restampProjectNotes = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), organizationId: v.string().max(MAX_LENGTH.id), projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const project = await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: args.projectId } });

        if (project === null || project.organizationId !== args.organizationId) {
            return null;
        }

        const page = await ctx.db.projectNotes.findMany({
            consistency: "primary",
            cursor: args.cursor ?? null,
            limit: RESTAMP_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { projectId: args.projectId },
        });

        for (const row of page.page) {
            if (row.organizationId !== args.organizationId) {
                await ctx.db.patch("projectNotes", row._id, { organizationId: args.organizationId });
            }
        }

        if (!page.isDone && page.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.project_notes.jobs.restampProjectNotes, { ...args, cursor: page.continueCursor });

            return null;
        }

        const state = await ctx.db.projectNoteState.findFirst({ consistency: "primary", where: { projectId: args.projectId } });

        if (state !== null) {
            await bumpNoteRevision(ctx, state);
        }

        return null;
    });
