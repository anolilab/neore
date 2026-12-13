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

const { sessionFrom } = vi.hoisted(() => {
    return {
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
            return { accessToken: "token" };
        },
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

const seen = { baseBranch: "main", baseSha: "base1", headSha: "head1" };
const ref = { number: 7, repository: "octo/hello" };
const merge = async (expected: typeof seen) =>
    (await harness
        .withIdentity({ userId: "user-a" })
        .action(mergePullRequest as never, { ...ref, expected, headSha: "head1", method: "squash" } as never)) as any;
const autoMerge = async (expected: typeof seen, enabled = true) =>
    (await harness
        .withIdentity({ userId: "user-a" })
        .action(setAutoMerge as never, { ...ref, enabled, expected, headSha: "head1", method: "squash" } as never)) as any;

describe("a merge held to the comparison the reviewer confirmed", () => {
    it.each([
        ["a retarget with the same head", { ...seen, baseBranch: "release" }],
        ["the base moving", { ...seen, baseSha: "base2" }],
    ])("is refused, and no merge is made, after %s", async (_name, current) => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(current);

        const merging = vi.spyOn(DEVELOP_DRIVER, "mergePullRequest");

        expect(await merge(seen)).toMatchObject({ status: "rejected" });
        expect(merging).not.toHaveBeenCalled();
    });

    it("merges once while the pull request is still at that comparison, checked right before the merge", async () => {
        const order: string[] = [];

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
            order.push("check");

            return seen;
        });
        vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async () => {
            order.push("merge");

            return { sha: "merged" };
        });

        expect(await merge(seen)).toMatchObject({ sha: "merged", status: "ok" });
        expect(order).toEqual(["check", "merge"]);
    });

    it("is refused, and no merge is sent, when the pull request is retargeted after the early check, in the driver's pre-write check", async () => {
        // The early check sees the comparison the reviewer confirmed; the check the driver makes right before the merge sees a retarget.
        vi.spyOn(DEVELOP_DRIVER, "readComparison")
            .mockResolvedValueOnce(seen)
            .mockResolvedValue({ ...seen, baseBranch: "release" });

        let merged = false;

        vi.spyOn(DEVELOP_DRIVER, "mergePullRequest").mockImplementation(async (_request, _ref, _merge, beforeWrite) => {
            await beforeWrite?.();

            merged = true;

            return { sha: "merged" };
        });

        expect(await merge(seen)).toMatchObject({ status: "rejected" });
        expect(merged).toBe(false);
    });

    it("is a host error, not an unconfirmed merge, when the comparison read fails with a server error: nothing was sent", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockRejectedValue(new HostApiError("bad gateway", 502));

        const merging = vi.spyOn(DEVELOP_DRIVER, "mergePullRequest");

        expect(await merge(seen)).toEqual({ status: "host_error" });
        expect(merging).not.toHaveBeenCalled();
    });

    it("is refused, and no merge is made, when the reviewer saw no base commit and the host names none", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseSha: "" });

        const merging = vi.spyOn(DEVELOP_DRIVER, "mergePullRequest");

        expect(await merge({ ...seen, baseSha: "" })).toMatchObject({ status: "rejected" });
        expect(merging).not.toHaveBeenCalled();
    });

    it("is refused before any host call when it carries no comparison, as a merge queued by an earlier client does", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        const merging = vi.spyOn(DEVELOP_DRIVER, "mergePullRequest");

        await expect(
            harness.withIdentity({ userId: "user-a" }).action(mergePullRequest as never, { ...ref, headSha: "head1", method: "squash" } as never),
        ).rejects.toThrow();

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

    it("is still turned off after a retarget: that only stops a merge", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseBranch: "release" });

        const setting = vi.spyOn(DEVELOP_DRIVER, "setAutoMerge").mockResolvedValue(undefined);

        expect(await autoMerge(seen, false)).toMatchObject({ status: "ok" });
        expect(setting).toHaveBeenCalledTimes(1);
    });
});
