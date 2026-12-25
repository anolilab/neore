/**
 * What the account tells the coding agent of a host thread (`lib/host-context-send.ts`), for the thread's owner to see: the names, kinds
 * and sizes of the rule files, skills and team notes, what was left out, and whether the agent holds it. Never the text. A plain read for
 * a panel the person opens: it reads the skills whole.
 */
import { LunoraError, v } from "lunorash/server";

import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { previewGuidance } from "./lib/host-context-send";
import { ownHostThread } from "./lib/host-thread";
import { sessionOfThread } from "./lib/sessions";

const vKind = v.union(v.literal("rule_file"), v.literal("rule_list"), v.literal("skill"), v.literal("team_note"));

export const previewHostContext = authQuery
    .input({ threadId: v.id("threads") })
    .output(
        v.union(
            v.null(),
            v.object({
                deliveredAt: v.optional(v.number()),
                entries: v.array(v.object({ bytes: v.number(), kind: vKind, name: v.string() })),
                omitted: v.array(v.object({ bytes: v.number(), kind: vKind, name: v.string(), reason: v.union(v.literal("pattern"), v.literal("size")) })),
                state: v.union(
                    v.literal("current"),
                    v.literal("empty"),
                    v.literal("off"),
                    v.literal("other_projects"),
                    v.literal("pending"),
                    v.literal("too_large"),
                    v.literal("withdrawn"),
                ),
            }),
        ),
    )
    .query(async ({ args: { threadId }, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        // Its guidance is sent to nobody but the account holder's own computer; the list of it is theirs too.
        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Account guidance cannot be viewed while impersonating");
        }

        const thread = await ownHostThread(ctx, threadId, userId);

        // One answer for a missing chat, someone else's, a cloud chat and a locked one: the panel shows nothing.
        if (!thread || isThreadLocked(thread)) {
            return null;
        }

        const session = await sessionOfThread(ctx, threadId);
        const device = session && (await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } }));

        return session && device ? await previewGuidance(ctx, { device, session, thread, userId }, ctx.now) : null;
    });
