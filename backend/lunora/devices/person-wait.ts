/**
 * A chat whose background command waits for the person (`chat/tools/wait-for-person.ts`): `threads.inputNeededUntil`, the time by which
 * every command it has running will have ended. A time and not a flag, so a computer that goes away without a word leaves no chat
 * asking for its owner for good. Removed as soon as the last command ends or is stopped (`lib/jobs.ts`).
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { setInputNeeded } from "../agent/table-writes";
import { MAX_LENGTH } from "../lib/validators";
import { notifyQuietly } from "../notifications/notify";
import { runningCommandsEnd } from "./lib/jobs";

export const setPersonWait = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id), waiting: v.boolean() })
    .output(v.object({ status: v.union(v.literal("done"), v.literal("marked"), v.literal("no_command"), v.literal("not_allowed")) }))
    .mutation(async ({ args: { threadId, userId, waiting }, ctx }) => {
        const id = ctx.db.normalizeId("threads", threadId) as Id<"threads"> | null;
        const thread = id ? await ctx.db.threads.findFirst({ where: { _id: id, userId } }) : null;

        if (!id || !thread || thread.deleted || thread.deletingAt !== undefined) {
            return { status: "not_allowed" as const };
        }

        if (!waiting) {
            await setInputNeeded(ctx.db, id, undefined);

            return { status: "done" as const };
        }

        const until = await runningCommandsEnd(ctx, id, ctx.now);

        if (until === undefined) {
            return { status: "no_command" as const };
        }

        // Marked already: the same wait, or a second command's. The owner was told, and is not told again until it is cleared.
        const wasMarked = (thread.inputNeededUntil ?? 0) > ctx.now;

        await setInputNeeded(ctx.db, id, until);

        if (!wasMarked) {
            await notifyQuietly(ctx, {
                dedupeKey: `input_needed:${threadId}:${String(ctx.now)}`,
                link: `/chat/${threadId}`,
                title: thread.title ?? "Chat",
                type: "input_needed",
                userId,
            });
        }

        ctx.log.event("devices.person_wait", { alerted: !wasMarked });

        return { status: "marked" as const };
    });
