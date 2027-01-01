/**
 * The Diagnostics page on the phone and in the browser: what the coding agents on one of the caller's own computers use, now and in the past week, and a
 * Stop of what is no longer needed. The computer measures and judges (`apps/desktop/src/device/usage/`, `device-core/src/acp_usage.rs`); nothing is asked of it
 * unless such a page is open, and it stops measuring fast 15 seconds after the last question.
 *
 * Who: the owner of the computer only, never while impersonating. What leaves the computer is a closed document of names of programs, figures and
 * session ids, kept for the page for a minute at most (`lib/usage-end.ts`). A Stop names a session, never a process: the computer finds what that is.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { createAcpCall } from "./lib/acp-call";
import { MAX_DEVICE_OUTPUT_BYTES } from "./lib/constants";
import { refusedCall, requireOwnDesktop } from "./lib/own-desktop";
import { vUsageProblem } from "./validators";

const vAsked = v.object({ callId: v.string() });

/** Asks a computer for the figures of now, or of a period. The answer is read with `getUsageAnswer`. */
export const askUsage = authMutation
    .use(rateLimit("devices/usage"))
    .input({ deviceId: v.id("devices"), view: v.union(v.literal("now"), v.literal("hour"), v.literal("day"), v.literal("week")) })
    .output(vAsked)
    .mutation(async ({ args: { deviceId, view }, ctx }) => {
        const device = await requireOwnDesktop(ctx, deviceId);
        const result = await createAcpCall(ctx, { deviceId: device._id, input: { view }, kind: "acp_usage_read", userId: ctx.user.userId }, ctx.now);

        if ("error" in result) {
            throw refusedCall(result.error);
        }

        return { callId: result.callId };
    });

/** Ends the agent of a session, or what an ended one left running; without a session, what all ended ones left. */
export const stopUsage = authMutation
    // Not the limit of the questions: pages left open must not use up a Stop.
    .use(rateLimit("devices/manage"))
    .input({ deviceId: v.id("devices"), force: v.boolean(), sessionId: v.optional(v.string().min(1).max(MAX_LENGTH.id)) })
    .output(vAsked)
    .mutation(async ({ args: { deviceId, force, sessionId }, ctx }) => {
        const device = await requireOwnDesktop(ctx, deviceId);
        const result = await createAcpCall(
            ctx,
            { deviceId: device._id, input: { force, ...(sessionId !== undefined && { sessionId }) }, kind: "acp_usage_stop", userId: ctx.user.userId },
            ctx.now,
        );

        if ("error" in result) {
            throw refusedCall(result.error);
        }

        ctx.log.event("devices.stop_usage", { force });

        return { callId: result.callId };
    });

/** What became of one of these two calls: `null` until the computer answered or can no longer. */
export const getUsageAnswer = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ answer: v.optional(v.sensitive(v.string().max(MAX_DEVICE_OUTPUT_BYTES))), problem: v.optional(vUsageProblem) })))
    .query(async ({ args: { callId }, ctx }) => {
        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A device cannot be used while impersonating");
        }

        const row = await ctx.db.deviceUsageAnswers.findFirst({ where: { callId, userId: ctx.user.userId } });

        return row ? { ...(row.answer !== undefined && { answer: row.answer }), ...(row.problem !== undefined && { problem: row.problem }) } : null;
    });

/** The page has read the answer: nothing of it stays here. */
export const dropUsageAnswer = authMutation
    .use(rateLimit("devices/usage"))
    .input({ callId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { callId }, ctx }) => {
        const row = await ctx.db.deviceUsageAnswers.findFirst({ where: { callId, userId: ctx.user.userId } });

        if (row) {
            await ctx.db.delete("deviceUsageAnswers", row._id);
        }

        return null;
    });

/** An answer that nobody took (`lib/usage-end.ts`). */
export const dropLeftAnswer = internalMutation
    .input({ answerId: v.id("deviceUsageAnswers") })
    .output(v.null())
    .mutation(async ({ args: { answerId }, ctx }) => {
        const row = await ctx.db.deviceUsageAnswers.findFirst({ where: { _id: answerId } });

        if (row) {
            await ctx.db.delete("deviceUsageAnswers", row._id as Id<"deviceUsageAnswers">);
        }

        return null;
    });
