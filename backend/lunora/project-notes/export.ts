/**
 * The export of a project's team notes: what the person wrote. Apart from `gdpr.ts` because it reads project titles
 * (`projects/functions.ts`), which imports the project delete that imports `gdpr.ts`.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalQuery } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { readableProjectTitles } from "../projects/functions";
import { EXPORT_PAGE } from "./gdpr";

/** Where a run's team notes are stored for the export file: under its browser prefix, deleted with the browser pages. */
export const projectNotesExportKey = (prefix: string): string => `${prefix}project-notes.json`;

/**
 * The most the stored section can be. A row is at most about 2 KB with its fields, so this holds several thousand notes a person
 * wrote; past it the write fails and so does the export, which never completes with some left out.
 */
export const PROJECT_NOTES_EXPORT_MAX_BYTES = 16 * 1024 * 1024;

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

/**
 * The notes the user wrote, every page read here and stored at `key` as one object for the export file (`gdpr/steps.ts#generateExportFile`):
 * retired rows stay in the table, so what a person wrote is not bounded by the caps on active rows and can pass what a workflow step's
 * result or the file step's dispatch body carries; only whether anything was stored goes back. As `skills/gdpr.ts#storeLearnedSkillsExport`:
 * nothing is stored once the run has stopped.
 */
export const storeProjectNotesExport = internalAction
    .input({ key: v.string(), runKey: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ stored: v.boolean() }))
    .action(async ({ args: { key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The team notes belong under the user's own export prefix");
        }

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const rows: unknown[] = [];
        let cursor: string | null = null;

        for (;;) {
            const result: { continueCursor: string | null; isDone: boolean; page: unknown[] } = await ctx.runQuery(
                internal.project_notes.export.listProjectNotesForExport,
                { cursor, userId },
            );

            rows.push(...result.page);

            if (result.isDone) {
                break;
            }

            cursor = result.continueCursor;
        }

        if (rows.length === 0) {
            return { stored: false };
        }

        const blob = new Blob([JSON.stringify(rows)], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: PROJECT_NOTES_EXPORT_MAX_BYTES,
            }),
        );
        // A run that stopped while the object was written leaves none behind.
        await stopIfRunStopped();

        return { stored: true };
    });
