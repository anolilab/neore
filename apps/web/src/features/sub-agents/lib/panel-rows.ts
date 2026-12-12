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
    /** 0 for a run the thread started, 1 for a run one of those children started. */
    indent: 0 | 1;
    run: PanelRun;
}

const ACTIVE_STATES: ReadonlySet<PanelRunState> = new Set<PanelRunState>(["awaiting", "queued", "running"]);

/** A run still going or waiting on its owner: the ones the panel counts and offers Stop on. */
export const isRunActive = (state: PanelRunState): boolean => ACTIVE_STATES.has(state);

export const countActiveRuns = (runs: ReadonlyArray<PanelRun>): number => runs.filter((run) => isRunActive(run.state)).length;

/** Active runs first, then the newest finished ones. */
const byActivityThenNewest = (a: PanelRun, b: PanelRun): number => Number(isRunActive(b.state)) - Number(isRunActive(a.state)) || b.createdAt - a.createdAt;

/**
 * The panel's rows: the runs `rootThreadId` started, each followed by the runs its child thread started. A run whose parent
 * is neither the thread nor one of its listed children is not shown.
 */
export const buildPanelRows = (runs: ReadonlyArray<PanelRun>, rootThreadId: string): PanelRow[] => {
    const rows: PanelRow[] = [];

    const startedBy = (parentThreadId: string): PanelRun[] =>
        runs.filter((candidate) => candidate.parentThreadId === parentThreadId).toSorted(byActivityThenNewest);

    for (const run of startedBy(rootThreadId)) {
        rows.push({ indent: 0, run });

        if (run.childThreadId === null) {
            continue;
        }

        const nestedRuns = startedBy(run.childThreadId);

        for (const nested of nestedRuns) {
            rows.push({ indent: 1, run: nested });
        }
    }

    return rows;
};
