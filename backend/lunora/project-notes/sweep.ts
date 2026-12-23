/**
 * What no procedure is there to clean up in a project's team notes.
 *
 * - Queued when an organization's memberships change (`auth.ts`, `auth/hooks.ts`, `auth/gdpr.ts`): a member who is gone loses
 *   their grants and their waiting suggestions. What they wrote and someone accepted stays.
 * - Once a day on `__root__` ({@link sweepProjectNotes}), for a removal the queue never delivered and for what has no event: rows
 *   of a project that is gone, and a replaced row whose second write failed.
 *
 * Access never waits for any of it: `noteAccessOf` re-reads the member row at each use, and a reader already treats a replaced
 * row as replaced. So nothing here moves a project's `revision`: no run reads differently after it.
 *
 * A grant of another organization than the project's is left while its member is there: it is ignored, and deleting it would give
 * a member the default again, above a `hidden` the owner had set, when the project moves back. A suggestion of a project that
 * moved is left too until its organization copy is the project's again: the re-stamp may make it its author's once more.
 *
 * Writes of other people go on meanwhile, and nothing locks:
 *
 * - A suggestion is claimed by a guarded patch before it is deleted, so one accepted after the page was read stays.
 * - A grant is deleted by its id. `setMemberLevel` (`grants.ts`) never rewrites the row of an earlier membership, so a level set
 *   for a member who came back is another row.
 * - A replaced row is retired only in the version its replacement was made from: one changed since stays, as the write path
 *   leaves it, listed as replaced with the change to be seen.
 *
 * Safe to run twice. Statements per call, of a Worker's 50 `.global()` ones (a read one, a delete two, a guarded patch three):
 *
 * - prune, grants:       1 page + 1 member read + PRUNE_PAGE deletes                                   = 22
 * - prune, suggestions:  1 page + 1 projects + 1 member read + PRUNE_SUGGESTIONS_PAGE (claim + delete)  = 23
 * - sweep, notes:        1 page + 1 projects + 1 replaced rows + SWEEP_NOTES_PAGE (member read + claim + delete) = 21
 * - sweep, grants:       1 page + 1 projects + 1 member read + SWEEP_PAGE deletes                      = 23
 * - sweep, state:        1 page + 1 projects                                                           = 2
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { membersAmong } from "../agent/org-share";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { storedPage, storedRows } from "../lib/stored-row";
import { MAX_LENGTH } from "../lib/validators";
import type { NoteRow } from "./notes";
import { replacedPatch } from "./replaced";

const noteLogger = logger.scope("project-notes");

/** Grants one prune call looks at. */
export const PRUNE_PAGE = 10;
/** Suggestions one prune call looks at: each is claimed and then deleted. */
export const PRUNE_SUGGESTIONS_PAGE = 4;
/** Grants or state rows one sweep call looks at. */
export const SWEEP_PAGE = 10;
/** Notes one sweep call looks at: a note can cost a member read, a guarded patch and a delete. */
export const SWEEP_NOTES_PAGE = 3;
/** How old a replacement must be before the sweep finishes it: its writer retires the replaced row right after inserting it. */
export const REPLACEMENT_GRACE_MS = 10 * 60 * 1000;

const vPrunePhase = v.union(v.literal("grants"), v.literal("suggestions"));
const vSweepPhase = v.union(v.literal("notes"), v.literal("grants"), v.literal("state"));

interface Page {
    continueCursor: string | null;
    isDone: boolean;
}

/** The grants whose member row is gone: the member left, or left and came back as a new row, which a grant never follows. */
const deleteGrantsOfGoneMembers = async (
    ctx: MutationCtx,
    grants: { _id: Id<"projectNoteGrants">; memberId: string; organizationId: string; userId: string }[],
): Promise<number> => {
    if (grants.length === 0) {
        return 0;
    }

    const { page } = await ctx.db.member.findMany({
        consistency: "primary",
        limit: grants.length,
        where: { _id: { in: grants.map((grant) => ctx.db.asId("member", grant.memberId)) } },
    });
    const members = new Map(storedRows(page).map((member) => [member._id as string, member]));
    const gone = grants.filter((grant) => {
        const member = members.get(grant.memberId);

        return member === undefined || member.userId !== grant.userId || member.organizationId !== grant.organizationId;
    });

    for (const grant of gone) {
        await ctx.db.delete("projectNoteGrants", grant._id);
    }

    return gone.length;
};

/**
 * Deletes the suggestions among `rows`, all of one organization, whose author is no longer a member of it. None when the read
 * cannot prove it (a full page of duplicate member rows): a suggestion is kept rather than guessed away. Each is claimed first
 * (`retired`, in the version read): an accept cannot make a claimed row active, and one accepted before the claim is not claimed.
 */
export const deleteSuggestionsOfGoneMembers = async (ctx: MutationCtx, organizationId: string, rows: NoteRow[]): Promise<void> => {
    if (rows.length === 0) {
        return;
    }

    const { complete, present } = await membersAmong(ctx, organizationId, [...new Set(rows.map((row) => row.authorId!))]);

    if (!complete) {
        return;
    }

    const gone = rows.filter((row) => !present.has(row.authorId!));

    for (const row of gone) {
        const { applied } = await ctx.db.patchIf("projectNotes", row._id, {
            patch: { retiredAt: ctx.now, retiredReason: "rejected", status: "retired", updatedAt: ctx.now },
            where: { status: "suggested", updatedAt: row.updatedAt },
        });

        if (applied) {
            await ctx.db.delete("projectNotes", row._id);
        }
    }
};

/**
 * The rows of `rows` whose project is still there, and each such project's organization. The erasure of each project that is
 * gone is queued (`gdpr.ts`), which takes its notes, grants and state row together; queued twice it finds nothing the second time.
 */
const ofLivingProjects = async <Row extends { projectId: Id<"projects"> }>(
    ctx: MutationCtx,
    rows: Row[],
): Promise<{ living: Row[]; organizationOf: Map<string, string | undefined> }> => {
    const projectIds = [...new Set(rows.map((row) => row.projectId))];

    if (projectIds.length === 0) {
        return { living: [], organizationOf: new Map() };
    }

    const { page } = await ctx.db.projects.findMany({ consistency: "primary", limit: projectIds.length, where: { _id: { in: projectIds } } });
    const organizationOf = new Map(storedRows(page).map((project) => [project._id as string, project.organizationId]));
    const gone = projectIds.filter((id) => !organizationOf.has(id as string));

    for (const projectId of gone) {
        await ctx.scheduler.runAfter(0, internal.project_notes.gdpr.eraseProjectNotes, { projectId });
    }

    return { living: rows.filter((row) => organizationOf.has(row.projectId as string)), organizationOf };
};

/**
 * The waiting suggestions of members among `rows`, of projects still there and still of the organization the row names. The
 * owner's own stay whatever their membership.
 */
const suggestionsToCheck = (rows: NoteRow[], organizationOf: Map<string, string | undefined>): NoteRow[] =>
    rows.filter(
        (row) =>
            row.status === "suggested" && !!row.authorId && row.authorId !== row.ownerId && organizationOf.get(row.projectId as string) === row.organizationId,
    );

/**
 * One page of an organization's grants, then of its waiting suggestions, after its memberships changed: those of people who are
 * no longer members go. Pages by cursor, so what is kept stays behind it.
 */
export const pruneProjectNoteGrants = internalMutation
    .input({
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        organizationId: v.string().max(MAX_LENGTH.id),
        phase: v.optional(vPrunePhase),
    })
    .output(v.null())
    .mutation(async ({ args: { cursor, organizationId, phase = "grants" }, ctx }) => {
        let next: Page;

        if (phase === "grants") {
            const grants = storedPage(
                await ctx.db.projectNoteGrants.findMany({ consistency: "primary", cursor: cursor ?? null, limit: PRUNE_PAGE, where: { organizationId } }),
            );

            await deleteGrantsOfGoneMembers(ctx, grants.page);
            next = grants;
        } else {
            const notes = storedPage(
                await ctx.db.projectNotes.findMany({
                    consistency: "primary",
                    cursor: cursor ?? null,
                    limit: PRUNE_SUGGESTIONS_PAGE,
                    where: { organizationId, status: "suggested" },
                }),
            );
            const { living, organizationOf } = await ofLivingProjects(ctx, notes.page as NoteRow[]);

            await deleteSuggestionsOfGoneMembers(ctx, organizationId, suggestionsToCheck(living, organizationOf));
            next = notes;
        }

        if (!next.isDone && next.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.project_notes.sweep.pruneProjectNoteGrants, { cursor: next.continueCursor, organizationId, phase });
        } else if (phase === "grants") {
            await ctx.scheduler.runAfter(0, internal.project_notes.sweep.pruneProjectNoteGrants, { organizationId, phase: "suggestions" });
        }

        return null;
    });

/**
 * A replacement is two writes, the new row first. Where the second one failed, the replaced row is still active: it is retired
 * now, only in the version the replacement was made from (`replacedVersion`; a row without it is left), and only while the row
 * that replaces it is active itself (retiring that one first leaves the old one in force). Both are read together, just before.
 */
const finishReplacements = async (ctx: MutationCtx, rows: NoteRow[]): Promise<void> => {
    const candidates = rows.filter((row) => row.status === "active" && row.supersedesId !== undefined && row.replacedVersion !== undefined);

    if (candidates.length === 0) {
        return;
    }

    const ids = candidates.flatMap((row) => [row._id, row.supersedesId!]);
    const { page } = await ctx.db.projectNotes.findMany({ consistency: "primary", limit: ids.length, where: { _id: { in: ids } } });
    const current = new Map(storedRows(page).map((row) => [row._id as string, row as NoteRow]));

    for (const candidate of candidates) {
        const row = current.get(candidate._id as string);

        if (row?.status !== "active" || ctx.now - row.updatedAt <= REPLACEMENT_GRACE_MS) {
            continue;
        }

        const old = current.get(candidate.supersedesId as string);

        if (old?.status === "active" && old.updatedAt === row.replacedVersion && old.projectId === row.projectId && old.kind === row.kind) {
            // No one is named: nobody did this, and the row's author is already on it.
            await ctx.db.patchIf("projectNotes", old._id, replacedPatch(ctx.now, "", old));
        }
    }
};

const sweepNotesPage = async (ctx: MutationCtx, cursor: string | null): Promise<Page> => {
    const notes = storedPage(await ctx.db.projectNotes.findMany({ consistency: "primary", cursor, limit: SWEEP_NOTES_PAGE }));
    const { living, organizationOf } = await ofLivingProjects(ctx, notes.page as NoteRow[]);
    const suggestions = suggestionsToCheck(living, organizationOf);
    const organizationIds = new Set(suggestions.map((row) => row.organizationId));

    for (const organizationId of organizationIds) {
        const ofOrganization = suggestions.filter((row) => row.organizationId === organizationId);

        await deleteSuggestionsOfGoneMembers(ctx, organizationId, ofOrganization);
    }

    await finishReplacements(ctx, living);

    return notes;
};

const sweepGrantsPage = async (ctx: MutationCtx, cursor: string | null): Promise<Page> => {
    const grants = storedPage(await ctx.db.projectNoteGrants.findMany({ consistency: "primary", cursor, limit: SWEEP_PAGE }));

    const { living } = await ofLivingProjects(ctx, grants.page);

    await deleteGrantsOfGoneMembers(ctx, living);

    return grants;
};

const sweepStatePage = async (ctx: MutationCtx, cursor: string | null): Promise<Page> => {
    const states = storedPage(await ctx.db.projectNoteState.findMany({ consistency: "primary", cursor, limit: SWEEP_PAGE }));

    await ofLivingProjects(ctx, states.page);

    return states;
};

const SWEEPS = { grants: sweepGrantsPage, notes: sweepNotesPage, state: sweepStatePage } as const;
const NEXT_SWEEP = { grants: "state", notes: "grants", state: undefined } as const;

/** The daily backstop (`crons.ts`): a page of every note, then of every grant, then of every state row, one page a run. */
export const sweepProjectNotes = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), phase: v.optional(vSweepPhase) })
    .output(v.null())
    .mutation(async ({ args: { cursor, phase = "notes" }, ctx }) => {
        const page = await SWEEPS[phase](ctx, cursor ?? null);

        if (!page.isDone && page.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.project_notes.sweep.sweepProjectNotes, { cursor: page.continueCursor, phase });

            return null;
        }

        const following = NEXT_SWEEP[phase];

        if (following) {
            await ctx.scheduler.runAfter(0, internal.project_notes.sweep.sweepProjectNotes, { phase: following });
        }

        return null;
    });

/**
 * Schedules {@link pruneProjectNoteGrants} with the transaction that deleted the memberships, so a rolled-back deletion schedules
 * nothing and a committed one cannot lose it.
 */
export const scheduleNotePrune = async (ctx: Pick<MutationCtx, "scheduler">, organizationId: string): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.project_notes.sweep.pruneProjectNoteGrants, { organizationId }, ROOT_SHARD_KEY);
};

/** Queues {@link pruneProjectNoteGrants} from outside a transaction (better-auth's route hook). Never throws: the daily sweep repairs. */
export const queueNotePrune = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.project_notes.sweep.pruneProjectNoteGrants, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        noteLogger.error("Queueing the pruning of an organization's team note grants failed", { error, organizationId });
    }
};
