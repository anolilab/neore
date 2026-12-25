import { v } from "lunorash/server";

/**
 * `ready`: its inputs are there and a job is queued. `waiting`: it goes on when a person or the clock says so. A run ends the steps it
 * never came to as `cancelled`; `skipped` is only for the side a branch did not take.
 */
export const vNodeStatus = v.union(
    v.literal("pending"),
    v.literal("ready"),
    v.literal("running"),
    v.literal("waiting"),
    v.literal("completed"),
    v.literal("failed"),
    v.literal("skipped"),
    v.literal("cancelled"),
);

/** `cancelling`: a cancel was asked for and a step still runs; nothing new starts. */
export const vExecutionStatus = v.union(
    v.literal("pending"),
    v.literal("running"),
    v.literal("cancelling"),
    v.literal("completed"),
    v.literal("failed"),
    v.literal("cancelled"),
);

export const vRunOrigin = v.union(v.literal("manual"), v.literal("api"), v.literal("schedule"), v.literal("webhook"), v.literal("event"));

export const vTokenUsage = v.object({ completionTokens: v.number(), promptTokens: v.number(), totalTokens: v.number() });
