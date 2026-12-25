/**
 * Opens the pull request for a branch the computer pushed. The base is the default branch the project sets for the
 * repository when the host has it, else the repository's own, read from the host with the caller's token (sent only to the host's origin); an open pull request from that branch is returned instead of a second one
 * (`openPullRequestForBranch`). A failure is told in the host's own words with the token redacted, and the branch stays pushed.
 */
import { describePullRequestFailure, openPullRequestForBranch } from "../../coding-agents/runner";
import type { PullRequestApi } from "../../coding-agents/runner";
import { HostApiError } from "../../source-control/origin-fetch";

export interface CommitPullRequest {
    /** The branch the project's work goes into, when it sets one for this repository. */
    baseBranch?: string;
    body: string;
    /** The branch the computer pushed, already checked (`parseCommitDetail`). */
    branch: string;
    /** The repository's address (`source-control/repo-address.ts`). */
    repository: string;
    title: string;
}

export interface CommitPullRequestDependencies {
    api: PullRequestApi;
    /** The commit a branch of the repository is at on the host; rejects with its not-found error when it has none of that name. */
    branchSha: (branch: string) => Promise<string | undefined>;
    /** The repository's default branch on the host. */
    defaultBranch: () => Promise<string>;
    /** Secrets to redact from a failure's text: the token. */
    secrets: string[];
}

/** Whether the host has the branch. Only its plain "no" counts: when it cannot say, the project's word stands, and the create says what is wrong. */
const isOnHost = async (branch: string, { branchSha }: Pick<CommitPullRequestDependencies, "branchSha">): Promise<boolean> => {
    try {
        return (await branchSha(branch)) !== undefined;
    } catch (error) {
        return !(error instanceof HostApiError && error.status === 404);
    }
};

export const openPullRequestForCommit = async (
    { baseBranch, title, ...input }: CommitPullRequest,
    dependencies: CommitPullRequestDependencies,
): Promise<{ error: string } | { url: string }> => {
    try {
        // Settled before anything is asked for: a refused create says too little about why, and trying another base after one would offer the
        // project's unreleased work to the default branch.
        const isProjectBase = baseBranch !== undefined && (await isOnHost(baseBranch, dependencies));
        const base = isProjectBase ? baseBranch : await dependencies.defaultBranch();
        const { url } = await openPullRequestForBranch({ ...input, baseBranch: base, title: title.trim() }, dependencies.api);

        return { url };
    } catch (error) {
        return { error: describePullRequestFailure(error, dependencies.secrets).slice(0, 500) };
    }
};
