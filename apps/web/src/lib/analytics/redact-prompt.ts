import type { CaptureResult, Properties } from "posthog-js";

import { BEARER_PATH_SEGMENTS, redirectsToSnapshot, snapshotTokensOf } from "@/lib/snapshot-link";

/**
 * A prompt link (`/chat?prompt=…`) carries a person's text in its address, and the page view PostHog captures names that address
 * before the chat removes the parameter. Every event passes through `redactPromptFromEvent` (`before_send`), which replaces the
 * value of any `prompt` parameter in the event's strings: a page URL, a referrer, and a link nested once-encoded in another
 * parameter, as a sign-in page's `redirectTo` nests the page it returns to. It also drops every address's fragment.
 */

const REDACTED = "redacted";

/**
 * The parameters whose value is redacted: `prompt` (a person's text) and `invite` (sign-up's bearer invitation token,
 * `/auth/sign-up?invite=…`).
 */
const REDACTED_PARAMETERS = ["prompt", "invite"] as const;

/**
 * Any of `names`, any of whose letters may be percent-encoded (the router decodes a key before it reads it), as `%70` in an
 * address or `%2570` inside an encoded one, in either case of the letter (`%54` and `%74` are both a `t`). `escapes` are the
 * prefixes an encoded letter may carry. `between` is a pattern allowed between two letters of a name, and between the characters of an escape (`%7<TAB>3`).
 */
const keyPattern = (escapes: ReadonlyArray<string>, names: ReadonlyArray<string> = REDACTED_PARAMETERS, between = ""): string =>
    `(?:${names
        .map((name) =>
            [...name]
                .map((letter) => {
                    const hexes = new Set([letter.toLowerCase(), letter.toUpperCase()].map((cased) => cased.codePointAt(0)!.toString(16)));

                    const spelled = [...hexes].map((hex) => `${hex[0]}${between}${hex[1]}`);

                    return `(?:${letter}|${spelled.flatMap((hex) => escapes.map((escape) => `${escape}${hex}`)).join("|")})`;
                })
                .join(between),
        )
        .join("|")})`;

/**
 * A `prompt` parameter in an address: its value runs to the next `&` or `#` (an `&` inside the text is encoded as `%26`), or to
 * a double quote, where an autocaptured `href="…"` in `$elements_chain` ends. PostHog writes a quote inside that value as `\"`, so
 * an escaped character is part of the value. Not at an apostrophe or a space: a link written in a message can hold either raw,
 * and stopping there would send the rest of the prompt.
 */
const PLAIN_PROMPT = new RegExp(String.raw`([?&]${keyPattern(["%"])}=)(?:[^&#"\\]|\\[\s\S])*`, "giu");

/** The same parameter in a link encoded once as another parameter's value: its value runs to the next encoded `&` or `#`. */
// Any number of layers deep (a link in a sign-in `redirectTo`, itself in another one): `%3F`, `%253F`, `%25253F`, … The layer is
// taken at the separator, and the value ends only at a `&` or `#` of that same layer, never at the prompt's own (one deeper).
// The `=` may be encoded at any layer or not at all: a hand-built return address can encode the `?` and leave the `=` raw.
const ENCODED_PROMPT = new RegExp(
    String.raw`(%(?<layer>(?:25)*)(?:3F|26)${keyPattern(["%(?:25)*"])}(?:=|%(?:25)*3D))(?:[^%&#"\\]|\\[\s\S]|%(?!\k<layer>(?:26|23)))*`,
    "giu",
);

/**
 * The fragment of an absolute address, up to a quote, a backslash (an escaped quote in an autocaptured chain) or white space. A guest link carries its bearer token there
 * (`/guest#<token>`), and PostHog names `location.href` in page views, `$set`/`$set_once` and error reports alike, so no
 * fragment of any address leaves the browser.
 */
const URL_FRAGMENT = /(https?:\/\/[^\s"#]*)(#[^\s"\\]*)?/giu;

/** A guest link written relative (`href="/guest#<token>"`, a query before the fragment too) loses its fragment as well. */
const GUEST_FRAGMENT = /(\/guest(?:\?[^\s"#\\]*)?)(#[^\s"\\]*)?/giu;

/**
 * A guest link encoded inside another address (a sign-in `redirectTo`): its `%23` fragment goes, after a query too, at any encoding depth.
 * The query is matched whole and cut at its first `%23` in {@link withoutEncodedGuestFragment}: a pattern that must find the fragment before it
 * matches would read to the end of the string from every `/guest%3F` in it.
 */
const ENCODED_GUEST = /((?:\/|%(?:25)*2F)guest)(?:(%(?:25)*3F)([^&\s"\\]*)|%(?:25)*23[^&\s"\\]*)?/giu;

const ENCODED_FRAGMENT_START = /%(?:25)*23/u;

const withoutEncodedGuestFragment = (match: string, path: string, query: string | undefined, tail: string | undefined): string => {
    if (query === undefined || tail === undefined) {
        return path;
    }

    const fragmentAt = tail.search(ENCODED_FRAGMENT_START);

    return fragmentAt === -1 ? match : `${path}${query}${tail.slice(0, fragmentAt)}`;
};

/** A match whose fragment was found goes without it; one that has none is kept. The patterns above take the fragment as an optional part, so each is read once. */
const withoutFragment = (match: string, kept: string, fragment: string | undefined): string => (fragment === undefined ? match : kept);

/**
 * The fragment of the address a sign-in page returns to. `redirectTo` holds that address encoded (a chat's message anchor,
 * `/chat/<thread>#message-<id>`), so in the page's own query its fragment is a `%23` and runs to the next `&`: the next
 * parameter is kept, and so is a deeper `%2523`, which is a `#` inside the destination's own query. The key may be written
 * with percent-encoded letters, as the router reads it.
 *
 * The value is matched whether or not a `%23` follows it, and {@link withoutFragment} keeps the whole match when none does. A match that begins at a
 * `?redirectTo=` inside an earlier value would stop where that value stops, so the earlier match answers for it, and each character is read once:
 * a pattern that must find the fragment before it matches would read to the end of the string from every one of them.
 */
const PLAIN_REDIRECT_FRAGMENT = new RegExp(String.raw`([?&]${keyPattern(["%"], ["redirectTo"])}=(?:[^&#"\\\s%]|%(?!23))*)(%23[^&\s"\\]*)?`, "giu");

/**
 * The same parameter in an address encoded as another parameter's value, at any depth: the destination is one layer deeper than
 * that query, so its fragment is `%25` and the layer's own prefix before `23`, and its value ends at the next `&` of that layer
 * (`%26`, `%2526`, …), which is a sibling parameter that stays.
 */
const ENCODED_REDIRECT_START = new RegExp(`%(?<layer>(?:25)*)(?:3F|26)${keyPattern(["%(?:25)*"], ["redirectTo"])}(?:=|%(?:25)*3D)`, "giu");

/** What stops the value of an encoded `redirectTo` at `layer`: a character no value holds, or the `%` of the next parameter or of the fragment. */
const ENCODED_VALUE_STOPS = new Map<string, RegExp>();
const ENCODED_FRAGMENT_TAILS = new Map<string, RegExp>();

const valueStopsAt = (layer: string): RegExp => {
    let stops = ENCODED_VALUE_STOPS.get(layer);

    if (!stops) {
        stops = new RegExp(String.raw`[&#"\\\s]|%(?=${layer}26|25${layer}23)`, "gu");
        ENCODED_VALUE_STOPS.set(layer, stops);
    }

    return stops;
};

const fragmentTailOf = (layer: string): RegExp => {
    let tail = ENCODED_FRAGMENT_TAILS.get(layer);

    if (!tail) {
        tail = new RegExp(String.raw`%25${layer}23(?:[^%&#"\\\s]|%(?!${layer}26))*`, "uy");
        ENCODED_FRAGMENT_TAILS.set(layer, tail);
    }

    return tail;
};

/** The part of a string an encoded `redirectTo` fragment takes: from where it starts to where it ends. */
type Removal = readonly [start: number, end: number];

/** The value an encoded `redirectTo` start read: where it ends, and the fragment that ends it, if any. */
interface ValueRead {
    end: number;
    from: number;
    removal: Removal | undefined;
}

/** The value that begins at `valueStart`, read to where it stops and, when it stops at its layer's fragment, the fragment that follows. */
const readValue = (value: string, layer: string, valueStart: number): ValueRead => {
    const stops = valueStopsAt(layer);

    stops.lastIndex = valueStart;

    const stop = stops.exec(value);

    if (!stop || !value.startsWith(`%25${layer}23`, stop.index)) {
        return { end: stop ? stop.index : value.length, from: valueStart, removal: undefined };
    }

    const tail = fragmentTailOf(layer);

    tail.lastIndex = stop.index;

    const fragment = tail.exec(value);

    return { end: stop.index, from: valueStart, removal: [stop.index, stop.index + (fragment ? fragment[0].length : 0)] };
};

/** `value` without the parts `removals` name, which may overlap or repeat. */
const withoutRemovals = (value: string, removals: Removal[]): string => {
    let result = "";
    let kept = 0;

    const ordered = removals.toSorted((first, second) => first[0] - second[0]);

    for (const [from, to] of ordered) {
        if (to <= kept) {
            continue;
        }

        result += value.slice(kept, Math.max(from, kept));
        kept = to;
    }

    return result + value.slice(kept);
};

/**
 * Each fragment of an address encoded as another parameter's value goes. The value of every start, however deep, is read once per layer: a
 * start inside a value that an earlier start of the same layer has already read shares its end, so the work stays linear in the string.
 */
const withoutEncodedRedirectFragments = (value: string): string => {
    const removals: Removal[] = [];
    const read = new Map<string, ValueRead>();

    for (const start of value.matchAll(ENCODED_REDIRECT_START)) {
        const layer = start.groups?.layer ?? "";
        const valueStart = start.index + start[0].length;
        const earlier = read.get(layer);
        const reading = earlier && valueStart >= earlier.from && valueStart <= earlier.end ? earlier : readValue(value, layer, valueStart);

        read.set(layer, reading);

        if (reading.removal) {
            removals.push(reading.removal);
        }
    }

    return removals.length === 0 ? value : withoutRemovals(value, removals);
};

/**
 * A slash as the browser reads the address: a backslash is one (`/de\snapshot\<token>`), raw or percent-encoded at any depth. A URL parser
 * never reports a backslash, but a raw autocaptured href can write it and the router opens it. The pattern only over-matches by it.
 */
const SEPARATOR = String.raw`(?:[/\\]|%(?:25)*(?:2F|5C))`;

/** What the browser drops from an address (a tab, a carriage return, a line feed), raw or percent-encoded at any depth: it may stand between any two characters. */
const DROPPED = String.raw`(?:[\t\r\n]|%(?:25)*(?:09|0A|0D))`;

/**
 * One separator, the segment (a dropped character may stand between its letters), and the separators after it (dropped characters between them). It starts at the separator
 * nearest the segment, so a run of slashes in front is not part of the match and costs nothing to skip.
 */
const BEARER_PREFIX = `${SEPARATOR}${DROPPED}*${keyPattern([`%${DROPPED}*(?:2${DROPPED}*5${DROPPED}*)*`], BEARER_PATH_SEGMENTS, `${DROPPED}*`)}(?:${DROPPED}*${SEPARATOR})+`;

/**
 * A bearer link's token (a snapshot's) is the path's last segment (`/snapshot/<token>`): a bearer credential, as a page's pathname, an autocaptured
 * href and a sign-in page's `redirectTo` (the token's slash encoded, at any depth) all name it.
 *
 * The token takes everything up to a real delimiter: white space, a quote, `<`, `>`, `?`, `#`, `&`, a separator, or the same character
 * percent-encoded (`%3F`, `%23`, `%26`, `%22`, `%27`, `%3C`, `%3E`, `%2F`, `%5C`, at any depth). It is not limited to the token's own alphabet: a character in
 * front of it (`/snapshot/.<token>`, a tab, a space) must not stop the match, and a token that would be shown whole is better redacted too long than short.
 */
const SNAPSHOT_TOKEN = new RegExp(String.raw`(${BEARER_PREFIX})(?:[^\s"'<>?#&%/\\]|[\t\r\n]|%(?!(?:25)*(?:3F|23|26|22|27|3C|3E|2F|5C)))+`, "giu");

/**
 * A sign-in page's own `redirectTo` parameter and its value, up to the next parameter, fragment or quote (a backslash, raw or as the
 * `%5C` a browser may leave encoded, belongs to the value).
 */
const PLAIN_REDIRECT = new RegExp(String.raw`([?&]${keyPattern(["%"], ["redirectTo"])}=)((?:[^&#"\\]|\\[\s\S])*)`, "giu");

/** A backslash in an address, raw or percent-encoded at any depth: how a JSON string writes an escape (`\u002f`, `\/`), in the token too. */
const ESCAPE_BACKSLASH = /\\|%(?:25)*5C/iu;

/**
 * A destination the router reads as a snapshot link keeps its path and loses only its tokens when that is enough, and loses its whole
 * value when it is not. Whether it names a snapshot link, and which token it names, is decided by the one reading of a destination
 * (`snapshotTokensOf`, `lib/snapshot-link.ts`), never by whether a substring looks like a snapshot path: the destination is redacted as
 * {@link SNAPSHOT_TOKEN} would redact it and read again, and the token-precise form stands only when every token that reading still finds
 * is the replacement. A decoy path that the pattern knows beside a real destination that it does not (a token an escape cuts short, a
 * spelling of the segment the pattern lacks) leaves the real token in the re-read, so the whole value goes. So does any destination with a backslash in it, since any character of it, the token's too, can be spelled as an escape.
 * A destination the router does not read as a snapshot link is returned as it is: the general pass in `redactString` still replaces any
 * token {@link SNAPSHOT_TOKEN} finds in it, since that pattern may only over-match.
 */
const redactUnrecognisedBearerDestination = (value: string): string =>
    value.replaceAll(PLAIN_REDIRECT, (match: string, name: string, destination: string) => {
        if (!redirectsToSnapshot(`redirectTo=${destination}`)) {
            return match;
        }

        const redacted = destination.replaceAll(SNAPSHOT_TOKEN, (_token: string, path: string) => `${path}${REDACTED}`);
        const tokensLeft = snapshotTokensOf(`redirectTo=${redacted}`).filter((token) => token !== REDACTED);

        // The tokens are replaced here, not left to the general pass that follows: that one is idempotent over what this returns.
        return ESCAPE_BACKSLASH.test(destination) || tokensLeft.length > 0 ? `${name}${REDACTED}` : `${name}${redacted}`;
    });

/** Each prompt parameter keeps its name; its value is replaced. Every address loses its fragment. */
const redactStringExceptEncodedFragments = (value: string): string =>
    redactUnrecognisedBearerDestination(value)
        .replaceAll(PLAIN_PROMPT, (_match: string, name: string) => `${name}${REDACTED}`)
        .replaceAll(ENCODED_PROMPT, (_match: string, name: string) => `${name}${REDACTED}`)
        .replaceAll(SNAPSHOT_TOKEN, (_match: string, path: string) => `${path}${REDACTED}`)
        .replaceAll(URL_FRAGMENT, (match: string, address: string, fragment: string | undefined) => withoutFragment(match, address, fragment))
        .replaceAll(GUEST_FRAGMENT, (match: string, path: string, fragment: string | undefined) => withoutFragment(match, path, fragment))
        .replaceAll(ENCODED_GUEST, (match: string, path: string, query: string | undefined, tail: string | undefined) =>
            withoutEncodedGuestFragment(match, path, query, tail),
        )
        .replaceAll(PLAIN_REDIRECT_FRAGMENT, (match: string, address: string, fragment: string | undefined) => withoutFragment(match, address, fragment));

const redactString = (value: string): string => withoutEncodedRedirectFragments(redactStringExceptEncodedFragments(value));

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    if (value === null || typeof value !== "object") {
        return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);

    return prototype === Object.prototype || prototype === null;
};

/**
 * `value` with every string in it redacted, keys included (heatmap data is filed under the page address); arrays and plain
 * objects are copied, anything else is kept as it is.
 */
const redactValue = <T>(value: T): T => {
    if (typeof value === "string") {
        return redactString(value) as T;
    }

    if (Array.isArray(value)) {
        return value.map((entry: unknown) => redactValue(entry)) as T;
    }

    if (isPlainObject(value)) {
        // Two keys that redact to the same one (heatmap data for two prompt links) are merged, not overwritten.
        const result: Record<string, unknown> = {};

        for (const [key, entry] of Object.entries(value)) {
            const redactedKey = redactString(key);
            const redactedEntry = redactValue(entry);
            const earlier = result[redactedKey];

            result[redactedKey] = Array.isArray(earlier) && Array.isArray(redactedEntry) ? [...earlier, ...redactedEntry] : redactedEntry;
        }

        return result as T;
    }

    return value;
};

export const redactPromptFromEvent = (event: CaptureResult | null): CaptureResult | null => (event === null ? null : redactValue(event));

/** An event's properties as `redactPromptFromEvent` would send them, for an event kept in the browser before it is sent. */
export const redactPromptFromProperties = (properties: Properties): Properties => redactValue(properties);
