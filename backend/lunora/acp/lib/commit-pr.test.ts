import { describe, expect, it, vi } from "vitest";

import { HostApiError } from "../../source-control/origin-fetch";
import type { PullRequestApi } from "../../coding-agents/runner";
import { openPullRequestForCommit } from "./commit-pr";

const INPUT = { body: "Why.", branch: "feature", repository: "acme/app", title: "  Fix a thing  " };

const dependencies = (api: Partial<PullRequestApi> = {}, defaultBranch = "main") => {
    const createPullRequest = vi.fn(async () => await { url: "https://github.com/acme/app/pull/7" });

    return {
        createPullRequest,
        deps: {
            api: { createPullRequest, ...api },
            branchSha: vi.fn(async (_branch: string): Promise<string | undefined> => await "b".repeat(40)),
            defaultBranch: vi.fn(async () => await defaultBranch),
            secrets: ["ghp_secret"],
        },
    };
};

describe(openPullRequestForCommit, () => {
    it("opens the pull request from the pushed branch against the repository's default branch, with the person's title and text", async () => {
        const { createPullRequest, deps: made } = dependencies({}, "trunk");

        await expect(openPullRequestForCommit(INPUT, made)).resolves.toEqual({ url: "https://github.com/acme/app/pull/7" });
        expect(createPullRequest).toHaveBeenCalledWith({ base: "trunk", body: "Why.", head: "feature", repository: "acme/app", title: "Fix a thing" });
    });

    it("goes into the project's branch, and into the repository's default when the host does not take that one", async () => {
        const { createPullRequest, deps: made } = dependencies();

        await openPullRequestForCommit({ ...INPUT, baseBranch: "develop" }, made);
        expect(createPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ base: "develop" }));
        expect(made.defaultBranch).not.toHaveBeenCalled();

        made.branchSha.mockRejectedValueOnce(new HostApiError("Not Found", 404));
        await openPullRequestForCommit({ ...INPUT, baseBranch: "gone" }, made);
        expect(createPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ base: "main" }));

        // A host that cannot say has not said no.
        made.branchSha.mockRejectedValueOnce(new HostApiError("bad gateway", 502));
        await openPullRequestForCommit({ ...INPUT, baseBranch: "develop" }, made);
        expect(createPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ base: "develop" }));
    });

    it("never tries another branch after a refusal: that would offer the project's unreleased work to the default branch", async () => {
        const { createPullRequest, deps: made } = dependencies();

        createPullRequest.mockRejectedValueOnce(new HostApiError("No commits between develop and feature", 422));

        await expect(openPullRequestForCommit({ ...INPUT, baseBranch: "develop" }, made)).resolves.toHaveProperty("error");
        expect(createPullRequest).toHaveBeenCalledTimes(1);
    });

    it("returns the pull request already open from that branch, and opens no second", async () => {
        const { createPullRequest, deps: made } = dependencies({ findOpenPullRequest: async () => await { url: "https://github.com/acme/app/pull/3" } });

        await expect(openPullRequestForCommit(INPUT, made)).resolves.toEqual({ url: "https://github.com/acme/app/pull/3" });
        expect(createPullRequest).not.toHaveBeenCalled();
    });

    it("tells a failure in the host's words with the token redacted", async () => {
        const { deps: made } = dependencies({
            createPullRequest: async () => {
                throw new HostApiError("Validation failed for ghp_secret", 422);
            },
        });
        const result = (await openPullRequestForCommit(INPUT, made)) as { error: string };

        expect(result.error).toContain("Could not open the pull request");
        expect(result.error).not.toContain("ghp_secret");
    });

    it("tells a failure to read the default branch, and opens nothing", async () => {
        const { createPullRequest, deps: made } = dependencies();

        made.defaultBranch.mockRejectedValueOnce(new HostApiError("Not Found", 404));

        await expect(openPullRequestForCommit(INPUT, made)).resolves.toHaveProperty("error");
        expect(createPullRequest).not.toHaveBeenCalled();
    });
});
