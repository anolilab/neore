/** What a run that paused for an answer reports to product analytics once it ends (`usage/run-analytics.ts`). */
import type { ActionCtx } from "../../_generated/server";
import type { SavedRowLike } from "../../usage/activity-logic";
import { reportRunEnd } from "../../usage/run-analytics";
import { countsOfRows, type RunEnding } from "../../usage/run-analytics-logic";
import type { MeasuredRun, RunFeature } from "../../usage/run-features";
import type { ToolRunConfig } from "./tool-run-config";

/** What a chat run is, by who started it. */
export const chatFeatureOf = (origin: string | undefined): RunFeature => (origin === "outside_agent" ? "outside_agent" : "chat");

/** The whole run so far: what the snapshot had counted and the `rows` its continuation saved. */
export const measuredSoFar = (config: ToolRunConfig, rows: ReadonlyArray<SavedRowLike>): MeasuredRun => {
    return {
        ...countsOfRows(rows, config.measured),
        // A snapshot from before the field names no feature.
        feature: config.measured?.feature ?? (config.group ? "group" : chatFeatureOf(config.dispatchOrigin)),
    };
};

/** The continuation runs as the thread's owner; the run is still that of the person who started it. */
export const reportContinuationEnd = (
    ctx: Pick<ActionCtx, "scheduler">,
    args: { config: ToolRunConfig; organizationId: string | null; outcome: RunEnding; rows: ReadonlyArray<SavedRowLike>; userId: string },
): void => {
    const { config, organizationId, outcome, rows, userId } = args;

    reportRunEnd(ctx.scheduler as never, config.startedBy ?? userId, {
        ...measuredSoFar(config, rows),
        model: config.model,
        organizationId,
        outcome,
        ...(config.reasoningEffort !== undefined && { effort: config.reasoningEffort }),
    });
};
