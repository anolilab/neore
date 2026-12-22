/**
 * The writes of a project's notes and decisions, as plain functions over the mutation's database. Each is called only after
 * `noteAccessOf` decided the caller's level in the same mutation (`access.ts`): a `.global()` write does not roll back, so a
 * mutation reads access first and writes last, and the rows are written past row-level security (`systemDb`) because the policy
 * refuses every client write.
 *
 * Budget: a Worker invocation has 50 `.global()` statements (a read is one, a write two, a conditional patch counted as three);
 * every path here is planned at 25 or fewer, a bump that finds the revision moved counted as done, so no retry runs:
 *
 * - create a note, member:    access 6 + caps 1 + bump 3 + insert 2 + project check 1 + bump 3                  = 16
 * - create a decision:        access 6 + caps 1 + bump 3 + insert 2 + project check 1 + bump 3                    = 16
 * - supersede a decision:     access 6 + old row 1 + successors 1 + caps 1 + bump 3 + insert 2 + check 1 + retire 3 + bump 3 = 21
 * - update:                   access 6 + row 1 + bump 3 + patch 3 + bump 3                                        = 16
 * - retire:                   access 6 + row 1 + bump 3 + patch 3 + bump 3                                        = 16
 *
 * The caps are checked by one read before the insert and are soft under a race: two writers can both pass one. Nothing locks.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { isUniqueViolation, throwForbidden } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import type { StoredRow } from "../lib/stored-row";
import { liveNoteState, type NoteAccess, type NoteState } from "./access";
import { levelAtLeast, MAX_ACTIVE_DECISIONS, MAX_ACTIVE_NOTES, MAX_STANDING_DECISIONS, PROJECT_NOTE_REFUSALS } from "./limits";
import { dayOf, isDecidedOn, noteRefusal } from "./text";

export type NoteRow = StoredRow<Doc<"projectNotes">>;

const notFound = () => new LunoraError("NOT_FOUND", "Project not found");

/** Team notes belong to an organization project: a personal one, or one that left its organization, takes no new write. */
const noOrganization = () => noteRefusal(PROJECT_NOTE_REFUSALS.STATE_STALE, "Team notes belong to a project of an organization.");

/** The state row, made on the owner's first use with the switch off; refused while the project is being deleted or the row is stale. */
export const ensureNoteState = async (ctx: MutationCtx, access: NoteAccess): Promise<NoteState> => {
    const { project, state } = access;

    if (state?.deletingAt) {
        throw notFound();
    }

    if (!project.organizationId) {
        throw noOrganization();
    }

    if (state) {
        if (liveNoteState(state, project) === null) {
            throw noteRefusal(
                PROJECT_NOTE_REFUSALS.STATE_STALE,
                "The team notes of this project were set up for another organization. Turn them on again first.",
            );
        }

        return state;
    }

    const fields = {
        defaultLevel: "read" as const,
        enabled: false,
        organizationId: project.organizationId!,
        ownerId: project.userId!,
        projectId: project._id,
        revision: 0,
    };

    try {
        const id = await systemDb(ctx).insert("projectNoteState", fields);

        return { ...fields, _creationTime: ctx.now, _id: id } as NoteState;
    } catch (error) {
        if (!isUniqueViolation(error)) {
            throw error;
        }

        // Another first write made it in between: read theirs.
        const made = await systemDb(ctx).projectNoteState.findFirst({ consistency: "primary", where: { projectId: project._id } });

        if (made === null || made.deletingAt) {
            throw notFound();
        }

        return made as NoteState;
    }
};

/**
 * Moves the revision by one, only from the value `state` holds. A bump that finds it moved was overtaken by another write's own
 * bump, which counts as done: nothing retries, so a path's statements stay within its budget above. A bump a writer's later one missed is
 * left as a stale revision, which a reader of it must tolerate.
 */
export const bumpNoteRevision = async (ctx: MutationCtx, state: NoteState): Promise<NoteState> => {
    const { applied } = await systemDb(ctx).patchIf("projectNoteState", state._id, {
        patch: { revision: state.revision + 1 },
        where: { revision: state.revision },
    });

    return applied ? { ...state, revision: state.revision + 1 } : state;
};

/** The row of `noteId` in `projectId` from the primary, or `null`: another project's row is as good as none. */
const noteInProject = async (ctx: MutationCtx, projectId: Id<"projects">, noteId: Id<"projectNotes">): Promise<NoteRow | null> => {
    const row = (await systemDb(ctx).projectNotes.findFirst({ consistency: "primary", where: { _id: noteId } })) as NoteRow | null;

    return row !== null && row.projectId === projectId ? row : null;
};

/** Writes `projectNotes.write` and nothing of the text: who wrote what, at which level, how big, so a bad note can be traced. */
const logNoteWrite = (
    ctx: MutationCtx,
    fields: {
        action: "create" | "retire" | "supersede" | "update";
        actorId: string;
        bytes: number;
        kind: "decision" | "note";
        level: string;
        noteId: string;
        projectId: string;
    },
): void => {
    ctx.log.event("project_notes.write", fields);
};

export interface NewNote {
    body: string;
    decidedOn?: string;
    kind: "decision" | "note";
    standing?: boolean;
    supersedesId?: Id<"projectNotes">;
    title: string;
    why?: string;
}

/** What `supersedesId` names, once checked: an active decision of this project that no active decision already replaces. */
const supersededDecision = async (ctx: MutationCtx, access: NoteAccess, userId: string, supersedesId: Id<"projectNotes">): Promise<NoteRow> => {
    const old = await noteInProject(ctx, access.project._id, supersedesId);

    if (old === null || old.kind !== "decision" || old.status !== "active" || old.organizationId !== access.project.organizationId) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.BAD_SUPERSEDES, "That decision cannot be replaced.");
    }

    // Under "only their own notes", writing the decision that replaces another person's is changing it.
    if (!access.manage && old.authorId !== userId) {
        throwForbidden("Only the decision's author or the project owner can replace it");
    }

    const { page } = await systemDb(ctx).projectNotes.findMany({ consistency: "primary", limit: 1, where: { status: "active", supersedesId } });

    if (page.length > 0) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.BAD_SUPERSEDES, "That decision was already replaced.");
    }

    return old;
};

/**
 * Refuses a write past a cap of the project, counting an active row about to be replaced as already gone. One read of the
 * project's active rows through its index, at most one more than the cap (`count` would scan the table: no aggregate index), charged
 * whole, which the row caps keep to about 240 KB.
 */
const checkCaps = async (ctx: MutationCtx, projectId: Id<"projects">, input: NewNote, old: NoteRow | null): Promise<void> => {
    const { page } = await systemDb(ctx).projectNotes.findMany({ consistency: "primary", limit: MAX_ACTIVE_NOTES + 1, where: { projectId, status: "active" } });
    const gone = old ? 1 : 0;

    if (page.length - gone >= MAX_ACTIVE_NOTES) {
        throw noteRefusal(
            PROJECT_NOTE_REFUSALS.ACTIVE_CAP,
            `A project holds at most ${String(MAX_ACTIVE_NOTES)} active notes and decisions. Retire one first.`,
        );
    }

    if (input.kind !== "decision") {
        return;
    }

    if (page.filter((row) => row.kind === "decision").length - gone >= MAX_ACTIVE_DECISIONS) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.DECISION_CAP, `A project holds at most ${String(MAX_ACTIVE_DECISIONS)} active decisions. Retire one first.`);
    }

    if (input.standing === true && page.filter((row) => row.standing === true).length - (old?.standing === true ? 1 : 0) >= MAX_STANDING_DECISIONS) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.STANDING_CAP, `At most ${String(MAX_STANDING_DECISIONS)} decisions can be standing.`);
    }
};

/**
 * Creates an ACTIVE note or decision for a caller whose level is `edit` or who owns the project: the text is already checked
 * (`checkNoteText`). The new row goes in first and the replaced decision is retired after it, so a failed second write leaves two
 * active decisions where a reader treats the older as replaced, never none. A project that went meanwhile takes the row back.
 */
export const createNoteRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, input: NewNote): Promise<NoteRow> => {
    if (!access.manage && !levelAtLeast(access.level, "edit")) {
        throwForbidden("Your level does not allow writing team notes");
    }

    const { project } = access;
    let state = await ensureNoteState(ctx, access);
    const old = input.supersedesId === undefined ? null : await supersededDecision(ctx, access, userId, input.supersedesId);

    if (input.decidedOn !== undefined && !isDecidedOn(input.decidedOn, dayOf(ctx.now))) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.BAD_DATE, "The date is not a real day, or lies in the future.", "decidedOn");
    }

    await checkCaps(ctx, project._id, input, old);

    const db = systemDb(ctx);

    state = await bumpNoteRevision(ctx, state);

    const fields = {
        authorId: userId,
        body: input.body,
        createdAt: ctx.now,
        kind: input.kind,
        organizationId: project.organizationId!,
        ownerId: project.userId!,
        projectId: project._id,
        status: "active" as const,
        title: input.title,
        updatedAt: ctx.now,
        updatedById: userId,
        ...(input.kind === "decision" && { decidedOn: input.decidedOn ?? dayOf(ctx.now) }),
        ...(input.why !== undefined && { why: input.why }),
        ...(input.standing === true && { standing: true }),
        ...(old && { supersedesId: old._id }),
    };
    const id = await db.insert("projectNotes", fields);
    const row = { ...fields, _creationTime: ctx.now, _id: id } as NoteRow;

    // Deleted or moved since the check above: its delete may have erased its rows before this insert, so this one goes.
    const current = await db.projects.findFirst({ consistency: "primary", where: { _id: project._id } });

    if (current === null || current.organizationId !== project.organizationId || current.userId !== project.userId) {
        await db.delete("projectNotes", id);

        throw notFound();
    }

    if (old) {
        await db.patchIf("projectNotes", old._id, {
            patch: { retiredAt: ctx.now, retiredById: userId, retiredReason: "superseded", status: "retired", updatedAt: ctx.now, updatedById: userId },
            where: { status: "active" },
        });
    }

    await bumpNoteRevision(ctx, state);

    logNoteWrite(ctx, {
        action: old ? "supersede" : "create",
        actorId: userId,
        bytes: byteSize(input),
        kind: input.kind,
        level: access.manage ? "owner" : access.level,
        noteId: id,
        projectId: project._id,
    });

    return row;
};

const byteSize = (input: { body: string; title: string; why?: string }): number =>
    new TextEncoder().encode(input.title + input.body + (input.why ?? "")).length;

/** Whether the caller may change `row`: the owner any, an `edit` member only their own. */
export const mayChangeNote = (access: NoteAccess, userId: string, row: Pick<NoteRow, "authorId">): boolean =>
    access.manage || (levelAtLeast(access.level, "edit") && row.authorId === userId);

/** Changes the title and body of an active NOTE. A decision is immutable: it ends by retiring it or by a newer decision replacing it. */
export const updateNoteRow = async (
    ctx: MutationCtx,
    access: NoteAccess,
    userId: string,
    noteId: Id<"projectNotes">,
    text: { body: string; title: string },
): Promise<NoteRow> => {
    const row = await noteInProject(ctx, access.project._id, noteId);

    if (row === null || row.status !== "active" || row.organizationId !== access.project.organizationId) {
        throw new LunoraError("NOT_FOUND", "Note not found");
    }

    if (row.kind === "decision") {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.DECISION_IMMUTABLE, "A decision cannot be changed. Retire it or write a newer decision that replaces it.");
    }

    if (!mayChangeNote(access, userId, row)) {
        throwForbidden("Your level does not allow changing this note");
    }

    const state = await ensureNoteState(ctx, access);
    const db = systemDb(ctx);
    const bumped = await bumpNoteRevision(ctx, state);
    const { applied } = await db.patchIf("projectNotes", row._id, {
        patch: { body: text.body, title: text.title, updatedAt: ctx.now, updatedById: userId },
        where: { status: "active", updatedAt: row.updatedAt },
    });

    if (!applied) {
        throw new LunoraError("CONFLICT", "The note was changed meanwhile. Reload it and save again.");
    }

    await bumpNoteRevision(ctx, bumped);

    logNoteWrite(ctx, {
        action: "update",
        actorId: userId,
        bytes: byteSize(text),
        kind: "note",
        level: access.manage ? "owner" : access.level,
        noteId: row._id,
        projectId: access.project._id,
    });

    return { ...row, ...text, updatedAt: ctx.now, updatedById: userId };
};

/**
 * Retires an active note or decision: the owner any, and its author their own at ANY level that still reaches the project, so a
 * person can pull text that names them. A retired row stays in the table with its text and author link and is returned by no
 * procedure: the project's deletion removes it, and an erased author's account drops the link as for any accepted row.
 */
export const retireNoteRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, noteId: Id<"projectNotes">): Promise<void> => {
    const row = await noteInProject(ctx, access.project._id, noteId);
    const own = row !== null && row.authorId === userId;

    if (row === null || row.status !== "active" || (!access.manage && !own && access.level === "hidden")) {
        throw new LunoraError("NOT_FOUND", "Note not found");
    }

    if (!access.manage && !own) {
        throwForbidden("Your level does not allow retiring this note");
    }

    // The author's own pull works while the project is being set up or turned off: only a delete under way refuses.
    if (access.state?.deletingAt) {
        throw notFound();
    }

    const db = systemDb(ctx);
    let { state } = access;

    state = state === null ? null : await bumpNoteRevision(ctx, state);

    const { applied } = await db.patchIf("projectNotes", row._id, {
        patch: {
            retiredAt: ctx.now,
            retiredById: userId,
            retiredReason: own ? "author" : "owner",
            status: "retired",
            updatedAt: ctx.now,
            updatedById: userId,
        },
        where: { status: "active" },
    });

    if (state !== null) {
        await bumpNoteRevision(ctx, state);
    }

    if (applied) {
        logNoteWrite(ctx, {
            action: "retire",
            actorId: userId,
            bytes: byteSize(row),
            kind: row.kind,
            level: access.manage ? "owner" : access.level,
            noteId: row._id,
            projectId: access.project._id,
        });
    }
};
