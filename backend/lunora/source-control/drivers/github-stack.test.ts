/**
 * The GitHub driver's stack half against recorded response shapes, not live GitHub: reading a stack (and refusing one it cannot read in
 * full), the background merge's request body (the host's rules always applied) and its answers.
 */
import { describe, expect, it, vi } from "vitest";

import { HostApiError } from "../origin-fetch";
import type { HostRequest, HostRequestOptions } from "../origin-fetch";
import { writeToHost } from "../write-host";
import { githubDriver } from "./github";

const REPO = "/repos/octo/hello";
const sha = (char: string): string => char.repeat(40);
const BASE_SHA = sha("0");

interface Sent {
    json: unknown;
    method: string;
    path: string;
}

type Answer = unknown | HostApiError | (() => unknown);

/** A host that answers by exact path; a path nobody declared is a 404, as at the host. */
const host = (routes: Record<string, Answer>) => {
    const sent: Sent[] = [];
    const request: HostRequest = async (path, options: HostRequestOptions = {}) => {
        sent.push({ json: options.json, method: options.method ?? "GET", path });

        const route = routes[path];

        if (route === undefined) {
            throw new HostApiError(`no route ${path}`, 404);
        }

        const body = typeof route === "function" ? (route as () => unknown)() : route;

        if (body instanceof HostApiError) {
            throw body;
        }

        return body instanceof Response ? body : Response.json(body);
    };

    return { request, sent };
};

const member = (number: number, base: string, head: string, extra: Record<string, unknown> = {}) => {
    return {
        base: { ref: base },
        draft: false,
        head: { ref: head, sha: sha(String(number)) },
        merged_at: null,
        number,
        state: "open",
        title: `PR ${String(number)}`,
        ...extra,
    };
};

/** A stack of three: #1 on main, #2 on #1's branch, #3 on #2's branch. */
const STACK = [member(1, "main", "one"), member(2, "one", "two"), member(3, "two", "three")];

const stackRoutes = (members: unknown[] = STACK, size = 3, number = 3) => {
    return {
        [`${REPO}/pulls/${String(number)}`]: {
            head: { sha: sha(String(number)) },
            stack: { base: { ref: "main", sha: BASE_SHA }, number: 9, position: number, size },
        },
        [`${REPO}/stacks/9`]: { base: { ref: "main" }, number: 9, pull_requests: members },
    };
};

const REF = { number: 3, repository: "octo/hello" };

describe("readStack", () => {
    it("answers null for a pull request in no stack, in one request", async () => {
        const { request, sent } = host({ [`${REPO}/pulls/3`]: { head: { sha: sha("3") } } });

        expect(await githubDriver.readStack?.(request, REF)).toBeNull();
        expect(sent).toHaveLength(1);
    });

    it("lists every member from the bottom up, with the base branch and the commit the pull request names", async () => {
        const { request } = host(stackRoutes());

        expect(await githubDriver.readStack?.(request, REF)).toEqual({
            baseBranch: "main",
            baseSha: BASE_SHA,
            members: [1, 2, 3].map((number) => {
                return { draft: false, headSha: sha(String(number)), number, state: "open", title: `PR ${String(number)}` };
            }),
            number: 9,
        });
    });

    it("reads a merged bottom member, and the next one retargeted onto the base, as the host does when the bottom lands", async () => {
        const { request } = host(
            stackRoutes([
                member(1, "main", "one", { merged_at: "2026-12-01T00:00:00Z", state: "closed" }),
                member(2, "main", "two"),
                member(3, "two", "three"),
            ]),
        );

        const stack = await githubDriver.readStack?.(request, REF);

        expect(stack?.members.map((entry) => entry.state)).toEqual(["merged", "open", "open"]);
    });

    it.each([
        ["a member the host did not list", stackRoutes(STACK.slice(1), 3)],
        ["an order that is not the chain of branches", stackRoutes([STACK[1], STACK[0], STACK[2]])],
        ["a member listed twice", stackRoutes([STACK[0], STACK[0], STACK[2]])],
        ["a member that does not parse (no draft flag)", stackRoutes([STACK[0], { ...STACK[1], draft: undefined }, STACK[2]])],
        ["a merged member above an open one", stackRoutes([STACK[0], { ...STACK[1], merged_at: "2026-12-01T00:00:00Z" }, STACK[2]])],
        [
            "a pull request whose head differs from the listing",
            { ...stackRoutes(), [`${REPO}/pulls/3`]: { head: { sha: sha("f") }, stack: { base: { ref: "main", sha: BASE_SHA }, number: 9, size: 3 } } },
        ],
        [
            "a stack whose base is not the one the pull request names",
            { ...stackRoutes(), [`${REPO}/stacks/9`]: { base: { ref: "release" }, number: 9, pull_requests: STACK } },
        ],
    ])("throws rather than answer part of a stack: %s", async (_name, routes) => {
        const { request } = host(routes);

        await expect(githubDriver.readStack?.(request, REF)).rejects.toMatchObject({ name: "HostApiError", status: 0 });
    });

    it("is read with the merge status, from the pull request that read already holds", async () => {
        const { request, sent } = host({
            ...stackRoutes(),
            [`${REPO}/pulls/3`]: {
                auto_merge: null,
                head: { sha: sha("3") },
                mergeable_state: "clean",
                stack: { base: { ref: "main", sha: BASE_SHA }, number: 9, size: 3 },
            },
            [REPO]: { allow_squash_merge: true },
        });

        const status = await githubDriver.getMergeStatus(request, REF);

        expect(status.stack).toMatchObject({ members: [{ number: 1 }, { number: 2 }, { number: 3 }] });
        expect(sent.map((call) => call.path)).toEqual([REPO, `${REPO}/pulls/3`, `${REPO}/stacks/9`]);
    });

    it("leaves the merge status standing when the stack cannot be read in full", async () => {
        const { request } = host({
            ...stackRoutes(STACK.slice(1), 3),
            [REPO]: { allow_squash_merge: true },
        });

        await expect(githubDriver.getMergeStatus(request, REF)).resolves.toMatchObject({ methods: ["squash"], stack: "unreadable" });
    });
});

const MERGE_PATH = `${REPO}/pulls/3/merge-async`;
const merge = { headSha: sha("3"), method: "squash" as const };

describe("mergeStack", () => {
    it("is ONE PUT pinned to the head, with the host's rules applied and the merge action left to the host", async () => {
        const order: string[] = [];
        const { request, sent } = host({
            [MERGE_PATH]: () => {
                order.push("put");

                return { details: { expected_head_sha: sha("3"), message: "queued", uuid: "abc-123" }, status: "pending" };
            },
        });

        const outcome = await githubDriver.mergeStack?.(request, REF, merge, async () => {
            order.push("check");
        });

        expect(outcome).toEqual({ state: "pending", uuid: "abc-123" });
        expect(order).toEqual(["check", "put"]);
        expect(sent).toEqual([{ json: { bypass_rules: false, merge_method: "squash", sha: sha("3") }, method: "PUT", path: MERGE_PATH }]);
        // Pinned: the host's rules are never bypassed, and no merge action is named (the host's default).
        expect(sent[0]?.json).toHaveProperty("bypass_rules", false);
        expect(sent[0]?.json).not.toHaveProperty("merge_action");
    });

    it("sends nothing when the caller's check before the call refuses", async () => {
        const { request, sent } = host({ [MERGE_PATH]: { status: "merged" } });

        await expect(
            githubDriver.mergeStack?.(request, REF, merge, async () => {
                throw new HostApiError("changed", 409);
            }),
        ).rejects.toMatchObject({ status: 409 });
        expect(sent).toEqual([]);
    });

    it("refuses a head that is not a commit id before the check or any call", async () => {
        const check = vi.fn();
        const { request, sent } = host({});

        await expect(githubDriver.mergeStack?.(request, REF, { ...merge, headSha: "head1" }, check)).rejects.toMatchObject({ status: 404 });
        expect(check).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
    });

    it.each([
        ["merged", { details: { message: "done", sha: sha("e") }, status: "merged" }, { sha: sha("e"), state: "merged" }],
        ["in a merge queue", { details: { message: "in the queue" }, status: "enqueued" }, { state: "enqueued" }],
        [
            "failed",
            { details: { message: "Required checks have not passed" }, status: "failed" },
            { reason: "Required checks have not passed", state: "failed" },
        ],
    ])("answers a merge the host reports %s as that, never as merged unless it says so", async (_name, body, expected) => {
        const { request } = host({ [MERGE_PATH]: body });

        expect(await githubDriver.mergeStack?.(request, REF, merge)).toEqual(expected);
    });

    it("follows a merge already waiting for this same head (a second click), by the id the 409 names", async () => {
        const hostBody = JSON.stringify({
            details: { bypass_rules: false, expected_head_sha: sha("3"), merge_method: "squash", uuid: "first-1" },
            status: "pending",
        });
        const { request } = host({ [MERGE_PATH]: new HostApiError("conflict", 409, false, { detail: "already", hostBody }) });

        expect(await githubDriver.mergeStack?.(request, REF, merge)).toEqual({ state: "pending", uuid: "first-1" });
    });

    it("is the host's refusal when the merge already waiting is for another head", async () => {
        const hostBody = JSON.stringify({ details: { expected_head_sha: sha("9"), uuid: "other-1" } });
        const { request } = host({ [MERGE_PATH]: new HostApiError("conflict", 409, false, { detail: "A merge is already pending", hostBody }) });

        expect(await writeToHost(githubDriver, { accessToken: "t" } as never, async () => await githubDriver.mergeStack!(request, REF, merge))).toEqual({
            reason: "A merge is already pending",
            status: "rejected",
        });
    });

    it.each([
        ["bypasses the rules", { bypass_rules: true, merge_method: "squash" }],
        ["uses another method", { bypass_rules: false, merge_method: "rebase" }],
    ])("does not take over a merge already waiting at this head that %s", async (_name, options) => {
        const hostBody = JSON.stringify({ details: { ...options, expected_head_sha: sha("3"), uuid: "other-2" } });
        const { request } = host({ [MERGE_PATH]: new HostApiError("conflict", 409, false, { detail: "A merge is already pending", hostBody }) });

        await expect(githubDriver.mergeStack?.(request, REF, merge)).rejects.toMatchObject({ status: 409 });
    });

    it("is unconfirmed, never retried, when the host's 2xx answer cannot be read", async () => {
        const { request, sent } = host({ [MERGE_PATH]: new Response("not json", { status: 202 }) });

        await expect(githubDriver.mergeStack?.(request, REF, merge)).rejects.toMatchObject({ unconfirmed: true });
        expect(sent).toHaveLength(1);
    });
});

describe("the host's error body", () => {
    it("is kept for a driver to read, never as an enumerable field a logged error would print", () => {
        const error = new HostApiError("conflict", 409, false, { hostBody: '{"uuid":"a"}' });

        expect(error.hostBody).toBe('{"uuid":"a"}');
        expect(Object.keys(error)).not.toContain("hostBody");
        expect(JSON.stringify(error)).not.toContain("uuid");
    });
});

describe("readBackgroundMerge", () => {
    it("reads where a merge stands by its id", async () => {
        const { request } = host({ [`${MERGE_PATH}/abc-123`]: { details: { message: "Merge conflict" }, status: "failed" } });

        expect(await githubDriver.readBackgroundMerge?.(request, REF, "abc-123")).toEqual({ reason: "Merge conflict", state: "failed" });
    });

    it("never puts an id that is not one into a path", async () => {
        const { request, sent } = host({});

        await expect(githubDriver.readBackgroundMerge?.(request, REF, "../../merge")).rejects.toMatchObject({ status: 404 });
        expect(sent).toEqual([]);
    });
});
