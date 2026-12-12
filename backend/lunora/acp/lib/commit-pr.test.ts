import { describe, expect, it, vi } from "vitest";

import { HostApiError } from "../../source-control/origin-fetch";
import type { PullRequestApi } from "../../coding-agents/runner";
import { openPullRequestForCommit } from "./commit-pr";

const INPUT = { body: "Why.", branch: "feature", repository: "https://github.com/acme/app.git", title: "  Fix a thing  " };

const dependencies = (api: Partial<PullRequestApi> = {}, defaultBranch = "main") => {
    const createPullRequest = vi.fn(async () => await { url: "https://github.com/acme/app/pull/7" });

    return {
        createPullRequest,
        deps: {
            api: { createPullRequest, ...api },
            defaultBranch: vi.fn(async () => await defaultBranch),
            secrets: ["ghp_secret"],
        },
    };
};

describe(openPullRequestForCommit, () => {
    it("opens the pull request from the pushed branch against the repository's default branch, with the person's title and text", async () => {
        const { createPullRequest, deps: made } = dependencies({}, "trunk");

        await expect(openPullRequestForCommit(INPUT, made)).resolves.toEqual({ url: "https://github.com/acme/app/pull/7" });
        expect(made.defaultBranch).toHaveBeenCalledWith("acme", "app");
        expect(createPullRequest).toHaveBeenCalledWith({ base: "trunk", body: "Why.", head: "feature", repository: "acme/app", title: "Fix a thing" });
    });

    it("returns the pull request already open from that branch, and opens no second", async () => {
        const { createPullRequest, deps: made } = dependencies({ findOpenPullRequest: async () => await { url: "https://github.com/acme/app/pull/3" } });

        await expect(openPullRequestForCommit(INPUT, made)).resolves.toEqual({ url: "https://github.com/acme/app/pull/3" });
        expect(createPullRequest).not.toHaveBeenCalled();
    });

    it("says a host other than GitHub cannot be opened from here, and the branch is pushed", async () => {
        const { createPullRequest, deps: made } = dependencies();

        await expect(openPullRequestForCommit({ ...INPUT, repository: "https://gitlab.com/g/app.git" }, made)).resolves.toEqual({
            error: "That host's pull requests cannot be opened from here. The branch is pushed.",
        });
        expect(createPullRequest).not.toHaveBeenCalled();
    });

    it("answers, and sends nothing, when the pushed address is one the parser does not read", async () => {
        const { createPullRequest, deps: made } = dependencies();

        await expect(openPullRequestForCommit({ ...INPUT, repository: "https://github.com/acme/_tools.git" }, made)).resolves.toEqual({
            error: "That repository's address could not be read here. The branch is pushed.",
        });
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
