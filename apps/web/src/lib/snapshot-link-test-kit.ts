/**
 * The spellings of a snapshot link that the tests for `lib/snapshot-link.ts`, the analytics redaction and the referrer policy all run, written
 * once. A new way to write a destination goes in the table, and every consumer (the path matcher, the destination reading, the referrer meta,
 * the response header, PostHog's start-up options and the event redaction) is held to it.
 *
 * Every entry builds from a token, so the same table runs with a short token (`abc123`) and with a long hex one.
 */

/** A token the tests use for the link's own token, long enough to look like a real one. */
export const TOKEN = "34".repeat(32);

/** A second token, for a snapshot link that names another one in its own query. */
export const OTHER_TOKEN = "56".repeat(32);

/** The value that stands in for a token an event no longer carries. */
export const REDACTED = "redacted";

/**
 * What the event redaction does to the `redirectTo` value of an address that carries the spelling:
 * - `unchanged`: nothing in it looks like a snapshot link, so the value stays;
 * - `path`: the path stays and `redacted` takes the token's place, which is what happens when every token that the router would read is one
 *   the token pattern finds (the pattern may find more than the router reads, never fewer);
 * - `value`: the whole value goes, as it does when it holds a backslash or a token is left that the pattern does not find.
 */
export type Redaction = "path" | "unchanged" | "value";

export interface DestinationSpelling {
    /** The query key the value is written under; `redirectTo` unless the entry is about the key. */
    key?: string;
    name: string;
    /** The value after the redaction, for `redaction: "path"`, when it is not the value with each token replaced. */
    redacted?: (token: string) => string;
    redaction: Redaction;
    /** Strings that must not be in the address after the redaction; the token and the last 20 characters of it unless the entry says otherwise. */
    secrets?: (token: string) => string[];
    /** Whether the router reads the value as a snapshot link, so the page that holds it is a bearer page. */
    snapshot: boolean;
    /** The distinct tokens `snapshotTokensOf` finds, when the entry pins them. */
    tokens?: (token: string) => string[];
    /** The `redirectTo` value as an address carries it. */
    value: (token: string) => string;
}

const hex4 = (character: string): string => character.codePointAt(0)!.toString(16).padStart(4, "0");

/** A JSON escape for one character, with its backslash percent-encoded as a browser may leave it. */
const escaped = (character: string): string => `%5Cu${hex4(character)}`;

/** Where a token is cut for the entry that puts a line feed inside it: the router drops the line feed and reads the token whole. */
const cutOf = (token: string): number => (token.length > 40 ? 40 : Math.floor(token.length / 2));

/** A snapshot destination followed by the same kind of destination written plainly: the plain one must not stand in for the real one. */
const DECOY = "%3Fnext%3D%2Fsnapshot%2Fdecoy";

const encode = (text: string): string => encodeURIComponent(text);

/** A sign-in address whose destination is `destination`. */
const signInTo = (destination: string): string => `/auth/sign-in?redirectTo=${encode(destination)}`;

/** The outer path of a snapshot link that carries a destination of its own, in three of the spellings the router reads as the same page. */
const NESTING_OUTER = [
    ["plain", (token: string) => `/snapshot/${token}`],
    ["after a doubled slash and a locale prefix", (token: string) => `//de/snapshot/${token}`],
    ["after a locale prefix written with an escape", (token: string) => `/%64e/snapshot/${token}`],
] as const;

const nestedSnapshotEntries = NESTING_OUTER.flatMap(([how, outer]): DestinationSpelling[] => [
    {
        name: `a snapshot link ${how} with another snapshot link in its own destination`,
        redaction: "path",
        secrets: (token) => [token, OTHER_TOKEN],
        snapshot: true,
        tokens: (token) => [token, OTHER_TOKEN],
        value: (token) => encode(`${outer(token)}?redirectTo=${encode(`/snapshot/${OTHER_TOKEN}`)}`),
    },
    {
        // The nested destination has a character the router drops from the segment, which the token pattern reads past.
        name: `a snapshot link ${how} with a destination of its own whose segment has a character the router drops`,
        redacted: () => encode(`${outer("redacted")}?redirectTo=${encode("/snap%09shot/redacted")}`),
        redaction: "path",
        secrets: (token) => [token, OTHER_TOKEN],
        snapshot: true,
        value: (token) => encode(`${outer(token)}?redirectTo=${encode(`/snap%09shot/${OTHER_TOKEN}`)}`),
    },
]);

export const DESTINATIONS: ReadonlyArray<DestinationSpelling> = [
    // The path as the router writes it, however many times the destination is percent-encoded.
    {
        name: "plain",
        redacted: () => "%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnapshot%2F${token}`,
    },
    {
        name: "unencoded slashes",
        redacted: () => "/snapshot/redacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `/snapshot/${token}`,
    },
    {
        name: "encoded twice",
        redacted: () => "%252Fsnapshot%252Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%252Fsnapshot%252F${token}`,
    },
    {
        name: "encoded three times",
        redacted: () => "%25252Fsnapshot%25252Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%25252Fsnapshot%25252F${token}`,
    },
    {
        name: "locale prefix",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fde%2Fsnapshot%2F${token}`,
    },
    {
        name: "query and fragment after the token",
        // The fragment of a destination goes with the token: it is never sent.
        redacted: () => "%2Fsnapshot%2Fredacted%3Fa%3D1",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnapshot%2F${token}%3Fa%3D1%23top`,
    },
    {
        name: "absolute address",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => encode(`https://app.example/snapshot/${token}`),
    },
    {
        // The token pattern does not tell a host from a path segment: it may find more than the router reads, never fewer.
        name: "an absolute address whose host is the segment's name",
        redaction: "path",
        snapshot: false,
        tokens: () => [],
        value: (token) => encode(`https://snapshot/${token}`),
    },
    {
        name: "protocol-relative address with another host",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%2Fevil.example%2Fsnapshot%2F${token}`,
    },

    // A destination the router reads as a JSON string.
    {
        name: "JSON quotes",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22%2Fsnapshot%2F${token}%22`,
    },
    {
        name: "JSON quotes, encoded twice",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22%252Fsnapshot%252F${token}%22`,
    },
    {
        name: "Unicode escapes",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22${escaped("/")}snapshot${escaped("/")}${token}%22`,
    },
    {
        name: "Unicode escapes with a raw backslash",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => String.raw`%22\u002fsnapshot\u002f${token}%22`,
    },
    {
        name: "Unicode escapes in capitals",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22%5Cu002Fsnapshot%5Cu002F${token}%22`,
    },
    {
        name: "escaped slashes",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22%5C%2Fsnapshot%5C%2F${token}%22`,
    },
    {
        name: "an escape in place of the token's first character",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22${escaped("/")}snapshot${escaped("/")}${escaped(token[0]!)}${token.slice(1)}%22`,
    },
    {
        name: "an escape in the token, after a plain path",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22%2Fsnapshot%2F${token.slice(0, 2)}${escaped(token[2]!)}${token.slice(3)}%22`,
    },
    {
        name: "JSON escapes encoded twice",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2522%255Cu002fsnapshot%255Cu002f${token}%2522`,
    },
    {
        key: "%72edirectTo",
        name: "Unicode escapes under a key with a letter percent-encoded",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%22${escaped("/")}snapshot${escaped("/")}${token}%22`,
    },

    // A letter of the segment, or a character the router drops, in an address the token pattern must still recognise.
    {
        name: "a letter of the segment percent-encoded",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%73napshot%2F${token}`,
    },
    {
        name: "the segment in capitals with a letter percent-encoded",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%53NAPSHOT%2F${token}`,
    },
    {
        name: "a plain decoy after a path with a letter of the segment encoded",
        redacted: () => "%2F%73napshot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%73napshot%2F${token}${DECOY}`,
    },
    {
        name: "a decoy one layer deeper after a path with a letter of the segment encoded",
        redacted: () => "%2F%73napshot%2Fredacted%3Fnext%3D%252Fsnapshot%252Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%73napshot%2F${token}%3Fnext%3D%252Fsnapshot%252Fdecoy`,
    },
    {
        name: "a plain decoy before a real destination one sign-in page deeper, its segment encoded a layer down",
        redacted: () => "%2Fauth%2Fsign-in%3Fa%3D%2Fsnapshot%2Fredacted%26redirectTo%3D%252F%2573napshot%252Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fauth%2Fsign-in%3Fa%3D%2Fsnapshot%2Fdecoy%26redirectTo%3D%252F%2573napshot%252F${token}`,
    },
    {
        name: "a tab in the segment's name, a plain decoy after it",
        redacted: () => "%2Fsnap%09shot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnap%09shot%2F${token}${DECOY}`,
    },
    {
        name: "a line feed in the segment's name, a plain decoy after it",
        redacted: () => "%2Fsnap%0Ashot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnap%0Ashot%2F${token}${DECOY}`,
    },
    {
        name: "a carriage return in the segment's name, a plain decoy after it",
        redacted: () => "%2Fsnap%0Dshot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnap%0Dshot%2F${token}${DECOY}`,
    },
    {
        name: "a plain decoy before a real destination whose segment name has a tab in it",
        redacted: () => "%2Fauth%2Fsign-in%3Fa%3D%2Fsnapshot%2Fredacted%26redirectTo%3D%252Fsnap%2509shot%252Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fauth%2Fsign-in%3Fa%3D%2Fsnapshot%2Fdecoy%26redirectTo%3D%252Fsnap%2509shot%252F${token}`,
    },
    {
        name: "a line feed inside the token, which the router drops",
        redacted: () => "%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnapshot%2F${token.slice(0, cutOf(token))}%0A${token.slice(cutOf(token))}`,
    },
    {
        name: "a plain decoy after a plain path",
        redacted: () => "%2Fsnapshot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2Fsnapshot%2F${token}${DECOY}`,
    },
    {
        name: "the token ends where the query starts",
        redacted: () => "%2Fsnapshot%2Fredacted%3Flang%3Dde",
        redaction: "path",
        snapshot: true,
        value: () => "%2Fsnapshot%2Fab12%3Flang%3Dde",
        secrets: () => ["ab12"],
    },
    {
        name: "the token ends where the query starts, encoded twice, a letter of the token encoded",
        redacted: () => "%252Fsnapshot%252Fredacted%253Flang%253Dde%2526x%253D1",
        redaction: "path",
        snapshot: true,
        value: () => "%252Fsnapshot%252F%2561b12%253Flang%253Dde%2526x%253D1",
        secrets: () => ["b12", "%2561"],
    },
    {
        name: "characters of the token percent-encoded",
        redacted: () => "%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        value: () => "%2Fsnapshot%2F%2561bc%252Ddef",
        secrets: () => ["%2561bc", "%252Ddef", "def"],
    },

    // The router drops a leading run of slashes and backslashes, so the address is the snapshot link all the same.
    {
        name: "protocol-relative, slashes encoded",
        redacted: () => "%2F%2Fsnapshot%2Fredacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%2Fsnapshot%2F${token}`,
    },
    {
        name: "protocol-relative",
        redacted: () => "//snapshot/redacted",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `//snapshot/${token}`,
    },
    {
        name: "a slash and an encoded backslash",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => `%2F%5Csnapshot%2F${token}`,
    },
    {
        name: "a slash and a raw backslash",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => String.raw`/\snapshot/${token}`,
    },
    {
        name: "JSON-escaped slashes",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => String.raw`%22\/\/snapshot\/${token}%22`,
    },
    {
        name: "slashes with a JSON-escaped letter of the segment",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => String.raw`%22//\u0073napshot/${token}%22`,
    },
    {
        name: "protocol-relative with Unicode-escaped slashes",
        redaction: "value",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => String.raw`%22\u002f\u002fsnapshot\u002f${token}%22`,
    },

    // A snapshot link inside another destination.
    {
        name: "a sign-in address that returns to a snapshot link",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => encode(signInTo(`/snapshot/${token}`)),
    },
    {
        name: "a sign-in address that returns to a sign-in address that returns to a snapshot link",
        redaction: "path",
        snapshot: true,
        tokens: (token) => [token],
        value: (token) => encode(signInTo(signInTo(`/snapshot/${token}`))),
    },
    ...nestedSnapshotEntries,

    // Destinations that are not a snapshot link.
    {
        name: "a chat",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%2Fchat",
    },
    {
        name: "a thread",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%2Fchat%2Fthread-1",
    },
    {
        name: "a thread's message anchor",
        // Not a snapshot link, but the fragment of every destination is dropped from an event.
        redacted: () => "%2Fchat%2Fthread-1",
        redaction: "path",
        snapshot: false,
        tokens: () => [],
        value: () => "%2Fchat%2Fthread-1%23message-2",
    },
    {
        name: "a thread named like the token",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: (token) => `%2Fchat%2F${token}`,
    },
    {
        name: "a path that starts with the segment's name",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%2Fsnapshots-of-chat",
    },
    {
        name: "a shared thread's link",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%2Fthread%2Fabc123",
    },
    {
        name: "an escaped path that is not a snapshot link",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => `%22${escaped("/")}chat${escaped("/")}thread-1%22`,
    },
    {
        name: "an escaped path named like the token that is not a snapshot link",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: (token) => `%22${escaped("/")}chat${escaped("/")}${token}%22`,
    },
    {
        name: "a truncated escape inside JSON quotes",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%22%5Cu00%22",
    },
    {
        name: "an opening JSON quote and nothing else",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%22%2Fchat",
    },
    {
        name: "a malformed percent-escape",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "%E0%A4%A",
    },
    {
        name: "a number, which the router parses as one",
        redaction: "unchanged",
        snapshot: false,
        tokens: () => [],
        value: () => "5",
    },
    {
        // Another parameter is not the destination, so nothing is read from it; the token pattern looks at every parameter and may find more than that.
        key: "next",
        name: "a snapshot link under another parameter",
        redaction: "path",
        snapshot: false,
        tokens: () => [],
        value: (token) => `%2Fsnapshot%2F${token}`,
    },
];

/** The query string of an address that carries the spelling, written the way a link or the browser carries it. */
export const searchOf = (spelling: DestinationSpelling, token: string): string => `?${spelling.key ?? "redirectTo"}=${spelling.value(token)}`;

const keyOf = (spelling: DestinationSpelling): string => decodeURIComponent(spelling.key ?? "redirectTo");

/** The value read once off its percent-encoding, as the router's query parser leaves it before it looks for JSON. */
const decodedValueOf = (spelling: DestinationSpelling, token: string): string => new URLSearchParams(`x=${spelling.value(token)}`).get("x") ?? "";

/**
 * The query as the router hands it to a route (`match.search`): the value read once off its percent-encoding, then parsed as JSON when it is
 * JSON. A value of another parameter is not the destination, so it comes back under its own key.
 */
export const parsedSearchOf = (spelling: DestinationSpelling, token: string): Record<string, unknown> => {
    const decoded = decodedValueOf(spelling, token);
    let value: unknown = decoded;

    try {
        value = JSON.parse(decoded);
    } catch {
        // not JSON: the router keeps the text
    }

    return { [keyOf(spelling)]: value };
};

/** The `redirectTo` value after the redaction: the path stays and each token goes, the whole value goes, or nothing changes. */
export const redactedValueOf = (spelling: DestinationSpelling, token: string): string => {
    if (spelling.redaction === "unchanged") {
        return spelling.value(token);
    }

    if (spelling.redaction === "value") {
        return REDACTED;
    }

    return spelling.redacted
        ? spelling.redacted(token)
        : spelling
              .value(token)
              .replaceAll(token, () => REDACTED)
              .replaceAll(OTHER_TOKEN, () => REDACTED);
};

/** The pages whose query can carry a destination: each of them is as much a credential as the link when it names a snapshot. */
export const AUTH_PAGES = ["/auth/sign-in", "/de/auth/sign-in", "/auth/sign-up", "/auth/forgot-password", "/auth/callback"] as const;

export interface PathSpelling {
    name: string;
    /** The path as a request carries it. */
    path: (token: string) => string;
    /** The address after the redaction, for `redaction: "path"`, when it is not the path up to its last slash followed by `redacted`. */
    redacted?: (token: string) => string;

    /**
     * How an event redacts the page address: `path` keeps the path and replaces the token, `unchanged` leaves it. A backslash before the
     * segment is a `path` row too: a URL parser never reports one, but a raw autocaptured href can write it and the router reads it.
     */
    redaction: "path" | "unchanged";
    /** Whether the router matches the path as a snapshot link. */
    snapshot: boolean;
}

/** One backslash, for a template that cannot hold one in front of `${...}` (a raw template reads `\${` as text). */
const BS = "\\";

const snapshotPath = (name: string, path: (token: string) => string, redaction: PathSpelling["redaction"] = "path"): PathSpelling => {
    return { name, path, redaction, snapshot: true };
};

/** A snapshot address the browser rewrites to `/snapshot/<token>` (a backslash is a slash, a tab or line break is dropped) with its exact redaction. */
const rewrittenPath = (name: string, path: (token: string) => string, redacted: (token: string) => string): PathSpelling => {
    return { name, path, redacted, redaction: "path", snapshot: true };
};

const otherPath = (name: string, path: (token: string) => string): PathSpelling => {
    return { name, path, redaction: "unchanged", snapshot: false };
};

export const PATHS: ReadonlyArray<PathSpelling> = [
    snapshotPath("a snapshot link", (token) => `/snapshot/${token}`),
    snapshotPath("the segment alone", () => "/snapshot", "unchanged"),
    snapshotPath("a locale prefix", (token) => `/de/snapshot/${token}`),
    snapshotPath("the segment with a capital", (token) => `/Snapshot/${token}`),
    snapshotPath("the segment in capitals", (token) => `/SNAPSHOT/${token}`),
    snapshotPath("a letter of the segment percent-encoded", (token) => `/%73napshot/${token}`),
    snapshotPath("a locale prefix in capitals, the segment with a capital", (token) => `/DE/Snapshot/${token}`),
    snapshotPath("a locale prefix and a letter of the segment encoded", (token) => `/de/%53napshot/${token}`),
    snapshotPath("a doubled slash after the locale prefix", (token) => `/de//snapshot/${token}`),
    snapshotPath("a backslash after the locale prefix", (token) => String.raw`/de/\snapshot/${token}`),
    snapshotPath("a doubled slash first", (token) => `//snapshot/${token}`),
    snapshotPath("a doubled slash before the locale prefix", (token) => `//de/snapshot/${token}`),
    snapshotPath("a doubled slash before the locale prefix and a backslash after", (token) => String.raw`//de/\snapshot/${token}`),
    snapshotPath("a backslash before the locale prefix", (token) => String.raw`/\de/snapshot/${token}`),
    snapshotPath("a locale prefix written with an escape", (token) => `/%64e/snapshot/${token}`),
    snapshotPath("a locale prefix in capitals written with an escape, a letter of the segment encoded", (token) => `/%44E/%53napshot/${token}`),
    snapshotPath("a token with characters percent-encoded", () => "/snapshot/%61bc%2Ddef1234"),
    snapshotPath("a token with a character percent-encoded in the middle", () => "/snapshot/ab%63d1234"),

    // The browser turns a backslash into a slash and drops a tab or line break, so each of these is opened as `/snapshot/<token>`.
    rewrittenPath(
        "a backslash between the segment and the token",
        (token) => `/snapshot${BS}${token}`,
        () => `/snapshot${BS}redacted`,
    ),
    rewrittenPath(
        "a backslash between the capitalised segment and the token",
        (token) => `/SNAPSHOT${BS}${token}`,
        () => `/SNAPSHOT${BS}redacted`,
    ),
    rewrittenPath(
        "a backslash before the segment and one after it",
        (token) => `${BS}snapshot${BS}${token}`,
        () => `${BS}snapshot${BS}redacted`,
    ),
    rewrittenPath(
        "a locale prefix, a backslash before the segment",
        (token) => `/de${BS}snapshot/${token}`,
        () => `/de${BS}snapshot/redacted`,
    ),
    rewrittenPath(
        "a doubled backslash before the segment and a backslash after it",
        (token) => `/de${BS}${BS}snapshot${BS}${token}`,
        () => `/de${BS}${BS}snapshot${BS}redacted`,
    ),
    rewrittenPath(
        "an encoded backslash between the segment and the token",
        (token) => `/snapshot%5C${token}`,
        () => "/snapshot%5Credacted",
    ),
    rewrittenPath(
        "an encoded backslash, encoded twice, before the segment",
        (token) => `/de%255Csnapshot/${token}`,
        () => "/de%255Csnapshot/redacted",
    ),
    rewrittenPath(
        "a tab in the segment's name",
        (token) => `/snap\tshot/${token}`,
        () => "/snap\tshot/redacted",
    ),
    rewrittenPath(
        "a tab after the segment",
        (token) => `/snapshot\t/${token}`,
        () => "/snapshot\t/redacted",
    ),
    rewrittenPath(
        "a tab before the segment",
        (token) => `/\tsnapshot/${token}`,
        () => "/\tsnapshot/redacted",
    ),
    rewrittenPath(
        "a tab between the slash and the token",
        (token) => `/snapshot/\t${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "a line feed after the segment",
        (token) => `/snapshot\n/${token}`,
        () => "/snapshot\n/redacted",
    ),
    rewrittenPath(
        "a carriage return and a line feed in the segment's name",
        (token) => `/sna\r\npshot/${token}`,
        () => "/sna\r\npshot/redacted",
    ),
    rewrittenPath(
        "a tab inside the percent-escape of a letter of the segment",
        (token) => `/%7\t3napshot/${token}`,
        () => "/%7\t3napshot/redacted",
    ),
    rewrittenPath(
        "a line feed after the percent sign of an escaped letter of the segment",
        (token) => `/%\n73napshot/${token}`,
        () => "/%\n73napshot/redacted",
    ),
    rewrittenPath(
        "an encoded tab in the segment's name",
        (token) => `/snap%09shot/${token}`,
        () => "/snap%09shot/redacted",
    ),
    rewrittenPath(
        "an encoded tab after the segment",
        (token) => `/snapshot%09/${token}`,
        () => "/snapshot%09/redacted",
    ),
    rewrittenPath(
        "an encoded line feed after the segment, encoded twice",
        (token) => `/snapshot%250A/${token}`,
        () => "/snapshot%250A/redacted",
    ),
    rewrittenPath(
        "an encoded carriage return between the segment and the token",
        (token) => `/snapshot/%0D${token}`,
        () => "/snapshot/redacted",
    ),

    // Characters in front of the token that are not part of it: everything up to a delimiter goes.
    rewrittenPath(
        "an encoded tab in front of the token",
        (token) => `/snapshot/%09${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "a dot in front of the token",
        (token) => `/snapshot/.${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "a tilde in front of the token",
        (token) => `/snapshot/~${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "an exclamation mark in front of the token",
        (token) => `/snapshot/!${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "a comma in front of the token",
        (token) => `/snapshot/,${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "an encoded space in front of the token",
        (token) => `/snapshot/%20${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "an encoded no-break space in front of the token",
        (token) => `/snapshot/%C2%A0${token}`,
        () => "/snapshot/redacted",
    ),
    rewrittenPath(
        "a token followed by a dot and a query",
        (token) => `/snapshot/${token}.x?a=1`,
        () => "/snapshot/redacted?a=1",
    ),
    otherPath("a path that starts with the segment's name", () => "/snapshots/x"),
    otherPath("a path of that kind after the locale prefix and a doubled slash", () => "/de//snapshots/x"),
    otherPath("a path of that kind after a doubled slash and the locale prefix", (token) => `//de/snapshots/${token}`),
    otherPath("a path of that kind after a locale prefix written with an escape", (token) => `/%64e/snapshots/${token}`),
    // The pattern does not tell another host's path from the snapshot link: it may find more than the router reads, never fewer.
    { name: "another host's path", path: () => "//evil.example/snapshot/x", redaction: "path", snapshot: false },
    otherPath("a thread after a doubled slash and the locale prefix", (token) => `//de/chat/${token}`),
    otherPath("a thread after a locale prefix written with an escape", (token) => `/%64e/chat/${token}`),
    otherPath("a path that is a snapshot's lookalike", () => "/snapshots-of-chat"),
    otherPath("a thread", () => "/chat/thread-1"),
    otherPath("a shared thread", () => "/thread/abc123"),
    otherPath("the sign-in page", () => "/auth/sign-in"),
    otherPath("the root", () => "/"),
    otherPath("a page with a query only", () => "/pricing"),
    otherPath("the chat", () => "/chat"),
    otherPath("the offline shell", () => "/offline-shell"),
];

/** The page address after the redaction: the path with its token replaced, or as it was. */
export const redactedPathOf = (spelling: PathSpelling, token: string): string => {
    if (spelling.redacted) {
        return spelling.redacted(token);
    }

    const path = spelling.path(token);

    return spelling.redaction === "path" ? `${path.slice(0, path.lastIndexOf("/") + 1)}${REDACTED}` : path;
};

/** The query as an object whose `redirectTo` is the value read once off its percent-encoding and not parsed as JSON. */
export const decodedSearchOf = (spelling: DestinationSpelling, token: string): Record<string, unknown> => {
    return { [keyOf(spelling)]: decodedValueOf(spelling, token) };
};

/** The destination spelling a test is about, found by the name it has in the table. */
export const spellingNamed = (name: string): DestinationSpelling => {
    const found = DESTINATIONS.find((spelling) => spelling.name === name);

    if (!found) {
        throw new Error(`No destination spelling is named "${name}"`);
    }

    return found;
};
