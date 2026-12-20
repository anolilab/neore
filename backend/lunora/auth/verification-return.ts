import { namesBearerPath, withoutBearerDestinations } from "./bearer-destination";

/**
 * Where the link in a verification mail sent at a password sign-in leads once the address is confirmed.
 *
 * better-auth builds that link with `callbackURL=/` unless the sign-in request carried a `callbackURL`, which would also make
 * a verified sign-in answer with a redirect the client follows as a hard page load. The web app sends the destination in this
 * header instead, and only the mail's own link reads it. Sign-up already puts its destination in `callbackURL`, so a link
 * that has one is left as it is, unless it names a bearer path (a snapshot link, whose token would end up in the mail): that one
 * goes back to `/`, as does one from the header.
 */
export const RETURN_TO_HEADER = "x-return-to";

// What the header may carry: a prompt link holds up to 8 KiB of encoded text, which is dropped below before the length that
// the mailed link keeps.
const MAX_HEADER_LENGTH = 16_384;
const MAX_RETURN_TO_LENGTH = 2048;
// A person's own text (`/chat?prompt=…`) and a bearer invitation token never go into a mail.
const PRIVATE_PARAMETERS = ["invite", "prompt"] as const;
// A control character, which a path never holds.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u{0}-\u{1F}\u{7F}-\u{9F}]/u;
// better-auth refuses a path holding an encoded `/` or `\`, so a link carrying one could never be followed.
const ENCODED_PATH_SEPARATOR = /%2f|%5c/iu;
const QUERY_OR_FRAGMENT = /[?#]/u;
const LOCAL_ORIGIN = "https://local.invalid";

/** `value` when it is a path on this origin (`/chat/…`, not `//host`, `/\host` or an address), else `undefined`. */
export const parseReturnTo = (value: string | null | undefined): string | undefined => {
    if (
        !value ||
        value.length > MAX_HEADER_LENGTH ||
        !value.startsWith("/") ||
        value.startsWith("//") ||
        value.includes("\\") ||
        CONTROL_CHARACTER.test(value)
    ) {
        return undefined;
    }

    const pathEnd = value.search(QUERY_OR_FRAGMENT);

    if (ENCODED_PATH_SEPARATOR.test(pathEnd === -1 ? value : value.slice(0, pathEnd))) {
        return undefined;
    }

    try {
        const url = new URL(value, LOCAL_ORIGIN);

        if (url.origin !== LOCAL_ORIGIN) {
            return undefined;
        }

        // Only a query that holds one is rewritten, so the rest keeps its bytes.
        for (const name of PRIVATE_PARAMETERS) {
            if (url.searchParams.has(name)) {
                url.searchParams.delete(name);
            }
        }

        const destination = `${url.pathname}${url.search}${url.hash}`;

        // A bearer address, or a page that names one, is no destination for a mailed link; the text is read after the private parameters
        // are gone, so a person's own prompt cannot cost the link its way back.
        if (destination.length > MAX_RETURN_TO_LENGTH || namesBearerPath(destination)) {
            return undefined;
        }

        return destination;
    } catch {
        return undefined;
    }
};

/** `url` (better-auth's verification link) with its `callbackURL` set to the header's path, when it names one and the link has none of its own. */
export const withVerificationReturn = (url: string, returnTo: string | null | undefined): string => {
    // First, whatever the link already carries: a sign-up's own `callbackURL` is the client's word, and it may be a snapshot link.
    const scrubbed = withoutBearerDestinations(url);
    const destination = parseReturnTo(returnTo);

    if (!destination) {
        return scrubbed;
    }

    try {
        const link = new URL(scrubbed);

        if (link.searchParams.get("callbackURL") !== "/") {
            return scrubbed;
        }

        link.searchParams.set("callbackURL", destination);

        return link.href;
    } catch {
        return scrubbed;
    }
};
