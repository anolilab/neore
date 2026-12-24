import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { subAgentParentOf } from "../bots/run-tool-selection";
import { SUB_AGENT_MAX_DEPTH } from "../sub-agents/logic";

/**
 * The project a run's chats belong to, read from the thread (never from a client): the thread's own, or for a sub-agent child the
 * project of the chain's lead thread, which the child does not carry itself. `null` = the chat is in no project; a thread that
 * cannot be read, or a chain deeper than a sub-agent can go, THROWS, so the caller can fail closed instead of reading "no project".
 * Runs where the thread lives (the owner's shard).
 */
export const readRunProjectId = async (ctx: QueryCtx, threadId: string): Promise<string | null> => {
    let next: string = threadId;

    // One thread per nesting level, as `readRunToolSelection` walks.
    for (let step = 0; step <= SUB_AGENT_MAX_DEPTH + 1; step += 1) {
        const normalized = ctx.db.normalizeId("threads", next);
        const thread = normalized ? await ctx.db.get("threads", normalized as Id<"threads">) : null;

        if (!thread) {
            throw new Error("The chat of a run could not be read.");
        }

        const childOf = next;
        const run = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_childThreadId", (q) => q.eq("childThreadId", childOf))
            .first();
        // A finished run's row is pruned after a while; the child's `subagent` link to its parent stays.
        const parent = run ? run.parentThreadId : await subAgentParentOf(ctx, thread._id);

        if (parent === undefined) {
            return thread.projectId ? String(thread.projectId) : null;
        }

        next = parent;
    }

    throw new Error("A sub-agent chain is deeper than it can go.");
};
