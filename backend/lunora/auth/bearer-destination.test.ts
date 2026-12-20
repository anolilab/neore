import { describe, expect, it } from "vitest";

import { namesBearerPath, withoutBearerDestinations } from "./bearer-destination";

const TOKEN = "34".repeat(32);
const OTHER_TOKEN = "56".repeat(32);

const encode = (text: string): string => encodeURIComponent(text);
const escaped = (character: string): string => `%5Cu${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;

/**
 * The spellings of a snapshot link as a `redirectTo` value, copied from `DESTINATIONS` (the rows with `snapshot: true`) in
 * `apps/web/src/lib/snapshot-link-test-kit.ts`. A new row there is a new row here: the matcher here may only over-match.
 */
const DESTINATION_VALUES: ReadonlyArray<readonly [string, (token: string) => string]> = [
    ["plain", (token) => `%2Fsnapshot%2F${token}`],
    ["unencoded slashes", (token) => `/snapshot/${token}`],
    ["encoded twice", (token) => `%252Fsnapshot%252F${token}`],
    ["encoded three times", (token) => `%25252Fsnapshot%25252F${token}`],
    ["locale prefix", (token) => `%2Fde%2Fsnapshot%2F${token}`],
    ["query and fragment after the token", (token) => `%2Fsnapshot%2F${token}%3Fa%3D1%23top`],
    ["absolute address", (token) => encode(`https://app.example/snapshot/${token}`)],
    ["protocol-relative address with another host", (token) => `%2F%2Fevil.example%2Fsnapshot%2F${token}`],
    ["JSON quotes", (token) => `%22%2Fsnapshot%2F${token}%22`],
    ["JSON quotes, encoded twice", (token) => `%22%252Fsnapshot%252F${token}%22`],
    ["Unicode escapes", (token) => `%22${escaped("/")}snapshot${escaped("/")}${token}%22`],
    ["Unicode escapes with a raw backslash", (token) => String.raw`%22\u002fsnapshot\u002f${token}%22`],
    ["Unicode escapes in capitals", (token) => `%22%5Cu002Fsnapshot%5Cu002F${token}%22`],
    ["escaped slashes", (token) => `%22%5C%2Fsnapshot%5C%2F${token}%22`],
    ["an escape in place of the token's first character", (token) => `%22${escaped("/")}snapshot${escaped("/")}${escaped(token[0]!)}${token.slice(1)}%22`],
    ["JSON escapes encoded twice", (token) => `%2522%255Cu002fsnapshot%255Cu002f${token}%2522`],
    ["a letter of the segment percent-encoded", (token) => `%2F%73napshot%2F${token}`],
    ["the segment in capitals with a letter percent-encoded", (token) => `%2F%53NAPSHOT%2F${token}`],
    ["a tab in the segment's name", (token) => `%2Fsnap%09shot%2F${token}`],
    ["a line feed in the segment's name", (token) => `%2Fsnap%0Ashot%2F${token}`],
    ["a carriage return in the segment's name", (token) => `%2Fsnap%0Dshot%2F${token}`],
    // The router parses a JSON string and drops the line feed, tab or carriage return it spells; a URL parser reads the backslash as a slash.
    ["a JSON-escaped line feed in the segment's name", (token) => `%22%2Fsnap%5Cnshot%2F${token}%22`],
    ["a JSON-escaped tab in the segment's name", (token) => `%22%2Fsnap%5Ctshot%2F${token}%22`],
    ["a JSON-escaped carriage return in the segment's name", (token) => `%22%2Fsnap%5Crshot%2F${token}%22`],
    ["a JSON-escaped line feed in the segment's name, encoded twice", (token) => `%2522%252Fsnap%255Cnshot%252F${token}%2522`],
    ["a line feed inside the token", (token) => `%2Fsnapshot%2F${token.slice(0, 40)}%0A${token.slice(40)}`],
    ["the token ends where the query starts", () => "%2Fsnapshot%2Fab12%3Flang%3Dde"],
    ["protocol-relative, slashes encoded", (token) => `%2F%2Fsnapshot%2F${token}`],
    ["protocol-relative", (token) => `//snapshot/${token}`],
    ["a slash and an encoded backslash", (token) => `%2F%5Csnapshot%2F${token}`],
    ["a slash and a raw backslash", (token) => String.raw`/\snapshot/${token}`],
    ["JSON-escaped slashes", (token) => String.raw`%22\/\/snapshot\/${token}%22`],
    ["slashes with a JSON-escaped letter of the segment", (token) => String.raw`%22//\u0073napshot/${token}%22`],
    ["protocol-relative with Unicode-escaped slashes", (token) => String.raw`%22\u002f\u002fsnapshot\u002f${token}%22`],
    ["a sign-in address that returns to a snapshot link", (token) => encode(`/auth/sign-in?redirectTo=${encode(`/snapshot/${token}`)}`)],
    [
        "a sign-in address that returns to a sign-in address that returns to a snapshot link",
        (token) => encode(`/auth/sign-in?redirectTo=${encode(`/auth/sign-in?redirectTo=${encode(`/snapshot/${token}`)}`)}`),
    ],
    [
        "a snapshot link with another snapshot link in its own destination",
        (token) => encode(`/snapshot/${token}?redirectTo=${encode(`/snapshot/${OTHER_TOKEN}`)}`),
    ],
    [
        "a snapshot link after a doubled slash and a locale prefix, with a destination of its own",
        (token) => encode(`//de/snapshot/${token}?redirectTo=${encode("/chat")}`),
    ],
    [
        "a snapshot link after a locale prefix written with an escape, with a destination of its own",
        (token) => encode(`/%64e/snapshot/${token}?redirectTo=${encode("/chat")}`),
    ],
];

/** The paths of `PATHS` (the rows with `snapshot: true`) in the same file, as a request carries them. */
const SNAPSHOT_PATHS: ReadonlyArray<readonly [string, (token: string) => string]> = [
    ["a snapshot link", (token) => `/snapshot/${token}`],
    ["the segment alone", () => "/snapshot"],
    ["a locale prefix", (token) => `/de/snapshot/${token}`],
    ["the segment with a capital", (token) => `/Snapshot/${token}`],
    ["the segment in capitals", (token) => `/SNAPSHOT/${token}`],
    ["a letter of the segment percent-encoded", (token) => `/%73napshot/${token}`],
    ["a locale prefix in capitals, the segment with a capital", (token) => `/DE/Snapshot/${token}`],
    ["a locale prefix and a letter of the segment encoded", (token) => `/de/%53napshot/${token}`],
    ["a doubled slash after the locale prefix", (token) => `/de//snapshot/${token}`],
    ["a backslash after the locale prefix", (token) => String.raw`/de/\snapshot/${token}`],
    ["a doubled slash first", (token) => `//snapshot/${token}`],
    ["a doubled slash before the locale prefix", (token) => `//de/snapshot/${token}`],
    ["a doubled slash before the locale prefix and a backslash after", (token) => String.raw`//de/\snapshot/${token}`],
    ["a backslash before the locale prefix", (token) => String.raw`/\de/snapshot/${token}`],
    ["a locale prefix written with an escape", (token) => `/%64e/snapshot/${token}`],
    ["a locale prefix in capitals written with an escape, a letter of the segment encoded", (token) => `/%44E/%53napshot/${token}`],
    ["a token with characters percent-encoded", () => "/snapshot/%61bc%2Ddef1234"],
];

/** Destinations that are no snapshot link (the `snapshot: false` rows of the same tables that name another path). */
const ORDINARY = [
    "/",
    "/chat",
    "/chat/thread-1",
    "/chat/thread-1?model=x#message-2",
    `/chat/${TOKEN}`,
    "/snapshots-of-chat",
    "/snapshots/x",
    "/thread/abc123",
    "/pricing",
    "/auth/sign-in",
    "/auth/sign-in?redirectTo=%2Fchat",
    "/de/chat/thread-1",
    "/chat?q=50%25&x=%E0%A4%A",
    "https://app.example/chat",
];

describe(namesBearerPath, () => {
    it.each(DESTINATION_VALUES)("refuses a destination spelled as %s", (_name, value) => {
        for (const token of [TOKEN, "abc123"]) {
            // As a value under `redirectTo` in an address, as the web app and a mailed link carry it, and read off one layer of encoding.
            expect(namesBearerPath(`/auth/sign-in?redirectTo=${value(token)}`)).toBe(true);
            expect(namesBearerPath(decodeURIComponent(value(token)))).toBe(true);
            expect(namesBearerPath(value(token))).toBe(true);
        }
    });

    it.each(SNAPSHOT_PATHS)("refuses the path of %s, bare, in a query value and encoded", (_name, path) => {
        expect(namesBearerPath(path(TOKEN))).toBe(true);
        expect(namesBearerPath(`/auth/sign-in?redirectTo=${encode(path(TOKEN))}`)).toBe(true);
        expect(namesBearerPath(`https://app.example${path(TOKEN)}`)).toBe(true);
    });

    it.each(ORDINARY)("lets %j through", (destination) => {
        expect(namesBearerPath(destination)).toBe(false);
        expect(namesBearerPath(`/auth/sign-in?redirectTo=${encode(destination)}`)).toBe(false);
    });

    it("refuses a value that never settles", () => {
        expect(namesBearerPath(`%${"25".repeat(20)}2Fx`)).toBe(true);
    });
});

describe(withoutBearerDestinations, () => {
    it("sets every parameter that names a bearer path to /, and keeps the rest of the link", () => {
        const link = new URL(
            withoutBearerDestinations(
                `https://api.test/api/auth/magic-link/verify?token=abc&callbackURL=${encode(`https://app.test/snapshot/${TOKEN}`)}&newUserCallbackURL=%2Fchat`,
            ),
        );

        expect(link.searchParams.get("callbackURL")).toBe("/");
        expect(link.searchParams.get("newUserCallbackURL")).toBe("/chat");
        expect(link.searchParams.get("token")).toBe("abc");
        expect(link.href).not.toContain(TOKEN);
    });

    it("leaves a link with no such parameter, and a value that is no URL, as it is", () => {
        const link = "https://api.test/api/auth/reset-password/tok?callbackURL=%2Fchat";

        expect(withoutBearerDestinations(link)).toBe(link);
        expect(withoutBearerDestinations("not a url")).toBe("not a url");
    });
});
