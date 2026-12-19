import { describe, expect, it } from "vitest";

import {
    ARCHIVED_PAGE_DEFAULT,
    ARCHIVED_PAGE_MAX,
    ARCHIVED_SEARCH_MAX_TERMS,
    archivedPageSize,
    archivedQueryTerms,
    matchesArchivedQuery,
} from "./archived-threads-logic";

const FACTS = {
    computers: ["Studio Mac"],
    folders: ["/Users/ada/work/neore-api", "api-sandbox"],
    projectTitle: "Billing Rewrite",
    title: "Fix the invoice export",
};

describe("archivedQueryTerms", () => {
    it("folds case and splits on whitespace", () => {
        expect(archivedQueryTerms("  Invoice   EXPORT ")).toEqual(["invoice", "export"]);
    });

    it("reads nothing from a missing or blank search", () => {
        expect(archivedQueryTerms(undefined)).toEqual([]);
        expect(archivedQueryTerms(" ".repeat(3))).toEqual([]);
    });

    it("keeps no more than the word cap", () => {
        expect(archivedQueryTerms("a b c d e f g h i j k l")).toHaveLength(ARCHIVED_SEARCH_MAX_TERMS);
    });

    it("folds compatibility forms, so a full-width search finds its plain text", () => {
        expect(archivedQueryTerms("ＩＮＶＯＩＣＥ")).toEqual(["invoice"]);
    });
});

describe("matchesArchivedQuery", () => {
    it("matches every chat when there is nothing to look for", () => {
        expect(matchesArchivedQuery(FACTS, [])).toBe(true);
    });

    it("needs every word, each in any one field", () => {
        expect(matchesArchivedQuery(FACTS, archivedQueryTerms("invoice studio"))).toBe(true);
        expect(matchesArchivedQuery(FACTS, archivedQueryTerms("invoice laptop"))).toBe(false);
    });

    it("is a substring match, so part of a word or path finds it", () => {
        expect(matchesArchivedQuery(FACTS, archivedQueryTerms("neore-"))).toBe(true);
    });

    it("compares a title written in another script", () => {
        const facts = { ...FACTS, title: "請求書のエクスポート" };

        expect(matchesArchivedQuery(facts, archivedQueryTerms("エクスポート"))).toBe(true);
    });

    it("finds nothing for a chat with no project, folder or computer by those words", () => {
        const bare = { computers: [], folders: [], projectTitle: undefined, title: "Plain" };

        expect(matchesArchivedQuery(bare, archivedQueryTerms("studio"))).toBe(false);
    });
});

describe("archivedPageSize", () => {
    it("reads the default for a missing or non-finite size", () => {
        expect(archivedPageSize(undefined)).toBe(ARCHIVED_PAGE_DEFAULT);
        expect(archivedPageSize(NaN)).toBe(ARCHIVED_PAGE_DEFAULT);
        expect(archivedPageSize(Infinity)).toBe(ARCHIVED_PAGE_DEFAULT);
    });

    it("keeps a size within one and the page cap", () => {
        expect(archivedPageSize(0)).toBe(1);
        expect(archivedPageSize(-5)).toBe(1);
        expect(archivedPageSize(30.9)).toBe(30);
        expect(archivedPageSize(1_000_000)).toBe(ARCHIVED_PAGE_MAX);
    });
});
