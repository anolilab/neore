/**
 * A note a person wrote on a place of a page in the desktop app's browser panel. Its picture is an ordinary attachment; the page's own words
 * travel on that attachment, as a voice note's transcript does, and go to the model as the marked, untrusted part a page is sent in
 * (`pageContext` of `/chat/start`). The person's own words are ordinary text in the box.
 */
import { cutText } from "@neore/ai/utils/cut-text";

import { MAX_PAGE_CHARS } from "./page-budget";

/** The words about the element that was pointed at: all of them the page's, cleaned and bounded by the desktop app, and checked again here. */
export interface PageNoteSpot {
    classes: string;
    frameSite?: string;
    height: number;
    id: string;
    kind: "area" | "element";
    name: string;
    path: string;
    role: string;
    tag: string;
    testId: string;
    text: string;
    width: number;
}

export interface PageNote {
    /** The number the person's text refers to it by. */
    number: number;
    page: { address: string; title: string };
    spot: PageNoteSpot;
}

export const PAGE_NOTE_SPOT_LIMITS = {
    classes: 120,
    frameSite: 100,
    id: 80,
    name: 120,
    path: 300,
    role: 40,
    tag: 40,
    testId: 80,
    text: 200,
} as const;

export const PAGE_ADDRESS_LIMIT = 1500;
export const PAGE_TITLE_LIMIT = 200;

const isText = (value: unknown, limit: number): value is string => typeof value === "string" && value.length <= limit;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

const isWebAddress = (value: unknown): value is string => {
    if (!isText(value, PAGE_ADDRESS_LIMIT)) {
        return false;
    }

    const protocol = URL.parse(value)?.protocol;

    return protocol === "https:" || protocol === "http:";
};

const isSpot = (value: unknown): value is PageNoteSpot => {
    const spot = (value ?? {}) as Partial<Record<keyof PageNoteSpot, unknown>>;

    return (
        ["area", "element"].includes(spot.kind as string) &&
        isCount(spot.height) &&
        isCount(spot.width) &&
        (spot.frameSite === undefined || isText(spot.frameSite, PAGE_NOTE_SPOT_LIMITS.frameSite)) &&
        (["classes", "id", "name", "path", "role", "tag", "testId", "text"] as const).every((key) => isText(spot[key], PAGE_NOTE_SPOT_LIMITS[key]))
    );
};

/** Whether a value is a note's page words; storage and the shell are read back as untrusted. */
export const isPageNote = (value: unknown): value is PageNote => {
    const note = (value ?? {}) as Partial<Record<keyof PageNote, unknown>>;
    const page = (note.page ?? {}) as Partial<Record<keyof PageNote["page"], unknown>>;

    return (
        Number.isSafeInteger(note.number) &&
        (note.number as number) > 0 &&
        isWebAddress(page.address) &&
        isText(page.title, PAGE_TITLE_LIMIT) &&
        isSpot(note.spot)
    );
};

/** A note's words rebuilt field by field, so nothing else a stored or received value holds goes along. */
export const pageNoteOf = (value: unknown): PageNote | undefined => {
    if (!isPageNote(value)) {
        return undefined;
    }

    const { number, page, spot } = value;
    const { classes, frameSite, height, id, kind, name, path, role, tag, testId, text, width } = spot;

    return {
        number,
        page: { address: page.address, title: page.title },
        spot: { classes, ...(frameSite !== undefined && { frameSite }), height, id, kind, name, path, role, tag, testId, text, width },
    };
};

export const pageNoteFileName = (number: number): string => `page-note-${String(number)}.jpg`;

/** The element's kind and name in a few words. */
export const pageNoteLabel = ({ name, role, tag, text }: PageNoteSpot): string => {
    const kind = ["", "generic", "none"].includes(role) ? tag : role;
    const words = name === "" ? text : name;

    if (words === "") {
        return kind;
    }

    // As the desktop app's own label: a cut name ends in an ellipsis.
    const shown = words.length > 60 ? `${cutText(words, 60)}…` : words;

    return `${kind} “${shown}”`;
};

/** What identifies the place, on one line. Written for the model, so it is not translated. */
export const pageNoteWords = ({ spot }: PageNote): string => {
    const { classes, frameSite, height, id, kind, name, path, role, tag, testId, text, width } = spot;
    const selector = `${tag}${id === "" ? "" : `#${id}`}${classes === "" ? "" : `.${classes.replaceAll(" ", ".")}`}`;

    return [
        `${kind === "area" ? "an area in " : ""}${role === "" ? tag : role}${name === "" ? "" : ` “${name}”`}`,
        selector,
        testId === "" ? "" : `data-testid ${testId}`,
        path === "" ? "" : `path ${path}`,
        `${String(width)}×${String(height)} px`,
        text === "" || text === name ? "" : `text “${text}”`,
        frameSite === undefined ? "" : `in a frame of ${frameSite}`,
    ]
        .filter((part) => part !== "")
        .join(", ");
};

interface NoteHolder {
    pageNote?: PageNote;
}

const notesOf = (attachments: ReadonlyArray<NoteHolder> | undefined): PageNote[] => (attachments ?? []).flatMap(({ pageNote }) => pageNote ?? []);

/** The number the next note of a draft takes, after those it already holds. */
export const nextPageNoteNumber = (attachments: ReadonlyArray<NoteHolder>): number => Math.max(0, ...notesOf(attachments).map(({ number }) => number)) + 1;

/** Why a draft with a note cannot go as it is headed: the page's words go with a text message of a chat that keeps its history only. */
export const pageNoteRefusal = ({ isStateless, isTextMode }: { isStateless: boolean; isTextMode: boolean }): "text-only" | "wrong-mode" | undefined => {
    if (!isTextMode) {
        return "wrong-mode";
    }

    return isStateless ? "text-only" : undefined;
};

/** The page a send carries beside its files (`pageContext` of `/chat/start`), or `undefined` for none. */
export const pageContextOf = (attachments: ReadonlyArray<NoteHolder> | undefined): { text: string; title: string; url: string } | undefined => {
    const notes = notesOf(attachments).toSorted((a, b) => a.number - b.number);
    const [first] = notes;

    if (first === undefined) {
        return undefined;
    }

    // Only a draft with notes of several hand-overs has more than ten, and each is then cut to its share.
    const share = Math.floor(MAX_PAGE_CHARS / notes.length) - 2;
    const text = notes
        .map((note) => cutText(`Picture ${String(note.number)} (${pageNoteFileName(note.number)}), on ${note.page.address}: ${pageNoteWords(note)}`, share))
        .join("\n\n");

    return { text, title: first.page.title, url: first.page.address };
};
