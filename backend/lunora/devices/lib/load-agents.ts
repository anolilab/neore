/**
 * The coding agent named beside a load warning (`load.ts`). The computer names its session; the row keeps the chat that
 * session belongs to, and `listDevices` shows the chat's title only while it is still the owner's chat, never a locked
 * chat's.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { ownHostThread, threadOfDeviceSession } from "../../acp/lib/host-thread";
import { isThreadLocked } from "../../lib/thread-lock";
import type { LoadReport, ReportedLoadAgent } from "./load";

type StoredAgents = NonNullable<Doc<"devices">["loadAgents"]>;
type StoredAgent = NonNullable<StoredAgents["lowMemory"]>;
type LoadColumns = Pick<Doc<"devices">, "loadAgents" | "loadReportedAt" | "loadWarnings">;

/** What the device row keeps of a report's agents: one whose session has no chat here is left out. */
const storedAgents = async (
    ctx: Pick<QueryCtx, "db">,
    device: Pick<Doc<"devices">, "_id" | "userId">,
    { highCpuAgent, lowMemoryAgent }: LoadReport,
): Promise<StoredAgents | undefined> => {
    const stored = async (reported: ReportedLoadAgent | undefined): Promise<StoredAgent | undefined> => {
        if (reported === undefined) {
            return undefined;
        }

        const { agentName, amount, sessionId } = reported;
        const threadId = await threadOfDeviceSession(ctx, { deviceId: device._id, hostSessionId: sessionId, userId: device.userId });

        return threadId === undefined ? undefined : { agentName, amount, threadId };
    };
    const [highCpu, lowMemory] = await Promise.all([stored(highCpuAgent), stored(lowMemoryAgent)]);

    return highCpu === undefined && lowMemory === undefined
        ? undefined
        : { ...(highCpu !== undefined && { highCpu }), ...(lowMemory !== undefined && { lowMemory }) };
};

/**
 * What a heartbeat changes of a device row. Warnings and agents are only ever those of the latest beat. `undefined`
 * removes a column, and is passed only when there is one to remove, so an ordinary beat stays a plain patch.
 */
export const loadChangeOf = async (
    ctx: Pick<QueryCtx, "db">,
    device: LoadColumns & Pick<Doc<"devices">, "_id" | "userId">,
    report: LoadReport | undefined,
    now: number,
): Promise<LoadColumns> => {
    const agents = report === undefined ? undefined : await storedAgents(ctx, device, report);
    let change: LoadColumns = {};

    if (report !== undefined) {
        change = { loadReportedAt: now, loadWarnings: report.warnings };
    } else if (device.loadWarnings !== undefined) {
        change = { loadReportedAt: undefined, loadWarnings: undefined };
    }

    return { ...change, ...((agents !== undefined || device.loadAgents !== undefined) && { loadAgents: agents }) };
};

/** The `load` of a device view. */
export const loadView = async (ctx: Pick<QueryCtx, "db">, userId: string, device: LoadColumns) => {
    const { loadAgents, loadReportedAt, loadWarnings } = device;

    if (loadWarnings === undefined || loadReportedAt === undefined) {
        return undefined;
    }

    const shown = async (agent: StoredAgent | undefined): Promise<(StoredAgent & { isLocked?: true; title?: string }) | undefined> => {
        const thread = agent === undefined ? null : await ownHostThread(ctx, agent.threadId, userId);

        if (agent === undefined || thread === null) {
            return undefined;
        }

        // Judged at each read: a lock can come after the report.
        return isThreadLocked(thread) ? { ...agent, isLocked: true as const } : { ...agent, ...(thread.title !== undefined && { title: thread.title }) };
    };
    const [cpu, memory] = await Promise.all([shown(loadAgents?.highCpu), shown(loadAgents?.lowMemory)]);

    return {
        ...loadWarnings,
        reportedAt: loadReportedAt,
        ...(cpu !== undefined && { highCpuAgent: cpu }),
        ...(memory !== undefined && { lowMemoryAgent: memory }),
    };
};
