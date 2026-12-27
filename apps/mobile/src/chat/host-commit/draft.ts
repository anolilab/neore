/** What the person typed: the commit message, and the pull request's title and description. Only in the screen's state, never saved. */
export interface CommitDraft {
    body: string;
    commit: string;
    title: string;
}

export const EMPTY_DRAFT: CommitDraft = { body: "", commit: "", title: "" };
