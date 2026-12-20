import { describe, expect, it } from "vitest";

import { bearerReferrerMeta, isBearerPage, isSnapshotPath, redirectsToSnapshot, snapshotTokensOf } from "@/lib/snapshot-link";

const TOKEN = "34".repeat(32);

describe("redirectsToSnapshot", () => {
    it("sees a snapshot link as the destination, however many times it is percent-encoded", () => {
        expect(redirectsToSnapshot(`?redirectTo=/snapshot/${TOKEN}`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%2Fsnapshot%2F${TOKEN}`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%252Fsnapshot%252F${TOKEN}`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%25252Fsnapshot%25252F${TOKEN}`)).toBe(true);
    });

    it("reads the query without its question mark, after other parameters, and as the router parsed it", () => {
        expect(redirectsToSnapshot(`redirectTo=%2Fsnapshot%2F${TOKEN}`)).toBe(true);
        expect(redirectsToSnapshot(`?invite=x&redirectTo=%2Fsnapshot%2F${TOKEN}&other=1`)).toBe(true);
        expect(redirectsToSnapshot({ redirectTo: `/snapshot/${TOKEN}` })).toBe(true);
        expect(redirectsToSnapshot({ redirectTo: `%2Fsnapshot%2F${TOKEN}` })).toBe(true);
    });

    it("sees a destination the router would read as a JSON string, written with its quotes", () => {
        expect(redirectsToSnapshot(`?redirectTo=%22%2Fsnapshot%2F${TOKEN}%22`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%22%252Fsnapshot%252F${TOKEN}%22`)).toBe(true);
    });

    it("sees a destination the router would read as a JSON string with Unicode escapes, and leaves malformed or ordinary text alone", () => {
        expect(redirectsToSnapshot(`?redirectTo=%22%5Cu002fsnapshot%5Cu002f${TOKEN}%22`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%22%5C%2Fsnapshot%5C%2F${TOKEN}%22`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%2522%255Cu002fsnapshot%255Cu002f${TOKEN}%2522`)).toBe(true);
        expect(redirectsToSnapshot({ redirectTo: String.raw`"\u002fsnapshot\u002f${TOKEN}"` })).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%22%5Cu002fchat%5Cu002fthread-1%22`)).toBe(false);
        expect(redirectsToSnapshot(`?redirectTo=%22%5Cu00%22`)).toBe(false);
        expect(redirectsToSnapshot(`?redirectTo=%22%2Fchat`)).toBe(false);
    });

    it("sees a destination with a locale prefix, a query or a fragment, and an absolute one", () => {
        expect(redirectsToSnapshot(`?redirectTo=%2Fde%2Fsnapshot%2F${TOKEN}`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%2Fsnapshot%2F${TOKEN}%3Fa%3D1%23top`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=${encodeURIComponent(`https://app.example/snapshot/${TOKEN}`)}`)).toBe(true);
    });

    it("sees a protocol-relative destination, which the router opens as the snapshot link, under every spelling of its slashes", () => {
        const spellings = [
            `?redirectTo=%2F%2Fsnapshot%2F${TOKEN}`,
            `?redirectTo=//snapshot/${TOKEN}`,
            `?redirectTo=%2F%5Csnapshot%2F${TOKEN}`,
            String.raw`?redirectTo=/\snapshot/${TOKEN}`,
            String.raw`?redirectTo=%22\/\/snapshot\/${TOKEN}%22`,
            String.raw`?redirectTo=%22//\u0073napshot/${TOKEN}%22`,
            String.raw`?redirectTo=%22\u002f\u002fsnapshot\u002f${TOKEN}%22`,
        ];

        for (const search of spellings) {
            expect(snapshotTokensOf(search), search).toEqual([TOKEN]);
            expect(isBearerPage("/auth/sign-in", search), search).toBe(true);
            expect(bearerReferrerMeta(search), search).toStrictEqual([{ content: "no-referrer", name: "referrer" }]);
        }

        // Read as a URL parser reads it, a slash-led address is a host and a path (`returnToHeader` sends that path), and that reading counts too.
        expect(snapshotTokensOf(`?redirectTo=%2F%2Fevil.example%2Fsnapshot%2F${TOKEN}`)).toEqual([TOKEN]);
        // An absolute address has a scheme: its host is not a path segment.
        expect(redirectsToSnapshot(`?redirectTo=${encodeURIComponent(`https://snapshot/${TOKEN}`)}`)).toBe(false);
    });

    it("sees a snapshot link inside another destination, to a bounded depth", () => {
        const signInTo = (destination: string): string => `/auth/sign-in?redirectTo=${encodeURIComponent(destination)}`;
        const inner = signInTo(`/snapshot/${TOKEN}`);
        const outer = signInTo(inner);

        expect(redirectsToSnapshot(`?redirectTo=${encodeURIComponent(inner)}`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=${encodeURIComponent(outer)}`)).toBe(true);
    });

    it("leaves a page whose destination is something else, or that has none, alone", () => {
        expect(redirectsToSnapshot("")).toBe(false);
        expect(redirectsToSnapshot("?redirectTo=%2Fchat%2Fthread-1")).toBe(false);
        expect(redirectsToSnapshot("?redirectTo=%2Fchat%2Fthread-1%23message-2")).toBe(false);
        expect(redirectsToSnapshot("?redirectTo=%2Fsnapshots-of-chat")).toBe(false);
        expect(redirectsToSnapshot("?redirectTo=%2Fthread%2Fabc123")).toBe(false);
        expect(redirectsToSnapshot(`?next=%2Fsnapshot%2F${TOKEN}`)).toBe(false);
        expect(redirectsToSnapshot("?redirectTo=%E0%A4%A")).toBe(false);
        expect(redirectsToSnapshot({ redirectTo: 5 })).toBe(false);
    });
});

describe("snapshotTokensOf", () => {
    it("names the token of the destination the router reads, whatever else the address holds", () => {
        expect(snapshotTokensOf(`?redirectTo=%2Fsnapshot%2F${TOKEN}`)).toEqual([TOKEN]);
        expect(snapshotTokensOf(`?redirectTo=%2Fsnap%09shot%2F${TOKEN}%3Fnext%3D%2Fsnapshot%2Fdecoy`)).toEqual([TOKEN]);
        expect(snapshotTokensOf(`?redirectTo=%2Fchat%2F${TOKEN}`)).toEqual([]);
        expect(snapshotTokensOf("")).toEqual([]);
    });

    it("names the token of a destination nested in a snapshot link's own query, as well as the outer one", () => {
        const other = "56".repeat(32);

        for (const outer of [`/snapshot/${TOKEN}`, `//de/snapshot/${TOKEN}`, `/%64e/snapshot/${TOKEN}`]) {
            const tokens = snapshotTokensOf(`?redirectTo=${encodeURIComponent(`${outer}?redirectTo=${encodeURIComponent(`/snapshot/${other}`)}`)}`);

            expect(tokens, outer).toContain(TOKEN);
            expect(tokens, outer).toContain(other);
        }
    });
});

describe("isBearerPage", () => {
    it("holds for a snapshot link and for the sign-in page that returns to one, under any locale prefix", () => {
        const search = `?redirectTo=%2Fsnapshot%2F${TOKEN}`;

        expect(isBearerPage(`/snapshot/${TOKEN}`)).toBe(true);
        expect(isBearerPage("/auth/sign-in", search)).toBe(true);
        expect(isBearerPage("/de/auth/sign-in", search)).toBe(true);
        expect(isBearerPage("/auth/sign-up", search)).toBe(true);
        expect(isBearerPage("/auth/forgot-password", search)).toBe(true);
        expect(isBearerPage("/auth/callback", search)).toBe(true);
    });

    it("holds for a snapshot path the router matches whatever the case or encoding of the segment's name, as a page and as a destination", () => {
        expect(isSnapshotPath(`/Snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`/SNAPSHOT/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`/%73napshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`/DE/Snapshot/${TOKEN}`)).toBe(true);
        expect(isBearerPage(`/Snapshot/${TOKEN}`)).toBe(true);
        expect(redirectsToSnapshot(`?redirectTo=%2F%53NAPSHOT%2F${TOKEN}`)).toBe(true);
        expect(isSnapshotPath("/snapshots/x")).toBe(false);
    });

    it("holds for a snapshot path the router reaches through extra slashes, where the locale rewrite or a request leaves a protocol-relative one", () => {
        expect(isSnapshotPath(`/de//snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(String.raw`/de/\snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`//snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath("//evil.example/snapshot/x")).toBe(false);
        expect(isSnapshotPath("/de//snapshots/x")).toBe(false);
    });

    it("holds for a request path that starts with extra slashes before its locale prefix, which the router collapses first", () => {
        expect(isSnapshotPath(`//de/snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(String.raw`//de/\snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(String.raw`/\de/snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`//de/snapshots/${TOKEN}`)).toBe(false);
        expect(isSnapshotPath(`//de/chat/${TOKEN}`)).toBe(false);
    });

    it("holds for a locale prefix written with a percent-escape, which the router decodes only after it has read the prefix", () => {
        expect(isSnapshotPath(`/%64e/snapshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`/%44E/%53napshot/${TOKEN}`)).toBe(true);
        expect(isSnapshotPath(`/%64e/snapshots/${TOKEN}`)).toBe(false);
        expect(isSnapshotPath(`/%64e/chat/${TOKEN}`)).toBe(false);
    });

    it("does not hold for a sign-in page that returns elsewhere", () => {
        expect(isBearerPage("/auth/sign-in", "?redirectTo=%2Fchat")).toBe(false);
        expect(isBearerPage("/auth/sign-in")).toBe(false);
        expect(isSnapshotPath("/auth/sign-in")).toBe(false);
    });
});

describe("bearerReferrerMeta", () => {
    it("asks for no referrer on a page whose query returns to a snapshot link, as the router parsed it, and on no other", () => {
        expect(bearerReferrerMeta({ redirectTo: `/snapshot/${TOKEN}` })).toStrictEqual([{ content: "no-referrer", name: "referrer" }]);
        expect(bearerReferrerMeta({ redirectTo: "/chat" })).toStrictEqual([]);
        expect(bearerReferrerMeta({})).toStrictEqual([]);
    });
});
