/** What every driver needs to turn a host's answer into the shapes of `types.ts`, whatever the host. Pure. */
import { HostApiError } from "../origin-fetch";
import type { PullRequestFile, PullRequestReview } from "../types";

/** Longest patch kept for one file, and for all the files of one page. */
export const PATCH_MAX_CHARS = 60_000;
export const PAGE_PATCH_BUDGET_CHARS = 600_000;
export const BODY_MAX_CHARS = 60_000;

export const BODY_TOO_LONG_REASON = "This description is too long to edit here; edit it on the host.";

export const toMs = (iso: string | null | undefined): number => {
    const ms = iso ? Date.parse(iso) : NaN;

    return Number.isNaN(ms) ? 0 : ms;
};

/**
 * Names the commit of each approval on a host that keeps only its time: the head that the last push before it left. One that no
 * listed push precedes stays without a commit.
 */
export const withCommits = (reviews: PullRequestReview[], pushes: ReadonlyArray<{ at: number; commitSha: string }>): PullRequestReview[] => {
    const newestFirst = pushes.toSorted((left, right) => right.at - left.at);

    return reviews.map((review) => {
        const push = review.state === "approved" ? newestFirst.find(({ at }) => at <= review.submittedAt) : undefined;

        return push === undefined ? review : { ...review, commitSha: push.commitSha };
    });
};

/** The default branch a host names, or the refusal for a repository that has none yet. */
export const requireDefaultBranch = (branch: string | null | undefined): string => {
    if (!branch) {
        throw new HostApiError("The repository has no default branch", 422, false, { detail: "This repository has no default branch yet." });
    }

    return branch;
};

/** The newest of `times` when it is after `since`, else `null`. */
export const newestAfter = (since: number, times: number[]): number | null => {
    const newest = Math.max(since, ...times);

    return newest > since ? newest : null;
};

/** A page number from a client: a whole number from 1 to `max`, whatever it sent. */
export const clampPage = (page: number, max: number): number => (Number.isFinite(page) ? Math.min(Math.max(Math.trunc(page), 1), max) : 1);

/** Keeps each file's patch within its own ceiling and the page within one budget, in the host's order. */
export const fitPatches = (files: PullRequestFile[]): PullRequestFile[] => {
    let remaining = PAGE_PATCH_BUDGET_CHARS;

    return files.map((file) => {
        if (file.patch === null) {
            return file;
        }

        const allowed = Math.min(PATCH_MAX_CHARS, remaining);

        if (file.patch.length <= allowed) {
            remaining -= file.patch.length;

            return file;
        }

        if (allowed === 0) {
            return { ...file, patch: null, patchState: "over_budget" as const };
        }

        remaining -= allowed;

        return { ...file, patch: file.patch.slice(0, allowed), patchState: "truncated" as const };
    });
};

/** Why a merge that was to delete its branch was not made: ours, not the host's. */
export const BRANCH_STAYS_REASON =
    "This branch is not deleted from here: it is protected, the default one, in another repository, or the base of another open pull request. Nothing was merged.";

/** A commit's title and text as the one message a host may take them as. */
export const commitMessageOf = ({ body, title }: { body: string; title: string }): string => (body.trim() === "" ? title : `${title}\n\n${body}`);

/** What stands for a number, a name or a commit id in the addresses of `HostTextRules`. */
export const ID = "{id}";
