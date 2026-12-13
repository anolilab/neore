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
