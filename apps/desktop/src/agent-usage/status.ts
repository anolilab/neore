/** The switch for what coding agents used and the ticks under it, as the core has them (`engine/agent_usage.rs`). Nothing here keeps a copy of them. */
import type { DeviceCore } from "../device/types";
import type { UsageSource } from "./sources";

/** A deletion the backend has not confirmed. */
export interface Owed {
    deviceId: string;
    /** Null: everything the computer sent. */
    source: UsageSource | null;
}

export interface Status {
    deviceId: string | null;
    owed: Owed[];
    /** Null while it is off. */
    since: number | null;
    /** What is ticked, each with when it was; empty while the switch is off. */
    sources: Partial<Record<UsageSource, number>>;
}

export const statusOf = (core: Pick<DeviceCore, "agentUsageStatus">): Status => JSON.parse(core.agentUsageStatus()) as Status;

/** Which ticking of `source` it is; nothing the core did by itself changes it. */
export const keyOf = ({ deviceId, sources }: Status, source: UsageSource): string => JSON.stringify([deviceId, sources[source] ?? null]);

/** Whether the backend still has to delete rows of `source` that this computer sent: what is told meanwhile would go with them. */
export const isOwing = ({ deviceId, owed }: Status, source: UsageSource): boolean =>
    owed.some((one) => one.deviceId === deviceId && (one.source === null || one.source === source));
