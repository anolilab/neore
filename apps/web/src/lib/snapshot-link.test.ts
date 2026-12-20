import { describe, expect, it } from "vitest";

import { bearerReferrerMeta, isBearerPage, isSnapshotPath, redirectsToSnapshot, snapshotTokensOf } from "@/lib/snapshot-link";
import { AUTH_PAGES, decodedSearchOf, DESTINATIONS, parsedSearchOf, PATHS, searchOf, spellingNamed, TOKEN } from "@/lib/snapshot-link-test-kit";

const SIGN_IN = "/auth/sign-in";
const NO_REFERRER = [{ content: "no-referrer", name: "referrer" }];

/** The distinct tokens, in order: a destination read at each decoding names its token once per reading. */
const byString = (a: string, b: string): number => a.localeCompare(b);

const distinctSorted = (tokens: string[]): string[] => [...new Set(tokens)].toSorted(byString);

// Every spelling of a destination is run through each way a page asks about it, once: the table is `snapshot-link-test-kit.ts`.
describe("a destination spelling", () => {
    describe.each(DESTINATIONS)("$name", (spelling) => {
        const search = searchOf(spelling, TOKEN);
        const expected = spelling.snapshot ? NO_REFERRER : [];

        it("is read by redirectsToSnapshot as the query, without its question mark, and as the router parsed it", () => {
            expect(redirectsToSnapshot(search)).toBe(spelling.snapshot);
            expect(redirectsToSnapshot(search.slice(1))).toBe(spelling.snapshot);
            expect(redirectsToSnapshot(parsedSearchOf(spelling, TOKEN))).toBe(spelling.snapshot);
            expect(redirectsToSnapshot(decodedSearchOf(spelling, TOKEN))).toBe(spelling.snapshot);
        });

        it("makes the page that holds it a bearer page, or not", () => {
            expect(isBearerPage(SIGN_IN, search)).toBe(spelling.snapshot);
        });

        it("asks for no referrer from the page that holds it, as the query and as the router parsed it", () => {
            expect(bearerReferrerMeta(parsedSearchOf(spelling, TOKEN))).toStrictEqual(expected);
            expect(bearerReferrerMeta(search)).toStrictEqual(expected);
        });
    });
});

const PINNED = DESTINATIONS.flatMap((spelling) =>
    spelling.tokens ? [{ expected: spelling.tokens(TOKEN).toSorted(byString), name: spelling.name, search: searchOf(spelling, TOKEN) }] : [],
);

describe("snapshotTokensOf, for the spellings whose tokens the table pins", () => {
    it.each(PINNED)("names the tokens of: $name", ({ expected, search }) => {
        const found = snapshotTokensOf(search);

        expect(distinctSorted(found)).toEqual(expected);
    });
});

describe("a path spelling", () => {
    it.each(PATHS)("is matched by isSnapshotPath, and makes a page a bearer page, as the router reads it: $name", (spelling) => {
        const path = spelling.path(TOKEN);

        expect(isSnapshotPath(path), path).toBe(spelling.snapshot);
        expect(isBearerPage(path), path).toBe(spelling.snapshot);
    });
});

describe("redirectsToSnapshot", () => {
    it("reads the query after other parameters, and a value the router has not decoded", () => {
        expect(redirectsToSnapshot(`?invite=x&redirectTo=%2Fsnapshot%2F${TOKEN}&other=1`)).toBe(true);
        expect(redirectsToSnapshot({ redirectTo: `/snapshot/${TOKEN}` })).toBe(true);
        // A value the router has not decoded is read once off its encoding, as the string form is.
        expect(redirectsToSnapshot({ redirectTo: `%2Fsnapshot%2F${TOKEN}` })).toBe(true);
    });

    it("leaves a page that has no destination, or one that is not a string, alone", () => {
        expect(redirectsToSnapshot()).toBe(false);
        expect(redirectsToSnapshot("")).toBe(false);
        expect(redirectsToSnapshot({})).toBe(false);
        expect(redirectsToSnapshot({ redirectTo: 5 })).toBe(false);
    });
});

describe("snapshotTokensOf", () => {
    it("finds nothing in a page that has no destination", () => {
        expect(snapshotTokensOf()).toEqual([]);
        expect(snapshotTokensOf("")).toEqual([]);
    });
});

describe("isBearerPage", () => {
    it("holds for a snapshot link and for every kind of auth page that returns to one, under any locale prefix", () => {
        for (const page of AUTH_PAGES) {
            for (const name of ["plain", "encoded twice"]) {
                const search = searchOf(spellingNamed(name), TOKEN);

                expect(isBearerPage(page, search), `${page} ${name}`).toBe(true);
            }

            expect(isBearerPage(page, "?redirectTo=%2Fchat"), page).toBe(false);
            expect(isBearerPage(page), page).toBe(false);
        }
    });
});

describe("bearerReferrerMeta", () => {
    it("asks for nothing on a page that has no destination", () => {
        expect(bearerReferrerMeta({})).toStrictEqual([]);
    });
});
