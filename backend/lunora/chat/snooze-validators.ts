/** Why a chat snoozed until its pull request changes came back (`threads.snoozeWake`). Fixed words only: never text from the pull request. */
import { v } from "lunorash/server";

export const vSnoozeWakeReason = v.union(
    v.literal("checks_failed"),
    v.literal("checks_passed"),
    v.literal("closed"),
    v.literal("comment"),
    v.literal("commit"),
    v.literal("conflict"),
    v.literal("merged"),
    v.literal("review"),
    v.literal("unreadable"),
    v.literal("updated"),
);

/** `number` and `repository` name the pull request; a locked chat's row carries neither (`lib/thread-lock.ts`). */
export const vSnoozeWake = v.object({
    at: v.number(),
    number: v.optional(v.number()),
    reason: vSnoozeWakeReason,
    repository: v.optional(v.string()),
});
