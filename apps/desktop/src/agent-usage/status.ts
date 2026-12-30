/** The switch for what coding agents used, as the core has it (`engine/agent_usage.rs`). Nothing here keeps a copy of it. */
import type { DeviceCore } from "../device/types";

export interface Status {
    deviceId: string | null;
    /** The computers whose deletion the backend has not confirmed. */
    owed: string[];
    /** Null while it is off. */
    since: number | null;
}

export const statusOf = (core: Pick<DeviceCore, "agentUsageStatus">): Status => JSON.parse(core.agentUsageStatus()) as Status;

/** Which switching on it is; nothing the core did by itself changes it. */
export const keyOf = ({ deviceId, since }: Status): string => JSON.stringify([deviceId, since]);
