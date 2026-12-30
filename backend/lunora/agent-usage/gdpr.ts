/** Erasure, export and retention of `agentUsageDaily`. A removed or switched off computer's rows go through `erase.ts`. */
import { v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { MAX_DEVICES_PER_USER } from "../devices/lib/constants";
import { pickFields } from "../gdpr/records-export";
import { MAX_LENGTH } from "../lib/validators";
import { currentRowsOf } from "./current-rows";

const ERASE_BATCH = 500;

/** Rows one page of the export holds: numbers only, about 300 bytes each. */
const EXPORT_PAGE = 500;

/** Account deletion ("delete-user-agent-usage"): one batch of the person's rows, `hasMore` while any may be left. */
export const deleteUserAgentUsage = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const { page } = await ctx.db.agentUsageDaily.findMany({ consistency: "primary", limit: ERASE_BATCH, where: { userId } });

        for (const row of page) {
            await ctx.db.delete("agentUsageDaily", row._id);
        }

        return { hasMore: page.length >= ERASE_BATCH };
    });

/** One page of the person's rows for the export's records (`gdpr/records-section.ts`), newest day first, each with its computer's name. */
export const collectAgentUsageForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const [devices, page] = await Promise.all([
            ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, where: { userId } }),
            ctx.db.agentUsageDaily.findMany({
                ...(cursor !== undefined && cursor !== null && { cursor }),
                limit: EXPORT_PAGE,
                orderBy: [{ date: "desc" }],
                where: { userId },
            }),
        ]);
        const names = new Map(devices.page.map((device) => [device._id, device.name]));

        return {
            cursor: page.isDone ? null : (page.continueCursor ?? null),
            rows: page.page.filter(currentRowsOf(devices.page)).map((row) => {
                return {
                    computer: names.get(row.deviceId),
                    // Not `checkCode`: a hash that says nothing without the computer's own logs.
                    ...pickFields(row, [
                        "date",
                        "agent",
                        "model",
                        "origin",
                        "answers",
                        "input",
                        "cacheRead",
                        "cacheWrite5m",
                        "cacheWrite1h",
                        "output",
                        "reasoning",
                        "costMicrodollars",
                    ]),
                };
            }),
        };
    });

/** Retention (`gdpr/retention.ts`): one batch of rows dated before `cutoffDate` (YYYY-MM-DD). Returns how many were deleted. */
export const pruneAgentUsageBefore = async (ctx: MutationCtx, cutoffDate: string, limit: number): Promise<number> => {
    const { page } = await ctx.db.agentUsageDaily.findMany({ limit, orderBy: [{ date: "asc" }], where: { date: { lt: cutoffDate } } });

    for (const row of page) {
        await ctx.db.delete("agentUsageDaily", row._id);
    }

    return page.length;
};
