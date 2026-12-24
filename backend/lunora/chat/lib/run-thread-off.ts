/**
 * What the servers a person turned off for the run's chat leave of the run's servers (`chat/thread-servers.ts`).
 *
 * Applied where a run's tools are built (`buildAgentTools`), with the person's own choice for the project, BEFORE any server is
 * connected or any token is obtained or refreshed. The chat is read server-side, never from a client. It only narrows.
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { toolsLogger } from "../../lib/logger";
import type { ThreadOffFilter } from "./thread-server-off";
import { EVERYTHING_OFF, NOTHING_OFF, threadOffFilter } from "./thread-server-off";

/**
 * The filter for the chat a run is in. A run in no chat makes no read. Never rejects: a failed read is {@link EVERYTHING_OFF}, so a
 * server the person turned off is never used because a read failed.
 */
export const readRunThreadOffServers = async (ctx: Pick<ActionCtx, "runQuery">, threadId: string | undefined): Promise<ThreadOffFilter> => {
    if (threadId === undefined) {
        return NOTHING_OFF;
    }

    try {
        const entries = await ctx.runQuery(internal.chat.thread_servers.getRunOffServers, { threadId });

        if (!Array.isArray(entries)) {
            throw new TypeError("The servers turned off were not a list.");
        }

        return threadOffFilter(entries);
    } catch (error: unknown) {
        // No name in the log: only that the read failed.
        toolsLogger.warn("[TOOLS] Servers turned off for the chat unavailable, offering no external servers:", error);

        return EVERYTHING_OFF;
    }
};
