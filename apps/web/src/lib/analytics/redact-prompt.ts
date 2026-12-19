import type { CaptureResult, Properties } from "posthog-js";

import { isSnapshotPath } from "@/lib/snapshot-link";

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
 * A snapshot link's token is the path's last segment (`/snapshot/<token>`): a bearer credential, as a page's pathname, an autocaptured
 * href and a sign-in page's `redirectTo` (the token's slash encoded, at any depth) all name it.
 */
const ENCODED_TOKEN_CHARACTER = /%(?:25)*(?:3\d|[46][1-9A-F]|[57][\dA]|5F|2D)/u;
const SNAPSHOT_TOKEN = new RegExp(String.raw`((?:/|%(?:25)*2F)snapshot(?:/|%(?:25)*2F))(?:[\w-]|${ENCODED_TOKEN_CHARACTER.source})+`, "giu");

/** What `posthogOptionsForPath` returns: the start-up options PostHog takes for a page that holds a bearer address. */
interface BearerPageOptions {
    disable_session_recording?: true;
    persistence?: "memory";
    save_campaign_params?: false;
    save_referrer?: false;
}

/**
 * The options PostHog starts with on the page at `pathname`, beyond the app's own (`POSTHOG_OPTIONS`). `before_send` redacts every
 * event, but PostHog also holds the page address and the referrer outside its reach, with no option to name a path: it writes them into
 * its cookie and storage (`$initial_person_info`, the session's properties) when a person or a session starts, and sends them in the
 * person properties of its feature-flag request, which `identify` and `group` trigger for a signed-in viewer.
 *
 * On a snapshot link PostHog keeps what it holds in memory, so nothing of the token is written anywhere, and does not save the referrer
 * or the campaign parameters at all: it records the first page address only when one of those is on, so with both off no `$initial_*`
 * address exists to be sent. The cost is first-touch attribution for a page load that starts on a snapshot link. A link reached by
 * navigating inside the app lands in a session that has started already. Nor is the page recorded, whatever PostHog's remote settings
 * say: a recording holds the page's text, which is the shared chat.
 */
export const posthogOptionsForPath = (pathname: string): BearerPageOptions =>
    isSnapshotPath(pathname) ? { disable_session_recording: true, persistence: "memory", save_campaign_params: false, save_referrer: false } : {};

/** Each prompt parameter keeps its name; its value is replaced. Every address loses its fragment. */
const redactString = (value: string): string =>
    value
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
