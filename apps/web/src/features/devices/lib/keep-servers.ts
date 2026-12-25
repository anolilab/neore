import type { Id } from "@neore/backend/dataModel";

import { getNativeShellServers, keepNativeShellServers } from "@/lib/native/device-bridge";

/** Whether a server an agent started on this computer stays up between answers. */
export const KEEP_AGENT_SERVERS_FLAG = "keep-agent-servers";

interface Server {
    id: string;
    threadId: Id<"threads">;
}

/**
 * Asks the backend about the servers that run in the background here, and tells the computer which may go on. One whose chat was deleted, that was stopped,
 * or that the backend cannot be asked about is not among them, and ends after ten minutes without a read (`IDLE` in `jobs.rs`).
 */
export const keepServers = async (check: (servers: Server[]) => Promise<{ kept: string[] }>): Promise<void> => {
    const servers = (await getNativeShellServers()) as Server[];

    if (servers.length === 0) {
        return;
    }

    const { kept } = await check(servers);

    await keepNativeShellServers(kept);
};
