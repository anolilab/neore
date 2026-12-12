import { describe, expect, it } from "vitest";

import type { PullRequestAddress } from "./use-develop";
import { sameAccountAndPullRequest } from "./use-develop";

const ROOT = "develop";
const PULL: PullRequestAddress = { number: 1158, repository: "anolilab/neore" };
const OTHER_PULL: PullRequestAddress = { number: 1, repository: "anolilab/neore" };

describe(sameAccountAndPullRequest, () => {
    it("reuses data from the same account and pull request, even at another head", () => {
        expect(sameAccountAndPullRequest([ROOT, "user-a", "files", PULL, "head-1"], "user-a", PULL)).toBe(true);
    });

    it("refuses data from another account, so an account switch shows no one else's patches", () => {
        expect(sameAccountAndPullRequest([ROOT, "user-b", "files", PULL, "head-1"], "user-a", PULL)).toBe(false);
    });

    it("refuses data from another pull request", () => {
        expect(sameAccountAndPullRequest([ROOT, "user-a", "files", OTHER_PULL, "head-1"], "user-a", PULL)).toBe(false);
    });

    it("refuses when there is no previous query", () => {
        expect(sameAccountAndPullRequest(undefined, "user-a", PULL)).toBe(false);
    });
});
