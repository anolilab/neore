/**
 * Asks Azure DevOps what a personal access token is worth, before it is stored. The host names neither a token's scopes nor its end,
 * so what it may read is tried, one small read for each scope. What it may write shows only when something is written.
 */
import z from "zod/v4";

import { createBoundRequester, HostApiError } from "../origin-fetch";
import { readJson } from "../response";
import type { HostTokenCheck, HostTokenCheckInput } from "../token-check";
import { AZURE_HEADERS, AZURE_ORIGIN, azureAuthorization, CONNECTION_PATH, CONNECTION_VERSION, createAzureContext, meOf } from "./azure-context";

/** What Develop needs, as the host's own token page names it. Reverting a pull request is what asks for "manage". */
export const AZURE_TOKEN_SCOPES = {
    build: "Build (Read & execute)",
    code: "Code (Read, write, & manage)",
    project: "Project and Team (Read)",
    workItems: "Work Items (Read)",
} as const;

/** Projects asked before a scope is called missing. */
const PROJECTS_TRIED = 3;

const EXPIRED = /\bexpired\b/iu;
/** An email address, at most. */
const LOGIN_MAX_CHARS = 320;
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
        case 401: {
            return { status: EXPIRED.test(error.detail ?? "") ? "token_expired" : "token_refused" };
        }
        case 403: {
            return { status: "forbidden" };
        }
        // An organization that does not exist.
        case 404: {
            return { status: "not_this_host" };
        }
        default: {
            return { status: "host_error" };
        }
    }
};

export const checkAzureToken = async ({ basePath, origin, token, via }: HostTokenCheckInput): Promise<HostTokenCheck> => {
    // Azure DevOps Server on a machine of its own speaks an older API, which this driver does not.
    if (origin !== AZURE_ORIGIN) {
        return { status: "not_this_host" };
    }

    const request = createBoundRequester({ authorization: azureAuthorization, headers: AZURE_HEADERS, origin, token, via });
    const context = createAzureContext({ basePath, origin });

    /** The rows of a list, or `null` when the token may not ask for it: the token itself was taken by then. */
    const permitted = async (path: string, top: number): Promise<{ id: string }[] | null> => {
        try {
            return await context.list(request, path, z.object({ id: z.string() }), { query: { $top: top } });
        } catch (error) {
            // A project without Repos or Pipelines has no such list: that says nothing of the token.
            if (error instanceof HostApiError && error.status === 404) {
                return [];
            }

            if (error instanceof HostApiError && !error.rateLimited && [401, 403].includes(error.status)) {
                return null;
            }

            throw error;
        }
    };

    try {
        const connection = await context.ask(request, CONNECTION_PATH, { version: CONNECTION_VERSION });
        const me = meOf(await readJson(connection));

        // An organization with public projects answers a wrong token as nobody in particular, not with a refusal.
        if (me === null || me.login.length > LOGIN_MAX_CHARS) {
            return { status: "token_refused" };
        }

        const [projects, relationTypes] = await Promise.all([permitted("/_apis/projects", PROJECTS_TRIED), permitted("/_apis/wit/workitemrelationtypes", 1)]);
        /** Whether every project refuses a list that is kept for each. One of them may be closed to this person, all of them are to the token. */
        const isRefused = async (path: string): Promise<boolean> => {
            const answers = await Promise.all((projects ?? []).map(async (project) => await permitted(`${context.projectPath(project.id)}${path}`, 1)));

            return answers.length > 0 && answers.every((answer) => answer === null);
        };
        const [codeRefused, buildsRefused] = await Promise.all([isRefused("/git/pullrequests"), isRefused("/build/builds")]);
        const missingScopes = [
            ...(codeRefused ? [AZURE_TOKEN_SCOPES.code] : []),
            ...(buildsRefused ? [AZURE_TOKEN_SCOPES.build] : []),
            ...(projects === null ? [AZURE_TOKEN_SCOPES.project] : []),
            ...(relationTypes === null ? [AZURE_TOKEN_SCOPES.workItems] : []),
        ];

        return missingScopes.length > 0 ? { missingScopes, status: "missing_scope" } : { expiresAt: null, login: me.login, status: "ok" };
    } catch (error) {
        if (error instanceof HostApiError) {
            return failureOf(error);
        }

        throw error;
    }
};
