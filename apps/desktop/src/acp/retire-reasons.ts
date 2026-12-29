/** Why a worktree stayed when its chat was retired: the closed list the core signs (`REASONS` in `acp_retire.rs`, pinned by a test) and the web and the phone word. */
export const RETIRE_REASONS = [
    // The core's own, from the registry (`refusal_of`).
    "not_registered",
    "other_chat",
    "not_of_run",
    "kept_chat",
    "kept_gone",
    "not_enabled",
    "not_approved",
    "agent_running",
    "commit_failed",
    "commit_refused",
    "detached",
    "elsewhere",
    "failed",
    "git_refused",
    "half_removed",
    "hidden_files",
    "ignored_files",
    "in_progress",
    "in_use",
    "loose_commits",
    "not_there",
    "other_kept",
    "own_repository",
    "pairing_changed",
    "still_removing",
    "too_late",
    "unreadable",
    "unsaved",
] as const;

export type RetireReason = (typeof RETIRE_REASONS)[number];

export const isRetireReason = (value: string): value is RetireReason => (RETIRE_REASONS as ReadonlyArray<string>).includes(value);
