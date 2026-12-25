import type { Git } from "../commit";
import type { WorktreeLimits } from "../worktree";
import type { WorktreeLocks } from "../worktree-locks";
import type { MoveRefusal } from "./types";

/** What a move reads and does through the core, by ids; every method throws one fixed phrase (`device/types.ts`). */
export interface MoveCore {
    acpMoveCopyAsync: (folderId: string, worktreeId: string, relativePath: string, expect: string) => Promise<string>;
    acpMoveObserveAsync: (folderId: string, worktreeId: string | undefined, relativePath: string) => Promise<string>;
    acpMoveRemove: (folderId: string, worktreeId: string, relativePath: string) => void;
    acpMoveRemoveEmptyDir: (folderId: string, worktreeId: string, relativePath: string) => void;
    acpView: () => string;
    acpWorktreeRegister: (request: string) => string;
    acpWorktreeUnregister: (folderId: string, id: string) => boolean;
}

/** The session manager's part: whether the session may move now, and the hold that keeps it so while a move runs. */
export interface MoveSessions {
    /** Why this session cannot move now (not open, not idle, a queue, a reserved prompt, another chat of the folder in a turn), or `undefined`. */
    blocker: (sessionId: string) => MoveRefusal | undefined;

    /**
     * Keeps the session from taking a turn, and the folder's file-event hooks quiet, until the returned function is called. `undefined` when
     * the session is blocked. A prompt or a hook that comes meanwhile is refused.
     */
    hold: (sessionId: string) => (() => void) | undefined;
    /** Whether the session is still open: a move that ends with its session closed answers `session_gone`, never `ready`. */
    isOpen: (sessionId: string) => boolean;
    /** How many terminals the session has running: they end with its process. */
    terminals: (sessionId: string) => number;
    /** The thread the session belongs to; a worktree is registered for that thread, so a session without one cannot move. */
    threadOf: (sessionId: string) => string | undefined;
}

/** A run of the move that the app counts as running work (a quit asks first) and that is stopped when the folder's approval goes. */
export interface MoveRun {
    end: () => void;
    signal: AbortSignal;
}

/** Everything a move needs from outside, so a test can swap each part. */
export interface MoveEnvironment {
    /** The folder's file-event hooks are approved for the agent. */
    approvedHooks: (agentKey: string, folderPath: string) => boolean;
    core: MoveCore;
    /** Free bytes on the volume of a folder. */
    freeBytes?: (directory: string) => Promise<number>;
    git?: Git;
    isSecret: (relativePath: string) => boolean;
    limits?: Partial<WorktreeLimits>;
    locks: WorktreeLocks;
    /** Where an unknown failure is told, by its class and the step it came in: never a path, never git's text. */
    log?: (message: string) => void;
    now?: () => number;
    platform?: NodeJS.Platform;

    /**
     * Registers the call as running work in the folder (a quit asks first, an unpair or a withdrawn approval stops it), or `undefined` when a commit, a
     * restore, a clone or another move already runs there. A plan and an apply both ask; an apply asks inside the folder's lock, as a commit does.
     */
    run: (folderPath: string) => MoveRun | undefined;
    sessions: MoveSessions;
}
