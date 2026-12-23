/**
 * The `onLapse` of a media generation on the jobs queue (`lib/job-once.ts`):
 * its delivery died mid-run, so its pending "generating…" row would spin
 * forever. Mark it failed — the user sees why and can retry. The paid call is
 * never re-run.
 *
 * The row is tied to the job exactly: `runJobOnce` hands the target its claim
 * key as `jobId`, and the generate actions stamp it on the pending row they
 * create ({@link mediaJobStamp}, in `providerMetadata`). Only a pending row
 * carrying that key is failed. None means the delivery died before creating
 * one — nothing is spinning, so nothing is spun down.
 *
 * The run's charge is given back here too (`chat/media-refund.ts`), whether or
 * not a row was found, when the job never marked the provider called: a
 * delivery that died before its provider call, or a message the queue gave up
 * on (`queues.ts`, the dead-letter consumer, which calls this with the job's
 * id) paid for nothing. The receipt travels in this handler's own args, kept on
 * the claim row, never on a message row. A job that did call the provider
 * keeps its charge, and a stop, the job itself and this handler give it back
 * once in total.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { patchRow } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { vChargeReceipt } from "./lib/charge-receipt";

/** The `providerMetadata` namespace the job stamp lives under. */
const JOB_STAMP_NAMESPACE = "neoreJob";

export const ABANDONED_MEDIA_TEXT = "*Generation did not finish. Please try again.*";

/** `providerMetadata` for a pending media row started by queue job `jobId`; nothing for a direct call. */
export const mediaJobStamp = (jobId: string | undefined): Record<string, Record<string, string>> | undefined =>
    jobId === undefined ? undefined : { [JOB_STAMP_NAMESPACE]: { jobId } };

export const stampedJobId = (providerMetadata: unknown): unknown =>
    (providerMetadata as Record<string, Record<string, unknown> | undefined> | undefined)?.[JOB_STAMP_NAMESPACE]?.jobId;

export const failAbandonedMediaJob = internalMutation
    .input({
        /** What `/chat/media` charged for the run, and whose: given back unless the job called the provider. Absent: nothing was charged. */
        charge: v.optional(vChargeReceipt),
        /** The job's claim key — its `jobId` (added by `reapLapsedClaims`). */
        claimKey: v.string(),
        threadId: v.id("threads"),
        userId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.boolean())
    .mutation(async ({ args: { charge, claimKey, threadId, userId }, ctx }) => {
        // The charge goes back whatever happens to the row below: a dead delivery's units are not the row's to settle.
        if (charge !== undefined && userId !== undefined) {
            await ctx.scheduler.runAfter(0, internal.chat.media_refund.refundLapsedMediaRun, { charge, jobId: claimKey, userId });
        }

        // A locked chat takes no placeholder text.
        const thread = await ctx.db.get("threads", threadId);

        if (thread && isThreadLocked(thread)) {
            return false;
        }

        const pending = await ctx.db
            .query("messages")
            .withIndex("threadId_status_tool_order_stepOrder", (q) => q.eq("threadId", threadId).eq("status", "pending").eq("tool", false))
            .collect();
        const row = pending.find((message) => stampedJobId(message.providerMetadata) === claimKey);

        if (!row) {
            return false;
        }

        await patchRow(ctx.db, "messages", row, {
            error: "The generation stopped before it finished.",
            message: { content: [{ text: ABANDONED_MEDIA_TEXT, type: "text" }], role: "assistant" },
            status: "failed",
            text: ABANDONED_MEDIA_TEXT,
        });

        return true;
    });
