/**
 * Where a completed sign-in or sign-up goes when no destination was given (a form's own, or `?redirectTo=`): the chat.
 * The auth provider's shared `redirectTo` stays `/`, which the flows that are no sign-in use (deleting an organization,
 * answering an invitation).
 */
export const SIGN_IN_REDIRECT = "/chat";
