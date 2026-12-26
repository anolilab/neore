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

/** Spread into a project's `test` config. */
export const localLimits = (): { maxWorkers?: number } => (process.env.CI ? {} : { maxWorkers: localWorkers(availableParallelism(), loadavg()[0] ?? 0) });
