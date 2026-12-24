/**
 * The limits of a project's team notes. Imports nothing, so the code that shows them to a person can share these numbers.
 *
 * A metered `.global()` read is charged the whole row, so a row is small and a project's rows are capped: 120 active rows of at
 * most 2 KB are about 240 KB, which one read page holds.
 */

/** Bytes (UTF-8) a title may take. */
export const NOTE_TITLE_MAX_BYTES = 100;

/** Bytes a note's body, or what a decision says was decided, may take. */
export const NOTE_BODY_MAX_BYTES = 1000;

/** Bytes a decision's reason may take. */
export const NOTE_WHY_MAX_BYTES = 600;

/** Active rows (notes and decisions together) one project holds. */
export const MAX_ACTIVE_NOTES = 120;

/** Of those, decisions. */
export const MAX_ACTIVE_DECISIONS = 40;

/** Of those, decisions marked `standing`, which every run is given whatever it asks. */
export const MAX_STANDING_DECISIONS = 3;

/** Suggested rows one project holds, as many as a list reads. */
export const MAX_SUGGESTED_NOTES = 60;

/** Suggested rows one person may have waiting in one project. */
export const MAX_SUGGESTIONS_PER_AUTHOR = 5;

/** Rows of one project a list returns: its cap, plus one that says there are more. */
export const NOTES_LIST_LIMIT = MAX_ACTIVE_NOTES + 1;

/** What a refused write says, in `data.code`, so a form words it as its own check. */
export const PROJECT_NOTE_REFUSALS = {
    ACTIVE_CAP: "PROJECT_NOTE_ACTIVE_CAP",
    AUTHOR_SUGGESTION_CAP: "PROJECT_NOTE_AUTHOR_SUGGESTION_CAP",
    BAD_DATE: "PROJECT_NOTE_BAD_DATE",
    BAD_SUPERSEDES: "PROJECT_NOTE_BAD_SUPERSEDES",
    BODY_MISSING: "PROJECT_NOTE_BODY_MISSING",
    BODY_TOO_LONG: "PROJECT_NOTE_BODY_TOO_LONG",
    CONTROL_CHARACTERS: "PROJECT_NOTE_CONTROL_CHARACTERS",
    DECISION_CAP: "PROJECT_NOTE_DECISION_CAP",
    DECISION_IMMUTABLE: "PROJECT_NOTE_DECISION_IMMUTABLE",
    FRAME_TEXT: "PROJECT_NOTE_FRAME_TEXT",
    SECRET: "PROJECT_NOTE_SECRET",
    STANDING_CAP: "PROJECT_NOTE_STANDING_CAP",
    STATE_STALE: "PROJECT_NOTE_STATE_STALE",
    SUGGESTION_CAP: "PROJECT_NOTE_SUGGESTION_CAP",
    TITLE_MISSING: "PROJECT_NOTE_TITLE_MISSING",
    TITLE_TOO_LONG: "PROJECT_NOTE_TITLE_TOO_LONG",
    WHY_MISSING: "PROJECT_NOTE_WHY_MISSING",
    WHY_TOO_LONG: "PROJECT_NOTE_WHY_TOO_LONG",
} as const;

export type ProjectNoteRefusal = (typeof PROJECT_NOTE_REFUSALS)[keyof typeof PROJECT_NOTE_REFUSALS];

/** The levels a member can hold, lowest first. */
const NOTE_LEVELS = ["hidden", "read", "suggest", "edit"] as const;

export type NoteLevel = (typeof NOTE_LEVELS)[number];

/** Whether `level` reaches `needed`. */
export const levelAtLeast = (level: NoteLevel, needed: NoteLevel): boolean => NOTE_LEVELS.indexOf(level) >= NOTE_LEVELS.indexOf(needed);

/** Where a run's team notes are stored for the export file: under its browser prefix, deleted with the browser pages. */
export const projectNotesExportKey = (prefix: string): string => `${prefix}project-notes.json`;

/**
 * The most the stored section can be. A row is at most about 2 KB with its fields, so this holds several thousand notes a person
 * wrote; past it the write fails and so does the export, which never completes with some left out.
 */
export const PROJECT_NOTES_EXPORT_MAX_BYTES = 16 * 1024 * 1024;
