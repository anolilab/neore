import type { NativeAgentQuota } from "@/lib/native/agent-quotas";
import { leftOfMeter } from "@/lib/native/agent-quotas";
import type { NativeDeviceStatus } from "@/lib/native/bridge";

const HOUR_MS = 60 * 60 * 1000;

/** The two limits the panel shows, by the agents' own name of them and by how long they are. */
const WINDOWS = [
    { id: "five_hour", key: "session", windowMs: 5 * HOUR_MS },
    { id: "seven_day", key: "week", windowMs: 7 * 24 * HOUR_MS },
] as const;

interface PlanLeft {
    key: (typeof WINDOWS)[number]["key"];
    /** 0 to 1. */
    left: number;
}

/**
 * What is left of the plan of the agent a chat runs, as this desktop app last heard it. Empty unless the agent runs on this computer or on a
 * server this app holds: on any other computer it may be signed in to another account, and this one's figures would not be its own.
 */
export const planLeftOf = (
    quotas: ReadonlyArray<NativeAgentQuota>,
    shell: NativeDeviceStatus | null | undefined,
    session: { agentKey: string; deviceId: string },
): PlanLeft[] => {
    const isThisComputer = shell?.deviceId === session.deviceId;

    if (!isThisComputer && shell?.hosts?.some((host) => host.deviceId === session.deviceId) !== true) {
        return [];
    }

    // The shell's own name of a report: which server (`null` for this computer) and which agent (`apps/desktop/src/acp/quota.ts#idOf`).
    const id = JSON.stringify([isThisComputer ? null : session.deviceId, session.agentKey]);
    const pools = quotas.find((quota) => quota.id === id)?.pools ?? [];
    // The plan's own pool, never the limit of a single model: that one can be all that is left once the plan's windows are over. An agent
    // that names no pool has only the one.
    const [only] = pools.length === 1 ? pools : [];
    const plan = pools.find((pool) => pool.id === "plan" || pool.id === "codex") ?? (only?.id === undefined ? only : undefined);

    return WINDOWS.flatMap((window) => {
        const meter = plan?.meters.find((candidate) => candidate.id === window.id) ?? plan?.meters.find((candidate) => candidate.windowMs === window.windowMs);
        const left = meter && leftOfMeter(meter);

        return left === undefined ? [] : [{ key: window.key, left }];
    });
};
