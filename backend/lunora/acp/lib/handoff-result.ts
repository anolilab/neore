/**
 * What the computer signs back for an `acp_handoff` call, read as UNTRUSTED text: one closed document (`output` in `device-core/src/acp_handoff.rs`), judged
 * again here as a move's is (`move-result.ts`). The plan's list of relative paths sits in the call's `output` alone, until the owner's client acknowledged
 * it and `MOVE_PLAN_KEEP_MS` after the answer at the latest. A capture keeps counts and the keyed hash of the commit, a delete its one word.
 */
import type { Infer } from "lunorash/server";

import { vHandoffReason } from "../validators";
import type { CarryRow, MoveTotals } from "./move-result";
import {
    copiedCountOf,
    hasExactKeys,
    isCount,
    isPlanToken,
    MOVE_BUSY_WORD,
    MOVE_GONE_WORD,
    MOVE_OUTDATED_WORD,
    planRowsOf,
    RELAY_PREFIX,
    signedObjectOf,
    totalsOf,
} from "./move-result";

export type HandoffReason = Infer<typeof vHandoffReason>;

const WHYS = new Set([
    "filtered",
    "hard_linked",
    "hidden",
    "ignored",
    "large_file",
    "looks_secret",
    "nested_repository",
    "not_a_file",
    "secret",
    "submodule",
    "too_large",
] as const);

type HandoffWhy = typeof WHYS extends Set<infer Why> ? Why : never;

const SEAL = /^[\da-f]{32}$/u;

interface HandoffPlanDocument {
    commits: number;
    more: boolean;
    phrase: "planned";
    rows: CarryRow<HandoffWhy>[];
    token: string;
    totals: MoveTotals;
    unnamed: number;
}

interface HandoffCapturedDocument {
    commits: number;
    phrase: "captured";
    seal: string;
    totals: MoveTotals;
}

type HandoffDocument = HandoffCapturedDocument | HandoffPlanDocument | { phrase: "deleted" };

/** The document in `text`, rebuilt field by field, or `undefined` for anything that is not exactly one of the closed shapes. */
export const parseHandoffOutput = (text: string | undefined): HandoffDocument | undefined => {
    const parsed = signedObjectOf(text);

    if (!parsed) {
        return undefined;
    }

    if (parsed.phrase === "deleted") {
        return hasExactKeys(parsed, ["phrase"]) ? { phrase: "deleted" } : undefined;
    }

    const { commits, more, seal, token, unnamed } = parsed;
    const totals = totalsOf(parsed.totals);

    if (!totals || !isCount(commits)) {
        return undefined;
    }

    if (parsed.phrase === "captured") {
        return hasExactKeys(parsed, ["commits", "phrase", "seal", "totals"]) && typeof seal === "string" && SEAL.test(seal)
            ? { commits, phrase: "captured", seal, totals }
            : undefined;
    }

    const rows = planRowsOf(parsed.rows, WHYS);

    return parsed.phrase === "planned" &&
        hasExactKeys(parsed, ["commits", "more", "phrase", "rows", "token", "totals", "unnamed"]) &&
        typeof more === "boolean" &&
        isCount(unnamed) &&
        isPlanToken(token) &&
        rows
        ? { commits, more, phrase: "planned", rows, token, totals, unnamed }
        : undefined;
};

/** How many files a handoff carried: the changed, the new and the deleted. */
export const carriedCountOf = (document: { totals: MoveTotals }): number => copiedCountOf(document.totals);

const modeOf = (input: string): unknown => {
    try {
        return (JSON.parse(input) as { mode?: unknown }).mode;
    } catch {
        return undefined;
    }
};

/** Whether a call's signed input asked for a capture: the one mode that needs the folder to keep still. Input that cannot be read is taken for one. */
export const isCapture = (input: string): boolean => !["delete", "plan"].includes(modeOf(input) as string);

const PHRASE_OF_MODE: Readonly<Record<string, HandoffDocument["phrase"]>> = { capture: "captured", delete: "deleted", plan: "planned" };

/** The output a finished `acp_handoff` call may keep: the closed document of the kind the call asked for, of a completed call whose thread is still there; else nothing. */
export const handoffOutputToKeep = (input: string, status: "completed" | "denied" | "failed", output: string | undefined, threadLive: boolean): string => {
    const parsed = threadLive && status === "completed" ? parseHandoffOutput(output) : undefined;

    return parsed !== undefined && parsed.phrase === PHRASE_OF_MODE[String(modeOf(input))] ? JSON.stringify(parsed) : "";
};

/** The words the computer refuses a handoff with, in the order of `REFUSALS` of `acp_handoff.rs`: a test reads that source and fails when the two differ. */
export const COMPUTER_HANDOFF_REFUSALS = [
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

/** The words that are not already the reason they stand for: the computer's, the core's own before it, and the backend's for a claim it refuses. */
const REASON_OF_WORD: ReadonlyMap<string, HandoffReason> = new Map<string, HandoffReason>([
    ["deadline", "timed_out"],
    ["git_failed", "failed"],
    ["no_thread", "failed"],
    ["not_idle", "turn_running"],
    ["not approved on this computer", "unsupported"],
    ["session_gone", "session_not_open"],
    [MOVE_BUSY_WORD, "busy"],
    [MOVE_GONE_WORD, "not_found"],
    [MOVE_OUTDATED_WORD, "outdated"],
]);

/** THE one mapping of what a handoff call ended with to a closed reason, whoever wrote it. Anything off the lists, a path or the relay's own text included, is `failed`. */
export const reasonOfHandoffWord = (word: string | undefined): HandoffReason => {
    const text = (word ?? "").replace(RELAY_PREFIX, "").trim();
    const reason = vHandoffReason.safeParse(REASON_OF_WORD.get(text) ?? text);

    return reason.ok ? reason.value : "failed";
};
