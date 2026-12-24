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
 * A new row filled in from a row it does not replace reads that one too (`othersWroteOf`): 1 more.
 *
 * A change to a suggestion (`suggestions.ts` creates and accepts them) reaches no run, so it moves no revision.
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
import { replacedPatch } from "./replaced";
import { dayOf, isDecidedOn, noteRefusal } from "./text";

export type NoteRow = StoredRow<Doc<"projectNotes">>;

const notFound = () => new LunoraError("NOT_FOUND", "Project not found");
const noteNotFound = () => new LunoraError("NOT_FOUND", "Note not found");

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
export const noteInProject = async (ctx: MutationCtx, projectId: Id<"projects">, noteId: Id<"projectNotes">): Promise<NoteRow | null> => {
    const row = (await systemDb(ctx).projectNotes.findFirst({ consistency: "primary", where: { _id: noteId } })) as NoteRow | null;

    return row !== null && row.projectId === projectId ? row : null;
};

/** Writes `projectNotes.write` and nothing of the text: who wrote what, at which level, how big, so a bad note can be traced. */
export const logNoteWrite = (
    ctx: MutationCtx,
    fields: {
        action: "accept" | "create" | "reject" | "retire" | "suggest" | "supersede" | "update";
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
    /** The row the writer's text was started from, replaced or not; `null` for text started from none, absent when not said. */
    startedFromId?: Id<"projectNotes"> | null;
    supersedesId?: Id<"projectNotes">;
    title: string;
    why?: string;
}

/** What `supersedesId` names, once checked: an active row of this project and the same kind that no active row already replaces. */
export const replaceableRow = async (ctx: MutationCtx, access: NoteAccess, kind: NewNote["kind"], supersedesId: Id<"projectNotes">): Promise<NoteRow> => {
    const old = await noteInProject(ctx, access.project._id, supersedesId);

    if (old === null || old.kind !== kind || old.status !== "active" || old.organizationId !== access.project.organizationId) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.BAD_SUPERSEDES, `That ${kind} cannot be replaced.`);
    }

    const { page } = await systemDb(ctx).projectNotes.findMany({ consistency: "primary", limit: 1, where: { status: "active", supersedesId } });

    if (page.length > 0) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.BAD_SUPERSEDES, `That ${kind} was already replaced.`);
    }

    return old;
};

/**
 * The second write of a replacement: the replaced row ends, naming who only if that person may stand on it ({@link actorStamp}).
 * Only the version that was checked: a row changed in between stays, listed as replaced, with the change to be seen.
 */
export const retireReplacedRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, old: NoteRow): Promise<void> => {
    await systemDb(ctx).patchIf("projectNotes", old._id, replacedPatch(ctx.now, actorStamp(access, userId, old), old));
};

/** A day given for a decision must be a real one, no later than today. */
export const requireDecidedOn = (ctx: MutationCtx, decidedOn: string | undefined): void => {
    if (decidedOn !== undefined && !isDecidedOn(decidedOn, dayOf(ctx.now))) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.BAD_DATE, "The date is not a real day, or lies in the future.", "decidedOn");
    }
};

/**
 * Whether every word of `row` is `userId`'s own, as far as the app can tell: theirs as the author, last written by them, and marked
 * clean when it was made. A row from before the mark, or one anyone else or an admin acting as them wrote into, is not.
 */
export const isWhollyBy = (row: Pick<NoteRow, "authorId" | "othersWrote" | "updatedById">, userId: string): boolean =>
    row.authorId === userId && row.updatedById === userId && row.othersWrote === false;

/**
 * The `othersWrote` mark of a row `userId` is about to write: `false` only when they write it themselves from nobody else's row.
 * The row it replaces and the row its text was started from (the form fills itself in from one, whether or not the new row then
 * replaces it) each count as the source of its words. A source that is gone counts as someone else's, and so does a write that
 * does not say (`startedFromId` absent, unlike `null` for a blank form): a page from before it was sent fills forms in too.
 */
export const othersWroteOf = async (ctx: MutationCtx, access: NoteAccess, userId: string, input: NewNote, old: NoteRow | null): Promise<boolean> => {
    if (access.byImpersonator || input.startedFromId === undefined || (old !== null && !isWhollyBy(old, userId))) {
        return true;
    }

    if (input.startedFromId === null || input.startedFromId === input.supersedesId) {
        return false;
    }

    const source = await noteInProject(ctx, access.project._id, input.startedFromId);

    return source === null || !isWhollyBy(source, userId);
};

/** The columns of a new row that the writer's input and the project decide, whatever its status. */
export const newNoteFields = (ctx: MutationCtx, access: NoteAccess, userId: string, input: NewNote) => {
    const { project } = access;

    return {
        authorId: userId,
        body: input.body,
        createdAt: ctx.now,
        kind: input.kind,
        organizationId: project.organizationId!,
        ownerId: project.userId!,
        projectId: project._id,
        title: input.title,
        updatedAt: ctx.now,
        updatedById: userId,
        ...(input.kind === "decision" && { decidedOn: input.decidedOn ?? dayOf(ctx.now) }),
        ...(input.why !== undefined && { why: input.why }),
        ...(input.standing === true && { standing: true }),
        ...(input.supersedesId !== undefined && { supersedesId: input.supersedesId }),
    };
};

/**
 * Inserts a row for the project `access` was read for, and takes it back when the project went meanwhile: its delete may have
 * erased its rows before this insert.
 */
export const insertNoteRow = async (
    ctx: MutationCtx,
    access: NoteAccess,
    fields: ReturnType<typeof newNoteFields> & { othersWrote?: boolean; status: "active" | "suggested" },
): Promise<NoteRow> => {
    const { project } = access;
    const db = systemDb(ctx);
    const id = await db.insert("projectNotes", fields);
    const current = await db.projects.findFirst({ consistency: "primary", where: { _id: project._id } });

    if (current === null || current.organizationId !== project.organizationId || current.userId !== project.userId) {
        await db.delete("projectNotes", id);

        throw notFound();
    }

    return { ...fields, _creationTime: ctx.now, _id: id } as NoteRow;
};

/**
 * Refuses a write past a cap of the project, counting an active row about to be replaced as already gone. One read of the
 * project's active rows through its index, at most one more than the cap (`count` would scan the table: no aggregate index), charged
 * whole, which the row caps keep to about 240 KB.
 */
export const checkCaps = async (ctx: MutationCtx, projectId: Id<"projects">, input: Pick<NewNote, "kind" | "standing">, old: NoteRow | null): Promise<void> => {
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
 * active decisions where a reader treats the older as replaced, never none.
 */
export const createNoteRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, input: NewNote): Promise<NoteRow> => {
    if (!access.manage && !levelAtLeast(access.level, "edit")) {
        throwForbidden("Your level does not allow writing team notes");
    }

    const { project } = access;
    let state = await ensureNoteState(ctx, access);
    const old = input.supersedesId === undefined ? null : await replaceableRow(ctx, access, input.kind, input.supersedesId);

    // Under "only their own notes", writing the decision that replaces another person's is changing it.
    if (old && !access.manage && old.authorId !== userId) {
        throwForbidden("Only the decision's author or the project owner can replace it");
    }

    requireDecidedOn(ctx, input.decidedOn);
    await checkCaps(ctx, project._id, input, old);

    state = await bumpNoteRevision(ctx, state);

    const row = await insertNoteRow(ctx, access, {
        ...newNoteFields(ctx, access, userId, input),
        othersWrote: await othersWroteOf(ctx, access, userId, input, old),
        status: "active",
        ...(old && { replacedVersion: old.updatedAt }),
    });

    if (old) {
        await retireReplacedRow(ctx, access, userId, old);
    }

    await bumpNoteRevision(ctx, state);

    logNoteWrite(ctx, {
        action: old ? "supersede" : "create",
        actorId: userId,
        bytes: byteSize(input),
        kind: input.kind,
        level: levelName(access),
        noteId: row._id,
        projectId: project._id,
    });

    return row;
};

/** The level a write log names. */
export const levelName = (access: NoteAccess): string => (access.manage ? "owner" : access.level);

export const byteSize = (input: { body: string; title: string; why?: string }): number =>
    new TextEncoder().encode(input.title + input.body + (input.why ?? "")).length;

/**
 * The id to write as `updatedById` or `retiredById`: the row's author or the project's owner, else "". Erasing an account finds the
 * rows that name it by their author and their project's owner (`gdpr.ts`), so no one else's id may stand on a row: who accepted or
 * rejected a suggestion is in the write's log.
 */
export const actorStamp = (access: NoteAccess, userId: string, row: Pick<NoteRow, "authorId">): string =>
    access.manage || row.authorId === userId ? userId : "";

/** Whether the caller may change the active `row`: the owner any, an `edit` member only their own. */
export const mayChangeNote = (access: NoteAccess, userId: string, row: Pick<NoteRow, "authorId">): boolean =>
    access.manage || (levelAtLeast(access.level, "edit") && row.authorId === userId);

/** Whether the caller's level shows them other people's waiting suggestions: `edit` and the owner. */
export const seesAllSuggestions = (access: NoteAccess): boolean => access.manage || levelAtLeast(access.level, "edit");

/** The refusal to someone who is not a suggestion's author: a suggestion they cannot see is answered like a missing one. */
const notTheirSuggestion = (access: NoteAccess, message: string): never => {
    if (!seesAllSuggestions(access)) {
        throw noteNotFound();
    }

    return throwForbidden(message);
};

/**
 * Changes the title and body of an active NOTE, or of the caller's own waiting suggestion (and a suggested decision's reason). An
 * active decision is immutable: it ends by retiring it or by a newer decision replacing it. A suggestion reaches no run, so changing
 * one moves no revision; it moves `updatedAt` forward, which is what an accept is checked against.
 */
export const updateNoteRow = async (
    ctx: MutationCtx,
    access: NoteAccess,
    userId: string,
    noteId: Id<"projectNotes">,
    text: { body: string; title: string; why?: string },
    seenUpdatedAt?: number,
): Promise<NoteRow> => {
    const row = await noteInProject(ctx, access.project._id, noteId);

    if (row === null || row.status === "retired" || row.organizationId !== access.project.organizationId) {
        throw noteNotFound();
    }

    const suggested = row.status === "suggested";

    if (suggested && row.authorId !== userId) {
        notTheirSuggestion(access, "Only its author can change a suggestion");
    }

    if (!suggested && !access.manage && !levelAtLeast(access.level, "edit")) {
        throwForbidden("Your level does not allow writing team notes");
    }

    if (!suggested && row.kind === "decision") {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.DECISION_IMMUTABLE, "A decision cannot be changed. Retire it or write a newer decision that replaces it.");
    }

    if (!suggested && !mayChangeNote(access, userId, row)) {
        throwForbidden("Your level does not allow changing this note");
    }

    if (seenUpdatedAt !== undefined && row.updatedAt !== seenUpdatedAt) {
        throw new LunoraError("CONFLICT", "The note was changed meanwhile. Reload it and save again.");
    }

    const state = await ensureNoteState(ctx, access);
    const db = systemDb(ctx);
    const bumped = suggested ? state : await bumpNoteRevision(ctx, state);
    const patch = {
        body: text.body,
        title: text.title,
        // Past the version read even within one millisecond, so no accept of the old text matches the new one.
        updatedAt: Math.max(ctx.now, row.updatedAt + 1),
        updatedById: userId,
        // Only ever set here, never cleared: a later save by the author does not make another's words theirs.
        ...((row.authorId !== userId || access.byImpersonator) && { othersWrote: true }),
        ...(row.kind === "decision" && text.why !== undefined && { why: text.why }),
    };
    const { applied } = await db.patchIf("projectNotes", row._id, { patch, where: { status: row.status, updatedAt: row.updatedAt } });

    if (!applied) {
        throw new LunoraError("CONFLICT", "The note was changed meanwhile. Reload it and save again.");
    }

    if (!suggested) {
        await bumpNoteRevision(ctx, bumped);
    }

    logNoteWrite(ctx, {
        action: "update",
        actorId: userId,
        bytes: byteSize(text),
        kind: row.kind,
        level: levelName(access),
        noteId: row._id,
        projectId: access.project._id,
    });

    return { ...row, ...patch };
};

/**
 * Retires an active note or decision: the owner any, and its author their own at ANY level that still reaches the project, so a
 * person can pull text that names them. On a waiting suggestion the same call withdraws it (its author) or rejects it (the owner).
 * A retired row stays in the table with its text and author link and is returned by no procedure: the project's deletion removes
 * it, and erasing its author's account deletes it.
 */
export const retireNoteRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, noteId: Id<"projectNotes">): Promise<void> => {
    const row = await noteInProject(ctx, access.project._id, noteId);
    const own = row !== null && row.authorId === userId;

    if (row === null || row.status === "retired" || (!access.manage && !own && access.level === "hidden")) {
        throw noteNotFound();
    }

    const suggested = row.status === "suggested";

    if (!access.manage && !own) {
        if (suggested) {
            notTheirSuggestion(access, "Reject the suggestion instead of retiring it");
        }

        throwForbidden("Your level does not allow retiring this note");
    }

    // The author's own pull works while the project is being set up or turned off: only a delete under way refuses.
    if (access.state?.deletingAt) {
        throw notFound();
    }

    const db = systemDb(ctx);
    let { state } = access;

    state = state === null || suggested ? null : await bumpNoteRevision(ctx, state);

    let reason: "author" | "owner" | "rejected" = "author";

    if (!own) {
        reason = suggested ? "rejected" : "owner";
    }

    const { applied } = await db.patchIf("projectNotes", row._id, {
        patch: { retiredAt: ctx.now, retiredById: userId, retiredReason: reason, status: "retired", updatedAt: ctx.now, updatedById: userId },
        where: { status: row.status },
    });

    if (state !== null) {
        await bumpNoteRevision(ctx, state);
    }

    // Accepted in between: the text is now active, so saying it was withdrawn would be false. An active row that did not apply was
    // already retired, which is what was asked.
    if (!applied && suggested) {
        throw new LunoraError("CONFLICT", "The suggestion was changed meanwhile. Read it again first.");
    }

    if (applied) {
        logNoteWrite(ctx, {
            action: "retire",
            actorId: userId,
            bytes: byteSize(row),
            kind: row.kind,
            level: levelName(access),
            noteId: row._id,
            projectId: access.project._id,
        });
    }
};
