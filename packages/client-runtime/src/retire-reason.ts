/**
 * What the web and the phone tell of why a chat that was given up keeps its folder, or was left as it is (`vRetireReason` in `backend/lunora/acp/validators.ts`):
 * the reasons a person does the same about are one, and one this app does not know is `failed`.
 */
export type RetireWhy =
    | "agent_running"
    | "busy"
    | "commit_failed"
    | "commit_refused"
    | "failed"
    | "half_removed"
    | "ignored_files"
    | "in_progress"
    | "in_use"
    | "locked"
    | "no_answer"
    | "not_allowed"
    | "not_enabled"
    | "not_known_there"
    | "offline"
    | "other_branch"
    | "outdated"
    | "unsaved";

const WHY: ReadonlyMap<string, RetireWhy> = new Map<string, RetireWhy>([
    ["agent_running", "agent_running"],
    ["busy", "busy"],
    ["commit_failed", "commit_failed"],
    ["commit_refused", "commit_refused"],
    ["detached", "other_branch"],
    ["elsewhere", "other_branch"],
    ["half_removed", "half_removed"],
    ["ignored_files", "ignored_files"],
    ["in_progress", "in_progress"],
    ["in_use", "in_use"],
    ["interrupted", "no_answer"],
    ["kept_gone", "not_allowed"],
    ["locked", "locked"],
    ["not_approved", "not_allowed"],
    ["not_enabled", "not_enabled"],
    ["not_of_run", "not_known_there"],
    ["not_registered", "not_known_there"],
    ["offline", "offline"],
    ["out_of_scope", "not_allowed"],
    ["outdated", "outdated"],
    ["still_removing", "half_removed"],
    ["timed_out", "no_answer"],
    ["unpaired", "not_allowed"],
    ["unsaved", "unsaved"],
]);

export const whyOfRetire = (reason: string | undefined): RetireWhy => WHY.get(reason ?? "") ?? "failed";

/** A commit's id as people read it. */
export const shortCommit = (commit: string): string => commit.slice(0, 7);
