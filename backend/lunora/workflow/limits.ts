/** How much of one person's workflows runs at once. Pure; the editor reads the bounds (`@neore/backend/workflow/limits`). */

/** Runs open at the same time, waiting ones included. A further run is queued and starts when one ends. */
export const MAX_ACTIVE_RUNS = 3;
/** Runs that may wait for a place. */
export const MAX_QUEUED_RUNS = 20;
/** Agent steps working at the same time, over all runs. */
export const MAX_RUNNING_AGENT_STEPS = 3;

export const MAX_POOLS = 20;
export const MAX_POOL_LIMIT = 10;
export const MAX_POOL_NAME_LENGTH = 60;
/** The limit of a name no pool row stands behind: a workflow from someone else may name one the person never made. */
export const UNKNOWN_POOL_LIMIT = 1;

/** The shared limit a step names, or `undefined`. */
export const poolOf = (data: Record<string, unknown>): string | undefined => {
    const name = typeof data.pool === "string" ? data.pool.trim().slice(0, MAX_POOL_NAME_LENGTH) : "";

    return name === "" ? undefined : name;
};
