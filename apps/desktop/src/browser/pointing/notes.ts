/**
 * The notes of a person on places of pages, as they wait in the shell and as they are handed to the site (`window/picker-api.ts`,
 * `apps/web/src/lib/native/bridge.ts`). Every bound here is checked again by the site that receives them.
 */
import type { PageWords, SpotWords } from "./spot.js";

export const PAGE_NOTE_LIMITS = {
    note: 2000,
    notes: 10,
} as const;

export interface NotePicture {
    data: Uint8Array;
    height: number;
    width: number;
}

export interface NoteSpot extends SpotWords {
    height: number;
    kind: "area" | "element";
    width: number;
}

export interface PageNote {
    note: string;
    page: PageWords;
    picture: NotePicture;
    spot: NoteSpot;
}

export interface PageNoteBatch {
    id: string;
    notes: PageNote[];
}

/** What the site answers about a batch it took: a fixed word, never free text. Anything else counts as not added. */
export const NOTE_RESULTS = ["added", "added-without-pictures", "no-box", "wrong-mode", "text-only", "editing", "too-long", "too-many-files", "signed-out"] as const;

export type NoteResult = (typeof NOTE_RESULTS)[number];

/** The panel's own words for what became of them. */
export const RESULT_WORDS: Readonly<Record<NoteResult | "unknown", string>> = {
    added: "The notes are in the message box.",
    "added-without-pictures": "The notes are in the message box. A coding agent gets no pictures, so only the words went.",
    editing: "A message is being edited. Finish or cancel that first. The notes are still here.",
    "no-box": "There is no message box that can take them. Open a chat you can write in. The notes are still here.",
    "signed-out": "Sign in first. The notes are still here.",
    "text-only": "This chat keeps no history and sends text only. The notes are still here.",
    "too-long": "These notes and the lines of a pull request in the message are more than one message can hold. Send those first. The notes are still here.",
    "too-many-files": "A message takes at most 20 files. Remove some first. The notes are still here.",
    unknown: "The app could not take the notes. They are still here.",
    "wrong-mode": "This chat makes images or videos. Switch it to text first. The notes are still here.",
};

export const NO_ANSWER = "The app did not answer. The notes are still here.";
