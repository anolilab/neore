/** Deletes one computer's rows: when it is switched off there (`ingest.ts`) and when it is removed (`devices/lib/remove-device.ts`). */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";

/** Rows one transaction deletes. A year of a busy computer is about this many, so what is left for a job is the exception. */
export const COMPUTER_ERASE_BATCH = 2000;

const ERASE_RETRY = { backoff: "exponential", baseMs: 10_000, maxAttempts: 12, maxMs: 600_000 } as const;

interface ComputerRows {
    deviceId: Id<"devices">;
    /** Only rows of posts signed up to here: a computer switched on again keeps what it sends after that. */
    upTo: number;
    userId: string;
}

/** Deletes the rows, the first of them now and the rest in jobs of their own. No reader shows a row that waits for its job (`current-rows.ts`). */
export const eraseComputerRows = async (ctx: MutationCtx, { deviceId, upTo, userId }: ComputerRows): Promise<void> => {
    const rows = await ctx.db
        .query("agentUsageDaily")
        .withIndex("by_user_device_issued", (q) => q.eq("userId", userId).eq("deviceId", deviceId).lte("issuedAt", upTo))
        .take(COMPUTER_ERASE_BATCH);

    for (const row of rows) {
        await ctx.db.delete("agentUsageDaily", row._id);
    }

    if (rows.length >= COMPUTER_ERASE_BATCH) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent_usage.erase.eraseComputerRowsJob, { deviceId, upTo, userId }, userId, ERASE_RETRY);
    }
};

/** Every row of a computer that is being removed. Its id never comes back, so nothing it sent stays. */
export const eraseRowsOfRemovedComputer = async (ctx: MutationCtx, computer: Omit<ComputerRows, "upTo">): Promise<void> => {
    await eraseComputerRows(ctx, { ...computer, upTo: Number.MAX_SAFE_INTEGER });
};

export const eraseComputerRowsJob = internalMutation
    .input({ deviceId: v.id("devices"), upTo: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await eraseComputerRows(ctx, args);

        return null;
    });
