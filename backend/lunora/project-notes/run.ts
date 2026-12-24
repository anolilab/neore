/**
 * The two reads a run makes of a project's team notes (`load.ts` is the action side): whether the people the turn is for may read
 * them and at which revision, then, only when that revision is not cached, the active rows.
 *
 * Statements: a project with no switch on costs 1 (the state row), which is every project that never used the notes. An owner's
 * run costs 4, a member's 7, plus one cache read; a miss adds one page of at most 121 rows and the cache write.
 */
import { v } from "lunorash/server";

import { internalQuery, type QueryCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { MAX_LENGTH } from "../lib/validators";
import { noteAccessOf } from "./access";
import { MAX_ACTIVE_NOTES } from "./limits";
import { dayOf } from "./text";

/** Whether `userId` may read the notes of the project right now: switched on, readable, and not hidden from them. */
const mayRead = async (ctx: QueryCtx, projectId: Id<"projects">, userId: string) => {
    const access = await noteAccessOf(ctx, projectId, userId);

    return access !== null && access.serving && (access.manage || access.level !== "hidden") ? access : null;
};

/**
 * What a run of `userId` in the project may read, or `null`. A turn someone else started (`startedBy`, a collaborator's turn
 * resumed as the owner) is given notes only when that person may read them too, and labelled as they would see them.
 */
export const getTeamNotesKeyForRun = internalQuery
    .input({ projectId: v.id("projects"), startedBy: v.optional(v.string().max(MAX_LENGTH.id)), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ organizationId: v.string(), ownerId: v.string(), readerId: v.string(), revision: v.number() })))
    .query(async ({ args: { projectId, startedBy, userId }, ctx }) => {
        // The cheap answer first: most projects never turned the notes on.
        const state = await ctx.db.projectNoteState.findFirst({ consistency: "primary", where: { projectId } });

        if (state === null || !state.enabled || state.deletingAt) {
            return null;
        }

        const access = await mayRead(ctx, projectId, userId);

        if (access === null || (startedBy !== undefined && startedBy !== userId && (await mayRead(ctx, projectId, startedBy)) === null)) {
            return null;
        }

        return {
            organizationId: access.project.organizationId!,
            ownerId: access.project.userId!,
            readerId: startedBy ?? userId,
            revision: access.state!.revision,
        };
    });

/**
 * The active rows of a project as `readerId` reads them, decisions and notes alike, newest first. A row another active one
 * replaces is left out, whether or not the write that retires it landed. A project past its cap (a soft check under a race) gives
 * its newest rows and logs counts only.
 */
export const listTeamNotesForRun = internalQuery
    .input({
        organizationId: v.string().max(MAX_LENGTH.id),
        ownerId: v.string().max(MAX_LENGTH.id),
        projectId: v.id("projects"),
        readerId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.array(
            v.object({
                body: v.string(),
                by: v.union(v.literal("owner"), v.literal("teammate"), v.literal("you")),
                day: v.string(),
                kind: v.union(v.literal("decision"), v.literal("note")),
                standing: v.optional(v.boolean()),
                title: v.string(),
                why: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args: { organizationId, ownerId, projectId, readerId }, ctx }) => {
        const { page } = await ctx.db.projectNotes.findMany({
            consistency: "primary",
            limit: MAX_ACTIVE_NOTES + 1,
            orderBy: [{ updatedAt: "desc" }],
            where: { projectId, status: "active" },
        });

        if (page.length > MAX_ACTIVE_NOTES) {
            ctx.log.event("project_notes.read_over_budget", { projectId, rows: page.length });
        }

        const rows = page.slice(0, MAX_ACTIVE_NOTES).filter((row) => row.organizationId === organizationId);
        const replaced = new Set(rows.map((row) => row.supersedesId as string | undefined));
        const authorOf = (authorId: string | undefined): "owner" | "teammate" | "you" => {
            if (authorId === readerId) {
                return "you";
            }

            // An erased author's "" is nobody's id, so it reads as a teammate.
            return authorId === ownerId ? "owner" : "teammate";
        };

        return rows
            .filter((row) => !replaced.has(row._id as string))
            .map((row) => {
                return {
                    body: row.body,
                    by: authorOf(row.authorId ?? undefined),
                    day: row.decidedOn ?? dayOf(row.updatedAt),
                    kind: row.kind,
                    title: row.title,
                    ...(row.standing === true && { standing: true }),
                    ...(row.why && { why: row.why }),
                };
            });
    });
