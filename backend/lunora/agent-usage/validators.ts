import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

/** The coding agents whose own logs a computer counts: a closed list. A new one goes into {@link agentsClearedUpToFields} too. */
export const USAGE_AGENTS = ["claude", "codex", "pi", "opencode"] as const;

export const vUsageAgent = v.union(v.literal("claude"), v.literal("codex"), v.literal("pi"), v.literal("opencode"));

export type UsageAgent = Infer<typeof vUsageAgent>;

/** By agent, the signed time of the last post that took back that agent's rows alone. */
export const agentsClearedUpToFields = {
    claude: v.optional(v.number()),
    codex: v.optional(v.number()),
    opencode: v.optional(v.number()),
    pi: v.optional(v.number()),
};

/** `neore`: a session Neore started. `outside`: one the person started themselves. */
export const vUsageOrigin = v.union(v.literal("neore"), v.literal("outside"));

/** The counts of a row. The kinds of tokens do not overlap, except that `reasoning` is a part of `output`. */
export const usageCountFields = {
    answers: v.number(),
    cacheRead: v.number(),
    cacheWrite1h: v.number(),
    cacheWrite5m: v.number(),
    input: v.number(),
    output: v.number(),
    reasoning: v.number(),
};

/** What one agent used on one day with one model, in Neore or outside it, on one computer. The columns of `agentUsageDaily` a computer reports. */
export const usageRowFields = {
    ...usageCountFields,
    agent: vUsageAgent,
    // SHA-256 over the sorted ids of the answers: the same answers on two computers give the same code.
    checkCode: v.string(),
    // An estimate. Absent when a price is missing: unknown, not free.
    costMicrodollars: v.optional(v.number()),
    model: v.string(),
    origin: vUsageOrigin,
};

const vUsageRow = v.object(usageRowFields);

export type UsageRow = Infer<typeof vUsageRow>;

/** One whole day of one computer. No rows: the computer used nothing that day. */
export const vUsageDay = v.object({ date: v.string(), rows: v.array(vUsageRow) });

export type UsageDay = Infer<typeof vUsageDay>;
