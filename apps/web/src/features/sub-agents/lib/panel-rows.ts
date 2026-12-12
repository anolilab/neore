export type PanelRunState = "awaiting" | "cancelled" | "failed" | "queued" | "running" | "succeeded";

export interface PanelRun {
    childThreadId: string | null;
    createdAt: number;
    depth: number;
    name: string;
    parentThreadId: string;
    runId: string;
    state: PanelRunState;
}

export interface PanelRow {
    /** The runs this run's child thread started. */
    nested: PanelRun[];
    run: PanelRun;
}

const ACTIVE_STATES: ReadonlySet<PanelRunState> = new Set<PanelRunState>(["awaiting", "queued", "running"]);

/** A run still going or waiting on its owner: the ones the panel counts and offers Stop on. */
export const isRunActive = (state: PanelRunState): boolean => ACTIVE_STATES.has(state);

export const countActiveRuns = (runs: ReadonlyArray<PanelRun>): number => runs.filter((run) => isRunActive(run.state)).length;

/** Active runs first, then the newest finished ones. */
const byActivityThenNewest = (a: PanelRun, b: PanelRun): number => Number(isRunActive(b.state)) - Number(isRunActive(a.state)) || b.createdAt - a.createdAt;

const isGroupLive = (row: PanelRow): boolean => isRunActive(row.run.state) || row.nested.some((nested) => isRunActive(nested.state));

/**
 * The panel's rows: the runs `rootThreadId` started, each with the runs its child thread started. A group with a live run
 * in it, the parent's or a nested one, comes before the finished ones, so a nested run waiting on its owner is never below
 * groups that are all done. A run whose parent is neither the thread nor one of its listed children is not shown.
 */
export const buildPanelRows = (runs: ReadonlyArray<PanelRun>, rootThreadId: string): PanelRow[] => {
    const startedBy = (parentThreadId: string): PanelRun[] =>
        runs.filter((candidate) => candidate.parentThreadId === parentThreadId).toSorted(byActivityThenNewest);

    return startedBy(rootThreadId)
        .map((run) => {
            return { nested: run.childThreadId === null ? [] : startedBy(run.childThreadId), run };
        })
        .toSorted((a, b) => Number(isGroupLive(b)) - Number(isGroupLive(a)) || b.run.createdAt - a.run.createdAt);
};
