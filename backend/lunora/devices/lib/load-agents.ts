/**
 * The coding agent named beside a load warning (`load.ts`). The computer names its session; the row keeps the chat that
 * session belongs to, and `listDevices` shows the chat's title only while it is still the owner's chat, never a locked
 * chat's. It also keeps the turn the computer measured: the only one a Stop beside the warning may end.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { ownHostThread, sessionOfDevice } from "../../acp/lib/host-thread";
import { sessionOfThread } from "../../acp/lib/sessions";
import { liveHostStream } from "../../acp/lib/waiting-requests";
import { isThreadLocked } from "../../lib/thread-lock";
import type { LoadReport, ReportedLoadAgent } from "./load";

type StoredAgents = NonNullable<Doc<"devices">["loadAgents"]>;
type StoredAgent = NonNullable<StoredAgents["lowMemory"]>;
type StoredTurns = NonNullable<Doc<"devices">["loadAgentTurns"]>;
type LoadColumns = Pick<Doc<"devices">, "loadAgents" | "loadAgentTurns" | "loadReportedAt" | "loadWarnings">;
type ShownAgent = StoredAgent & { isLocked?: true; streamId?: Id<"persistentStreams">; title?: string };

/** What the device row keeps of a report's agents: one whose session has no chat here, or whose chat has moved on to a newer session, is left out. */
const storedAgents = async (
    ctx: Pick<QueryCtx, "db">,
    device: Pick<Doc<"devices">, "_id" | "userId">,
    { highCpuAgent, lowMemoryAgent }: LoadReport,
): Promise<{ agents?: StoredAgents; turns?: StoredTurns }> => {
    const stored = async (reported: ReportedLoadAgent | undefined): Promise<(StoredAgent & { turn?: string }) | undefined> => {
        if (reported === undefined) {
            return undefined;
        }

        const { agentName, amount, sessionId, turn } = reported;
        const session = await sessionOfDevice(ctx, { deviceId: device._id, hostSessionId: sessionId, userId: device.userId });

        if (session === undefined) {
            return undefined;
        }

        const newest = await sessionOfThread(ctx, session.threadId);

        return newest?._id === session._id ? { agentName, amount, threadId: session.threadId, ...(turn !== undefined && { turn }) } : undefined;
    };
    const found = await Promise.all([stored(highCpuAgent), stored(lowMemoryAgent)]);
    const agents: StoredAgents = {};
    const turns: StoredTurns = {};

    for (const [index, warning] of (["highCpu", "lowMemory"] as const).entries()) {
        const agent = found[index];

        if (agent !== undefined) {
            const { turn, ...kept } = agent;

            agents[warning] = kept;

            if (turn !== undefined) {
                turns[warning] = turn;
            }
        }
    }

    return { ...(Object.keys(agents).length > 0 && { agents }), ...(Object.keys(turns).length > 0 && { turns }) };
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
    const { agents, turns } = report === undefined ? {} : await storedAgents(ctx, device, report);
    let change: LoadColumns = {};

    if (report !== undefined) {
        change = { loadReportedAt: now, loadWarnings: report.warnings };
    } else if (device.loadWarnings !== undefined) {
        change = { loadReportedAt: undefined, loadWarnings: undefined };
    }

    return {
        ...change,
        ...((agents !== undefined || device.loadAgents !== undefined) && { loadAgents: agents }),
        ...((turns !== undefined || device.loadAgentTurns !== undefined) && { loadAgentTurns: turns }),
    };
};

/** The reply of the named chat that runs now, when it is the turn the computer measured. */
const measuredReply = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, turn: string | undefined): Promise<Id<"persistentStreams"> | undefined> => {
    if (turn === undefined) {
        return undefined;
    }

    const stream = await liveHostStream(ctx, threadId);

    return stream?.hostTurnId?.startsWith(turn) === true ? stream._id : undefined;
};

/** The `load` of a device view. */
export const loadView = async (ctx: Pick<QueryCtx, "db">, userId: string, device: LoadColumns) => {
    const { loadAgents, loadAgentTurns, loadReportedAt, loadWarnings } = device;

    if (loadWarnings === undefined || loadReportedAt === undefined) {
        return undefined;
    }

    const shown = async (agent: StoredAgent | undefined, turn: string | undefined): Promise<ShownAgent | undefined> => {
        const thread = agent === undefined ? null : await ownHostThread(ctx, agent.threadId, userId);

        if (agent === undefined || thread === null) {
            return undefined;
        }

        const streamId = await measuredReply(ctx, agent.threadId, turn);

        return {
            ...agent,
            ...(streamId !== undefined && { streamId }),
            // Judged at each read: a lock can come after the report.
            ...(isThreadLocked(thread) ? { isLocked: true as const } : thread.title !== undefined && { title: thread.title }),
        };
    };
    const [cpu, memory] = await Promise.all([shown(loadAgents?.highCpu, loadAgentTurns?.highCpu), shown(loadAgents?.lowMemory, loadAgentTurns?.lowMemory)]);

    return {
        ...loadWarnings,
        reportedAt: loadReportedAt,
        ...(cpu !== undefined && { highCpuAgent: cpu }),
        ...(memory !== undefined && { lowMemoryAgent: memory }),
    };
};
