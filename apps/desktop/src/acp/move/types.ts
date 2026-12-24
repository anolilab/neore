/**
 * The words and shapes a move shares. A move carries the uncommitted work of a coding thread from its approved folder into a new worktree of
 * that folder (`acp_move`, `device-core/src/acp_move.rs`). Nothing here is a path the call named: the call names a session and a mode.
 */

/** The most files a move carries, the most bytes, and the most one file may hold: over any of them the move is refused whole, never partly made. */
export const MOVE_LIMITS = {
    fileBytes: 100 * 1024 * 1024,
    files: 5000,
    totalBytes: 1024 * 1024 * 1024,
} as const;

/** How long before the call's expiry a move stops, so that the undo (a check of the worktree, its removal, git's record of it) and the answer still fit. */
export const MOVE_MARGIN_MS = 30_000;

/** What happens to a file: its change in the folder. */
export type MoveChange = "changed" | "deleted" | "new";

/** Why a file stays in the folder. Fixed tokens (`Why` in `acp_move.rs`). */
export type MoveWhy = "hard_linked" | "hidden" | "ignored" | "nested_repository" | "not_a_file" | "secret" | "submodule";

/**
 * Every way a move ends without a worktree, each a fixed word the backend matches (`REFUSALS` in `acp_move.rs`, which `apply.test.ts` reads).
 * The core itself adds `not_enabled`, `session_not_open` and `already_in_worktree` before the desktop is asked.
 */
export const MOVE_REFUSALS = [
    "already_in_worktree",
    "changed_since",
    "copy_failed",
    "deadline",
    "failed",
    "git_failed",
    "interrupted",
    "no_room",
    "no_thread",
    "not_a_repository",
    "not_idle",
    "other_chat_running",
    "session_gone",
    "too_many_changes",
    "too_many_worktrees",
    "unsafe_state",
    "unsupported_platform",
    "work_running",
    "worktree_failed",
    "worktree_taken",
] as const;

export type MoveRefusal = (typeof MOVE_REFUSALS)[number];

/** A move that ends here: the call is refused with this word and nothing it made is left. */
export class MoveRefused extends Error {
    public readonly phrase: MoveRefusal;

    public constructor(phrase: MoveRefusal) {
        super(phrase);
        this.name = "MoveRefused";
        this.phrase = phrase;
    }
}

export interface MoveCounts {
    changed: number;
    deleted: number;
    new: number;
}

/** Every file of the move, by what becomes of it. */
export interface MoveTotals {
    copied: MoveCounts;
    stays: MoveCounts;
}

/** One file of a plan, as the signed document names it. */
export interface MoveRow {
    change: MoveChange;
    fate: "copied" | "stays";
    path: string;
    why?: MoveWhy;
}

/** What `plan` answers (`phrase: "planned"`). */
export interface MovePlan {
    hooks: boolean;
    /** Rows left out of `rows`: at most 200 and 16 KiB of them are listed. */
    more: boolean;
    phrase: "planned";
    rows: MoveRow[];
    terminals: number;
    token: string;
    totals: MoveTotals;
    /** Files that stay and are named by no row: a name that is not UTF-8, or one the writer would not take. */
    unnamed: number;
}

/** What `apply` answers when the worktree is made and holds the copies. */
export interface MoveReady {
    branch: string;
    phrase: "ready";
    totals: MoveTotals;
}

/** What the call carries (`AcpCommand` `move`, as the core judged it). */
export interface MoveRequest {
    agentKey: string;
    folderId: string;
    folderPath: string;
    mode: "apply" | "plan";
    sessionId: string;
    token?: string;
    worktree?: { id: string; prefix?: string };
}
