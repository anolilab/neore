/**
 * A merge and an auto-merge enablement are held to the comparison the reviewer confirmed: the host's merge call names only the head,
 * so a retarget with the same head is refused here, before any merge is made.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { DEVELOP_DRIVER } from "./develop-driver";
import { HostApiError } from "./origin-fetch";
import { mergePullRequest, setAutoMerge } from "./merge-functions";
import { MERGE_TIME_PRECISION_MS } from "./pr-thread-links";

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
    // A pull request in no stack, unless a test says otherwise: turning auto-merge on asks the host first.
    vi.spyOn(DEVELOP_DRIVER, "readStack").mockResolvedValue(null);
});

afterEach(() => {
    recorded.mockClear();
    harness.close();
    vi.restoreAllMocks();
});

const seen = { baseBranch: "main", baseSha: "base1", headSha: "head1" };
const ref = { number: 7, repository: "octo/hello" };
const merge = async (expected: typeof seen, extra: { deleteSourceBranch?: boolean } = {}) =>
    (await harness
        .withIdentity({ userId: "user-a" })
        .action(mergePullRequest as never, { ...ref, ...extra, expected, headSha: "head1", method: "squash" } as never)) as any;
const autoMerge = async (expected: typeof seen, enabled = true) =>
    (await harness
        .withIdentity({ userId: "user-a" })
        .action(setAutoMerge as never, { ...ref, enabled, expected, headSha: "head1", method: "squash" } as never)) as any;

describe("a merge held to the comparison the reviewer confirmed", () => {
    it.each([
        ["a retarget with the same head", { ...seen, baseBranch: "release" }],
        ["the base moving", { ...seen, baseSha: "base2" }],
    ])("is refused, and no merge is made, after %s", async (_name, current) => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(current);
        const sent = vi.fn();

        vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
            await beforeWrite?.();
            sent();

            return { sha: "merged" };
        });

        expect(await merge(seen)).toMatchObject({ status: "rejected" });
        expect(sent).not.toHaveBeenCalled();
        // The one check is the driver's, right before the merge call: a valid merge pays for one comparison read, not two.
        expect(comparison).toHaveBeenCalledTimes(1);
    });

    it("merges once while the pull request is still at that comparison, checked right before the merge", async () => {
        const order: string[] = [];

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
            order.push("check");

            return seen;
        });
        vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
            await beforeWrite?.();
            order.push("merge");

            return { sha: "merged" };
        });

        expect(await merge(seen)).toMatchObject({ sha: "merged", status: "ok" });
        expect(order).toEqual(["check", "merge"]);
    });

    it("refuses a head that is not a commit id before any comparison read, as the driver validates it first", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseBranch: "release" });

        // "head1" is not a commit id: the real driver refuses it before it calls the pre-write check.
        expect(await merge(seen)).toEqual({ status: "not_found" });
        // Head validation comes first, so a head the host cannot name costs no comparison read.
        expect(comparison).not.toHaveBeenCalled();
    });

    describe("when the base moved on since it was confirmed", () => {
        const moved = { ...seen, baseSha: "base2" };
        const gate = () => {
            const sent = vi.fn();

            vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(moved);
            vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
                await beforeWrite?.();
                sent();

                return { sha: "merged" };
            });

            return sent;
        };

        it("answers ok, and sends no second merge, when the host says this very head is already merged (a second tab's merge)", async () => {
            const sent = gate();

            vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockResolvedValue({
                baseBranch: "main",
                headSha: "head1",
                mergedAt: 1_700_000_000_000,
                state: "merged",
            } as never);

            expect(await merge(seen)).toEqual({ sha: null, status: "ok" });
            expect(sent).not.toHaveBeenCalled();
        });

        it.each([
            ["still there", async () => "head1", "kept"],
            [
                "gone",
                async () => {
                    throw new HostApiError("no", 404);
                },
                "deleted",
            ],
            [
                "not to be read",
                async () => {
                    throw new HostApiError("no", 502);
                },
                undefined,
            ],
        ])("says what became of the branch that was to go with it: %s", async (_name, branch, sourceBranch) => {
            gate();
            vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockResolvedValue({ baseBranch: "main", headBranch: "x", headSha: "head1", state: "merged" } as never);
            vi.spyOn(DEVELOP_DRIVER, "getBranchSha").mockImplementation(branch);

            expect(await merge(seen, { deleteSourceBranch: true })).toEqual({ sha: null, status: "ok", ...(sourceBranch && { sourceBranch }) });
        });

        it("records the host's own merge time from the read that confirmed it, with no second read", async () => {
            gate();

            const reading = vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockResolvedValue({
                baseBranch: "main",
                headSha: "head1",
                mergedAt: 1_700_000_000_000,
                state: "merged",
            } as never);

            expect(await merge(seen)).toEqual({ sha: null, status: "ok" });
            // The merge of another tab, long before this request: its own time, never the time of this request.
            expect(reading).toHaveBeenCalledTimes(1);
            expect(recorded).toHaveBeenCalledWith(expect.anything(), "user-a", ref, 1_700_000_000_000, 1_700_000_000_000 + MERGE_TIME_PRECISION_MS, true);
        });

        it("records no merge time, rather than this request's time, when the host confirms the merge without one", async () => {
            gate();
            vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockResolvedValue({ baseBranch: "main", headSha: "head1", state: "merged" } as never);

            expect(await merge(seen)).toEqual({ sha: null, status: "ok" });
            expect(recorded).not.toHaveBeenCalled();
        });

        it.each([
            ["the pull request is still open", { baseBranch: "main", headSha: "head1", state: "open" }],
            ["it merged at another head", { baseBranch: "main", headSha: "head2", state: "merged" }],
            ["it merged into another branch", { baseBranch: "release", headSha: "head1", state: "merged" }],
        ])("still refuses it when %s", async (_name, detail) => {
            const sent = gate();

            vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockResolvedValue(detail as never);

            expect(await merge(seen)).toMatchObject({ status: "rejected" });
            expect(sent).not.toHaveBeenCalled();
        });

        it("still refuses it when the host cannot say whether it merged", async () => {
            const sent = gate();

            vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockRejectedValue(new HostApiError("bad gateway", 502));

            expect(await merge(seen)).toMatchObject({ status: "rejected" });
            expect(sent).not.toHaveBeenCalled();
        });
    });

    it("is a host error, not an unconfirmed merge, when the comparison read fails with a server error: nothing was sent", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockRejectedValue(new HostApiError("bad gateway", 502));

        const sent = vi.fn();

        vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
            await beforeWrite?.();
            sent();

            return { sha: "merged" };
        });

        expect(await merge(seen)).toEqual({ status: "host_error" });
        expect(sent).not.toHaveBeenCalled();
    });

    it("is refused, and no merge is made, when the reviewer saw no base commit and the host names none", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseSha: "" });

        const sent = vi.fn();

        vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
            await beforeWrite?.();
            sent();

            return { sha: "merged" };
        });

        expect(await merge({ ...seen, baseSha: "" })).toMatchObject({ status: "rejected" });
        expect(sent).not.toHaveBeenCalled();
    });

    it("is refused before any host call when it carries no comparison, as a merge queued by an earlier client does", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        const merging = vi.spyOn(DEVELOP_DRIVER, "mergePullRequest");

        await expect(
            harness.withIdentity({ userId: "user-a" }).action(mergePullRequest as never, { ...ref, headSha: "head1", method: "squash" } as never),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.expected") });

        expect(comparison).not.toHaveBeenCalled();
        expect(merging).not.toHaveBeenCalled();
    });
});

describe("auto-merge held to the comparison the reviewer confirmed", () => {
    it("is not enabled after a retarget with the same head", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseBranch: "release" });

        const setting = vi.spyOn(DEVELOP_DRIVER, "setAutoMerge");

        expect(await autoMerge(seen)).toMatchObject({ status: "rejected" });
        expect(setting).not.toHaveBeenCalled();
    });

    it("is not enabled when the pull request is retargeted during the driver's node lookup, and no mutation is sent", async () => {
        // The early check sees the comparison the reviewer confirmed; the check the driver makes after its lookup sees a retarget.
        vi.spyOn(DEVELOP_DRIVER, "readComparison")
            .mockResolvedValueOnce(seen)
            .mockResolvedValue({ ...seen, baseBranch: "release" });

        let mutated = false;

        vi.spyOn(DEVELOP_DRIVER, "setAutoMerge").mockImplementation(async (_request, _ref, _enabled, _method, _headSha, beforeWrite) => {
            // The node lookup, during which the retarget lands, then the pre-write check, then the mutation.
            await beforeWrite?.();

            mutated = true;
        });

        expect(await autoMerge(seen)).toMatchObject({ status: "rejected" });
        expect(mutated).toBe(false);
    });

    it("is turned off without any comparison, as an open tab from before the comparison was required sends it, and reads none", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseBranch: "release" });
        const setting = vi.spyOn(DEVELOP_DRIVER, "setAutoMerge").mockResolvedValue(undefined);

        const outcome = await harness
            .withIdentity({ userId: "user-a" })
            .action(setAutoMerge as never, { ...ref, enabled: false, headSha: "head1", method: "squash" } as never);

        expect(outcome).toMatchObject({ status: "ok" });
        expect(setting).toHaveBeenCalledTimes(1);
        expect(comparison).not.toHaveBeenCalled();
    });

    it("is not turned on without a comparison: refused before any host write", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        const setting = vi.spyOn(DEVELOP_DRIVER, "setAutoMerge").mockResolvedValue(undefined);

        const outcome = await harness
            .withIdentity({ userId: "user-a" })
            .action(setAutoMerge as never, { ...ref, enabled: true, headSha: "head1", method: "squash" } as never);

        expect(outcome).toMatchObject({ status: "rejected" });
        expect(setting).not.toHaveBeenCalled();
        expect(comparison).not.toHaveBeenCalled();
    });

    it("is a host error, with nothing sent, when the lookup before turning it off fails with a server error", async () => {
        vi.spyOn(DEVELOP_DRIVER, "setAutoMerge").mockImplementation(async () => {
            // The driver's node lookup fails before it reaches the mutation, so `beforeWrite` is never called.
            throw new HostApiError("bad gateway", 502);
        });

        expect(await autoMerge(seen, false)).toEqual({ status: "host_error" });
    });

    it("is still turned off after a retarget: that only stops a merge", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseBranch: "release" });

        const setting = vi.spyOn(DEVELOP_DRIVER, "setAutoMerge").mockResolvedValue(undefined);

        expect(await autoMerge(seen, false)).toMatchObject({ status: "ok" });
        expect(setting).toHaveBeenCalledTimes(1);
    });
});
