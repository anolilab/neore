/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
import { describe, expect, it } from "vitest";

import type { HostRequest } from "../origin-fetch";
import { readQueueFacts } from "./github-queue";

const respond = (body: unknown): { calls: { query: string; variables: Record<string, unknown> }[]; request: HostRequest } => {
    const calls: { query: string; variables: Record<string, unknown> }[] = [];
    const request = (async (_path: string, options: { json: { query: string; variables: Record<string, unknown> } }) => {
        calls.push(options.json);

        return Response.json(body, { headers: { "content-type": "application/json" } });
    }) as unknown as HostRequest;

    return { calls, request };
};

const node = (over: Record<string, unknown> = {}): Record<string, unknown> => {
    return {
        changedFiles: 4,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
        headRefOid: "h1",
        mergeStateStatus: "BLOCKED",
        number: 7,
        repository: { nameWithOwner: "octo/hello" },
        reviewDecision: "REVIEW_REQUIRED",
        reviews: {
            nodes: [
                { commit: { oid: "h0" }, state: "COMMENTED" },
                { commit: { oid: "h1" }, state: "APPROVED" },
            ],
        },
        timelineItems: {
            nodes: [
                { createdAt: "2027-01-01T08:00:00Z", requestedReviewer: { login: "Ada" } },
                { createdAt: "2027-01-01T09:00:00Z", requestedReviewer: {} },
                { createdAt: "2027-01-01T07:00:00Z", requestedReviewer: { login: "ada" } },
            ],
        },
        ...over,
    };
};

describe("the queue's facts from GitHub", () => {
    it("sends the search text and the login as variables, in one call", async () => {
        const { calls, request } = respond({ data: { search: { nodes: [] } } });

        await readQueueFacts(request, "is:pr is:open review-requested:ada", "ada");

        expect(calls).toHaveLength(1);
        expect(calls[0]?.variables).toEqual({ login: "ada", query: "is:pr is:open review-requested:ada" });
        expect(calls[0]?.query).not.toContain("review-requested");
    });

    it("reads a request that names the person, the checks, the decision and their own verdict on the head", async () => {
        const { request } = respond({ data: { search: { nodes: [node()] } } });

        expect(await readQueueFacts(request, "q", "ada")).toEqual([
            {
                askedAt: Date.parse("2027-01-01T08:00:00Z"),
                changedFiles: 4,
                checks: "failing",
                decision: "review_required",
                mergeState: "blocked",
                number: 7,
                ownVerdict: { isForHead: true, state: "approved" },
                repository: "octo/hello",
            },
        ]);
    });

    it("tells nothing for a request made to a team, and reads what the host left out as not known", async () => {
        const team = node({
            commits: { nodes: [] },
            mergeStateStatus: null,
            reviewDecision: null,
            reviews: { nodes: [] },
            timelineItems: { nodes: [{ createdAt: "2027-01-01T09:00:00Z", requestedReviewer: {} }] },
        });
        const { request } = respond({ data: { search: { nodes: [team] } } });

        expect(await readQueueFacts(request, "q", "ada")).toEqual([
            { askedAt: null, changedFiles: 4, checks: "unknown", decision: null, mergeState: "unknown", number: 7, ownVerdict: null, repository: "octo/hello" },
        ]);
    });

    it("keeps a pull request with no checks as none, and a verdict on an older head as not for the head", async () => {
        const quiet = node({
            commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
            reviews: { nodes: [{ commit: { oid: "h0" }, state: "CHANGES_REQUESTED" }] },
        });
        const [fact] = await readQueueFacts(respond({ data: { search: { nodes: [quiet] } } }).request, "q", "ada");

        expect(fact).toMatchObject({ checks: "none", ownVerdict: { isForHead: false, state: "changes_requested" } });
    });

    it("leaves out an entry the account cannot see and one that is no pull request, and keeps the rest", async () => {
        const { request } = respond({
            data: { search: { nodes: [null, {}, node({ number: 9 })] } },
            errors: [{ path: ["search", "nodes", 0], type: "FORBIDDEN" }],
        });

        expect((await readQueueFacts(request, "q", "ada")).map((fact) => fact.number)).toEqual([9]);
    });
});
