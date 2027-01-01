/**
 * What a computer answered to a Diagnostics page on another device (`acp_usage_read`, `acp_usage_stop`). The answer is never kept with the call: it waits in
 * `deviceUsageAnswers` for the page that asked, which drops it once read, and is deleted after {@link USAGE_ANSWER_KEPT_MS} at the latest. No log line
 * here holds any of it.
 *
 * It is read by a QUERY and dropped by a mutation of its own: the runtime keeps what a mutation returns for a day.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { USAGE_ANSWER_KEPT_MS } from "./constants";

export interface UsageCallEnd {
    output?: string;
    status: "completed" | "denied" | "expired" | "failed";
}

/** Run with the call as it was BEFORE its terminal write. */
export const onUsageCallEnded = async (ctx: Pick<MutationCtx, "db" | "scheduler">, call: Doc<"deviceCalls">, end: UsageCallEnd, now: number): Promise<void> => {
    // A page asks every few seconds: its reads would push all else out of the person's list of calls, and say nothing there. A Stop stays in it.
    if (call.toolName === "acp_usage_read") {
        await ctx.db.delete("deviceCalls", call._id);
    }

    const device = await ctx.db.devices.findFirst({ where: { _id: call.deviceId, userId: call.userId } });

    if (!device) {
        return;
    }

    const answer = end.status === "completed" ? end.output : undefined;
    const answerId = await ctx.db.insert("deviceUsageAnswers", {
        ...(answer !== undefined && { answer }),
        answeredAt: now,
        callId: call._id as string,
        deviceId: call.deviceId,
        userId: call.userId,
        ...(answer === undefined && { problem: end.status === "expired" ? ("unreachable" as const) : ("refused" as const) }),
    });

    await ctx.scheduler.runAfter(USAGE_ANSWER_KEPT_MS, internal.devices.usage.dropLeftAnswer, { answerId });
};

/** Removes the answers of a device that is going away. */
export const deleteUsageAnswersOfDevice = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">): Promise<void> => {
    const { page } = await ctx.db.deviceUsageAnswers.findMany({ limit: 200, where: { deviceId } });

    for (const row of page) {
        await ctx.db.delete("deviceUsageAnswers", row._id);
    }
};
