/**
 * Whether a grant needs the person to sign in again. `error` is a failed attempt a run retries, and its token may well still
 * work: it needs the person only once the token is past its end. `expired` is the provider's refusal, or an access token with
 * no refresh token behind it.
 */
export const needsSignInAgain = (grant: { status: string; tokenExpiresAt?: number }, now: number): boolean =>
    grant.status === "expired" || (grant.status === "error" && grant.tokenExpiresAt !== undefined && grant.tokenExpiresAt <= now);
