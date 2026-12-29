/**
 * What the computer signs back for an `acp_retire` call, read as UNTRUSTED text: one closed document (`output` in `device-core/src/acp_retire.rs`), judged
 * again here. The computer's own reasons are a fixed list (`REASONS` there, pinned by a test); any other word is `failed`.
 */
import type { Infer } from "lunorash/server";

import type { vRetireReason } from "../validators";
import { RETIRE_REASONS } from "../validators";
import { isWorktreeBranch } from "./worktree";

type RetireReason = Infer<typeof vRetireReason>;

const COMMIT = /^(?:[\da-f]{40}|[\da-f]{64})$/u;
const OUTPUT_MAX_CHARS = 1024;
const KEYS: ReadonlySet<string> = new Set(["branch", "commit", "phrase", "reason"]);

type RetireDocument = { branch?: string; commit?: string } & ({ phrase: "removed" } | { phrase: "stayed"; reason: RetireReason });

/** The closed reason for a word the computer, the relay or the backend ended the call with. */
export const retireReasonOf = (word: string | undefined): RetireReason => RETIRE_REASONS.find((reason) => reason === word?.trim()) ?? "failed";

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

    if (
        (branch !== undefined && !(typeof branch === "string" && isWorktreeBranch(branch))) ||
        (commit !== undefined && !(typeof commit === "string" && COMMIT.test(commit)))
    ) {
        return undefined;
    }

    const place = { ...(branch !== undefined && { branch }), ...(commit !== undefined && { commit }) };

    if (phrase === "removed" && reason === undefined && branch !== undefined) {
        return { ...place, phrase };
    }

    return phrase === "stayed" && typeof reason === "string" ? { ...place, phrase, reason: retireReasonOf(reason) } : undefined;
};

/** The output a row keeps: the document as judged here, nothing else a computer may have sent. */
export const retireOutputToKeep = (_input: string, status: string, output: string | undefined): string => {
    const document = status === "completed" ? parseRetireOutput(output) : undefined;

    return document === undefined ? "" : JSON.stringify(document);
};
