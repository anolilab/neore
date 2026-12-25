/** What starts a run, as product analytics names it (`run-analytics-logic.ts`). `schema.ts` reads this file, so it imports nothing else at runtime. */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

export const vRunFeature = v.union(
    v.literal("chat"),
    v.literal("daily_brief"),
    v.literal("eval"),
    v.literal("group"),
    v.literal("messenger"),
    v.literal("outside_agent"),
    v.literal("pull_request_watch"),
    v.literal("sub_agent"),
    v.literal("task"),
    v.literal("trigger"),
    v.literal("workflow"),
);

export type RunFeature = Infer<typeof vRunFeature>;

/** What a run that paused for an answer had done by then: the part that ends it reports the whole run, under the name it started with. */
export const vMeasuredRun = v.object({ feature: vRunFeature, reasoningTokens: v.optional(v.number()), tokens: v.number() });

export type MeasuredRun = Infer<typeof vMeasuredRun>;
