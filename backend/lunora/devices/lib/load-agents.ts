/**
 * The coding agent named beside a load warning (`load.ts`). The computer names its session; the row keeps the chat that
 * session belongs to, and `listDevices` shows the chat's title only while it is still the owner's chat, never a locked
 * chat's. With it goes the reply that ran when the computer reported, the only one a Stop beside the warning may end.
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
type LoadColumns = Pick<Doc<"devices">, "loadAgents" | "loadReportedAt" | "loadWarnings">;
type ShownAgent = StoredAgent & { isLocked?: true; streamId?: Id<"persistentStreams">; title?: string };

/** What the device row keeps of a report's agents: one whose session has no chat here, or whose chat has moved on to a newer session, is left out. */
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
        const session = await sessionOfDevice(ctx, { deviceId: device._id, hostSessionId: sessionId, userId: device.userId });

        if (session === undefined) {
            return undefined;
        }

        const newest = await sessionOfThread(ctx, session.threadId);

        return newest?._id === session._id ? { agentName, amount, threadId: session.threadId } : undefined;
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

/**
 * The reply of the named chat that already ran when the computer reported. One that began later, or runs on a session
 * opened later or on another computer, is not what was measured.
 */
const measuredReply = async (
    ctx: Pick<QueryCtx, "db">,
    threadId: Id<"threads">,
    { deviceId, reportedAt }: { deviceId: Id<"devices">; reportedAt: number },
): Promise<Id<"persistentStreams"> | undefined> => {
    const [session, stream] = await Promise.all([sessionOfThread(ctx, threadId), liveHostStream(ctx, threadId)]);
    const isMeasured = session?.deviceId === deviceId && session._creationTime <= reportedAt && stream !== null && stream._creationTime <= reportedAt;

    return isMeasured ? stream._id : undefined;
};

/** The `load` of a device view. */
export const loadView = async (ctx: Pick<QueryCtx, "db">, userId: string, device: LoadColumns & Pick<Doc<"devices">, "_id">) => {
    const { loadAgents, loadReportedAt, loadWarnings } = device;

    if (loadWarnings === undefined || loadReportedAt === undefined) {
        return undefined;
    }

    const shown = async (agent: StoredAgent | undefined): Promise<ShownAgent | undefined> => {
        const thread = agent === undefined ? null : await ownHostThread(ctx, agent.threadId, userId);

        if (agent === undefined || thread === null) {
            return undefined;
        }

        const streamId = await measuredReply(ctx, agent.threadId, { deviceId: device._id, reportedAt: loadReportedAt });

        return {
            ...agent,
            ...(streamId !== undefined && { streamId }),
            // Judged at each read: a lock can come after the report.
            ...(isThreadLocked(thread) ? { isLocked: true as const } : thread.title !== undefined && { title: thread.title }),
        };
    };
    const [cpu, memory] = await Promise.all([shown(loadAgents?.highCpu), shown(loadAgents?.lowMemory)]);

    return {
        ...loadWarnings,
        reportedAt: loadReportedAt,
        ...(cpu !== undefined && { highCpuAgent: cpu }),
        ...(memory !== undefined && { lowMemoryAgent: memory }),
    };
};
