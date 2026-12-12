/**
 * The cap on the follow-ups the assistant sets up for one person, counted when one is created (`chat/follow-ups.ts`) and when a
 * switched-off one is switched back on (`triggers/functions.ts`), so re-enabling cannot take a person past what creating would allow.
 */
import { LunoraError } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { MAX_AGENT_AUTOMATIONS } from "./lib/follow-up-input";

/**
 * Rows read for each count: far above what one person can hold (20 recurring tasks, 10 switched-on watchers), so a read that
 * reaches it cannot be trusted and counts as at the cap rather than as a partial count.
 */
const COUNT_CEILING = 100;

/**
 * The agent-created automations still in force: recurring tasks, and reminders that are switched on (a fired one switches itself off).
 * Two bounded indexed reads, never every row the person owns, both scoped to the person: their recurring tasks and their switched-on event triggers.
 */
const countActiveAgentAutomations = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<number> => {
    const tasks = await ctx.db
        .query("tasks")
        .withIndex("by_user_and_recurring", (q) => q.eq("userId", userId).eq("recurring", true))
        .take(COUNT_CEILING);
    const triggers = await ctx.db
        .query("triggers")
        .withIndex("by_userId_type_enabled", (q) => q.eq("userId", userId).eq("type", "event").eq("enabled", true))
        .take(COUNT_CEILING);

    if (tasks.length >= COUNT_CEILING || triggers.length >= COUNT_CEILING) {
        return MAX_AGENT_AUTOMATIONS;
    }

    return tasks.filter((task) => task.createdBy === "agent").length + triggers.filter((trigger) => trigger.createdBy === "agent").length;
};

/** Why one more active agent-created follow-up is not allowed for this person (the cap is reached), or `undefined`. */
export const agentCapRefusal = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<string | undefined> =>
    (await countActiveAgentAutomations(ctx, userId)) >= MAX_AGENT_AUTOMATIONS
        ? `The person already has ${String(MAX_AGENT_AUTOMATIONS)} follow-ups you set up. They need to delete one first.`
        : undefined;

/**
 * Takes one of a person's places for the follow-ups the assistant set up, for an edit of theirs that puts one back in force (a reminder
 * switched on again, a task given its schedule again): refused, in words for the person at their screen, when none is left. Creating
 * one asks the same count (`agentCapRefusal`, worded for the model).
 */
export const assertAgentFollowUpPlace = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<void> => {
    if ((await countActiveAgentAutomations(ctx, userId)) >= MAX_AGENT_AUTOMATIONS) {
        throw new LunoraError(
            "BAD_REQUEST",
            `You already have ${String(MAX_AGENT_AUTOMATIONS)} follow-ups the assistant set up that are on or repeating. Delete or switch one off first.`,
        );
    }
};
