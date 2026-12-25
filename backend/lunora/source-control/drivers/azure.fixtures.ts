/**
 * A pretend Azure DevOps organization for the driver's tests. The shapes are those of Microsoft's 7.1 reference and of what public
 * projects answer without a token (read 2026-12-24); names and ids are invented. No write was ever run against the real host.
 */
import type { BoundRequesterConfig, HostRequest } from "../origin-fetch";
import { createBoundRequester } from "../origin-fetch";
import { createAzureDriver } from "./azure";
import { AZURE_HEADERS, azureAuthorization } from "./azure-context";

export const ORIGIN = "https://dev.azure.com";
export const REPOSITORY = "dev.azure.com/acme/My%20Project/app";
export const REF = { number: 7, repository: REPOSITORY };
export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const MERGE = "c".repeat(40);

export const PROJECT_ID = "94a5eaf5-392f-46af-85cf-33808e6852b5";
export const REPO_ID = "ea258e1c-6ac4-4e61-a2f1-74d50c01773c";
export const ADA = { displayName: "Ada Lovelace", id: "9bce4bd9-86a8-4a80-8f05-4e06f18769d3", uniqueName: "ada@acme.test" };
export const GRACE = { displayName: "Grace Hopper", id: "36333515-0b0e-4cb0-9a2a-88959d62ede6", uniqueName: "grace@acme.test" };

export const REPO = "/acme/My%20Project/_apis/git/repositories/app";
export const PULL = `${REPO}/pullRequests/7`;
export const POLICIES = `/acme/${PROJECT_ID}/_apis/policy/evaluations`;
export const ARTIFACT = `vstfs:///CodeReview/CodeReviewId/${PROJECT_ID}/7`;

export const CONNECTION = {
    authenticatedUser: {
        id: ADA.id,
        properties: { Account: { $type: "System.String", $value: ADA.uniqueName } },
        providerDisplayName: ADA.displayName,
    },
};
/** What the host answers for a wrong token where some project is public. */
export const ANONYMOUS = {
    authenticatedUser: {
        id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        properties: { Account: { $type: "System.String", $value: "Anonymous" } },
        providerDisplayName: "Anonymous",
    },
};

export const listed = (...value: unknown[]) => {
    return { count: value.length, value };
};

export const refusal = (status: number, message: string): Response =>
    Response.json({ $id: "1", innerException: null, message, typeKey: "SomeException", typeName: "Microsoft.SomeException" }, { status });

export const pull = (over: Record<string, unknown> = {}) => {
    return {
        createdBy: GRACE,
        creationDate: "2026-12-01T10:00:00.1234567Z",
        description: "Fixes the thing",
        isDraft: false,
        lastMergeCommit: { commitId: MERGE, committer: { date: "2026-12-02T10:00:00Z", name: "Grace Hopper" } },
        lastMergeSourceCommit: { commitId: HEAD },
        lastMergeTargetCommit: { commitId: BASE },
        mergeStatus: "succeeded",
        pullRequestId: 7,
        repository: { id: REPO_ID, name: "app", project: { id: PROJECT_ID, name: "My Project" } },
        reviewers: [],
        sourceRefName: "refs/heads/fix/thing",
        status: "active",
        targetRefName: "refs/heads/main",
        title: "Fix the thing",
        ...over,
    };
};

export interface Sent {
    authorization: string | null;
    json: unknown;
    method: string;
    path: string;
    query: Record<string, string>;
}

/** Where the source branch is: what the driver takes for the head of an open pull request. */
export const tip = (commit: string) => listed({ name: "refs/heads/fix/thing", objectId: commit });

type Answer = Response | ((sent: Sent) => unknown) | unknown;

/** Bodies already read, since an answer may be given more than once. */
const bodies = new WeakMap<Response, Promise<ArrayBuffer>>();

/**
 * Answers each `METHOD /path` (GET when no method is named) and records what was asked. An array is answered one after another, the
 * last one again after that. Requests go through the real requester, so its origin and redirect rules hold here too.
 */
export const organization = (routes: Record<string, Answer>) => {
    const sent: Sent[] = [];
    const queues = new Map(
        Object.entries({ [`${REPO}/pullrequests`]: listed(), [`${REPO}/refs`]: tip(HEAD), [REPO]: { defaultBranch: "refs/heads/main" }, ...routes }).map(
            ([route, answer]) => [route.includes(" ") ? route : `GET ${route}`, Array.isArray(answer) ? [...answer] : [answer]],
        ),
    );
    const via: BoundRequesterConfig["via"] = async (input, init) => {
        const url = new URL(String(input));
        const entry: Sent = {
            authorization: new Headers(init?.headers).get("authorization"),
            json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
            method: init?.method ?? "GET",
            path: url.pathname,
            query: Object.fromEntries(url.searchParams),
        };

        sent.push(entry);

        const queue = queues.get(`${entry.method} ${entry.path}`);

        if (queue === undefined) {
            return refusal(404, `no route ${entry.method} ${entry.path}`);
        }

        const next = queue.length > 1 ? queue.shift() : queue[0];
        const answer = typeof next === "function" ? (next as (sent: Sent) => unknown)(entry) : next;

        if (!(answer instanceof Response)) {
            return Response.json(answer);
        }

        // A copy with a body of its own: cancelling one half of a cloned response waits for the other.
        const body = bodies.get(answer) ?? answer.arrayBuffer();

        bodies.set(answer, body);

        return new Response(answer.body === null ? null : await body, { headers: answer.headers, status: answer.status });
    };
    const request: HostRequest = createBoundRequester({ authorization: azureAuthorization, headers: AZURE_HEADERS, origin: ORIGIN, token: "pat-secret", via });

    return { request, sent, via, writes: () => sent.filter((entry) => entry.method !== "GET") };
};

export const driver = createAzureDriver({ basePath: "/acme", origin: ORIGIN });
