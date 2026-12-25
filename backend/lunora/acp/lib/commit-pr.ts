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
    /** The repository's default branch on the host. */
    defaultBranch: () => Promise<string>;
    /** Secrets to redact from a failure's text: the token. */
    secrets: string[];
}

/** What a host answers when it does not take the base branch: not found, or a request it cannot carry out. */
const BASE_REFUSED: ReadonlySet<number> = new Set([400, 404, 409, 422]);

export const openPullRequestForCommit = async (
    { baseBranch, title, ...input }: CommitPullRequest,
    dependencies: CommitPullRequestDependencies,
): Promise<{ error: string } | { url: string }> => {
    const openInto = async (base: string) => await openPullRequestForBranch({ ...input, baseBranch: base, title: title.trim() }, dependencies.api);

    try {
        if (baseBranch !== undefined) {
            try {
                const { url } = await openInto(baseBranch);

                return { url };
            } catch (error) {
                // The host said no, so nothing is open. The branch may be gone or misspelt there: the repository's own default is tried, which
                // says what is wrong when it is something else.
                if (!(error instanceof HostApiError) || error.unconfirmed || !BASE_REFUSED.has(error.status)) {
                    throw error;
                }
            }
        }

        const { url } = await openInto(await dependencies.defaultBranch());

        return { url };
    } catch (error) {
        return { error: describePullRequestFailure(error, dependencies.secrets).slice(0, 500) };
    }
};
