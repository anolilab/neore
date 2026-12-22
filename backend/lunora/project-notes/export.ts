/**
 * The export of a project's team notes: what the person wrote. Apart from `gdpr.ts` because it reads project titles
 * (`projects/functions.ts`), which imports the project delete that imports `gdpr.ts`.
 */
import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { readableProjectTitles } from "../projects/functions";
import { EXPORT_PAGE } from "./gdpr";

/**
 * One page of the notes and decisions the user WROTE, for the data export: their own text, kind, status and dates, and the title of
 * the project while they can still read it. Notes by others are not theirs to receive. Never an id of another person.
 */
export const listProjectNotesForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    body: v.string(),
                    createdAt: v.number(),
                    decidedOn: v.optional(v.string()),
                    kind: v.union(v.literal("decision"), v.literal("note")),
                    projectId: v.string(),
                    projectTitle: v.optional(v.string()),
                    status: v.union(v.literal("active"), v.literal("retired"), v.literal("suggested")),
                    title: v.string(),
                    updatedAt: v.number(),
                    why: v.optional(v.string()),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx }) => {
        // Never "": an erased author's rows carry it, and they are nobody's export.
        if (args.userId === "") {
            return { continueCursor: null, isDone: true, page: [] };
        }

        const result = await ctx.db.projectNotes.findMany({
            consistency: "primary",
            cursor: args.cursor,
            limit: EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { authorId: args.userId },
        });
        const titles = await readableProjectTitles(ctx, [...new Set(result.page.map((row) => row.projectId))], args.userId);

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page.map((row) => {
                const title = titles.get(row.projectId);

                return {
                    body: row.body,
                    createdAt: row.createdAt,
                    kind: row.kind,
                    projectId: row.projectId as string,
                    status: row.status,
                    title: row.title,
                    updatedAt: row.updatedAt,
                    ...(row.decidedOn !== undefined && { decidedOn: row.decidedOn }),
                    ...(title !== undefined && { projectTitle: title }),
                    ...(row.why !== undefined && { why: row.why }),
                };
            }),
        };
    });
