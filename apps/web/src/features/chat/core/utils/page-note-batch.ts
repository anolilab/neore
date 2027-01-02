/**
 * A batch of page notes as the desktop app hands it over, checked again field by field. Apart from the intake, and with no store behind it, so
 * the desktop's own end-to-end test runs this very check on what crosses the shell's bridge (`apps/desktop/e2e/pointing.spec.ts`).
 */
import { PAGE_NOTE_BATCH_LIMITS } from "./page-budget";
import { pageNoteOf } from "./page-note";
import type { IncomingPageNote } from "./page-note-requests";

const { note: MAX_NOTE, notes: MAX_NOTES, picture: MAX_PICTURE, pictures: MAX_ALL_PICTURES } = PAGE_NOTE_BATCH_LIMITS;
const JPEG_START = [0xff, 0xd8, 0xff];

const readNote = (value: unknown): IncomingPageNote | undefined => {
    const { note, page, picture, spot } = (value ?? {}) as Partial<Record<"note" | "page" | "picture" | "spot", unknown>>;
    const { data } = (picture ?? {}) as { data?: unknown };
    // A number of one, so the rest is checked; the composer gives it its own.
    const words = pageNoteOf({ number: 1, page, spot });

    if (typeof note !== "string" || note.trim() === "" || note.length > MAX_NOTE || words === undefined) {
        return undefined;
    }

    if (!(data instanceof Uint8Array) || data.length > MAX_PICTURE || JPEG_START.some((byte, index) => data[index] !== byte)) {
        return undefined;
    }

    return { note, page: words.page, picture: data, spot: words.spot };
};

/** The notes of a batch, or `undefined` when any part of it is not as it must be. */
export const readPageNoteBatch = (value: unknown): { id: string; notes: IncomingPageNote[] } | undefined => {
    const { id, notes } = (value ?? {}) as { id?: unknown; notes?: unknown };

    if (typeof id !== "string" || id === "" || id.length > 100 || !Array.isArray(notes) || notes.length === 0 || notes.length > MAX_NOTES) {
        return undefined;
    }

    const read = notes.flatMap((note) => readNote(note) ?? []);

    if (read.length !== notes.length || read.reduce((sum, { picture }) => sum + picture.length, 0) > MAX_ALL_PICTURES) {
        return undefined;
    }

    return { id, notes: read };
};
