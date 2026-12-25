/**
 * The rules of moving a coding chat into its own worktree, kept apart from the dialog so they are tested without rendering it.
 * Pure: no query, no component. The backend's answers are read defensively: a value this module does not know becomes the
 * generic one, never a crash or a path shown by mistake.
 *
 * - The action is offered only when `getMoveOption` answers (`null` or a failed read: not shown at all); a reason there disables it.
 * - The plan's rows live in component state only. Counts come from `totals`, never from the rows: the list holds at most 200.
 * - While the session's marker says `copying` or `switching` the chat is moving: nothing is sent and the queue holds.
 * - How a move ended is read from the session itself (`moveStageOf`), never from the marker going away.
 */

export const MOVE_REASONS = [
    "not_found",
    "locked",
    "archived",
    "temporary",
    "already_in_worktree",
    "offline",
    "outdated",
    "unsupported",
    "unsupported_platform",
    "not_enabled",
    "not_a_repository",
    "unsafe_state",
    "too_many_changes",
    "no_room",
    "too_many_worktrees",
    "session_not_open",
    "turn_running",
    "work_running",
    "other_chat_running",
    "fork_running",
    "changed_since",
    "organization",
    "busy",
    "interrupted",
    "timed_out",
    "failed",
    "moving",
] as const;

export type MoveReason = (typeof MOVE_REASONS)[number];

/** A reason read from the backend: one this client does not know is `failed`. */
export const reasonOf = (value: unknown): MoveReason =>
    typeof value === "string" && (MOVE_REASONS as ReadonlyArray<string>).includes(value) ? (value as MoveReason) : "failed";

export type MoveChange = "changed" | "deleted" | "new";

export type MoveWhy = "hard_linked" | "hidden" | "ignored" | "nested_repository" | "not_a_file" | "secret" | "submodule";

const CHANGES: ReadonlySet<string> = new Set(["changed", "deleted", "new"]);
const WHYS: ReadonlySet<MoveWhy> = new Set(["hard_linked", "hidden", "ignored", "nested_repository", "not_a_file", "secret", "submodule"]);

export interface MoveRow {
    change: MoveChange;
    fate: "copied" | "stays";
    path: string;
    why?: MoveWhy;
}

export interface MoveCounts {
    changed: number;
    deleted: number;
    new: number;
}

export interface MoveTotals {
    copied: MoveCounts;
    stays: MoveCounts;
}

/** What the dialog keeps of a plan once it is read: in component state, nowhere else. */
export interface ShownMovePlan {
    hooks: boolean;
    rows: MoveRow[];
    terminals: number;
    token: string;
    totals: MoveTotals;
    unnamed: number;
}

export type MovePlanOutcome =
    | { kind: "waiting" }
    | { kind: "list"; plan: ShownMovePlan }
    | { kind: "failed"; reason: MoveReason }
    /** The list was read once and cleared, or never made: ask again. */
    | { kind: "cleared" };

export const countOf = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);

export const countsOf = (value: unknown): MoveCounts => {
    const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

    return { changed: countOf(record.changed), deleted: countOf(record.deleted), new: countOf(record.new) };
};

/** A plan's row, with its reason when `whys` knows it. A row that is not one is left out. */
export const rowOf = <Why extends string>(
    value: unknown,
    whys: ReadonlySet<Why>,
): { change: MoveChange; fate: "copied" | "stays"; path: string; why?: Why } | undefined => {
    const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const { change, fate, path, why } = record;

    if (typeof path !== "string" || path === "" || typeof change !== "string" || !CHANGES.has(change) || (fate !== "copied" && fate !== "stays")) {
        return undefined;
    }

    const known = (whys as ReadonlySet<unknown>).has(why) ? (why as Why) : undefined;

    return { change: change as MoveChange, fate, path, ...(known !== undefined && { why: known }) };
};

/** What a `getMovePlan` read means for the dialog. */
export const planOutcomeOf = (read: unknown): MovePlanOutcome => {
    const record = (typeof read === "object" && read !== null ? read : undefined) as Record<string, unknown> | undefined;

    if (record === undefined || record.state === "waiting") {
        return { kind: "waiting" };
    }

    if (record.state === "failed") {
        return { kind: "failed", reason: reasonOf(record.reason) };
    }

    const plan = (typeof record.plan === "object" && record.plan !== null ? record.plan : undefined) as Record<string, unknown> | undefined;

    if (record.state !== "ready" || plan === undefined || typeof plan.token !== "string" || !Array.isArray(plan.rows)) {
        return { kind: "cleared" };
    }

    const totals = (typeof plan.totals === "object" && plan.totals !== null ? plan.totals : {}) as Record<string, unknown>;

    return {
        kind: "list",
        plan: {
            hooks: plan.hooks === true,
            rows: plan.rows.map((row: unknown) => rowOf(row, WHYS)).filter((row): row is MoveRow => row !== undefined),
            terminals: countOf(plan.terminals),
            token: plan.token,
            totals: { copied: countsOf(totals.copied), stays: countsOf(totals.stays) },
            unnamed: countOf(plan.unnamed),
        },
    };
};

export const sumOf = (counts: MoveCounts): number => counts.changed + counts.deleted + counts.new;

/** The rows that are copied, then those that stay, each in the order the computer listed them. */
export const splitRows = <Row extends Pick<MoveRow, "fate">>(rows: ReadonlyArray<Row>): { copied: Row[]; stays: Row[] } => {
    return {
        copied: rows.filter((row) => row.fate === "copied"),
        stays: rows.filter((row) => row.fate === "stays"),
    };
};

/**
 * How many files of a group are not named by a row: the group's total less the rows listed (and, for the files that stay, the
 * ones no row can name, shown as their own count). Never negative.
 */
export const moreOf = (total: number, listed: number, unnamed = 0): number => Math.max(0, total - listed - unnamed);

/** The marker on the session's newest row: what a move is doing now. `branch` is the worktree a failed move left behind. */
export interface SessionMove {
    branch?: string;
    /** The chat is going to another computer with its work (`features/chat/handoff`), not into a worktree of this one. */
    kind?: "handoff";
    reason?: MoveReason;
    state: "copying" | "failed" | "switching";
}

/** What the dialog and the composer read of the session: the marker, and the facts that say how a move ended. */
export interface SessionFacts {
    /** The newest session ended before its agent opened, so the next message opens one in the project folder. */
    canReopen: boolean;
    move: SessionMove | undefined;
    status: string | undefined;
    /** The newest session runs in a worktree of its own. */
    worktree: boolean;
}

const branchOf = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** Reads the marker and the facts off `getHostSession`'s answer, whatever else it holds. `undefined`: nothing has been read. */
export const sessionFactsOf = (session: unknown): SessionFacts | undefined => {
    if (typeof session !== "object" || session === null) {
        return undefined;
    }

    const record = session as Record<string, unknown>;
    const marker = (typeof record.move === "object" && record.move !== null ? record.move : undefined) as Record<string, unknown> | undefined;
    const state = marker?.state;
    const branch = branchOf(marker?.branch);

    return {
        canReopen: record.canReopen === true,
        move: ["copying", "failed", "switching"].includes(state as string)
            ? {
                  state: state as SessionMove["state"],
                  ...(branch !== undefined && { branch }),
                  ...(marker?.kind === "handoff" && { kind: "handoff" as const }),
                  ...(marker?.reason !== undefined && { reason: reasonOf(marker.reason) }),
              }
            : undefined,
        status: typeof record.status === "string" ? record.status : undefined,
        worktree: typeof record.worktree === "object" && record.worktree !== null,
    };
};

/** The marker alone, for the composer. */
export const moveMarkerOf = (session: unknown): SessionMove | undefined => sessionFactsOf(session)?.move;

/** What `getMoveOption` says: `canMove` is `true` or the reason the action is shown disabled; `undefined` when the action is not shown at all. */
export interface MoveOption {
    canMove: MoveReason | true;
    remoteAllowEnds: boolean;
}

export const moveOptionOf = (read: unknown): MoveOption | undefined => {
    const record = (typeof read === "object" && read !== null ? read : undefined) as Record<string, unknown> | undefined;

    if (record === undefined) {
        return undefined;
    }

    if (record.canMove !== true && typeof record.canMove !== "string") {
        return undefined;
    }

    return { canMove: record.canMove === true ? true : reasonOf(record.canMove), remoteAllowEnds: record.remoteAllowEnds === true };
};

/** How a move that the computer accepted stands, as the person is told. */
export type MoveStage =
    | { kind: "copying" }
    | { kind: "done" }
    /** `final`: the session said so (a failed marker, a session that ended). Not final: only the grace ran out, which a later read can still correct. */
    | { branch?: string; final: boolean; kind: "failed"; reason: MoveReason }
    | { kind: "switching" };

/**
 * Where an accepted move stands, decided from the session and nothing else:
 *
 * - a failed marker is a failure (unless it is the one an earlier move left, `staleFailure`, which is not this move's);
 * - `copying` and `switching` are what the marker says;
 * - with no marker the session itself speaks: a worktree and `starting` is the agent opening in it, a worktree past `starting` and not
 *   `ended` is done, a worktree that ended is a failure (the agent never opened), and a session that ended with no worktree but ready to
 *   reopen in the folder is the move that was undone after a failed start: both are final failures with the reason `session_not_open`;
 * - no marker and no worktree yet is "copying" until `graceOver` (the live read may trail the accepted call), and a failure that is not
 *   final after it: a later read may still show the move.
 */
export const moveStageOf = (input: { facts: SessionFacts | undefined; graceOver: boolean; staleFailure: boolean }): MoveStage => {
    const { facts, graceOver, staleFailure } = input;
    const marker = facts?.move;

    if (marker?.state === "failed" && !staleFailure) {
        return { final: true, kind: "failed", reason: marker.reason ?? "failed", ...(marker.branch !== undefined && { branch: marker.branch }) };
    }

    if (marker?.state === "copying") {
        return { kind: "copying" };
    }

    if (marker?.state === "switching") {
        return { kind: "switching" };
    }

    if (facts === undefined) {
        return { kind: "copying" };
    }

    if (facts.worktree) {
        if (facts.status === "starting") {
            return { kind: "switching" };
        }

        return facts.status === "ended" ? { final: true, kind: "failed", reason: "session_not_open" } : { kind: "done" };
    }

    if (facts.canReopen && facts.status === "ended") {
        return { final: true, kind: "failed", reason: "session_not_open" };
    }

    return graceOver ? { final: false, kind: "failed", reason: "failed" } : { kind: "copying" };
};

/** Whether the chat is moving now: the box keeps its text and sends nothing, and the queue holds. */
export const isMoving = (move: SessionMove | undefined): boolean => move?.state === "copying" || move?.state === "switching";

/** Reasons a person cannot fix by trying again. */
const FINAL_REASONS: ReadonlySet<MoveReason> = new Set([
    "already_in_worktree",
    "archived",
    "not_found",
    "organization",
    "temporary",
    "unsupported",
    "unsupported_platform",
]);

export const canTryAgain = (reason: MoveReason): boolean => !FINAL_REASONS.has(reason);

/** The note the thread shows where a move happened (`move` on the agent-switch divider's part). */
export type MoveNote = { branch?: string; copied?: number; outcome: "failed" | "moved" };

export const moveNoteOf = (part: unknown): MoveNote | undefined => {
    const record = (typeof part === "object" && part !== null ? part : {}) as Record<string, unknown>;
    const note = (typeof record.move === "object" && record.move !== null ? record.move : undefined) as Record<string, unknown> | undefined;

    if (note === undefined || (note.outcome !== "moved" && note.outcome !== "failed")) {
        return undefined;
    }

    return {
        outcome: note.outcome,
        ...(typeof note.branch === "string" && note.branch !== "" && { branch: note.branch }),
        ...(typeof note.copied === "number" && Number.isSafeInteger(note.copied) && note.copied >= 0 && { copied: note.copied }),
    };
};

/** A path split for display: the folders (which may be shortened) and the file name (never hidden). */
export const splitPath = (path: string): { dir: string; name: string } => {
    const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
    const cut = trimmed.lastIndexOf("/");

    return cut === -1 ? { dir: "", name: path } : { dir: trimmed.slice(0, cut + 1), name: path.slice(cut + 1) };
};

/** Whether a thrown error is the refusal a send-like call gets while a move is under way (`error.data.code`). */
export const isMovingError = (error: unknown): boolean => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };

    return code === "MOVING" || data?.code === "MOVING";
};
