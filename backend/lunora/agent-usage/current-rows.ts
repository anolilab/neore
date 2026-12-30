import type { Doc } from "../_generated/dataModel";

/**
 * Which rows still count, for every reader. A row signed up to its computer's last switch-off, or of a computer that was removed, is taken back and only waits
 * for the job that deletes it (`erase.ts`). `devices` are all the person's.
 */
export const currentRowsOf = (devices: ReadonlyArray<Pick<Doc<"devices">, "_id" | "agentUsage">>) => {
    const clearedUpTo = new Map(devices.map((device) => [device._id, device.agentUsage?.clearedUpTo ?? 0]));

    return (row: Pick<Doc<"agentUsageDaily">, "deviceId" | "issuedAt">): boolean => row.issuedAt > (clearedUpTo.get(row.deviceId) ?? Infinity);
};
