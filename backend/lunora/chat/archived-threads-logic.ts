/**
 * Searching the caller's archived chats: the pure part.
 *
 * A chat is found by what the person remembers about it, not by one column: its title, the project it sits in, the folder it works in
 * (a computer-run chat's folder, or the project's own) and the name of the computer that folder is on. `archived-threads.ts` joins those
 * four facts for one page of rows and asks {@link matchesArchivedQuery} about each.
 */

/** The longest search text the procedure accepts, in characters. A longer one is refused by validation, never cut. */
export const ARCHIVED_SEARCH_MAX_QUERY = 200;

/** The most separate words a search is read as; the rest are ignored, so a pasted paragraph cannot widen the work. */
export const ARCHIVED_SEARCH_MAX_TERMS = 8;

/** Rows one call looks at when the caller names no size. */
export const ARCHIVED_PAGE_DEFAULT = 50;

/** The most rows one call looks at, whatever the caller asks for: the whole bound of the read, since a match is decided in memory. */
export const ARCHIVED_PAGE_MAX = 100;

/** What a search compares a chat against. Each text is a separate field, so a word may match any one of them. */
export interface ArchivedThreadFacts {
    /** Computers the chat's folder or project sits on (the project's machine, a host session's computer). */
    computers: ReadonlyArray<string>;
    /** Folders the chat works in: the project's absolute path (its owner's only) and a host session's folder label. */
    folders: ReadonlyArray<string>;
    projectTitle: string | undefined;
    title: string | undefined;
}

const WHITESPACE = /\s+/u;

const fold = (text: string): string => text.normalize("NFKC").toLocaleLowerCase();

/** The words of a search, folded for comparison. Empty when there is nothing to look for. */
export const archivedQueryTerms = (query: string | undefined): string[] => {
    if (query === undefined) {
        return [];
    }

    return fold(query)
        .split(WHITESPACE)
        .filter((term) => term.length > 0)
        .slice(0, ARCHIVED_SEARCH_MAX_TERMS);
};

/** The page size to read: the caller's, kept within `1..ARCHIVED_PAGE_MAX`; a missing or non-finite one reads the default. */
export const archivedPageSize = (requested: number | undefined): number => {
    if (requested === undefined || !Number.isFinite(requested)) {
        return ARCHIVED_PAGE_DEFAULT;
    }

    return Math.min(ARCHIVED_PAGE_MAX, Math.max(1, Math.floor(requested)));
};

/**
 * Whether the chat answers the search: every word appears in at least one of its fields. No words matches everything, which is the
 * unfiltered list.
 */
export const matchesArchivedQuery = (facts: ArchivedThreadFacts, terms: ReadonlyArray<string>): boolean => {
    if (terms.length === 0) {
        return true;
    }

    const fields = [facts.title, facts.projectTitle, ...facts.folders, ...facts.computers]
        .filter((field): field is string => field !== undefined)
        .map((field) => fold(field));

    return terms.every((term) => fields.some((field) => field.includes(term)));
};
