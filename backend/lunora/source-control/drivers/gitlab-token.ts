/**
 * Asks a GitLab server what a personal access token is worth, before it is stored: whose it is, what it may do, and when it
 * ends. GitLab answers the token lookup for a token of ANY scope, so a missing scope is told apart from a refused token.
 */
import type { HostRequest } from "../origin-fetch";
import { createBoundRequester, HostApiError } from "../origin-fetch";
import type { HostTokenCheck, HostTokenCheckInput } from "../token-check";

/** What Develop needs: reading, reviewing and merging all sit under GitLab's one write scope. */
export const GITLAB_TOKEN_SCOPES: ReadonlyArray<string> = ["api"];

const EXPIRED = /\bexpired\b/iu;

const failureOf = (error: HostApiError): HostTokenCheck => {
    if (error.rateLimited) {
        return { status: "rate_limited" };
    }

    switch (error.status) {
        // The address is refused, or no answer came in time.
        case 0: {
            return { status: "unreachable" };
        }
        case 401: {
            return { status: EXPIRED.test(error.detail ?? "") ? "token_expired" : "token_refused" };
        }
        case 403: {
            return { status: "forbidden" };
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
        await response.body?.cancel();

        return undefined;
    }

    const body: unknown = await response.json().catch(() => undefined);

    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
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

        if (typeof login !== "string" || login === "") {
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
