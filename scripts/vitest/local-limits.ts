/**
 * Caps one local test run. Several agents run suites on the same computer, and Vitest's default takes a worker per
 * core for each of them: on an 18-core laptop five suites meant 85 workers, swapping and tests that timed out.
 * A run takes the cores that are free as it starts, at least 4 (fewer made a suite crawl) and at most half the machine. CI keeps Vitest's
 * default, and `--maxWorkers` or `VITEST_MAX_WORKERS` still override this.
 */
import { availableParallelism, loadavg } from "node:os";

/** `load` is the one-minute load average; Windows reports 0, which gives half the cores. */
export const localWorkers = (cores: number, load: number): number => {
    const half = Math.max(2, Math.floor(cores / 2));

    return Math.min(half, Math.max(Math.min(4, half), Math.round(cores - load)));
};

/**
 * Spread into a project's `test` config. The first answer of a run is kept in the environment: Vitest evaluates a config
 * file again for each project that has its own plugins (the Storybook modes), and refuses projects of one group whose
 * `maxWorkers` differ, which a load that moved in between would cause.
 */
export const localLimits = (): { maxWorkers?: number } => {
    if (process.env.CI) {
        return {};
    }

    process.env.NEORE_LOCAL_WORKERS ??= String(localWorkers(availableParallelism(), loadavg()[0] ?? 0));

    return { maxWorkers: Number(process.env.NEORE_LOCAL_WORKERS) };
};
