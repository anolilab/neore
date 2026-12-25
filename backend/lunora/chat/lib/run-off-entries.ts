import type { QueryCtx } from "../../_generated/server";
import { readRunLeadThread } from "../../projects/run-project";

/**
 * The entries a run in this chat leaves out (`threads.disabledConnectors`): the chat's own list and, for a sub-agent child, its lead
 * chat's too (the child's owner can open it and turn a server off there, and what the lead turned off holds for its children). Read on
 * the shard the chat lives on, by the run's tools (`chat/thread-servers.ts#getRunOffServers`) and by the MCP-app proxy
 * (`chat/tool-permissions.ts#threadModeForApp`). Throws for a chat it cannot read, which both answer with no external server, never as
 * "nothing turned off".
 */
export const readRunOffEntries = async (ctx: QueryCtx, threadId: string): Promise<string[]> => {
    const lead = await readRunLeadThread(ctx, threadId);
    const ownId = ctx.db.normalizeId("threads", threadId);
    const own = ownId !== null && ownId !== lead._id ? await ctx.db.get("threads", ownId) : null;

    return [...new Set([...(lead.disabledConnectors ?? []), ...(own?.disabledConnectors ?? [])])];
};
