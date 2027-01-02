/**
 * What the computer signs back for an `acp_restore` call, read as UNTRUSTED text. The computer's core signs one closed document
 * (`output` in `device-core/src/acp_checkpoint.rs`): a fixed phrase and, for a plan, a token and a list of rows, or for a finished restore two counts.
 * This is the same shape, judged again here, because the signature proves who sent it and not that it is well formed.
 *
 * The list of relative paths a dry run returns is the only place paths sit in the cloud: in the call's `output`, until the person's client has shown
 * it and acknowledged it (`acknowledgeRestorePlan`), and at the latest `RESTORE_PLAN_KEEP_MS` after the answer (`clearRestorePlan`). Nothing else
 * written here keeps one: an apply's answer is reduced to its phrase and counts, and everything that fails the shape is dropped.
 */
import { isFolderRelativePath } from "./changes";

/** The most rows a plan lists, as in `LIST_MAX_PATHS` of the core: a restore of more is refused with `too_many`. */
export const RESTORE_PLAN_MAX_ROWS = 200;

/** The whole signed document, in bytes, as `LIST_MAX_BYTES` of the core. */
const RESTORE_OUTPUT_MAX_BYTES = 16 * 1024;

/**
 * The phrases the computer signs, in the core's own order. `restore-result.test.ts` reads `PHRASES` in `acp_checkpoint.rs` and fails when the two
 * differ, so a phrase added there is not silently dropped here.
 */
export const COMPUTER_RESTORE_PHRASES = [
    "block_unavailable",
    "checkpoint_gone",
    "folder_changed",
    "git_missing",
    "interrupted",
    "not_enabled",
    "outside_folder",
    "partly_restored",
    "planned",
    "restored",
    "session_running",
    "too_many",
] as const;

type ComputerRestorePhrase = (typeof COMPUTER_RESTORE_PHRASES)[number];

/** What a restore call asks for, as the page asked it; the keys it is signed with are {@link restoreKeysOf}. */
export type RestoreAsk =
    | { kind: "apply"; planToken: string; selected: ReadonlyArray<number> }
    | { id: string; kind: "block"; redo: boolean }
    | { kind: "plan" };

/** What a stored restore call asks for: all the backend reads back of an apply is that it is one. */
export type RestoreCall = { kind: "apply" } | { id: string; kind: "block"; redo: boolean } | { kind: "plan" };

/** The keys of a restore call's signed input that say what it asks for. They are the wire the computer reads, and older computers know them. */
export const restoreKeysOf = (ask: RestoreAsk): Record<string, unknown> => {
    switch (ask.kind) {
        case "apply": {
            return { dryRun: false, planToken: ask.planToken, selected: ask.selected };
        }
        case "block": {
            return { block: ask.id, dryRun: false, ...(ask.redo && { redo: true }) };
        }
        default: {
            return { dryRun: true };
        }
    }
};

/** What a stored call's signed input asks for, in one reading. Input that cannot be read asks for none: it keeps nothing and marks nothing. */
export const restoreModeOf = (input: Record<string, unknown> | string): RestoreCall | undefined => {
    let keys: Record<string, unknown>;

    try {
        keys = typeof input === "string" ? (JSON.parse(input) as Record<string, unknown>) : input;
    } catch {
        return undefined;
    }

    if (keys.dryRun === true) {
        return { kind: "plan" };
    }

    return typeof keys.block === "string" ? { id: keys.block, kind: "block", redo: keys.redo === true } : { kind: "apply" };
};

/** Whether a restore call's signed input names one block of a diff (`checkpoints.ts#undoHostBlock`) and not a folder's files. */
export const namesBlock = (input: string): boolean => restoreModeOf(input)?.kind === "block";

/** A plan token is a SHA-256 in lower-case hex (`TOKEN_LEN` of the core). */
const TOKEN = /^[0-9a-f]{64}$/u;

type RestoreOp = "delete" | "recreate" | "restore";

const RESTORE_OPS: ReadonlySet<string> = new Set(["delete", "recreate", "restore"]);

interface RestoreRow {
    conflict: boolean;
    edited: boolean;
    op: RestoreOp;
    path: string;
}

interface RestoreCounts {
    restored: number;
    skipped: number;
}

/** The document, once it passed the shape check: `planned` carries `token` and `paths`, a finished restore carries `counts`, the rest carry only the phrase. */
interface RestoreDocument {
    counts?: RestoreCounts;
    paths?: RestoreRow[];
    phrase: ComputerRestorePhrase;
    token?: string;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isRow = (value: unknown): value is RestoreRow => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const row = value as Record<string, unknown>;
    const keys = Object.keys(row);

    return (
        keys.length === 4 &&
        typeof row.conflict === "boolean" &&
        typeof row.edited === "boolean" &&
        RESTORE_OPS.has(row.op as string) &&
        typeof row.path === "string" &&
        row.path.length > 0 &&
        row.path.length <= 1024 &&
        isFolderRelativePath(row.path)
    );
};

const isCounts = (value: unknown): value is RestoreCounts => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const counts = value as Record<string, unknown>;

    return Object.keys(counts).length === 2 && isCount(counts.restored) && isCount(counts.skipped);
};

/**
 * The document in `text`, or `undefined` for anything that is not exactly the closed shape: an unknown key, a phrase off the list, a plan with no
 * token or with a row that is not a plain relative path, a finished restore with no counts, a document over the byte cap. The result is rebuilt field by
 * field, so nothing the check did not look at is kept.
 */
export const parseRestoreOutput = (text: string | undefined): RestoreDocument | undefined => {
    if (text === undefined || text === "" || new TextEncoder().encode(text).length > RESTORE_OUTPUT_MAX_BYTES) {
        return undefined;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return undefined;
    }

    const document = parsed as Record<string, unknown>;
    const { counts, paths, phrase, token } = document;

    if (Object.keys(document).some((key) => !["counts", "paths", "phrase", "token"].includes(key))) {
        return undefined;
    }

    if (typeof phrase !== "string" || !(COMPUTER_RESTORE_PHRASES as ReadonlyArray<string>).includes(phrase)) {
        return undefined;
    }

    const known = phrase as ComputerRestorePhrase;

    if (known === "planned") {
        if (counts !== undefined || typeof token !== "string" || !TOKEN.test(token) || !Array.isArray(paths)) {
            return undefined;
        }

        if (paths.length > RESTORE_PLAN_MAX_ROWS || paths.some((row) => !isRow(row))) {
            return undefined;
        }

        return {
            paths: paths.map(({ conflict, edited, op, path }) => {
                return { conflict, edited, op, path };
            }),
            phrase: known,
            token,
        };
    }

    if (known === "restored" || known === "partly_restored") {
        return token === undefined && paths === undefined && isCounts(counts)
            ? { counts: { restored: counts.restored, skipped: counts.skipped }, phrase: known }
            : undefined;
    }

    return counts === undefined && token === undefined && paths === undefined ? { phrase: known } : undefined;
};

/** The phrases that end a restore: every one the computer signs but `planned`, which answers a dry run only. */
export type AnsweredPhrase = Exclude<ComputerRestorePhrase, "planned">;

/** A document that answers a finished restore or a refusal: not a plan. */
export const isAnswer = (document: RestoreDocument | undefined): document is RestoreDocument & { phrase: AnsweredPhrase } =>
    document !== undefined && document.phrase !== "planned";

/** Whether this phrase means files were put back, wholly or in part. */
export const restoredFiles = (phrase: string): boolean => phrase === "restored" || phrase === "partly_restored";

/** Whether a call's signed input asked for a dry run. Input that cannot be read is no dry run, so it keeps nothing. */
export const isDryRun = (input: string): boolean => restoreModeOf(input)?.kind === "plan";
