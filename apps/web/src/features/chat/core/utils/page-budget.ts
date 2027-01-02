/**
 * The most text the one page of a message may hold (`PAGE_CONTEXT_LIMITS` of the server). Lines of a pull request (`pull-request-page.ts`) and notes on
 * places of a page (`page-note.ts`) share it: `withPages` joins them into one page. No imports, since the desktop app's end-to-end test bundles `page-note.ts`.
 */
export const MAX_PAGE_CHARS = 32_000;

/** What the desktop app hands over in one batch of notes (`apps/desktop/src/browser/pointing/notes.ts`), checked again on arrival. */
export const PAGE_NOTE_BATCH_LIMITS = {
    note: 2000,
    notes: 10,
    picture: 1024 * 1024,
    pictures: 10 * 1024 * 1024,
} as const;
