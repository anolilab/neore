/** How many past searches an account keeps on a device. */
export const MAX_RECENT_SEARCHES = 10;

/** A longer text is a paste, not a search worth offering again: it is not kept (a cut copy would find something else). */
export const MAX_RECENT_SEARCH_LENGTH = 200;

/** One thread search the person ran: its text and what it looked in. */
export interface RecentSearch {
    query: string;
    type: "messages" | "threads";
}

/** The same search again, whatever its letter case. The same text in titles and in messages are two searches. */
const isSameSearch = (left: RecentSearch, right: RecentSearch): boolean =>
    left.type === right.type && left.query.toLocaleLowerCase() === right.query.toLocaleLowerCase();

const isRecentSearch = (value: unknown): value is RecentSearch => {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    const { query, type } = value as Partial<RecentSearch>;

    return typeof query === "string" && query.trim() !== "" && query.length <= MAX_RECENT_SEARCH_LENGTH && (type === "threads" || type === "messages");
};

/** The list with `search` on top, once, and at most `MAX_RECENT_SEARCHES` long. An empty or overlong text changes nothing. */
export const addRecentSearch = (searches: ReadonlyArray<RecentSearch>, search: RecentSearch): ReadonlyArray<RecentSearch> => {
    const added: RecentSearch = { query: search.query.trim(), type: search.type };

    if (!isRecentSearch(added)) {
        return searches;
    }

    return [added, ...searches.filter((other) => !isSameSearch(other, added))].slice(0, MAX_RECENT_SEARCHES);
};

export const removeRecentSearch = (searches: ReadonlyArray<RecentSearch>, search: RecentSearch): ReadonlyArray<RecentSearch> =>
    searches.filter((other) => !isSameSearch(other, search));

/** The stored list, newest first. Anything unreadable reads as empty, and an entry that is no search is left out. */
export const parseRecentSearches = (stored: string | null | undefined): ReadonlyArray<RecentSearch> => {
    if (!stored) {
        return [];
    }

    try {
        const parsed: unknown = JSON.parse(stored);

        return Array.isArray(parsed)
            ? parsed
                  .filter((value) => isRecentSearch(value))
                  .map(({ query, type }) => {
                      return { query, type };
                  })
                  .slice(0, MAX_RECENT_SEARCHES)
            : [];
    } catch {
        return [];
    }
};
