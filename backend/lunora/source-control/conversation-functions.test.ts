/** What the conversation procedures decide themselves, over a driver that only records what it is asked. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { approveRun, editPullRequestComment, getDiscussions, postPullRequestComment } from "./conversation-functions";
import type { HostDriver } from "./driver";
import { githubDriver } from "./drivers/github";
import { HostApiError } from "./origin-fetch";
import { COMMENT_CHANGED_REASON } from "./types";

const { opened, readToken, sessionFrom } = vi.hoisted(() => {
    return {
        opened: { driver: undefined as unknown },
        readToken: vi.fn(async () => {
            return {
                accessToken: "token",
                renew: async () => {
                    return { problem: "expired" as const };
                },
            };
        }),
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

vi.mock("./open-host", () => {
    return {
        openHost: async () => {
            return { driver: opened.driver, readToken };
        },
    };
});

const HEAD = "a".repeat(40);

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    readToken.mockClear();
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const call = async (driver: Partial<HostDriver>, procedure: unknown, args: object): Promise<unknown> => {
    opened.driver = { ...githubDriver, ...driver };

    return await harness.withIdentity({ userId: "user-a" }).action(procedure as never, { number: 7, repository: "octo/hello", ...args } as never);
};

describe("letting a held run start", () => {
    const held = async () => [{ id: "5", name: "CI", url: null }];
    const at = (headSha: string) => async () => {
        return { baseBranch: "main", baseSha: "b".repeat(40), headSha };
    };

    it("starts the run the host holds for the head the person saw", async () => {
        const start = vi.fn(async () => undefined);

        await expect(
            call({ approveRun: start, listRunsAwaitingApproval: held, readComparison: at(HEAD) }, approveRun, { headSha: HEAD, runId: "5" }),
        ).resolves.toEqual({ status: "ok" });
        expect(start).toHaveBeenCalledOnce();
    });

    it.each([
        ["a newer commit was pushed", "c".repeat(40), "5", "rejected"],
        ["the run is not one the host holds", HEAD, "6", "not_found"],
    ])("starts nothing when %s", async (_why, head, runId, status) => {
        const start = vi.fn(async () => undefined);

        await expect(
            call({ approveRun: start, listRunsAwaitingApproval: held, readComparison: at(head) }, approveRun, { headSha: HEAD, runId }),
        ).resolves.toMatchObject({ status });
        expect(start).not.toHaveBeenCalled();
    });
});

describe("changing a comment", () => {
    it("tells a comment changed meanwhile from a refusal of the host", async () => {
        const refusing = (detail: string) => async () => {
            throw new HostApiError("refused", 409, false, { detail });
        };
        const edit = { body: "New", commentId: "issue-1", original: "Old" };

        await expect(call({ editComment: refusing(COMMENT_CHANGED_REASON) }, editPullRequestComment, edit)).resolves.toEqual({ status: "changed" });
        await expect(call({ editComment: refusing("Locked") }, editPullRequestComment, edit)).resolves.toEqual({ reason: "Locked", status: "rejected" });
    });

    it("refuses an empty text before a token is read", async () => {
        await expect(call({}, editPullRequestComment, { body: "  ", commentId: "issue-1", original: "Old" })).rejects.toThrow("needs some text");
        await expect(call({}, postPullRequestComment, { body: "\n" })).rejects.toThrow("needs some text");
        expect(readToken).not.toHaveBeenCalled();
    });
});

describe("the conversation", () => {
    it("hands over every key a driver sends", async () => {
        const comment = {
            authorLogin: "ada",
            body: "Hi",
            bodyTruncated: true as const,
            canEdit: true,
            createdAt: 1,
            id: "issue-1",
            url: "https://github.com/x",
        };
        const discussion = {
            canReply: false,
            canResolve: false,
            canUnresolve: false,
            comments: [comment],
            id: "issue-1",
            isResolvable: false,
            isResolved: false,
        };

        await expect(
            call(
                {
                    listDiscussions: async () => {
                        return { endCursor: null, hasMore: false, items: [discussion], total: 1 };
                    },
                },
                getDiscussions,
                {},
            ),
        ).resolves.toEqual({ discussions: [discussion], endCursor: null, hasMore: false, status: "ok" });
    });
});
