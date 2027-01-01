/** The claims of a JWT, read without verifying it, or `undefined` when the token is not one. Only compared, never trusted: the backend verifies it. */
export const tokenClaims = (token: string): Record<string, unknown> | undefined => {
    const payload = token.split(".", 3)[1];

    if (!payload) {
        return undefined;
    }

    try {
        const claims: unknown = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));

        return typeof claims === "object" && claims !== null ? (claims as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
};

/** When a token expires (`exp`), in seconds, or `undefined` when it does not say. */
export const tokenExpiry = (token: string): number | undefined => {
    const exp = tokenClaims(token)?.exp;

    return typeof exp === "number" ? exp : undefined;
};

/** The account a token names (`sub`), or `undefined` when it names none. */
export const tokenUserId = (token: string | null | undefined): string | undefined => {
    const sub = token ? tokenClaims(token)?.sub : undefined;

    return typeof sub === "string" ? sub : undefined;
};

/** The JWT subject, or the token itself when it is not a JWT: Lunora orders and queues by it, so there must be one. */
export const tokenSubject = (token: string | null): string | null => (token ? (tokenUserId(token) ?? token) : null);

/** The web session a bearer names (`sid`), or `undefined` when it names none. */
export const tokenSessionId = (token: string): string | undefined => {
    const sid = tokenClaims(token)?.sid;

    return typeof sid === "string" ? sid : undefined;
};

/** Whether `token` is the same person's, from a session that `session` has replaced (a changed password, two-factor turned on or off). */
export const namesReplacedSession = (token: string, session: { id: string; userId: string }): boolean => {
    const sessionId = tokenSessionId(token);

    return tokenUserId(token) === session.userId && sessionId !== undefined && sessionId !== session.id;
};
