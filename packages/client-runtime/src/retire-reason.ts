/**
 * What the web and the phone tell of why a chat that was given up keeps its folder, or was left as it is (`vRetireReason` in `backend/lunora/acp/validators.ts`):
 * the reasons a person does the same about are one, and one this app does not know is `failed`.
 */
export type RetireWhy =
    | "agent_running"
    | "busy"
    | "changed"
    | "commit_failed"
    | "commit_refused"
    | "failed"
    | "half_removed"
    | "hidden_files"
    | "ignored_files"
    | "in_progress"
    | "in_use"
    | "locked"
    | "loose_commits"
    | "no_answer"
    | "not_allowed"
    | "not_enabled"
    | "not_known_there"
    | "not_there"
    | "offline"
    | "other_branch"
    | "outdated"
    | "own_repository"
    | "unsaved";

const WHY: ReadonlyMap<string, RetireWhy> = new Map<string, RetireWhy>([
    ["agent_running", "agent_running"],
    ["busy", "busy"],
    ["changed", "changed"],
    ["commit_failed", "commit_failed"],
    ["commit_refused", "commit_refused"],
    ["detached", "other_branch"],
    ["elsewhere", "other_branch"],
    ["half_removed", "half_removed"],
    ["hidden_files", "hidden_files"],
    ["ignored_files", "ignored_files"],
    ["in_progress", "in_progress"],
    ["in_use", "in_use"],
    ["interrupted", "no_answer"],
    ["kept_gone", "not_allowed"],
    ["locked", "locked"],
    ["loose_commits", "loose_commits"],
    ["not_approved", "not_allowed"],
    ["not_enabled", "not_enabled"],
    ["not_of_run", "not_known_there"],
    ["not_registered", "not_known_there"],
    ["not_there", "not_there"],
    ["offline", "offline"],
    ["out_of_scope", "not_allowed"],
    ["outdated", "outdated"],
    ["own_repository", "own_repository"],
    ["still_removing", "half_removed"],
    ["timed_out", "no_answer"],
    ["too_late", "no_answer"],
    ["unpaired", "not_allowed"],
    ["unsaved", "unsaved"],
]);

export const whyOfRetire = (reason: string | undefined): RetireWhy => WHY.get(reason ?? "") ?? "failed";

/**
 * Whether a chat of a run may be the one that is kept: not once it was given up itself. One whose folder stayed is a chat like the others, and one that went on with a
 * message since says nothing of the choice any more.
 */
export const mayBeKept = (retire: { state: string } | undefined): boolean => retire === undefined || retire.state === "stayed";

/** A commit's id as people read it. */
export const shortCommit = (commit: string): string => commit.slice(0, 7);
