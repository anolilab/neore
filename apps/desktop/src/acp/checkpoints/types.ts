import type { Entry } from "./tree";

/** The words and shapes the file checkpoints share. Nothing here leaves the computer: a checkpoint's trees and paths stay in its own store. */

/** Why a state was not recorded. Fixed tokens: the backend and the window match them. */
export type NotRecordedReason = "disabled" | "git_missing" | "too_large" | "too_slow" | "unreadable" | "unsupported_platform";

export type StateRecord = { fileCount: number; status: "recorded"; tree: string } | { reason: NotRecordedReason; status: "not_recorded" };

export type CheckpointState = "ready" | "restored";

/** One turn's two states. `after` is missing while the turn runs, and for good when the app died during it. */
export interface CheckpointRecord {
    after?: StateRecord;
    before: StateRecord;
    capturedAt: number;
    id: string;
    sessionId: string;
    state: CheckpointState;
    turnId: string;
    /** The blocks of this turn's diff that are undone now, by fingerprint (`block.ts`). What an undo of another block of the same file is judged by. */
    undone?: string[];
    /** What block undos and put-backs of this turn's diff have written. A restore does not take a file that still holds one for edited. */
    written?: BlockWrite[];
}

/** What a name is on disk: the same shape the Rust writer reads and compares (`fs/writer.rs`). Numbers are decimal text. */
export interface Stamp {
    dev: string;
    ino: string;
    kind: "dir" | "file" | "link" | "other";
    mtimeNs: string;
    size: number;
}

/** What the last component must be when a write replaces it. */
export type Expect = "absent" | "any" | { is: Stamp };

/** The posted shape of a state (`AgentSession` hands it to the observer, which posts it as its own event). */
export interface CheckpointEvent {
    fileCount?: number;
    id: string;
    kind: "checkpoint";
    reason?: NotRecordedReason;
    state: "after" | "before";
    status: "not_recorded" | "recorded";
}

/** One file of a turn as its two recorded states have it: its bytes, or `null` for a state that holds no such file. */
export interface RecordedSides {
    after: Buffer | null;
    before: Buffer | null;
}

/** The session root a checkpoint belongs to: the ids the core knows it by, and where it is. */
export interface CheckpointRoot {
    folderId: string;
    path: string;
    worktreeId?: string;
}

/** `folderId`, or `folderId-worktreeId`: the name of a root's store. */
export const rootIdOf = (root: Pick<CheckpointRoot, "folderId" | "worktreeId">): string =>
    root.worktreeId === undefined ? root.folderId : `${root.folderId}-${root.worktreeId}`;

/** The one place every restore row says what it does to a path. */
export type RestoreOp = "delete" | "recreate" | "restore";

export interface PlanRow {
    conflict: boolean;
    edited: boolean;
    op: RestoreOp;
    path: string;
}

/** Fixed phrases a restore ends with; the same tokens as `acp_checkpoint.rs`. */
export type RestorePhrase =
    | "block_unavailable"
    | "checkpoint_gone"
    | "folder_changed"
    | "git_missing"
    | "interrupted"
    | "not_enabled"
    | "outside_folder"
    | "partly_restored"
    | "planned"
    | "restored"
    | "session_running"
    | "too_many";

/** One row of a restore as it is journaled. */
export interface JournalOp {
    done: boolean;
    /** The file the restore puts in place: absent for a delete. */
    entry?: Entry;
    /** What the path was when the pre-restore state was captured: a write is held to it. */
    expect: "absent" | Stamp;
    op: RestoreOp;
    path: string;
    skipped: boolean;
}

/**
 * Why a restore had to stop on the way: its folder cannot be opened (`closed`), a link or a closed folder is in the way of a file, a folder may not
 * be read or changed (`denied`), checkpoints are off, or any other fault.
 */
export type StopReason = "closed" | "denied" | "fault" | "in_the_way" | "not_enabled";

/** A restore that had to stop, and can be finished or undone. */
export interface Stopped {
    stopped: StopReason;
}

/** What a block undo left a file with. */
export interface BlockWrite {
    mode: string;
    oid: string;
    path: string;
}

/** What a restore writes down, file by file, so that one the app stopped in can be finished or undone. */
export interface Journal {
    /** On a block undo's: what the record's `undone` is once its one row is written, for a Finish. */
    blocksUndone?: string[];
    checkpointId: string;
    id: string;
    ops: JournalOp[];
    /** The tree of the folder just before the restore: what "Undo restore" goes back to. */
    preRestore: string;
    /** The path of the row that is begun next, written down before it is: after a stop, the only row whose old file can still be aside. */
    running?: string;
    startedAt: number;
    state: "applying" | "done" | "partly" | "undone";
    /** Set on the journal of an undo: the restore it reverses. Such a journal is finished, never undone in turn. */
    undoOf?: string;
}
