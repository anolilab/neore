/**
 * Where a worker that a coding agent on the person's computer starts may run (`acp/own-tools.ts#start_worker`): in the cloud, or on this computer with the
 * agent and the folder of the session that asks. The agent names no computer, agent or folder, so it reaches none it does not already work in.
 */
import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { isChildRunThread } from "../chat/lib/typed-chat-kind";
import { vHostRunnerRequest } from "../sub-agents/validators";
import { isHostRunThread } from "./lib/host-thread";
import { sessionOfThread } from "./lib/sessions";

/** `null` when workers are not for this chat: it is no chat of this person's agents, or a worker's or sub-agent's own, which starts none. */
export const workerPlace = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.union(vHostRunnerRequest, v.null()))
    .query(async ({ args: { threadId, userId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId);

        if (thread === null || thread.userId !== userId || !isHostRunThread(thread) || isChildRunThread(thread)) {
            return null;
        }

        const session = await sessionOfThread(ctx, threadId);

        return session !== null && session.userId === userId ? { agentKey: session.agentKey, deviceId: session.deviceId, folderId: session.folderId } : null;
    });
