/**
 * Where the link in a verification mail sent at a password sign-in leads once the address is confirmed.
 *
 * better-auth builds that link with `callbackURL=/` unless the sign-in request carried a `callbackURL`, which would also make
 * a verified sign-in answer with a redirect the client follows as a hard page load. The web app sends the destination in this
 * header instead, and only the mail's own link reads it. Sign-up already puts its destination in `callbackURL`, so a link
 * that has one is left as it is.
 */
export const RETURN_TO_HEADER = "x-return-to";

const MAX_RETURN_TO_LENGTH = 2048;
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
        value.length > MAX_RETURN_TO_LENGTH ||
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
        return new URL(value, LOCAL_ORIGIN).origin === LOCAL_ORIGIN ? value : undefined;
    } catch {
        return undefined;
    }
};

/** `url` (better-auth's verification link) with its `callbackURL` set to the header's path, when it names one and the link has none of its own. */
export const withVerificationReturn = (url: string, returnTo: string | null | undefined): string => {
    const destination = parseReturnTo(returnTo);

    if (!destination) {
        return url;
    }

    try {
        const link = new URL(url);

        if (link.searchParams.get("callbackURL") !== "/") {
            return url;
        }

        link.searchParams.set("callbackURL", destination);

        return link.href;
    } catch {
        return url;
    }
};
