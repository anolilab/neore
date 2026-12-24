/** The team notes a project's panel shows, and the text a person is writing for one. */
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import type { ProjectNoteRefusal } from "@neore/backend/project-note-limits";
import { NOTE_BODY_MAX_BYTES, NOTE_TITLE_MAX_BYTES, NOTE_WHY_MAX_BYTES, PROJECT_NOTE_REFUSALS } from "@neore/backend/project-note-limits";

export type TeamNoteList = NonNullable<ReturnOf<typeof api.project_notes.functions.listProjectNotes>>;

export type TeamNote = TeamNoteList["notes"][number];

export type TeamNoteLevel = TeamNoteList["level"];

export interface TeamNoteDraft {
    body: string;
    /** `YYYY-MM-DD`, or "" for today. */
    decidedOn: string;
    kind: TeamNote["kind"];
    /** `create` writes it at once, `suggest` waits for someone to accept it, `edit` changes `noteId`. */
    mode: "create" | "edit" | "suggest";
    noteId?: string;
    standing: boolean;
    /** The entry the text was filled in from. It is sent even when the new entry replaces nothing. */
    startedFromId?: string;
    /** The entry this one replaces, or "" for none. */
    supersedesId: string;
    title: string;
    /** The version of `noteId` this text was written from, so a change made since is not overwritten. */
    version?: number;
    why: string;
}

export const emptyDraft = (kind: TeamNote["kind"], mode: "create" | "suggest"): TeamNoteDraft => {
    return { body: "", decidedOn: "", kind, mode, standing: false, supersedesId: "", title: "", why: "" };
};

/** A draft that starts from `note`: to change it, or to write what should replace it. */
export const draftFrom = (note: TeamNote, mode: TeamNoteDraft["mode"]): TeamNoteDraft => {
    const edit = mode === "edit";

    return {
        body: note.body,
        decidedOn: "",
        kind: note.kind,
        mode,
        ...(edit ? { noteId: note.id, version: note.updatedAt } : { startedFromId: note.id }),
        standing: !edit && note.standing === true,
        supersedesId: edit ? "" : note.id,
        title: note.title,
        why: note.why ?? "",
    };
};

export const sameDraft = (first: TeamNoteDraft, second: TeamNoteDraft): boolean =>
    first.body === second.body &&
    first.decidedOn === second.decidedOn &&
    first.standing === second.standing &&
    first.supersedesId === second.supersedesId &&
    first.title === second.title &&
    first.why === second.why;

const bytes = (text: string): number => new TextEncoder().encode(text.trim()).length;

/** A field too long to send: the backend's argument limit would refuse it with no field and no words of ours. */
export const tooLong = (draft: TeamNoteDraft): { code: ProjectNoteRefusal; field: string } | undefined => {
    if (bytes(draft.title) > NOTE_TITLE_MAX_BYTES) {
        return { code: PROJECT_NOTE_REFUSALS.TITLE_TOO_LONG, field: "title" };
    }

    if (bytes(draft.body) > NOTE_BODY_MAX_BYTES) {
        return { code: PROJECT_NOTE_REFUSALS.BODY_TOO_LONG, field: "body" };
    }

    return draft.kind === "decision" && bytes(draft.why) > NOTE_WHY_MAX_BYTES ? { code: PROJECT_NOTE_REFUSALS.WHY_TOO_LONG, field: "why" } : undefined;
};
