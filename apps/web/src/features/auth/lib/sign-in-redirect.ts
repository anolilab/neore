import { isBearerPage } from "@/lib/snapshot-link";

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
        const url = new URL(destination, "https://local.invalid");

        if (isBearerPage(url.pathname, url.search)) {
            return {};
        }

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
