import { v } from "lunorash/server";

import { internalAction } from "../_generated/server";
import { sendJob } from "./job-queue";

/** Puts a job on its queue for a mutation that has committed (`enqueueJobAfterCommit`). A refused send throws, so the scheduler tries it again. */
export const sendCommittedJob = internalAction
    .input({
        message: v.object({ args: v.any(), functionPath: v.string(), shardKey: v.optional(v.string()) }),
        queue: v.optional(v.union(v.literal("jobs"), v.literal("subAgents"))),
    })
    .output(v.null())
    .action(async ({ args: { message, queue } }) => {
        await sendJob({ ...message, args: message.args as Record<string, unknown> }, queue ?? "jobs");

        return null;
    });
