/** A GitLab server for the driver's tests: it answers each call from a table, in the shapes of GitLab's API documentation. */
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";

export const ORIGIN = "https://gitlab.example.com";
export const REF = { number: 11, repository: "gitlab.example.com/group/sub/project" };
export const HEAD = "4803c71e6b1833ca72b8b26ef2ecd5adc8a38031";
export const START = "7c9c2ead8a320fb7ba0b4e234bd9529a2614e306";
export const PROJECT = "/api/v4/projects/group%2Fsub%2Fproject";
export const MR = `${PROJECT}/merge_requests/11`;

export interface Call {
    ifNoneMatch: string | undefined;
    json: unknown;
    method: string;
    path: string;
    query: Record<string, number | string>;
}

/** What the host answers a call with: a body, a body with headers, a response, or an error; a function works it out from the call. */
export type Answer = HostApiError | object;

export const page = (body: unknown[], total: number, next = ""): Answer => {
    return { body, headers: { "x-next-page": next, "x-total": String(total) } };
};

/** Answers with an error status, in the host's own words where it has some. */
export const refuses = (status: number, detail?: string): HostApiError => new HostApiError(`HTTP ${String(status)}`, status, status === 429, { detail });

/** A write whose answer never came. */
export const lost = (): HostApiError => new HostApiError("The host could not be reached", 0, false, { unconfirmed: true });

/** `routes` by path for a read, by `METHOD path` for a write. A function answers each call anew. */
export const fakeHost = (routes: Record<string, Answer>) => {
    const calls: Call[] = [];
    const request: HostRequest = async (path, options) => {
        const method = options?.method ?? "GET";
        const call = { ifNoneMatch: options?.ifNoneMatch, json: options?.json, method, path, query: options?.query ?? {} };
        const key = method === "GET" || path.endsWith("/graphql") ? path : `${method} ${path}`;

        calls.push(call);

        if (!(key in routes)) {
            throw new HostApiError(`no route ${key}`, 404);
        }

        const route = routes[key];
        const answer = (typeof route === "function" ? (route as (call: Call) => Answer)(call) : route) as { body?: unknown; headers?: Record<string, string> };

        if (answer instanceof HostApiError) {
            throw answer;
        }

        if (answer instanceof Response) {
            return answer;
        }

        return answer.headers ? Response.json(answer.body, { headers: answer.headers }) : Response.json(answer);
    };

    return {
        calls,
        request,
        /** What was written, in order: the method, the end of the path and the body. GraphQL counts only as a mutation. */
        writes: () =>
            calls
                .filter(
                    ({ json, method, path }) => method !== "GET" && (!path.endsWith("/graphql") || (json as { query: string }).query.startsWith("mutation")),
                )
                .map(({ json, method, path }) => `${method} ${path.replace(MR, "").replace(PROJECT, "")} ${JSON.stringify(json ?? null)}`),
    };
};

export const mergeRequest = (overrides: Record<string, unknown> = {}) => {
    return {
        author: { id: 1, username: "root" },
        created_at: "2026-10-01T10:00:00Z",
        description: "Fixes the thing",
        detailed_merge_status: "mergeable",
        diff_refs: { base_sha: "b".repeat(40), head_sha: HEAD, start_sha: START },
        draft: false,
        head_pipeline: { id: 6, project_id: 1, status: "success" },
        id: 155,
        iid: 11,
        merge_when_pipeline_succeeds: false,
        merged_at: null,
        references: { full: "group/sub/project!11" },
        sha: HEAD,
        source_branch: "fix/thing",
        source_project_id: 5,
        squash: false,
        state: "opened",
        target_branch: "main",
        target_project_id: 5,
        title: "Fix the thing",
        updated_at: "2026-10-02T10:00:00Z",
        web_url: `${ORIGIN}/group/sub/project/-/merge_requests/11`,
        ...overrides,
    };
};

/** The end of a list that pages by cursor. */
export const LAST = { endCursor: null, hasNextPage: false };

/** One GraphQL answer with everything the driver asks a merge request for. */
export const graphql = (overrides: Record<string, unknown> = {}) => {
    return {
        data: {
            mergeRequest: {
                allowsMultipleReviewers: true,
                autoMergeEnabled: false,
                availableAutoMergeStrategies: ["merge_when_checks_pass"],
                commitCount: 2,
                diffStats: [],
                diffStatsSummary: { additions: 10, deletions: 4, fileCount: 3 },
                discussions: { nodes: [], pageInfo: LAST },
                headPipeline: { id: "gid://gitlab/Ci::Pipeline/6" },
                targetProject: { userPermissions: { createPipeline: true } },
                userPermissions: { canApprove: true, canMerge: true },
                ...overrides,
            },
        },
    };
};
