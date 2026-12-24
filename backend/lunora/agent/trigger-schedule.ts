/**
 * Scheduling from a schema trigger when the write that fired it must not fail with the schedule.
 *
 * `internal` is imported when a trigger fires, not at load: `schema.ts` loads the trigger modules, and a static import would load the
 * generated references before the test harness can map them.
 */
import type { TriggerCtx } from "lunorash/server";

type Internal = (typeof import("../_generated/internal"))["internal"];
type RunAfter = Parameters<TriggerCtx["scheduler"]["runAfter"]>;

/**
 * Schedules a job to run at once. A failed schedule does not fail the write that caused it: it is logged after `failure`, not thrown,
 * so use this only where a later write or read makes up for a lost job.
 *
 * `shardKey` is the row owner's user id: a job that reads a user-sharded row must run on that user's shard.
 */
export const scheduleOrLog = async (
    context: TriggerCtx,
    failure: string,
    pick: (internal: Internal) => RunAfter[1],
    args: Record<string, unknown>,
    options: NonNullable<RunAfter[3]>,
): Promise<void> => {
    try {
        const { internal } = await import("../_generated/internal");

        await context.scheduler.runAfter(0, pick(internal), args, options);
    } catch (error) {
        console.warn(failure, error);
    }
};
