import { isBearerPage, redirectsToSnapshot } from "@/lib/snapshot-link";

/**
 * Where a completed sign-in or sign-up goes when no destination was given (a form's own, or `?redirectTo=`): the chat.
 * The auth provider's shared `redirectTo` is `/` unless a caller sets it, and the flows that are no sign-in (deleting an
 * organization, answering an invitation) use it as it is.
 */
export const SIGN_IN_REDIRECT = "/chat";

/**
 * The destination of a completed sign-in: the form's own, then the URL's `?redirectTo=`, then a destination the provider
 * was given on purpose, then the chat. The provider's implicit `/` is not a choice, so it does not count as one.
 */
export const resolveSignInRedirect = (explicit: string | undefined, query: string | undefined, provider: string): string =>
    explicit || query || (provider === "/" ? SIGN_IN_REDIRECT : provider);

/** What a callback or return address the server may put in mail or store falls back to when the destination is a bearer address. */
const NEUTRAL_DESTINATION = "/";

/** The same two readings `isBearerPage` makes, of a destination written as a path with a query (`/snapshot/<token>`, `/auth/sign-in?redirectTo=…`). */
const isBearerDestination = (destination: string): boolean => {
    // The destination as the router opens it (a doubled slash is the path, not a host) and as a URL parser reads it (a host and a path).
    // Fed to `redirectsToSnapshot` as a `redirectTo` as well, so every spelling of the shared table is read by the one matcher.
    if (redirectsToSnapshot({ redirectTo: destination })) {
        return true;
    }

    try {
        const url = new URL(destination, "https://local.invalid");

        return isBearerPage(url.pathname, url.search);
    } catch {
        return false;
    }
};

/**
 * `destination` for a callback or return address that leaves the client (a sign-up's `callbackURL`, a magic link's, an OAuth round trip's:
 * the server puts it in a mailed link or keeps it), or `/` when it is a bearer address (a snapshot link, or a page naming one): its token
 * would end up in a mail. Where the person goes after signing in on this device is decided by the redirect the page itself follows, not this.
 */
export const outboundDestination = (destination: string): string => (isBearerDestination(destination) ? NEUTRAL_DESTINATION : destination);

interface CallbackURLOptions {
    basePath: string;
    baseURL: string | undefined;
    /** A callback the caller chose over the default one. */
    callbackURL?: string;
    persistClient?: boolean;
    /** Where the person goes once signed in, as `resolveSignInRedirect` settled it. */
    redirectTo: string;
    viewPaths: { CALLBACK: string };
}

/** The `callbackURL` an auth form sends to the server, with a bearer destination replaced by `/` (see {@link outboundDestination}). */
export const authCallbackURL = ({ basePath, baseURL, callbackURL, persistClient, redirectTo, viewPaths }: CallbackURLOptions): string => {
    const destination = outboundDestination(callbackURL || redirectTo);
    const target = persistClient && !callbackURL ? `${basePath}/${viewPaths.CALLBACK}?redirectTo=${encodeURIComponent(destination)}` : destination;

    return `${baseURL ?? ""}${target}`;
};

/**
 * Sent with a password sign-in so the verification mail the server sends then (an address not yet verified) links back to
 * where the person was going, not to `/`. A header, not `callbackURL`: that one turns a verified sign-in into a hard page
 * load. The backend reads it in `auth/verification-return.ts` and takes only a path on its own origin.
 */
export const RETURN_TO_HEADER = "x-return-to";

/**
 * The header for `destination`, as a path on this origin with anything outside ASCII percent-encoded (a header value
 * cannot carry it, and a fetch with one throws), and without a prompt link's text or an invitation token: the server puts
 * it in a mailed link. An address that does not parse sends no header: the sign-in goes ahead without the hint. Neither does a bearer
 * address (a snapshot link, or a page naming one): its token would end up in a mail, so a verification link from there returns to `/`.
 */
export const returnToHeader = (destination: string): Record<string, string> => {
    try {
        if (isBearerDestination(destination)) {
            return {};
        }

        const url = new URL(destination, "https://local.invalid");

        // Only a query that holds one is rewritten, so the rest keeps its bytes.
        for (const name of ["invite", "prompt"]) {
            if (url.searchParams.has(name)) {
                url.searchParams.delete(name);
            }
        }

        return { [RETURN_TO_HEADER]: `${url.pathname}${url.search}${url.hash}` };
    } catch {
        return {};
    }
};
