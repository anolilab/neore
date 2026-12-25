/**
 * Opens the pull request for a branch the computer pushed. The base is the default branch the project sets for the
 * repository, else the repository's own, read from the host with the caller's token (sent only to the host's origin); an open pull request from that branch is returned instead of a second one
 * (`openPullRequestForBranch`). A failure is told in the host's own words with the token redacted, and the branch stays pushed.
 */
import { describePullRequestFailure, openPullRequestForBranch } from "../../coding-agents/runner";
import type { PullRequestApi } from "../../coding-agents/runner";

export interface CommitPullRequest {
    body: string;
    /** The branch the computer pushed, already checked (`parseCommitDetail`). */
    branch: string;
    /** The repository's address (`source-control/repo-address.ts`). */
    repository: string;
    title: string;
}

export interface CommitPullRequestDependencies {
    api: PullRequestApi;
    /** The branch the pull request goes into: the project's for this repository, else the repository's own default on the host. */
    defaultBranch: () => Promise<string>;
    /** Secrets to redact from a failure's text: the token. */
    secrets: string[];
}

export const openPullRequestForCommit = async (
    { title, ...input }: CommitPullRequest,
    dependencies: CommitPullRequestDependencies,
): Promise<{ error: string } | { url: string }> => {
    try {
        const baseBranch = await dependencies.defaultBranch();
        const { url } = await openPullRequestForBranch({ ...input, baseBranch, title: title.trim() }, dependencies.api);

        return { url };
    } catch (error) {
        return { error: describePullRequestFailure(error, dependencies.secrets).slice(0, 500) };
    }
};
