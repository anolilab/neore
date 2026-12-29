/**
 * What the computer signs back for an `acp_retire` call, read as UNTRUSTED text: one closed document (`output` in `device-core/src/acp_retire.rs`), judged
 * again here. The computer's own reasons are a fixed list (`REASONS` there, pinned by a test); any other word is `failed`.
 */
import { RETIRE_REASONS } from "../validators";
import type { RetireReason } from "./retire-marker";
import { isWorktreeBranch } from "./worktree";

const COMMIT = /^(?:[\da-f]{40}|[\da-f]{64})$/u;
const OUTPUT_MAX_CHARS = 1024;
const KEYS: ReadonlySet<string> = new Set(["branch", "commit", "phrase", "reason"]);

/** The closed reason for a word the computer, the relay or the backend ended the call with. */
export const retireReasonOf = (word: string | undefined): RetireReason => RETIRE_REASONS.find((reason) => reason === word?.trim()) ?? "failed";

/** Where the work of a chat is. */
export interface Place {
    branch?: string;
    commit?: string;
}

type RetireDocument = Place & ({ phrase: "removed" } | { phrase: "stayed"; reason: RetireReason });

/** Where a computer says the work is: a branch git takes and a commit's whole id. Anything else is no place, and says nothing against what came with it. */
export const workPlaceOf = (branch: unknown, commit: unknown): Place =>
    typeof branch === "string" && isWorktreeBranch(branch) && typeof commit === "string" && COMMIT.test(commit) ? { branch, commit } : {};

/**
 * The document, or `undefined` for anything that is not one. What it says of the place is judged apart: a folder that is gone is gone, whatever the branch is
 * called.
 */
export const parseRetireOutput = (output: string | undefined): RetireDocument | undefined => {
    if (output === undefined || output.length > OUTPUT_MAX_CHARS) {
        return undefined;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(output);
    } catch {
        return undefined;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).some((key) => !KEYS.has(key))) {
        return undefined;
    }

    const { branch, commit, phrase, reason } = parsed as Record<string, unknown>;

    if (phrase === "removed" && reason === undefined) {
        return { ...workPlaceOf(branch, commit), phrase };
    }

    if (phrase !== "stayed" || typeof reason !== "string") {
        return undefined;
    }

    // The one commit that is on no branch, so the person can put one on it.
    const isLoose = reason === "loose_commits" && branch === undefined && typeof commit === "string" && COMMIT.test(commit);

    return { ...(isLoose ? { commit } : workPlaceOf(branch, commit)), phrase, reason: retireReasonOf(reason) };
};

/** The output a row keeps: the document as judged here, nothing else a computer may have sent. */
export const retireOutputToKeep = (_input: string, status: string, output: string | undefined): string => {
    const document = status === "completed" ? parseRetireOutput(output) : undefined;

    return document === undefined ? "" : JSON.stringify(document);
};
