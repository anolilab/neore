/**
 * Opens the pull request for a branch the computer pushed. The base is the repository's own default branch, read from the host with the
 * caller's token (sent only to the host's origin); an open pull request from that branch is returned instead of a second one
 * (`openPullRequestForBranch`). A failure is told in the host's own words with the token redacted, and the branch stays pushed.
 */
import { describePullRequestFailure, openPullRequestForBranch } from "../../coding-agents/runner";
import type { PullRequestApi } from "../../coding-agents/runner";
import { parseRepoUrl } from "../../coding-agents/commands";
import { splitGithubRepo } from "../../source-control/drivers/github-address";

export interface CommitPullRequest {
    body: string;
    /** The branch the computer pushed, already checked (`parseCommitDetail`). */
    branch: string;
    /** `https://github.com/<owner>/<name>.git`, already checked. */
    repository: string;
    title: string;
}

export interface CommitPullRequestDependencies {
    api: PullRequestApi;
    /** The repository's default branch on the host. */
    defaultBranch: (owner: string, name: string) => Promise<string>;
    /** Secrets to redact from a failure's text: the token. */
    secrets: string[];
}

export const openPullRequestForCommit = async (
    input: CommitPullRequest,
    dependencies: CommitPullRequestDependencies,
): Promise<{ error: string } | { url: string }> => {
    let repo: ReturnType<typeof parseRepoUrl>;

    try {
        repo = parseRepoUrl(input.repository);
    } catch {
        return { error: "That repository's address could not be read here. The branch is pushed." };
    }

    const { host, repository: address = "" } = repo;
    const parts = host === "github.com" ? splitGithubRepo(address) : undefined;

    if (!parts) {
        return { error: "That host's pull requests cannot be opened from here. The branch is pushed." };
    }

    try {
        const baseBranch = await dependencies.defaultBranch(parts.owner, parts.name);
        const { url } = await openPullRequestForBranch(
            { baseBranch, body: input.body, branch: input.branch, repository: address, title: input.title.trim() },
            dependencies.api,
        );

        return { url };
    } catch (error) {
        return { error: describePullRequestFailure(error, dependencies.secrets).slice(0, 500) };
    }
};
