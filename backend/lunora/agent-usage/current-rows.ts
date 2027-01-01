import type { Doc } from "../_generated/dataModel";
import type { UsageAgent } from "./validators";

/** The signed time up to which nothing a computer sent of `agent` counts. */
export const clearedUpToOf = (usage: Doc<"devices">["agentUsage"], agent: UsageAgent): number =>
    Math.max(usage?.clearedUpTo ?? 0, usage?.agentsClearedUpTo?.[agent] ?? 0);

/**
 * Which rows still count, for every reader. A row signed up to its computer's last switch-off, or up to when its agent was last taken off there, or of a
 * computer that was removed, is taken back and only waits for the job that deletes it (`erase.ts`). `devices` are all the person's.
 */
export const currentRowsOf = (devices: ReadonlyArray<Pick<Doc<"devices">, "_id" | "agentUsage">>) => {
    const usages = new Map(devices.map((device) => [device._id, device.agentUsage]));

    return (row: Pick<Doc<"agentUsageDaily">, "agent" | "deviceId" | "issuedAt">): boolean =>
        usages.has(row.deviceId) && row.issuedAt > clearedUpToOf(usages.get(row.deviceId), row.agent);
};
