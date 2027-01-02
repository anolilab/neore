/**
 * The fixed phrases a commit, or the plan of several, ends with. The signed answer is stored by the backend and git's own lines can quote a
 * local path, so every failure is one of these and nothing else; `backend/lunora/acp/lib/commit-input.ts#COMMIT_REASONS` lists them, and a
 * test holds the two lists together.
 */
export const GIT_MISSING = "git is not installed on this computer";
export const NOT_A_REPOSITORY = "that folder is not the top of a git repository";
export const NO_HISTORY = "the repository has no commits yet";
export const SETTINGS_REFUSED = "this repository's own git settings are not ones this app will run git under";
export const DETACHED = "the repository is on no branch; check out a branch first";
export const DEFAULT_BRANCH = "this is the default branch; start a branch for this work first";
export const BRANCH_UNREPORTABLE = "the branch name is not one this app can report";
export const DEFAULT_UNKNOWN = "the repository does not say which branch is its default, so this app cannot tell";
export const NO_REMOTE = "the repository has no origin to push to";
export const REMOTE_REFUSED = "the repository's origin is not an https address this app will push to";
export const LOCAL_COMMITS = "this branch has commits that are not on a remote yet, and only a commit from this chat is pushed here";
export const OTHER_STAGED = "other files are already staged in this repository";
export const PARTLY_STAGED = "a file of this chat is staged in part, and staging it again would replace what was staged";
export const HOOK_CHANGED_COMMIT = "a hook changed what the commit holds, so it was not pushed; the commit stays on this computer";
export const STAGE_FAILED = "git could not stage this chat's files";
export const NOTHING_TO_COMMIT = "none of this chat's files has a change to commit";
export const COMMIT_FAILED = "git could not make the commit (a hook or signing may have refused it)";
export const PUSH_FAILED = "the commit was made here, but the push was refused or failed, and nothing was forced";
export const TIMED_OUT = "git did not finish in time";
export const CANCELLED = "the commit was cancelled";
export const FOLDER_NOT_APPROVED = "not approved on this computer";
export const PAIRING_CHANGED = "the pairing changed before the commit started, so it was not made";
export const TREE_CHANGED = "the files changed since this was proposed, so nothing more was committed";
export const MERGE_IN_PROGRESS = "a merge or cherry-pick is in progress; finish or abort it first";
