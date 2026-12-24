/**
 * Suggestions: a note or decision that waits for a second person. A `suggested` row is listed to its author, to `edit` members and
 * to the owner, reaches no run, and becomes active only when one of the latter accepts it. A suggestion may name an active note or
 * decision it is meant to replace (`supersedesId`), which is how a change to another person's row is proposed.
 *
 * The rules that make "a second person saw it" true:
 *
 * - `edit` or the owner accepts and rejects; `suggest` and below reach neither.
 * - An accept names the versions the reviewer read, of the suggestion and of the row it replaces, so neither changes unseen.
 * - A member who is not the owner cannot accept their own replacement of someone else's row.
 *
 * Statements (see `notes.ts`): suggest, access 6 + old row 1 + successors 1 + pending 1 + insert 2 + project check 1 = 12;
 * accept, access 6 + row 1 + old row 1 + successors 1 + caps 1 + bump 3 + patch 3 + retire 3 + bump 3 = 22;
 * reject, access 6 + row 1 + patch 3 = 10.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { throwForbidden } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import type { NoteAccess } from "./access";
import { levelAtLeast, MAX_SUGGESTED_NOTES, MAX_SUGGESTIONS_PER_AUTHOR, PROJECT_NOTE_REFUSALS } from "./limits";
import {
    actorStamp,
    bumpNoteRevision,
    byteSize,
    checkCaps,
    ensureNoteState,
    insertNoteRow,
    levelName,
    logNoteWrite,
    newNoteFields,
    type NewNote,
    noteInProject,
    othersWroteOf,
    type NoteRow,
    replaceableRow,
    requireDecidedOn,
    retireReplacedRow,
    seesAllSuggestions,
} from "./notes";
import { checkNoteTextLogged, noteRefusal } from "./text";

/** Refuses a suggestion past what may wait in one project, in all and for one person. One read of the waiting rows. */
const checkSuggestionCaps = async (ctx: MutationCtx, projectId: Id<"projects">, userId: string): Promise<void> => {
    const { page } = await systemDb(ctx).projectNotes.findMany({
        consistency: "primary",
        limit: MAX_SUGGESTED_NOTES,
        where: { projectId, status: "suggested" },
    });

    if (page.length >= MAX_SUGGESTED_NOTES) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.SUGGESTION_CAP, `A project holds at most ${String(MAX_SUGGESTED_NOTES)} waiting suggestions.`);
    }

    if (page.filter((row) => row.authorId === userId).length >= MAX_SUGGESTIONS_PER_AUTHOR) {
        throw noteRefusal(
            PROJECT_NOTE_REFUSALS.AUTHOR_SUGGESTION_CAP,
            `You have ${String(MAX_SUGGESTIONS_PER_AUTHOR)} suggestions waiting in this project. Withdraw one first.`,
        );
    }
};

/** Writes a `suggested` row for a caller at `suggest` or above, whatever their level; the text is already checked. */
export const suggestNoteRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, input: NewNote): Promise<NoteRow> => {
    if (!access.manage && !levelAtLeast(access.level, "suggest")) {
        throwForbidden("Your level does not allow suggesting team notes");
    }

    await ensureNoteState(ctx, access);

    const old = input.supersedesId === undefined ? null : await replaceableRow(ctx, access, input.kind, input.supersedesId);

    requireDecidedOn(ctx, input.decidedOn);
    await checkSuggestionCaps(ctx, access.project._id, userId);

    const row = await insertNoteRow(ctx, access, {
        ...newNoteFields(ctx, access, userId, input),
        othersWrote: await othersWroteOf(ctx, access, userId, input, old),
        status: "suggested",
    });

    logNoteWrite(ctx, {
        action: "suggest",
        actorId: userId,
        bytes: byteSize(input),
        kind: input.kind,
        level: levelName(access),
        noteId: row._id,
        projectId: access.project._id,
    });

    return row;
};

/** The waiting suggestion `noteId` of the checked project, for a caller who may decide on it (`edit` or the owner). */
const waitingSuggestion = async (ctx: MutationCtx, access: NoteAccess, noteId: Id<"projectNotes">): Promise<NoteRow> => {
    if (!seesAllSuggestions(access)) {
        throwForbidden("Your level does not allow deciding on suggestions");
    }

    const row = await noteInProject(ctx, access.project._id, noteId);

    if (row === null || row.status !== "suggested" || row.organizationId !== access.project.organizationId) {
        throw new LunoraError("NOT_FOUND", "Suggestion not found");
    }

    return row;
};

const changedMeanwhile = () => new LunoraError("CONFLICT", "The suggestion was changed meanwhile. Read it again first.");

/** The `updatedAt` of each row as the caller read it: the suggestion's, and the replaced row's when it replaces one. */
export interface SeenVersions {
    replacedUpdatedAt?: number;
    updatedAt: number;
}

/**
 * Makes a suggestion active. The text checks and the caps run again, the row it replaces is checked again, and it is retired after
 * the new row is active, as a direct replacement does.
 */
export const acceptSuggestionRow = async (
    ctx: MutationCtx,
    access: NoteAccess,
    userId: string,
    noteId: Id<"projectNotes">,
    seen: SeenVersions,
): Promise<void> => {
    const row = await waitingSuggestion(ctx, access, noteId);

    if (row.updatedAt !== seen.updatedAt) {
        throw changedMeanwhile();
    }

    let state = await ensureNoteState(ctx, access);
    const old = row.supersedesId === undefined ? null : await replaceableRow(ctx, access, row.kind, row.supersedesId);

    // The row about to be retired may have been edited since the reviewer compared the two.
    if (old && old.updatedAt !== seen.replacedUpdatedAt) {
        throw changedMeanwhile();
    }

    if (old && !access.manage && row.authorId === userId && old.authorId !== userId) {
        throwForbidden("Someone else has to accept your change to another person's entry");
    }

    const text = checkNoteTextLogged(ctx.log, access.project._id, {
        body: row.body,
        title: row.title,
        ...(row.why !== undefined && { why: row.why }),
    });

    await checkCaps(ctx, access.project._id, { kind: row.kind, ...(row.standing === true && { standing: true }) }, old);

    state = await bumpNoteRevision(ctx, state);

    const { applied } = await systemDb(ctx).patchIf("projectNotes", row._id, {
        // `updatedById` stays: an accept writes no words of its own.
        patch: { ...text, status: "active", updatedAt: ctx.now, ...(old && { replacedVersion: old.updatedAt }) },
        where: { status: "suggested", updatedAt: row.updatedAt },
    });

    if (!applied) {
        throw changedMeanwhile();
    }

    if (old) {
        await retireReplacedRow(ctx, access, userId, old);
    }

    await bumpNoteRevision(ctx, state);

    logNoteWrite(ctx, {
        action: "accept",
        actorId: userId,
        bytes: byteSize(text),
        kind: row.kind,
        level: levelName(access),
        noteId: row._id,
        projectId: access.project._id,
    });
};

/** Ends a waiting suggestion without making it active. */
export const rejectSuggestionRow = async (ctx: MutationCtx, access: NoteAccess, userId: string, noteId: Id<"projectNotes">): Promise<void> => {
    const row = await waitingSuggestion(ctx, access, noteId);

    if (access.state?.deletingAt) {
        throw new LunoraError("NOT_FOUND", "Project not found");
    }

    const actor = actorStamp(access, userId, row);
    const { applied } = await systemDb(ctx).patchIf("projectNotes", row._id, {
        patch: {
            retiredAt: ctx.now,
            retiredById: actor,
            retiredReason: row.authorId === userId ? "author" : "rejected",
            status: "retired",
            updatedAt: ctx.now,
            updatedById: actor,
        },
        where: { status: "suggested" },
    });

    if (!applied) {
        throw changedMeanwhile();
    }

    logNoteWrite(ctx, {
        action: "reject",
        actorId: userId,
        bytes: byteSize(row),
        kind: row.kind,
        level: levelName(access),
        noteId: row._id,
        projectId: access.project._id,
    });
};
