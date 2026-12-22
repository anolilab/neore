/**
 * Background work of the team notes that is not erasure.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";

/** Rows one re-stamp call rewrites: 1 project read + 1 page read + 2 per patch = 22 of the invocation's 50 `.global()` statements. */
const RESTAMP_PAGE = 10;

/**
 * Rewrites the organization copy of a project's notes after the owner turned the notes on for a project that moved: a page a call,
 * rescheduled while a full page was found. Idempotent: a rewritten row stops matching, and a project that moved again meanwhile
 * is left to the call that move queued.
 */
export const restampProjectNotes = internalMutation
    .input({
        organizationId: v.string().max(MAX_LENGTH.id),
        previousOrganizationId: v.string().max(MAX_LENGTH.id),
        projectId: v.id("projects"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const project = await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: args.projectId } });

        if (project === null || project.organizationId !== args.organizationId) {
            return null;
        }

        const { page } = await ctx.db.projectNotes.findMany({
            consistency: "primary",
            limit: RESTAMP_PAGE,
            where: { organizationId: args.previousOrganizationId, projectId: args.projectId },
        });

        for (const row of page) {
            await ctx.db.patch("projectNotes", row._id, { organizationId: args.organizationId });
        }

        if (page.length >= RESTAMP_PAGE) {
            await ctx.scheduler.runAfter(0, internal.project_notes.jobs.restampProjectNotes, args);
        }

        return null;
    });
