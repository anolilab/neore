import { describe, expect, it } from "vitest";

import type { RecentSearch } from "./recent-searches";
import { addRecentSearch, MAX_RECENT_SEARCH_LENGTH, MAX_RECENT_SEARCHES, parseRecentSearches, removeRecentSearch } from "./recent-searches";

const threads = (query: string): RecentSearch => {
    return { query, type: "threads" };
};

describe("recent searches", () => {
    it("moves a repeated search to the top instead of listing it twice, whatever its case and spaces", () => {
        expect(addRecentSearch([threads("budget"), threads("launch")], threads(" Launch "))).toStrictEqual([threads("Launch"), threads("budget")]);
    });

    it("keeps the same text searched in titles and in messages apart", () => {
        const inMessages: RecentSearch = { query: "budget", type: "messages" };

        expect(addRecentSearch([threads("budget")], inMessages)).toStrictEqual([inMessages, threads("budget")]);
        expect(removeRecentSearch([inMessages, threads("budget")], inMessages)).toStrictEqual([threads("budget")]);
    });

    it("drops the oldest search past the limit", () => {
        const full = Array.from({ length: MAX_RECENT_SEARCHES }, (_, index) => threads(`search ${index}`));
        const next = addRecentSearch(full, threads("new"));

        expect(next).toHaveLength(MAX_RECENT_SEARCHES);
        expect(next[0]).toStrictEqual(threads("new"));
        expect(next).not.toContainEqual(threads(`search ${MAX_RECENT_SEARCHES - 1}`));
    });

    it("does not keep an empty or an overlong text", () => {
        const searches = [threads("budget")];

        expect(addRecentSearch(searches, threads("  "))).toBe(searches);
        expect(addRecentSearch(searches, threads("x".repeat(MAX_RECENT_SEARCH_LENGTH + 1)))).toBe(searches);
    });

    it("reads a stored list and leaves out what is no search", () => {
        expect(parseRecentSearches(JSON.stringify([threads("budget"), { query: 4, type: "threads" }, { query: "x", type: "other" }, null]))).toStrictEqual([
            threads("budget"),
        ]);
        expect(parseRecentSearches("{not json")).toStrictEqual([]);
        expect(parseRecentSearches("{\"query\":\"budget\"}")).toStrictEqual([]);
        expect(parseRecentSearches(null)).toStrictEqual([]);
    });
});
