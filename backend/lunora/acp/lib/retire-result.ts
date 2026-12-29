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

type RetireDocument = { branch?: string; commit?: string } & ({ phrase: "removed" } | { phrase: "stayed"; reason: RetireReason });

/** The closed reason for a word the computer, the relay or the backend ended the call with. */
export const retireReasonOf = (word: string | undefined): RetireReason => RETIRE_REASONS.find((reason) => reason === word?.trim()) ?? "failed";

/** Whether a computer's words for where the work is are a branch git takes and a commit's whole id. */
export const isWorkPlace = (branch: unknown, commit: unknown): boolean =>
    typeof branch === "string" && isWorktreeBranch(branch) && typeof commit === "string" && COMMIT.test(commit);

/** The document, or `undefined` for anything that is not exactly one. */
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

    if ((branch !== undefined || commit !== undefined) && !isWorkPlace(branch, commit)) {
        return undefined;
    }

    const place = branch === undefined ? {} : { branch: branch as string, commit: commit as string };

    if (phrase === "removed" && reason === undefined) {
        return { ...place, phrase };
    }

    return phrase === "stayed" && typeof reason === "string" ? { ...place, phrase, reason: retireReasonOf(reason) } : undefined;
};

/** The output a row keeps: the document as judged here, nothing else a computer may have sent. */
export const retireOutputToKeep = (_input: string, status: string, output: string | undefined): string => {
    const document = status === "completed" ? parseRetireOutput(output) : undefined;

    return document === undefined ? "" : JSON.stringify(document);
};
