/**
 * The metering proxy's log (`evals/coding/head-to-head/proxy.mjs`): one JSON line per model request with the dollars it cost and the name of its run (`tag`), which holds
 * the working copy's folder name. A run that reached the prompt limit reports no cost of its own; what the proxy metered for it is its cost.
 */
import { readFileSync } from "node:fs";

/** Slack on the run's own start and end: a request is logged when its answer ends, a little after the agent's last frame or before its first. */
const BEFORE_MS = 5000;
const AFTER_MS = 15_000;

/** The folder name a task's working copies carry (`workspace.ts#prepareWorkdir`): the proxy's tags hold it. */
export const workdirPrefix = (taskId: string): string => `neore-eval-${taskId.slice(0, 24)}-`;

/** The dollars the log holds for one run, or undefined when it holds no line for it (a cost gap, not a free run). The run is named by its own working copy's folder name. */
export const costOfRun = (logText: string, run: { from: number; to: number; workdirName: string }): number | undefined => {
    const suffix = `__${run.workdirName}`;
    let total: number | undefined;

    for (const line of logText.split("\n")) {
        if (line === "") {
            continue;
        }

        let entry: { costUsd?: unknown; t?: unknown; tag?: unknown };

        try {
            entry = JSON.parse(line) as typeof entry;
        } catch {
            continue;
        }

        const at = typeof entry.t === "string" ? Date.parse(entry.t) : Number.NaN;

        if (typeof entry.tag === "string" && (entry.tag === run.workdirName || entry.tag.endsWith(suffix)) && typeof entry.costUsd === "number" && at >= run.from - BEFORE_MS && at <= run.to + AFTER_MS) {
            total = (total ?? 0) + entry.costUsd;
        }
    }

    return total;
};

/** The recovery the runner asks for (`EvalConfig.recoverCost`), reading the proxy's log file as it is at that moment. */
export const recoverFromProxyLog =
    (file: string) =>
    (run: { arm: string; from: number; taskId: string; to: number; workdirName: string }): number | undefined => {
        try {
            return costOfRun(readFileSync(file, "utf8"), run);
        } catch {
            return undefined;
        }
    };
