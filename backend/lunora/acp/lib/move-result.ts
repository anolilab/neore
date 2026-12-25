/**
 * What the computer signs back for an `acp_move` call, read as UNTRUSTED text. The core signs one closed document (`output` in
 * `device-core/src/acp_move.rs`): a plan's rows, totals and token, or `ready` with the branch and totals. This is the same shape, judged again here, because
 * the signature proves who sent it and not that it is well formed. A document that is not exactly that shape, or a word off the lists, is `undefined` /
 * `failed`, never trusted.
 *
 * The plan's list of relative paths is the one place paths sit in the cloud: in the call's `output`, until the owner's client acknowledged it
 * (`acknowledgeMovePlan`) and at the latest `MOVE_PLAN_KEEP_MS` after the answer (`clearMovePlan`). An apply keeps only the branch and counts.
 */
import { isWorktreeBranch } from "./worktree";
import { isFolderRelativePath } from "./changes";
import type { MoveReason } from "./move-marker";
import { vMoveReason } from "../validators";

/** The most rows a plan lists and the whole signed document in bytes, as `LIST_MAX_PATHS` and `LIST_MAX_BYTES` of the core. */
const MOVE_PLAN_MAX_ROWS = 200;
const MOVE_OUTPUT_MAX_BYTES = 16 * 1024;
const MOVE_PATH_MAX_BYTES = 1024;

const TOKEN = /^[0-9a-f]{64}$/u;

export const isPlanToken = (value: unknown): value is string => typeof value === "string" && TOKEN.test(value);

type MoveChange = "changed" | "deleted" | "new";
type MoveWhy = "hard_linked" | "hidden" | "ignored" | "nested_repository" | "not_a_file" | "secret" | "submodule";

const CHANGES: ReadonlySet<string> = new Set(["changed", "deleted", "new"]);
const WHYS: ReadonlySet<MoveWhy> = new Set(["hard_linked", "hidden", "ignored", "nested_repository", "not_a_file", "secret", "submodule"]);

interface MoveCounts {
    changed: number;
    deleted: number;
    new: number;
}

export interface MoveTotals {
    copied: MoveCounts;
    stays: MoveCounts;
}

export interface CarryRow<Why extends string> {
    change: MoveChange;
    fate: "copied" | "stays";
    path: string;
    why?: Why;
}

type MoveRow = CarryRow<MoveWhy>;

interface MovePlanDocument {
    hooks: boolean;
    more: boolean;
    phrase: "planned";
    rows: MoveRow[];
    terminals: number;
    token: string;
    totals: MoveTotals;
    unnamed: number;
}

interface MoveReadyDocument {
    branch: string;
    phrase: "ready";
    totals: MoveTotals;
}

type MoveDocument = MovePlanDocument | MoveReadyDocument;

export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xff_ff_ff_ff;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const hasExactKeys = (value: Record<string, unknown>, keys: ReadonlyArray<string>): boolean =>
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const countsOf = (value: unknown): MoveCounts | undefined => {
    if (!isRecord(value) || !hasExactKeys(value, ["changed", "deleted", "new"])) {
        return undefined;
    }

    const { changed, deleted, new: added } = value;

    return isCount(changed) && isCount(deleted) && isCount(added) ? { changed, deleted, new: added } : undefined;
};

export const totalsOf = (value: unknown): MoveTotals | undefined => {
    if (!isRecord(value) || !hasExactKeys(value, ["copied", "stays"])) {
        return undefined;
    }

    const copied = countsOf(value.copied);
    const stays = countsOf(value.stays);

    return copied && stays ? { copied, stays } : undefined;
};

const rowOf = <Why extends string>(value: unknown, whys: ReadonlySet<Why>): CarryRow<Why> | undefined => {
    if (!isRecord(value)) {
        return undefined;
    }

    const { change, fate, path, why } = value;
    const keys = why === undefined ? ["change", "fate", "path"] : ["change", "fate", "path", "why"];

    if (
        !hasExactKeys(value, keys) ||
        typeof change !== "string" ||
        !CHANGES.has(change) ||
        typeof path !== "string" ||
        path.length === 0 ||
        new TextEncoder().encode(path).length > MOVE_PATH_MAX_BYTES ||
        !isFolderRelativePath(path)
    ) {
        return undefined;
    }

    // A copied file carries no reason; a file that stays always names one.
    if (fate === "copied" && why === undefined) {
        return { change: change as MoveChange, fate, path };
    }

    return fate === "stays" && (whys as ReadonlySet<unknown>).has(why) ? { change: change as MoveChange, fate, path, why: why as Why } : undefined;
};

/** The rows of a plan, or `undefined` when one of them is not a plain relative path with a reason from `whys`, or there are more than a plan lists. */
export const planRowsOf = <Why extends string>(value: unknown, whys: ReadonlySet<Why>): CarryRow<Why>[] | undefined => {
    if (!Array.isArray(value) || value.length > MOVE_PLAN_MAX_ROWS) {
        return undefined;
    }

    const checked: CarryRow<Why>[] = [];

    for (const candidate of value) {
        const row = rowOf(candidate, whys);

        if (!row) {
            return undefined;
        }

        checked.push(row);
    }

    return checked;
};

/** The object in a signed document's text, or `undefined` for text over the byte cap or that is not one. */
export const signedObjectOf = (text: string | undefined): Record<string, unknown> | undefined => {
    if (text === undefined || text === "" || new TextEncoder().encode(text).length > MOVE_OUTPUT_MAX_BYTES) {
        return undefined;
    }

    try {
        const parsed: unknown = JSON.parse(text);

        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
};

/**
 * The document in `text`, or `undefined` for anything that is not exactly the closed shape: an unknown key or phrase, a plan with no token or with a row that
 * is not a plain relative path, a `ready` with a branch the computer would not name, a document over the byte cap. Rebuilt field by field, so nothing the
 * check did not look at is kept.
 */
export const parseMoveOutput = (text: string | undefined): MoveDocument | undefined => {
    const parsed = signedObjectOf(text);

    if (!parsed) {
        return undefined;
    }

    const totals = totalsOf(parsed.totals);

    if (!totals) {
        return undefined;
    }

    if (parsed.phrase === "ready") {
        const { branch } = parsed;

        return hasExactKeys(parsed, ["branch", "phrase", "totals"]) && typeof branch === "string" && isWorktreeBranch(branch)
            ? { branch, phrase: "ready", totals }
            : undefined;
    }

    if (parsed.phrase !== "planned") {
        return undefined;
    }

    const { hooks, more, terminals, token, unnamed } = parsed;
    const rows = planRowsOf(parsed.rows, WHYS);

    if (
        !hasExactKeys(parsed, ["hooks", "more", "phrase", "rows", "terminals", "token", "totals", "unnamed"]) ||
        typeof hooks !== "boolean" ||
        typeof more !== "boolean" ||
        !isCount(terminals) ||
        !isCount(unnamed) ||
        !isPlanToken(token) ||
        !rows
    ) {
        return undefined;
    }

    return { hooks, more, phrase: "planned", rows, terminals, token, totals, unnamed };
};

/** How many files a `ready` document copied: the changed, the new and the deleted, as the note says. */
export const copiedCountOf = (totals: MoveTotals): number => totals.copied.changed + totals.copied.deleted + totals.copied.new;

/** Whether a call's signed input asked for a plan. Input that cannot be read is no plan, so it keeps nothing. */
export const isMovePlan = (input: string): boolean => {
    try {
        return (JSON.parse(input) as { mode?: unknown }).mode === "plan";
    } catch {
        return false;
    }
};

/**
 * The output a finished `acp_move` call may keep in its row, decided before the terminal write (`completeDeviceCall`): the closed document that passed the
 * shape check, re-serialised, of a COMPLETED call whose thread is still there, and only the kind the call asked for (a plan's list, an apply's `ready`);
 * nothing else. A call that failed, was denied or answered with anything but the closed shape keeps none, and neither does one answered after its thread
 * was deleted.
 */
export const moveOutputToKeep = (input: string, status: "completed" | "denied" | "failed", output: string | undefined, threadLive: boolean): string => {
    const parsed = threadLive && status === "completed" ? parseMoveOutput(output) : undefined;

    if (parsed === undefined) {
        return "";
    }

    const asked = isMovePlan(input) ? "planned" : "ready";

    return parsed.phrase === asked ? JSON.stringify(parsed) : "";
};

/** The words the computer's desktop refuses a move with, in the order of `REFUSALS` of `acp_move.rs`: a test reads that source (when it is on this branch) and fails when the two differ. */
export const COMPUTER_MOVE_REFUSALS = [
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

/**
 * The words the computer refuses a move with (`REFUSALS` of `acp_move.rs`, and the core's own before it), each as the closed reason the web matches.
 * A word that is not here (the relay's own text, a path in an error) is `failed`: nothing the computer sends is shown or kept as it came.
 */
const REASON_OF_WORD: ReadonlyMap<string, MoveReason> = new Map<string, MoveReason>(
    Object.entries({
        already_in_worktree: "already_in_worktree",
        changed_since: "changed_since",
        copy_failed: "failed",
        deadline: "timed_out",
        failed: "failed",
        git_failed: "failed",
        interrupted: "interrupted",
        no_room: "no_room",
        no_thread: "failed",
        not_a_repository: "not_a_repository",
        not_enabled: "not_enabled",
        not_idle: "turn_running",
        "not approved on this computer": "unsupported",
        other_chat_running: "other_chat_running",
        session_gone: "session_not_open",
        session_not_open: "session_not_open",
        too_many_changes: "too_many_changes",
        too_many_worktrees: "too_many_worktrees",
        unsafe_state: "unsafe_state",
        unsupported_platform: "unsupported_platform",
        work_running: "work_running",
        worktree_failed: "failed",
        worktree_taken: "failed",
    }) as [string, MoveReason][],
);

/** The backend's own words for the claim it refuses again (`devices/functions.ts#moveRefusalNow`), as reasons. */
export const MOVE_BUSY_WORD = "move_busy";
export const MOVE_GONE_WORD = "move_gone";
export const MOVE_OUTDATED_WORD = "move_outdated";

const REASON_OF_BACKEND_WORD: ReadonlyMap<string, MoveReason> = new Map<string, MoveReason>([
    [MOVE_BUSY_WORD, "busy"],
    [MOVE_GONE_WORD, "not_found"],
    [MOVE_OUTDATED_WORD, "outdated"],
]);

/** The prefix the relay puts before a reason it releases a call with (`REFUSAL_PREFIX` of `lib/calls.ts`, which imports this file's callers). */
export const RELAY_PREFIX = /^(The device refused the request|refused): ?/u;

/**
 * THE one mapping of what a move call ended with to a closed reason, whoever wrote it: a word the computer signed, a word of the backend's own, a reason
 * already stored on the row (it passes through unchanged, so mapping a mapped value is harmless), with the relay's prefix taken off. Anything else, a path
 * or the relay's own text included, is `failed`.
 */
export const reasonOfMoveWord = (word: string | undefined): MoveReason => {
    const text = (word ?? "").replace(RELAY_PREFIX, "").trim();
    const mapped = REASON_OF_WORD.get(text) ?? REASON_OF_BACKEND_WORD.get(text);

    if (mapped !== undefined) {
        return mapped;
    }

    const stored = vMoveReason.safeParse(text);

    return stored.ok ? stored.value : "failed";
};
