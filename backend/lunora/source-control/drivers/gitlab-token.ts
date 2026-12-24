/**
 * Asks a GitLab server what a personal access token is worth, before it is stored: whose it is, what it may do, and when it
 * ends. GitLab answers the token lookup for a token of any classic scope, so a missing scope is told apart from a refused token;
 * a fine-grained token may be refused the lookup itself, which says the same.
 */
import type { HostRequest } from "../origin-fetch";
import { createBoundRequester, HostApiError } from "../origin-fetch";
import { discard, readText } from "../response";
import type { HostTokenCheck, HostTokenCheckInput } from "../token-check";

/** What Develop needs: reading, reviewing and merging all sit under GitLab's one write scope. */
export const GITLAB_TOKEN_SCOPES: ReadonlyArray<string> = ["api"];

const EXPIRED = /\bexpired\b/iu;
const FINE_GRAINED = /\bfine-grained\b/iu;
/** GitLab's own limit for a username. */
const LOGIN_MAX_CHARS = 255;
/** What Cloudflare answers for a server it cannot reach: a failed lookup, a refused or timed-out connection, a broken certificate. */
const isUnreachable = (status: number): boolean => status === 0 || status === 530 || (status >= 521 && status <= 526);

const failureOf = (error: HostApiError): HostTokenCheck => {
    if (error.rateLimited) {
        return { status: "rate_limited" };
    }

    if (isUnreachable(error.status)) {
        return { status: "unreachable" };
    }

    switch (error.status) {
        // The lookup's answer to a token of another type, such as one from an OAuth app.
        case 400: {
            return { status: "token_refused" };
        }
        case 401: {
            return { status: EXPIRED.test(error.detail ?? "") ? "token_expired" : "token_refused" };
        }
        case 403: {
            return FINE_GRAINED.test(error.detail ?? "") ? { missingScopes: [...GITLAB_TOKEN_SCOPES], status: "missing_scope" } : { status: "forbidden" };
        }
        case 404: {
            return { status: "not_this_host" };
        }
        default: {
            return { status: "host_error" };
        }
    }
};

/** One JSON object from the server. A redirect (to a sign-in page, to another address) or a page that is no JSON is not its API. */
const readObject = async (request: HostRequest, path: string): Promise<Record<string, unknown> | undefined> => {
    const response = await request(path, { redirect: "return" });

    if (response.status !== 200) {
        await discard(response);

        return undefined;
    }

    const text = await readText(response);

    try {
        const body: unknown = JSON.parse(text);

        return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
};

export const checkGitlabToken = async ({ basePath, origin, token, via }: HostTokenCheckInput): Promise<HostTokenCheck> => {
    const request = createBoundRequester({ headers: { Accept: "application/json" }, origin, token, via });

    try {
        const details = await readObject(request, `${basePath}/api/v4/personal_access_tokens/self`);

        if (!Array.isArray(details?.["scopes"])) {
            return { status: "not_this_host" };
        }

        const scopes = new Set(details["scopes"].filter((scope): scope is string => typeof scope === "string"));
        const missingScopes = GITLAB_TOKEN_SCOPES.filter((scope) => !scopes.has(scope));

        if (missingScopes.length > 0) {
            return { missingScopes, status: "missing_scope" };
        }

        const user = await readObject(request, `${basePath}/api/v4/user`);
        const login = user?.["username"];

        if (typeof login !== "string" || login === "" || login.length > LOGIN_MAX_CHARS) {
            return { status: "not_this_host" };
        }

        // A date with no time: GitLab ends the token at the start of that day, UTC, which is how a bare date parses.
        const expiresAt = typeof details["expires_at"] === "string" ? Date.parse(details["expires_at"]) : NaN;

        return { expiresAt: Number.isNaN(expiresAt) ? null : expiresAt, login, status: "ok" };
    } catch (error) {
        if (error instanceof HostApiError) {
            return failureOf(error);
        }

        throw error;
    }
};
