/**
 * Whether an address a client sent for a mail or a stored return names a bearer path (`/snapshot/<token>`: the last segment is a
 * credential, so an address that holds it must never reach a mailed link). The web app replaces such a destination with `/` before it
 * sends one (`features/auth/lib/sign-in-redirect.ts`), and this is the same rule for an older client or a hand-made request.
 *
 * It reads TEXT, not a URL, and it may only over-match: the router opens `//snapshot/<token>`, `/de/snapshot/<token>`, `/%53napshot/…`
 * and a sign-in address that returns to one, and a URL parser reads some of them as another host. So the value is brought to the plain
 * text it spells (percent-encoding, JSON escapes and line breaks off, backslashes as slashes, lowercase) until it stops changing, and
 * the segment is looked for anywhere in it. A value that does not settle is refused.
 *
 * Keep `BEARER_PATH_SEGMENTS` in step with `apps/web/src/lib/snapshot-link.ts`; `bearer-destination.test.ts` holds the spellings of
 * `apps/web/src/lib/snapshot-link-test-kit.ts`.
 */
export const BEARER_PATH_SEGMENTS = ["snapshot"] as const;

/** How many layers of encoding are read off before a value is given up on (the web reads three; a hand-made one may stack more). */
const MAX_LAYERS = 8;

// A line break or tab the router drops from a segment.
const DROPPED_CHARACTERS = /[\t\n\r]/gu;
// The same three as a JSON string spells them (`\n`): the router parses `"/snap\nshot/…"` and drops the line feed, where a plain reading takes the backslash for a slash.
const ESCAPED_DROPPED_CHARACTERS = /\\[tnr]/giu;
const UNICODE_ESCAPE = /\\u([\da-f]{4})/giu;
// A character a segment's name goes on with: `/snapshots-of-chat` is another path.
const NAME_CHARACTER = "[a-z0-9_-]";
const BEARER_SEGMENTS = BEARER_PATH_SEGMENTS.map((segment) => new RegExp(`/${segment}(?!${NAME_CHARACTER})`, "u"));

const holdsBearerSegment = (text: string): boolean => BEARER_SEGMENTS.some((pattern) => pattern.test(text));

/** One layer of percent-encoding off, escape by escape, so a malformed one (`%E0%A4%A`) cannot hide the rest. ASCII only: a name is ASCII. */
const decodePercent = (text: string): string => text.replaceAll(/%([0-7][\da-f])/giu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));

/**
 * One more layer read off. A backslash is a slash to a URL parser and the start of an escape to the router's JSON reading, and it
 * cannot be both, so a value is read both ways (`asJson`) and counts when either reading holds the segment.
 */
const readOnce = (text: string, asJson: boolean): string => {
    const decoded = decodePercent(text).replaceAll(DROPPED_CHARACTERS, "");

    return (asJson ? decoded.replaceAll(ESCAPED_DROPPED_CHARACTERS, "") : decoded)
        .replaceAll(UNICODE_ESCAPE, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .replaceAll("\\", "/")
        .toLowerCase();
};

const holdsAfterLayers = (value: string, asJson: boolean): boolean => {
    let text = value;

    for (let layer = 0; layer < MAX_LAYERS; layer += 1) {
        if (holdsBearerSegment(text)) {
            return true;
        }

        const next = readOnce(text, asJson);

        if (next === text) {
            return false;
        }

        text = next;
    }

    // Still changing after the last layer: nobody wrote that for a destination.
    return true;
};

export const namesBearerPath = (value: string): boolean => holdsAfterLayers(value, false) || holdsAfterLayers(value, true);

/**
 * `url` with every query parameter that names a bearer path set to `/`, whatever it is called (`callbackURL`, `newUserCallbackURL`,
 * `errorCallbackURL`, a reset link's own): a mailed link keeps the person's way back, never a credential. A value that is no URL is
 * returned as it came.
 */
export const withoutBearerDestinations = (url: string): string => {
    try {
        const link = new URL(url);
        // Named first, set after: the loop does not change what it walks.
        const names = new Set<string>();

        for (const [name, value] of link.searchParams) {
            if (namesBearerPath(value)) {
                names.add(name);
            }
        }

        for (const name of names) {
            link.searchParams.set(name, "/");
        }

        return names.size > 0 ? link.href : url;
    } catch {
        return url;
    }
};
