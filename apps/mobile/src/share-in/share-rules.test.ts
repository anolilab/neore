import { describe, expect, it } from "vitest";

import { redirectSystemPath } from "../../app/+native-intent";
import { createIncomingShares } from "./incoming-shares";
import { sharedTextOf } from "./received-text";

describe(createIncomingShares, () => {
    it("opens each share once, in the order they came, for the account signed in or the next one to sign in", () => {
        const shares = createIncomingShares();

        shares.add("first", undefined);
        shares.add("second", "ada");

        const [first, second] = shares.open("ada") as [string, string];

        expect([shares.textOf(first), shares.textOf(second)]).toStrictEqual(["first", "second"]);
        expect(shares.open("ada")).toStrictEqual([]);

        shares.drop(first);

        expect(shares.textOf(first)).toBeUndefined();
        expect(shares.textOf(second)).toBe("second");
    });

    it("never shows an account's share to another, opened or not", () => {
        const shares = createIncomingShares();

        shares.add("ada's", "ada");

        expect(shares.open("bob")).toStrictEqual([]);

        shares.add("ada's again", "ada");

        const [opened] = shares.open("ada") as [string];

        shares.open("bob");

        expect(shares.textOf(opened)).toBeUndefined();
    });

    it("clears an account's shares when it signs out, and keeps one that came while nobody was signed in", () => {
        const shares = createIncomingShares();

        shares.add("ada's", "ada");
        shares.endAccount();
        shares.add("for whoever signs in", undefined);
        shares.endAccount();

        expect(shares.open("ada").map((id) => shares.textOf(id))).toStrictEqual(["for whoever signs in"]);
    });

    it("reads nothing of a share that still waits", () => {
        const shares = createIncomingShares();

        shares.add("waiting", undefined);

        expect(shares.textOf("share-1")).toBeUndefined();
    });
});

describe(sharedTextOf, () => {
    it.each([
        { payloads: [{ shareType: "text", value: "  words \n" }], text: "words" },
        { payloads: [{ shareType: "url", value: "https://a.example/x" }, { shareType: "text", value: "A title" }], text: "A title\nhttps://a.example/x" },
        { payloads: [{ shareType: "text", value: "See https://a.example/x" }, { shareType: "url", value: "https://a.example/x" }], text: "See https://a.example/x" },
        { payloads: [{ shareType: "file", value: "file:///a.txt" }, { shareType: "text", value: " " }], text: undefined },
    ] as const)("reads $text", ({ payloads, text }) => {
        expect(sharedTextOf(payloads)).toBe(text);
    });
});

describe(redirectSystemPath, () => {
    it.each([
        { initial: true, path: "neore-mobile://expo-sharing", to: "/" },
        { initial: false, path: "neore-mobile://expo-sharing", to: null },
        { initial: false, path: "neore-mobile://auth/callback?code=1", to: "neore-mobile://auth/callback?code=1" },
        { initial: true, path: "neore-mobile://chat/t1?from=expo-sharing", to: "neore-mobile://chat/t1?from=expo-sharing" },
    ])("sends $path (launch: $initial) to $to", ({ initial, path, to }) => {
        expect(redirectSystemPath({ initial, path })).toBe(to);
    });
});
