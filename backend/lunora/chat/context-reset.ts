/**
 * `/clear`: starts a fresh model context in the same thread. The rows stay in the thread. A context reset row marks
 * where the model's context starts again (`agent/context-reset.ts`), so nothing before it is sent. On a coding agent's
 * thread the agent gets a new session in the same thread instead (`acp/switch.ts#clearHostSession`).
 *
 * The action gates the call and picks the runner; the writes are internal mutations.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { leafRowOf } from "../agent/agent-switch";
import { refreshContextResetPointer } from "../agent/context-reset";
import { patchThread } from "../agent/table-writes";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { clearContextRowHandler } from "./lib/clear-context-row";
import { throwUnlessGranted } from "./lib/thread-gate";

export const clearContextRow = internalMutation
    .input({
        clientId: v.string().max(MAX_LENGTH.id),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ messageId: v.string() }))
    .mutation(async ({ args, ctx }) => await clearContextRowHandler(ctx, args));

/** A fork copied a context reset (`/clear`): the copy is marked too, so its context is cut at the reset as the source's is. */
export const markForkedContextReset = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        await patchThread(ctx.db, args.threadId, { hasContextReset: true });

        // The copy's active path ends at its leaf: its pointer is the reset on that path, which the copy carries.
        const thread = await ctx.db.get("threads", args.threadId);
        const leaf = thread ? await leafRowOf(ctx, thread) : null;

        if (leaf) {
            await refreshContextResetPointer(ctx, args.threadId, leaf._id);
        }

        return true;
    });

/**
 * A fork of a chat that handed its earlier conversation over (`agent-switch`): the copy keeps the handoff, since the
 * quoted conversation is in its history and no quick approval may read that history as untainted.
 */
export const markForkedHandoff = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await patchThread(ctx.db, args.threadId, { hasHandoff: true });

        return null;
    });

export const clearContext = authAction
    .use(rateLimit("chat/update"))
    .input({
        /** One id per click: the coding-agent path keys its new session on it, so a repeated delivery makes no second one. */
        clientId: v.string().max(MAX_LENGTH.id),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ hostSession: v.boolean(), messageId: v.string() }))
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const gate = await ctx.runQuery(internal.chat.functions.gateThreadAction, {
            level: "write",
            threadId: args.threadId,
            unlockProof: args.unlockProof,
            userId,
        });

        throwUnlessGranted(gate.outcome, "Access denied to this thread");

        const hostSession = await ctx.runQuery(internal.acp.switch.isHostSwitchSource, { threadId: args.threadId });
        const result = hostSession
            ? await ctx.runMutation(internal.acp.switch.clearHostSession, {
                  clientId: args.clientId,
                  organizationId: ctx.user.activeOrganization?.id,
                  threadId: args.threadId,
                  unlockProof: args.unlockProof,
                  userId,
              })
            : await ctx.runMutation(internal.chat.context_reset.clearContextRow, {
                  clientId: args.clientId,
                  threadId: args.threadId,
                  unlockProof: args.unlockProof,
                  userId,
              });

        ctx.log.event("chat.clear_context", { hostSession, threadId: args.threadId });

        return { hostSession, messageId: result.messageId };
    });
