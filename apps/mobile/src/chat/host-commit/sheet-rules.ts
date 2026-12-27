import type { HostCommitState, PullRequestState } from "@neore/client-runtime";
import { commitMessageFits } from "@neore/client-runtime";

import type { CommitDraft } from "./draft";
import type { FilesState } from "./use-changed-files";

export interface SheetRules {
    /** The pull request may be opened: the commit is made, its host takes the request, a title was typed and the request is neither opening nor opened. */
    canOpen: boolean;
    /** The commit may be sent: files were read and listed, a message that fits was typed, and nothing is running or made. */
    canStart: boolean;
    /** The commit message is one the computer takes. */
    fits: boolean;
    isBusy: boolean;
    isMade: boolean;
    isPullRequestFinished: boolean;
    /** The commit is made and the title is blank: the pull request cannot be opened until it is filled. */
    titleBlocks: boolean;
}

/** What the person may press, from the state of the commit, the pull request, the files and the text. Offline, nothing is sent. */
export const rulesOf = ({
    canWrite,
    draft,
    files,
    pullRequest,
    state,
}: {
    canWrite: boolean;
    draft: CommitDraft;
    files: FilesState;
    pullRequest: PullRequestState;
    state: HostCommitState;
}): SheetRules => {
    const isBusy = state.kind === "sending" || state.kind === "running";
    const isMade = state.kind === "done";
    const takesRequest = state.kind === "done" && state.commit.canOpenPullRequest;
    const hasFiles = files.kind === "ready" && files.paths.length > 0;
    const fits = commitMessageFits(draft.commit);
    const isPullRequestFinished = pullRequest.kind === "opening" || pullRequest.kind === "opened";
    const hasTitle = draft.title.trim() !== "";

    return {
        canOpen: canWrite && takesRequest && hasTitle && !isPullRequestFinished,
        canStart: canWrite && !isBusy && !isMade && hasFiles && draft.commit.trim() !== "" && fits,
        fits,
        isBusy,
        isMade,
        isPullRequestFinished,
        titleBlocks: takesRequest && !hasTitle && pullRequest.kind !== "opened",
    };
};
