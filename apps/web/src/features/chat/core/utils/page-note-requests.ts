/**
 * Notes on places of a page, on their way from the desktop app into one composer (`page-note-intake.ts`). The composer of the chat they are
 * for takes them and says what became of them; only types here, so nothing of it weighs on a page that never sees a note.
 */
import { createRequestChannel } from "@/features/chat/core/stores/request-channel-store";

import type { PageNote } from "./page-note";

/** The fixed words the desktop app knows (`apps/desktop/src/browser/pointing/notes.ts`). */
export type PageNoteResult = "added" | "added-without-pictures" | "editing" | "no-box" | "signed-out" | "text-only" | "too-many-files" | "wrong-mode";

export interface IncomingPageNote extends Omit<PageNote, "number"> {
    /** The person's own words. */
    note: string;
    picture: Uint8Array;
}

export interface PageNotesRequest {
    /** The account they were taken under; another one gets nothing. */
    accountId: string | undefined;
    answer: (result: PageNoteResult) => void;
    notes: IncomingPageNote[];
    /** The chat they are for; the new chat's composer when absent. */
    threadId: string | undefined;
}

/** How long a composer has to take them: a new chat's composer may still be loading. */
export const PAGE_NOTES_TAKE_MS = 10_000;

/** The one batch that waits. Read by the composers (`thread/use-page-notes.ts`). */
export const pageNotesChannel = createRequestChannel<PageNotesRequest>();

/** Waits for the composer of `threadId`, and says what it did; `no-box` when none takes them in time. */
export const requestPageNotes = (request: Omit<PageNotesRequest, "answer">): Promise<PageNoteResult> =>
    new Promise((resolve) => {
        const timer = setTimeout(() => {
            // Not left for a composer that opens later: the desktop app keeps the notes.
            pageNotesChannel.store.getState().take();
            resolve("no-box");
        }, PAGE_NOTES_TAKE_MS);

        pageNotesChannel.request({
            ...request,
            answer: (result) => {
                clearTimeout(timer);
                resolve(result);
            },
        });
    });

/** Forgets a batch a test left waiting. */
export const resetPageNotesForTests = (): void => {
    pageNotesChannel.store.getState().take();
};
