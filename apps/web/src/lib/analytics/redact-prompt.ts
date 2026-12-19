import type { CaptureResult, Properties } from "posthog-js";

import { BEARER_PATH_ALTERNATIVE, BEARER_PATH_SEGMENTS, redirectsToSnapshot } from "@/lib/snapshot-link";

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
 * prefixes an encoded letter may carry.
 */
const keyPattern = (escapes: ReadonlyArray<string>, names: ReadonlyArray<string> = REDACTED_PARAMETERS): string =>
    `(?:${names
        .map((name) =>
            [...name]
                .map((letter) => {
                    const hexes = new Set([letter.toLowerCase(), letter.toUpperCase()].map((cased) => cased.codePointAt(0)!.toString(16)));

                    return `(?:${letter}|${[...hexes].flatMap((hex) => escapes.map((escape) => `${escape}${hex}`)).join("|")})`;
                })
                .join(""),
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
const URL_FRAGMENT = /(https?:\/\/[^\s"#]*)#[^\s"\\]*/giu;

/** A guest link written relative (`href="/guest#<token>"`, a query before the fragment too) loses its fragment as well. */
const GUEST_FRAGMENT = /(\/guest(?:\?[^\s"#\\]*)?)#[^\s"\\]*/giu;

/** A guest link encoded inside another address (a sign-in `redirectTo`): its `%23` fragment goes, after a query too, at any encoding depth. */
const ENCODED_GUEST_FRAGMENT = /((?:\/|%(?:25)*2F)guest(?:%(?:25)*3F[^&\s"\\]*?)?)%(?:25)*23[^&\s"\\]*/giu;

/**
 * The fragment of the address a sign-in page returns to. `redirectTo` holds that address encoded (a chat's message anchor,
 * `/chat/<thread>#message-<id>`), so in the page's own query its fragment is a `%23` and runs to the next `&`: the next
 * parameter is kept, and so is a deeper `%2523`, which is a `#` inside the destination's own query. The key may be written
 * with percent-encoded letters, as the router reads it.
 */
const PLAIN_REDIRECT_FRAGMENT = new RegExp(String.raw`([?&]${keyPattern(["%"], ["redirectTo"])}=(?:[^&#"\\\s%]|%(?!23))*)%23[^&\s"\\]*`, "giu");

/**
 * The same parameter in an address encoded as another parameter's value, at any depth: the destination is one layer deeper than
 * that query, so its fragment is `%25` and the layer's own prefix before `23`, and its value ends at the next `&` of that layer
 * (`%26`, `%2526`, …), which is a sibling parameter that stays.
 */
const ENCODED_REDIRECT_FRAGMENT = new RegExp(
    String.raw`(%(?<layer>(?:25)*)(?:3F|26)${keyPattern(["%(?:25)*"], ["redirectTo"])}(?:=|%(?:25)*3D)(?:[^%&#"\\\s]|%(?!\k<layer>26|25\k<layer>23))*)%25\k<layer>23(?:[^%&#"\\\s]|%(?!\k<layer>26))*`,
    "giu",
);

/**
 * A bearer link's token (a snapshot's) is the path's last segment (`/snapshot/<token>`): a bearer credential, as a page's pathname, an autocaptured
 * href and a sign-in page's `redirectTo` (the token's slash encoded, at any depth) all name it.
 */
const ENCODED_TOKEN_CHARACTER = /%(?:25)*(?:3\d|[46][1-9A-F]|[57][\dA]|5F|2D)/u;
const SNAPSHOT_TOKEN = new RegExp(
    String.raw`((?:/|%(?:25)*2F)(?:${BEARER_PATH_ALTERNATIVE})(?:/|%(?:25)*2F))(?:[\w-]|${ENCODED_TOKEN_CHARACTER.source})+`,
    "giu",
);

/**
 * A sign-in page's own `redirectTo` parameter and its value, up to the next parameter, fragment or quote (a backslash, raw or as the
 * `%5C` a browser may leave encoded, belongs to the value).
 */
const PLAIN_REDIRECT = new RegExp(String.raw`([?&]${keyPattern(["%"], ["redirectTo"])}=)((?:[^&#"\\]|\\[\s\S])*)`, "giu");

/**
 * {@link SNAPSHOT_TOKEN} for a whole destination, where a token must also END at a boundary of the address (its end, a query, a fragment, a
 * further path segment or the next parameter of its layer): a token that runs on into a character the pattern does not know (a
 * percent-encoded line feed, which the router drops from an address) is not found whole, and is not taken for found.
 */
const DESTINATION_TOKEN = new RegExp(`${SNAPSHOT_TOKEN.source}(?=$|[/?#&"]|%(?:25)*(?:2F|3F|23|26))`, "giu");

/** The segment's name written in any spelling the router reads as it: any letter percent-encoded, at any depth, in either case. */
const SNAPSHOT_SEGMENT_NAME = new RegExp(keyPattern(["%(?:25)*"], BEARER_PATH_SEGMENTS), "iu");

/** A backslash in an address, raw or percent-encoded at any depth: how a JSON string writes an escape (`\u002f`, `\/`), in the token too. */
const ESCAPE_BACKSLASH = /\\|%(?:25)*5C/iu;

/**
 * A destination the router reads as a snapshot link but that does not spell the path as {@link SNAPSHOT_TOKEN} knows it, or that spells
 * any character of it as an escape (the pattern then stops at the escape and the rest of the token stays), as a JSON string
 * with escapes does (`redirectTo="\u002fsnapshot\u002f<token>"`), or with a letter of the segment encoded (`%2F%73napshot%2F<token>`).
 * Whether it names a snapshot link is decided by the one reading of a destination (`redirectsToSnapshot`, `lib/snapshot-link.ts`). One
 * that does keeps its path and loses only its tokens when that is enough: when no backslash is in it and every mention of the segment's
 * name in it is a path whose token {@link SNAPSHOT_TOKEN} takes whole, so the replacement below reaches each of them. A mention that is
 * not (a letter of the name encoded, a token an escape or a dropped character cuts short) may be the very path the router reads, whatever
 * other path the destination names beside it, so such a destination loses its whole value.
 */
const redactUnrecognisedBearerDestination = (value: string): string =>
    value.replaceAll(PLAIN_REDIRECT, (match: string, name: string, destination: string) => {
        if (!redirectsToSnapshot(`redirectTo=${destination}`)) {
            return match;
        }

        const withoutTokens = destination.replaceAll(DESTINATION_TOKEN, "");
        const everyMentionRedactable = withoutTokens !== destination && !SNAPSHOT_SEGMENT_NAME.test(withoutTokens);

        return ESCAPE_BACKSLASH.test(destination) || !everyMentionRedactable ? `${name}${REDACTED}` : match;
    });

/** Each prompt parameter keeps its name; its value is replaced. Every address loses its fragment. */
const redactString = (value: string): string =>
    redactUnrecognisedBearerDestination(value)
        .replaceAll(PLAIN_PROMPT, (_match: string, name: string) => `${name}${REDACTED}`)
        .replaceAll(ENCODED_PROMPT, (_match: string, name: string) => `${name}${REDACTED}`)
        .replaceAll(SNAPSHOT_TOKEN, (_match: string, path: string) => `${path}${REDACTED}`)
        .replaceAll(URL_FRAGMENT, (_match: string, address: string) => address)
        .replaceAll(GUEST_FRAGMENT, (_match: string, path: string) => path)
        .replaceAll(ENCODED_GUEST_FRAGMENT, (_match: string, path: string) => path)
        .replaceAll(PLAIN_REDIRECT_FRAGMENT, (_match: string, address: string) => address)
        .replaceAll(ENCODED_REDIRECT_FRAGMENT, (_match: string, address: string) => address);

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
