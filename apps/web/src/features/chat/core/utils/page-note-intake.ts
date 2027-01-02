/**
 * A batch of notes the desktop app handed over: checked again field by field, then given to the composer of the chat on screen. Loaded only
 * when a batch arrives, so none of it is in the first load.
 */
import { focusedThreadIdOf, openThreadIds } from "@/features/chat/split/split-layout";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";

import { isPageNote, pageNoteOf } from "./page-note";
import type { IncomingPageNote, PageNoteResult } from "./page-note-requests";
import { requestPageNotes } from "./page-note-requests";

const MAX_NOTES = 10;
const MAX_NOTE = 2000;
const MAX_PICTURE = 1024 * 1024;
const MAX_ALL_PICTURES = 10 * 1024 * 1024;
const JPEG_START = [0xff, 0xd8, 0xff];
/** The chat in the address; `/chat` alone is the new chat. */
const CHAT_PATH = /^\/chat\/([^/]+)\/?$/u;
const NEW_CHAT_PATH = /^\/chat\/?$/u;

const readNote = (value: unknown): IncomingPageNote | undefined => {
    const { note, page, picture, spot } = (value ?? {}) as Partial<Record<"note" | "page" | "picture" | "spot", unknown>>;
    const { data } = (picture ?? {}) as { data?: unknown };
    // A number of one, so the rest is checked; the composer gives it its own.
    const words = pageNoteOf({ number: 1, page, spot });

    if (typeof note !== "string" || note.trim() === "" || note.length > MAX_NOTE || words === undefined || !isPageNote(words)) {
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

    const read = notes.map((note) => readNote(note));

    if (read.includes(undefined) || (read as IncomingPageNote[]).reduce((sum, { picture }) => sum + picture.length, 0) > MAX_ALL_PICTURES) {
        return undefined;
    }

    return { id, notes: read as IncomingPageNote[] };
};

/** The chat the notes go to: the focused pane's, else the one in the address; the new chat elsewhere. */
export const pageNoteTarget = (pathname: string): { isElsewhere: boolean; isNewChat: boolean; threadId: string | undefined } => {
    const inAddress = CHAT_PATH.exec(pathname)?.[1];

    if (inAddress !== undefined) {
        const { layout } = useSplitLayoutStore.getState();
        const focused = openThreadIds(layout).includes(inAddress) ? focusedThreadIdOf(layout) : undefined;

        return { isElsewhere: false, isNewChat: false, threadId: focused ?? inAddress };
    }

    return { isElsewhere: !NEW_CHAT_PATH.test(pathname), isNewChat: true, threadId: undefined };
};

export interface PageNoteIntake {
    /** The account signed in now; `undefined` while the session loads, and signed out is `SIGNED_OUT`. */
    accountAtStart: string | undefined;
    currentAccount: () => string | undefined;
    isSignedIn: boolean;
    openNewChat: () => Promise<void>;
    pathname: string;
}

/** What to answer the desktop app about a batch; `undefined` for one that has no id to answer about. */
export const takeInPageNotes = async (
    value: unknown,
    { accountAtStart, currentAccount, isSignedIn, openNewChat, pathname }: PageNoteIntake,
): Promise<{ id: string; result: PageNoteResult | "invalid" } | undefined> => {
    const batch = readPageNoteBatch(value);

    if (batch === undefined) {
        const { id } = (value ?? {}) as { id?: unknown };

        // Not one of the words the desktop knows: it counts as not added.
        return typeof id === "string" ? { id, result: "invalid" } : undefined;
    }

    if (!isSignedIn) {
        return { id: batch.id, result: "signed-out" };
    }

    // Across an account switch the notes go to neither account.
    if (accountAtStart !== undefined && currentAccount() !== accountAtStart) {
        return { id: batch.id, result: "no-box" };
    }

    const target = pageNoteTarget(pathname);

    if (target.isElsewhere) {
        await openNewChat();
    }

    return { id: batch.id, result: await requestPageNotes({ accountId: accountAtStart, notes: batch.notes, threadId: target.threadId }) };
};
