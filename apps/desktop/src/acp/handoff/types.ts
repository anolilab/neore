/**
 * The words and shapes of a handoff that carries a chat's uncommitted work to another computer through the repository's own remote (`acp_handoff`,
 * `device-core/src/acp_handoff.rs`). The call names ids, the plan's token and two keyed hashes; no path, address or commit id comes in with it or goes
 * out in an answer, but the plan's list of relative paths.
 */
import type { MoveChange, MoveRefusal, MoveTotals, MoveWhy } from "../move/types";

/** The most files one handoff carries, the most bytes, and the size past which a single file is left out (and listed). */
export const HANDOFF_LIMITS = {
    fileBytes: 5 * 1024 * 1024,
    files: 30_000,
    /** What the commits behind the remote's branches may take: some hundred thousand of them. A server that sends files along is stopped here. */
    historyBytes: 64 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
} as const;

/** Why a file is not carried. Fixed tokens (`Why` in `acp_handoff.rs`). */
export type HandoffWhy = MoveWhy | "filtered" | "large_file" | "looks_secret" | "too_large";

/**
 * Every way a handoff ends without its answer, each a fixed word the backend matches (`REFUSALS` in `acp_handoff.rs`, which `capture.test.ts` reads).
 * The core itself adds `session_not_open` and "not approved on this computer" before the desktop is asked.
 */
export const HANDOFF_REFUSALS = [
    "branch_changed",
    "branch_unknown",
    "changed_since",
    "deadline",
    "delete_failed",
    "different_repository",
    "failed",
    "git_failed",
    "interrupted",
    "large_in_commits",
    "no_remote",
    "no_room",
    "no_thread",
    "not_a_repository",
    "not_idle",
    "not_on_remote_yet",
    "nothing_to_carry",
    "other_chat_running",
    "push_failed",
    "push_unknown",
    "remote_moved",
    "remote_unreachable",
    "remote_unsupported",
    "secret_in_commits",
    "session_gone",
    "too_many_changes",
    "unsafe_state",
    "unsupported_platform",
    "work_running",
] as const;

type HandoffRefusal = (typeof HANDOFF_REFUSALS)[number];

const WORDS: ReadonlySet<string> = new Set(HANDOFF_REFUSALS);

/** A handoff that ends here: the call is refused with this word. */
export class HandoffRefused extends Error {
    public readonly phrase: HandoffRefusal;

    public constructor(phrase: HandoffRefusal) {
        super(phrase);
        this.name = "HandoffRefused";
        this.phrase = phrase;
    }
}

/** A refusal of the parts shared with a move, in a handoff's words: they mean the same in both, and one a handoff does not have is `failed`. */
export const handoffWord = (phrase: MoveRefusal): HandoffRefusal => (WORDS.has(phrase) ? (phrase as HandoffRefusal) : "failed");

/** One file of a plan, as the signed document names it. */
export interface HandoffRow {
    change: MoveChange;
    fate: "copied" | "stays";
    path: string;
    why?: HandoffWhy;
}

/** What `plan` answers. */
export interface HandoffPlan {
    /** Local commits the remote does not have: a push takes them along. */
    commits: number;
    /** Rows left out of `rows`: at most 200 and 16 KiB of them are listed. */
    more: boolean;
    phrase: "planned";
    rows: HandoffRow[];
    token: string;
    totals: MoveTotals;
    /** Files that stay and are named by no row: a name that is not UTF-8, or one the writer would not take. */
    unnamed: number;
}

/** What `capture` answers once the branch is on the remote. `seal` is the keyed hash of the commit (`repo-key.ts`), never the commit id. */
export interface HandoffCaptured {
    commits: number;
    phrase: "captured";
    seal: string;
    totals: MoveTotals;
}

export interface HandoffDeleted {
    phrase: "deleted";
}

/** What the call carries (`AcpCommand` `handoff`, as the core judged it). */
export interface HandoffRequest {
    folderId: string;
    folderPath: string;
    handoffId?: string;
    mode: "capture" | "delete" | "plan";
    repoKey: string;
    seal?: string;
    sessionId?: string;
    token?: string;
    /** The session's own worktree, when it runs in one: the work is read there, never in the folder. */
    worktree?: { id: string; path: string };
}
