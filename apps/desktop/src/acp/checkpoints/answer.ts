import type { ApplyOutcome, Checkpoints, PlanResult } from "./index";
import type { CheckpointRoot } from "./types";

/**
 * The most bytes of the one document a restore signs (`LIST_MAX_BYTES` in `device-core/src/acp_checkpoint.rs`, which `answer.test.ts` reads).
 * A plan that does not fit is answered `too_many`, never cut: the person must see every file a restore would change.
 */
export const RESTORE_LIST_MAX_BYTES = 16 * 1024;

/** A restore the computer would not carry out, as the fixed word the call is refused with (`restore-reasons.ts` in the backend reads it). */
export class RestoreRefused extends Error {}

/**
 * What a signed `acp_restore` answers: the closed document the core signs (a plan's rows, or a finished apply's phrase and counts), or a throw of
 * the fixed phrase for a refusal. Nothing here is git's text, a tree id or a path outside the plan's own rows.
 */
export const answerOf = (outcome: ApplyOutcome | PlanResult): string => {
    if (outcome.status === "refused") {
        throw new RestoreRefused(outcome.phrase);
    }

    // The person reads that the restore is to be finished on the computer.
    if (outcome.status === "stopped") {
        throw new RestoreRefused("interrupted");
    }

    if (outcome.status === "planned") {
        const document = JSON.stringify({
            paths: outcome.plan.rows.map(({ conflict, edited, op, path }) => {
                return { conflict, edited, op, path };
            }),
            phrase: "planned",
            token: outcome.plan.token,
        });

        if (Buffer.byteLength(document) > RESTORE_LIST_MAX_BYTES) {
            throw new RestoreRefused("too_many");
        }

        return document;
    }

    const { phrase, restored, skipped } = outcome.result;

    if (phrase !== "restored" && phrase !== "partly_restored") {
        throw new RestoreRefused(phrase);
    }

    return JSON.stringify({ counts: { restored, skipped }, phrase });
};

/** The part of a signed `acp_restore` the engine acts on: ids and the rows the person ticked (indexes), or a block's fingerprint, never a path. */
export interface RestoreRequest {
    /** One block of the turn's diff to undo, or with `redo` to put back: then no plan, and no rows. */
    block?: string;
    checkpointId: string;
    dryRun: boolean;
    planToken?: string;
    redo?: boolean;
    selected: number[];
}

/** What the call asks for, read once from the wire's optional keys: a block wins over a dry run, and an apply with no token has none to match. */
type RestoreMode = { kind: "apply"; planToken: string; selected: number[] } | { id: string; kind: "block"; redo: boolean } | { kind: "plan" };

const modeOf = (request: RestoreRequest): RestoreMode => {
    if (request.block !== undefined) {
        return { id: request.block, kind: "block", redo: request.redo === true };
    }

    return request.dryRun ? { kind: "plan" } : { kind: "apply", planToken: request.planToken ?? "", selected: request.selected };
};

/**
 * Carries out one restore call and answers with its document (`answerOf`). Whatever goes wrong inside is answered with one fixed word, never the
 * error's own text: git's output and a file error carry paths and tree ids, and neither is signed, stored in a receipt or sent.
 */
export const runRestore = async (checkpoints: Pick<Checkpoints, "apply" | "block" | "plan">, root: CheckpointRoot, request: RestoreRequest): Promise<string> => {
    const carriedOut = async (): Promise<ApplyOutcome | PlanResult> => {
        const mode = modeOf(request);

        switch (mode.kind) {
            case "block": {
                return await checkpoints.block(root, request.checkpointId, mode.id, mode.redo);
            }
            case "plan": {
                return await checkpoints.plan(root, request.checkpointId);
            }
            default: {
                return await checkpoints.apply(root, request.checkpointId, mode.planToken, mode.selected);
            }
        }
    };

    try {
        return answerOf(await carriedOut());
    } catch (error) {
        throw error instanceof RestoreRefused ? error : new RestoreRefused("failed");
    }
};
