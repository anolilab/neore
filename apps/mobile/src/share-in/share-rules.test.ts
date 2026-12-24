import { describe, expect, it } from "vitest";

import { redirectSystemPath } from "../../app/+native-intent";
import { createIncomingShares } from "./incoming-shares";
import { sharedTextOf } from "./received-text";

const words = (text: string) => {
    return { files: [], text };
};

describe(createIncomingShares, () => {
    it("opens each share once, in the order they came, for the account signed in or the next one to sign in", () => {
        const shares = createIncomingShares(() => {});

        shares.receive(undefined)(words("first"));
        shares.receive("ada")(words("second"));

        const [first, second] = shares.open("ada") as [string, string];

        expect([shares.read(first), shares.read(second)]).toMatchObject([{ text: "first" }, { text: "second" }]);
        expect(shares.open("ada")).toStrictEqual([]);

        shares.drop(first);

        expect(shares.read(first)).toBeUndefined();
        expect(shares.read(second)?.text).toBe("second");
    });

    it("never shows an account's share to another, opened or not", () => {
        const shares = createIncomingShares(() => {});

        shares.receive("ada")(words("ada's"));

        expect(shares.open("bob")).toStrictEqual([]);

        shares.receive("ada")(words("ada's again"));

        const [opened] = shares.open("ada") as [string];

        shares.open("bob");

        expect(shares.read(opened)).toBeUndefined();
    });

    it("clears an account's shares when it signs out, and keeps one that came while nobody was signed in", () => {
        const shares = createIncomingShares(() => {});

        shares.receive("ada")(words("ada's"));
        shares.endAccount();
        shares.receive(undefined)(words("for whoever signs in"));
        shares.endAccount();

        expect(shares.open("ada").map((id) => shares.read(id)?.text)).toStrictEqual(["for whoever signs in"]);
    });

    it("deletes the files of a share nobody will open, and leaves a taken share's to its chat", () => {
        const discarded: string[] = [];
        const shares = createIncomingShares((uri) => {
            discarded.push(uri);
        });
        const withFile = (uri: string) => {
            return { files: [{ name: "a", size: 1, type: "text/plain", uri }], text: "" };
        };

        shares.receive("ada")(withFile("taken"));
        shares.receive("ada")(withFile("left"));

        const [taken] = shares.open("ada") as [string, string];

        shares.drop(taken);
        shares.endAccount();
        shares.receive("ada")(withFile("ada's"));
        shares.open("bob");

        expect(discarded).toStrictEqual(["left", "ada's"]);
    });

    it("drops a share whose account signed out while its files were copied, whoever is signed in by then", () => {
        const discarded: string[] = [];
        const shares = createIncomingShares((uri) => {
            discarded.push(uri);
        });
        const hold = shares.receive("ada");

        shares.endAccount();
        hold({ files: [{ name: "a", size: 1, type: "text/plain", uri: "ada's" }], text: "" });

        expect(shares.open("ada")).toStrictEqual([]);
        expect(discarded).toStrictEqual(["ada's"]);
    });

    it("reads nothing of a share that still waits", () => {
        const shares = createIncomingShares(() => {});

        shares.receive(undefined)(words("waiting"));

        expect(shares.read("share-1")).toBeUndefined();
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
