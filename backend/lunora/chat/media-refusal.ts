/**
 * A media run `/chat/media` refuses AFTER `/chat/start` saved its prompt (the referenced message deleted in between, the prompt-safety
 * screen, the daily limit, the reference recheck, a queue that took no job) leaves a saved prompt with no reply: the web shows the
 * refusal in the session, but a reload showed a prompt that nothing answered. `failMediaPrompt` writes the failed reply a job would have
 * written for it, so the chat shows the failure and offers Retry as it does for any run that failed.
 *
 * Idempotent per prompt, and never over a reply: it writes only when the prompt has none. A second refusal of the same prompt, a retry
 * (which answers the prompt through the same row path) refused again, and a prompt a run did answer (a regenerate beside an earlier reply)
 * add no row. Nothing is charged or queued for it. The route calls it only after the write gate and the author/owner check, so the row
 * is one the caller could have caused; the checks here (the prompt is a user message of this thread, the thread takes writes) are the
 * mutation's own.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { addMessagesHandler } from "../agent/messages";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";

/** The longest refusal text kept on the reply. */
const MAX_REFUSAL_CHARS = 500;

export const failMediaPrompt = internalMutation
    .input({
        /** The reason, in the words the web shows for the refusal. */
        error: v.string().max(MAX_REFUSAL_CHARS),
        /** What the run was for, for the reply's text: "Image", "Audio" or "Video". */
        label: v.string().max(MAX_LENGTH.short),
        model: v.string().max(MAX_LENGTH.short),
        promptMessageId: v.id("messages"),
        threadId: v.id("threads"),
    })
    .output(v.boolean())
    .mutation(async ({ args: { error, label, model, promptMessageId, threadId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId);

        // A chat that is gone or locked takes no text now (the route refused a locked one before it got here).
        if (!thread || thread.deleted === true || isThreadLocked(thread)) {
            return false;
        }

        const prompt = await ctx.db.get("messages", promptMessageId);

        if (!prompt || prompt.threadId !== threadId || (prompt.message as { role?: string } | undefined)?.role !== "user") {
            return false;
        }

        // Already answered: by a run, by an earlier refusal, or by a reply of another branch of the same turn.
        const sameTurn = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId).eq("order", prompt.order))
            .collect();

        if (sameTurn.some((row) => row._id !== prompt._id && (row.message as { role?: string } | undefined)?.role !== "user")) {
            return false;
        }

        const children = await ctx.db
            .query("messages")
            .withIndex("by_threadId_parentMessageId", (q) => q.eq("threadId", threadId).eq("parentMessageId", promptMessageId))
            .take(1);

        if (children.length > 0) {
            return false;
        }

        const text = `*${label} generation failed: ${error}*`;

        await addMessagesHandler(ctx, {
            messages: [{ error, message: { content: [{ text, type: "text" }], role: "assistant" }, model, status: "failed" }],
            promptMessageId,
            threadId,
        });

        return true;
    });
