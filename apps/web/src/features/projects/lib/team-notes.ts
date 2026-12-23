/** The team notes a project's panel shows, and the text a person is writing for one. */
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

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
    /** The entry this one replaces, or "" for none. */
    supersedesId: string;
    title: string;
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
        ...(edit && { noteId: note.id }),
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
