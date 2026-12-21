/**
 * The rules of putting a coding thread's files back to before a turn (backend `acp/checkpoints.ts`), kept apart from the
 * dialog so they are tested without rendering it. Pure: no query, no component.
 *
 * - A control is offered only when the runner reports `checkpoints.fileRollback` AND the message has a checkpoint that is
 *   `ready` and `restorable` (`offersRestore`). Either one missing hides it.
 * - A dry run lists the paths a restore would change. Rows the person may not want touched (`edited`: changed between
 *   turns; `conflict`: on disk but in no recorded state) start unticked; the rest start ticked.
 * - The choice goes to the backend as row indexes into that list, never as paths.
 */
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

/** The most rows a plan lists (`RESTORE_PLAN_MAX_ROWS` in the backend); a restore of more is refused as `too_many`. */
export const MAX_PLAN_ROWS = 200;

type PlanRead = ReturnOf<typeof api.acp.checkpoints.getRestorePlan>;

export type PlanRow = NonNullable<PlanRead["paths"]>[number];

/** The fixed phrase a restore ended with (`vRestoreEndPhrase`). */
export type EndPhrase = NonNullable<PlanRead["phrase"]>;

/** Why a restore was not started (`vStartReason`). */
export type StartReason = NonNullable<ReturnOf<typeof api.acp.checkpoints.planHostRestore>["reason"]>;

type ListedCheckpoints = ReturnOf<typeof api.acp.checkpoints.listHostCheckpoints>;

export type ListedCheckpoint = ListedCheckpoints["checkpoints"][number];

/** A phrase that means files were put back, wholly or in part. */
export const restoredFiles = (phrase: EndPhrase | undefined): boolean => phrase === "restored" || phrase === "partly_restored";

/**
 * Whether the message's restore control is shown: the runner reports the file rollback AND the checkpoint is `ready` and
 * restorable here. A checkpoint that was already restored, expired, or belongs to another folder offers nothing.
 */
export const offersRestore = (fileRollbackAvailable: boolean, checkpoint: ListedCheckpoint | undefined): boolean =>
    fileRollbackAvailable && checkpoint !== undefined && checkpoint.state === "ready" && checkpoint.restorable;

/** A row the person is asked to think about before it is touched. */
const isRiskyRow = (row: PlanRow): boolean => row.edited || row.conflict;

/** The rows ticked at first: everything that is not risky. */
export const initialSelection = (rows: ReadonlyArray<PlanRow>): ReadonlySet<number> => {
    const selection = new Set<number>();

    for (const [index, row] of rows.entries()) {
        if (!isRiskyRow(row)) {
            selection.add(index);
        }
    }

    return selection;
};

export const toggled = (selection: ReadonlySet<number>, index: number): ReadonlySet<number> => {
    const next = new Set(selection);

    if (next.has(index)) {
        next.delete(index);
    } else {
        next.add(index);
    }

    return next;
};

/** What goes to the backend: the ticked rows as sorted, distinct indexes inside the list. Never a path. */
export const selectedIndexes = (selection: ReadonlySet<number>, rowCount: number): number[] =>
    [...selection].filter((index) => Number.isSafeInteger(index) && index >= 0 && index < rowCount).toSorted((a, b) => a - b);

/** What a plan read holds once it is the list to show: the rows and the token that names them. */
export interface ShownPlan {
    rows: PlanRow[];
    token: string;
}

/** The plan in a read, or a `too_many` refusal when it lists more than the backend takes back. */
type PlanOutcome =
    | { kind: "list"; plan: ShownPlan }
    | { kind: "too_many" }
    | { kind: "waiting" }
    | { kind: "unavailable" }
    | { kind: "ended"; phrase: EndPhrase };

/** What a dry run's read means for the dialog. */
export const planOutcomeOf = (read: PlanRead | undefined): PlanOutcome => {
    if (!read || read.state === "running") {
        return { kind: "waiting" };
    }

    if (read.state === "planned") {
        if (read.paths === undefined || read.token === undefined) {
            return { kind: "unavailable" };
        }

        return read.paths.length > MAX_PLAN_ROWS ? { kind: "too_many" } : { kind: "list", plan: { rows: read.paths, token: read.token } };
    }

    if ((read.state === "refused" || read.state === "failed") && read.phrase !== undefined) {
        return read.phrase === "too_many" ? { kind: "too_many" } : { kind: "ended", phrase: read.phrase };
    }

    // `unknown`, `cleared`, or a restore that finished when a list was asked for: there is no list to show.
    return { kind: "unavailable" };
};

/** How an apply ended, from its read: still going, the phrase it ended with (and the counts when files were put back), or no answer. */
type ApplyOutcome = { kind: "running" } | { kind: "unavailable" } | { counts?: { restored: number; skipped: number }; kind: "ended"; phrase: EndPhrase };

export const applyOutcomeOf = (read: PlanRead | undefined): ApplyOutcome => {
    if (!read || read.state === "running") {
        return { kind: "running" };
    }

    if (["done", "failed", "refused"].includes(read.state) && read.phrase !== undefined) {
        return { kind: "ended", phrase: read.phrase, ...(read.counts !== undefined && { counts: read.counts }) };
    }

    return { kind: "unavailable" };
};
