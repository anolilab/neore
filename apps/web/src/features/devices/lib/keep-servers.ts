import type { Id } from "@neore/backend/dataModel";

import type { NativeSigned } from "@/lib/native/bridge";
import { getNativeShellServers, getNativeShellWakeReports, keepNativeShellServers, settleNativeShellWakeReport } from "@/lib/native/device-bridge";

/** Whether a server an agent started on this computer stays up between answers. */
export const KEEP_AGENT_SERVERS_FLAG = "keep-agent-servers";

interface Server {
    id: string;
    threadId: Id<"threads">;
}

/**
 * Asks the backend about the commands that run in the background here and may outlive their reply, and tells the computer which may go on: those that wake their
 * chat, and the servers where `keepsServers`. One whose chat was deleted, that was stopped, or that the backend cannot be asked about is not among them,
 * and ends after ten minutes without a read (`IDLE` in `jobs.rs`).
 */
export const keepServers = async (check: (servers: Server[]) => Promise<{ kept: string[] }>, keepsServers: boolean): Promise<void> => {
    const running = await getNativeShellServers();
    const servers = running
        .filter((server) => keepsServers || server.wake === true)
        .map(({ id, threadId }) => {
            return { id, threadId: threadId as Id<"threads"> };
        });

    if (servers.length === 0) {
        return;
    }

    const { kept } = await check(servers);

    await keepNativeShellServers(kept);
};

/**
 * Hands the backend the signed ends of the commands that wake their chat. The computer keeps one until the backend says it has taken it: a chat that is busy
 * is asked about again with the next beat.
 */
export const reportCommandEnds = async (report: (ended: NativeSigned) => Promise<{ settled: boolean }>): Promise<void> => {
    const reports = await getNativeShellWakeReports();

    await Promise.allSettled(
        reports.map(async ({ jobId, payload, signature }) => {
            const { settled } = await report({ payload, signature });

            if (settled) {
                await settleNativeShellWakeReport(jobId);
            }
        }),
    );
};
