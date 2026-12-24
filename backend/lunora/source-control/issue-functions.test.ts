/**
 * The issue procedures through `.output()`, which refuses a key it does not declare, with the host faked at `fetch`: the
 * reader and the requester are the real ones, so what is checked is what the page gets.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { listIssues } from "./issue-functions";

const { fetchMock, sessionFrom } = vi.hoisted(() => {
    return {
        fetchMock: vi.fn<(url: URL, init: { body?: string }) => Promise<Response>>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../connectors/lib/github-token", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../connectors/lib/github-token")>()),
        resolveGithubToken: async () => {
            return {
                accessToken: "token",
                renew: async () => {
                    return { problem: "expired" };
                },
            };
        },
    };
});

vi.mock("../lib/fetch-timeout", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/fetch-timeout")>()), fetchWithDeadline: fetchMock };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    fetchMock.mockReset();
});

afterEach(() => {
    harness.close();
});

const list = async (args: Record<string, unknown> = {}): Promise<any> =>
    await harness.withIdentity({ userId: "user-a" }).action(listIssues as never, { repository: "octo/hello", state: "open", ...args } as never);

describe("listIssues", () => {
    it("answers a page with the account it was read under", async () => {
        fetchMock.mockResolvedValue(
            Response.json({
                data: {
                    repository: { hasIssuesEnabled: true, nameWithOwner: "octo/hello" },
                    search: { issueCount: 0, nodes: [], pageInfo: { endCursor: null, hasNextPage: false } },
                },
            }),
        );

        expect(await list()).toMatchObject({ items: [], readAs: "user-a", status: "ok" });
    });

    it.each([
        [
            "a spent budget, which GraphQL answers with 200",
            Response.json(
                { errors: [{ message: "API rate limit exceeded", type: "RATE_LIMITED" }] },
                { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" } },
            ),
        ],
        ["a refusal that names the reset", new Response("{}", { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" }, status: 403 })],
    ])("says when to ask again after %s", async (_name, response) => {
        fetchMock.mockResolvedValue(response);

        expect(await list()).toEqual({ readAs: "user-a", retryAt: 1_900_000_000_000, status: "rate_limited" });
    });

    it("refuses a person filter that is not a login before it asks the host", async () => {
        await expect(list({ author: "ada repo:other/private" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(list({ author: "@none" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
