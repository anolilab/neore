/**
 * A stack merge lands every open pull request below the one merged, so it is held to the list the person confirmed: the stack is read
 * again right before the host call and any difference refuses it with nothing sent. The host's rules are always applied, and only a host
 * that says merged is reported merged; each pull request that merged is recorded.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { DEVELOP_DRIVER } from "./develop-driver";
import { getMergeStatus, setAutoMerge, STACK_AUTO_MERGE_REASON } from "./merge-functions";
import { HostApiError } from "./origin-fetch";
import { MERGE_TIME_PRECISION_MS } from "./pr-thread-links";
import { getStackMergeResult, mergeStack } from "./stack-merge-functions";
import type { PullRequestDetail, PullRequestStack, StackMember } from "./types";

const { recorded, sessionFrom } = vi.hoisted(() => {
    return {
        recorded: vi.fn(async () => {}),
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

vi.mock("./pr-merged", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./pr-merged")>()), recordOwnMergedPullRequest: recorded };
});

vi.mock("../connectors/lib/github-token", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../connectors/lib/github-token")>()),
        resolveGithubToken: async () => {
            return { accessToken: "token" };
        },
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    recorded.mockClear();
    harness.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const sha = (char: string): string => char.repeat(40);
const member = (number: number, extra: Partial<StackMember> = {}): StackMember => {
    return { draft: false, headSha: sha(String(number)), number, state: "open", title: `PR ${String(number)}`, ...extra };
};
const STACK: PullRequestStack = { baseBranch: "main", baseSha: sha("0"), members: [member(1), member(2), member(3)], number: 9 };
const confirmed = {
    baseBranch: "main",
    baseSha: sha("0"),
    pullRequests: [1, 2, 3].map((number) => {
        return { headSha: sha(String(number)), number };
    }),
    stackNumber: 9,
};
const ref = { number: 3, repository: "octo/hello" };

const asUser = () => harness.withIdentity({ userId: "user-a" });
const merge = async (expected: typeof confirmed = confirmed, extra: Record<string, unknown> = {}) =>
    (await asUser().action(mergeStack as never, { ...ref, expected, method: "squash", ...extra } as never)) as any;

/** The driver's background merge, with the caller's check run first as the real one does; `sent` counts host calls made. */
const backgroundMerge = (answer: Awaited<ReturnType<NonNullable<typeof DEVELOP_DRIVER.mergeStack>>>) => {
    const sent = vi.fn();

    vi.spyOn(DEVELOP_DRIVER, "mergeStack").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
        await beforeWrite?.();
        sent(_merge);

        return answer;
    });

    return sent;
};

const mergedAt = Date.UTC(2026, 11, 22, 10);
const mergedPull = (number: number, headSha = sha(String(number))) => ({ headSha, mergedAt, number, state: "merged" }) as unknown as PullRequestDetail;

describe("a stack merge held to the list the person confirmed", () => {
    it("merges when the stack read right before the call is exactly the one confirmed, pinned to the top head", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(STACK);

        const sent = backgroundMerge({ state: "pending", uuid: "abc-1" });

        expect(await merge()).toEqual({ status: "pending", uuid: "abc-1" });
        expect(sent).toHaveBeenCalledWith({ headSha: sha("3"), method: "squash" });
        // Pending is not merged: nothing is recorded yet.
        expect(recorded).not.toHaveBeenCalled();
    });

    it.each([
        ["a head below that moved", { ...STACK, members: [member(1, { headSha: sha("f") }), member(2), member(3)] }, "head_moved"],
        ["a new member below", { ...STACK, members: [member(0), member(1), member(2), member(3)] }, "membership"],
        ["the order changed", { ...STACK, members: [member(2), member(1), member(3)] }, "membership"],
        ["the base that moved on", { ...STACK, baseSha: sha("e") }, "base_moved"],
        ["a member that turned draft", { ...STACK, members: [member(1), member(2, { draft: true }), member(3)] }, "draft"],
        ["no stack any more", null, "not_stacked"],
    ])("is refused, with nothing sent, after %s", async (_name, current, change) => {
        vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(current);

        const sent = backgroundMerge({ sha: null, state: "merged" });

        expect(await merge()).toEqual({ change, status: "stack_changed" });
        expect(sent).not.toHaveBeenCalled();
        expect(recorded).not.toHaveBeenCalled();
    });

    it("refuses a list whose top is not the pull request merged, before any host call", async () => {
        const read = vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(STACK);
        const sent = backgroundMerge({ sha: null, state: "merged" });

        expect(await merge({ ...confirmed, pullRequests: confirmed.pullRequests.slice(0, 2) })).toEqual({ change: "membership", status: "stack_changed" });
        expect(read).not.toHaveBeenCalled();
        expect(sent).not.toHaveBeenCalled();
    });

    it("records each confirmed pull request the host shows merged at its head, with the host's time", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(STACK);
        backgroundMerge({ sha: sha("e"), state: "merged" });
        vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockImplementation(async (_request, pull) =>
            mergedPull(pull.number, pull.number === 2 ? sha("f") : undefined),
        );

        expect(await merge()).toEqual({ status: "merged" });
        // #2 merged at another head than the one confirmed: not this merge's to record.
        expect(recorded.mock.calls.map((call: unknown[]) => (call[2] as { number: number }).number)).toEqual([1, 3]);
        expect(recorded).toHaveBeenCalledWith(
            expect.anything(),
            "user-a",
            { number: 1, repository: "octo/hello" },
            mergedAt,
            mergedAt + MERGE_TIME_PRECISION_MS,
            true,
        );
    });

    it.each([
        ["enqueued", { state: "enqueued" as const }, { status: "enqueued" }],
        ["failed", { reason: "Required checks have not passed", state: "failed" as const }, { reason: "Required checks have not passed", status: "failed" }],
    ])("reports a merge the host has %s as that, and records nothing", async (_name, answer, expected) => {
        vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(STACK);
        backgroundMerge(answer);

        expect(await merge()).toEqual(expected);
        expect(recorded).not.toHaveBeenCalled();
    });

    it("is unconfirmed when the host's answer never came after the call, and is not repeated", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(STACK);

        const calls = vi.fn();

        vi.spyOn(DEVELOP_DRIVER, "mergeStack").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
            await beforeWrite?.();
            calls();

            throw new HostApiError("no answer", 0, false, { unconfirmed: true });
        });

        expect(await merge()).toEqual({ status: "unconfirmed" });
        expect(calls).toHaveBeenCalledTimes(1);
    });

    it("sends the real host one stack read and one merge request, always with the host's rules applied, whatever the caller sends", async () => {
        const sent: { body: unknown; method: string; path: string }[] = [];
        const routes: Record<string, unknown> = {
            "/repos/octo/hello/pulls/3": { head: { sha: sha("3") }, stack: { base: { ref: "main", sha: sha("0") }, number: 9, size: 3 } },
            "/repos/octo/hello/pulls/3/merge-async": { details: { expected_head_sha: sha("3"), uuid: "abc-1" }, status: "pending" },
            "/repos/octo/hello/stacks/9": {
                base: { ref: "main" },
                number: 9,
                pull_requests: [
                    ["main", "one"],
                    ["one", "two"],
                    ["two", "three"],
                ].map(([base, head], index) => {
                    return {
                        base: { ref: base },
                        draft: false,
                        head: { ref: head, sha: sha(String(index + 1)) },
                        merged_at: null,
                        number: index + 1,
                        state: "open",
                    };
                }),
            },
        };

        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = new URL(String(input));
                const body = routes[url.pathname];

                sent.push({ body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), method: init?.method ?? "GET", path: url.pathname });

                return body === undefined
                    ? new Response("{}", { status: 404 })
                    : Response.json(body, { status: url.pathname.endsWith("merge-async") ? 202 : 200 });
            }),
        );

        // Not an argument of the action: a caller that sends one is not heard.
        expect(await merge(confirmed, { bypass_rules: true, bypassRules: true, merge_action: "direct_merge" })).toEqual({ status: "pending", uuid: "abc-1" });
        expect(sent.map((call) => `${call.method} ${call.path}`)).toEqual([
            "GET /repos/octo/hello/pulls/3",
            "GET /repos/octo/hello/stacks/9",
            "PUT /repos/octo/hello/pulls/3/merge-async",
        ]);
        expect(sent.at(-1)?.body).toEqual({ bypass_rules: false, merge_method: "squash", sha: sha("3") });
    });
});

describe("reading where a stack merge stands", () => {
    const result = async () =>
        (await asUser().action(getStackMergeResult as never, { ...ref, pullRequests: confirmed.pullRequests, uuid: "abc-1" } as never)) as any;

    it("answers pending without recording anything", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readBackgroundMerge").mockResolvedValue({ state: "pending", uuid: "abc-1" });

        expect(await result()).toEqual({ status: "pending", uuid: "abc-1" });
        expect(recorded).not.toHaveBeenCalled();
    });

    it("records the confirmed pull requests once the host says merged", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readBackgroundMerge").mockResolvedValue({ sha: null, state: "merged" });
        vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockImplementation(async (_request, pull) => mergedPull(pull.number));

        expect(await result()).toEqual({ status: "merged" });
        expect(recorded).toHaveBeenCalledTimes(3);
    });

    it("answers not_found once the host no longer keeps the result", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readBackgroundMerge").mockRejectedValue(new HostApiError("gone", 404));

        expect(await result()).toEqual({ status: "not_found" });
    });
});

describe("the merge status of a stacked pull request", () => {
    it("carries the stack through the action's declared output", async () => {
        vi.spyOn(DEVELOP_DRIVER, "getMergeStatus").mockResolvedValue({
            autoMergeAllowed: true,
            autoMergeEnabled: false,
            branchDeletion: "none",
            methods: ["squash"],
            stack: STACK,
            state: "clean",
        });

        expect(await asUser().action(getMergeStatus as never, ref as never)).toEqual({
            autoMergeAllowed: true,
            autoMergeEnabled: false,
            branchDeletion: "none",
            methods: ["squash"],
            stack: STACK,
            state: "clean",
            status: "ok",
        });
    });
});

describe("auto-merge on a stacked pull request", () => {
    it("is refused before anything is sent: it would land the ones below unseen", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ baseBranch: "main", baseSha: "base1", headSha: "head1" });
        vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(STACK);

        const setting = vi.spyOn(DEVELOP_DRIVER, "setAutoMerge");

        expect(
            await asUser().action(
                setAutoMerge as never,
                {
                    ...ref,
                    enabled: true,
                    expected: { baseBranch: "main", baseSha: "base1", headSha: "head1" },
                    headSha: "head1",
                    method: "squash",
                } as never,
            ),
        ).toEqual({ reason: STACK_AUTO_MERGE_REASON, status: "rejected" });
        expect(setting).not.toHaveBeenCalled();
    });
});
