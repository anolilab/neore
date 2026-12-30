/** What the usage page reads of a person's coding agents. It only reads: the reporting is switched on and off in the app's own window on the computer. */
import { v } from "lunorash/server";

import { MAX_DEVICES_PER_USER } from "../devices/lib/constants";
import { authQuery } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { isDayKey } from "../usage/activity-logic";
import { mergeComputers } from "./merge";
import { usageCountFields, vUsageAgent, vUsageOrigin } from "./validators";

/** Rows one read takes: about a year of three computers. */
export const READ_ROW_LIMIT = 4000;

/**
 * What the agents used from `fromDate` on, on all the caller's computers together or on one of them (`deviceId`): a row for each day, agent, model and origin,
 * newest day first. The same answers on several computers count once (`merge.ts`). `computers` are those that report, whichever one was asked for.
 */
export const getAgentUsage = authQuery
    .input({
        deviceId: v.optional(v.string().max(MAX_LENGTH.id)),
        fromDate: v.string().check(isDayKey, { message: "Expected a YYYY-MM-DD date", schema: { maxLength: 10, minLength: 10 } }),
    })
    .output(
        v.object({
            computers: v.array(v.object({ deviceId: v.string(), lastReportAt: v.number(), name: v.string() })),
            rows: v.array(
                v.object({
                    ...usageCountFields,
                    agent: vUsageAgent,
                    // The estimated costs that are known. With `costMissing` some have no price, and the sum is a floor.
                    costMicrodollars: v.number(),
                    costMissing: v.boolean(),
                    date: v.string(),
                    model: v.string(),
                    origin: vUsageOrigin,
                }),
            ),
            // There were more rows than one read takes: the oldest days are left out, each of them whole.
            truncated: v.boolean(),
        }),
    )
    .query(async ({ args: { deviceId, fromDate }, ctx }) => {
        const { userId } = ctx.user;
        const devices = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, orderBy: [{ createdAt: "asc" }], where: { userId } });
        const computers = devices.page.flatMap(({ _id, agentUsage, name }) =>
            agentUsage?.reportedAt === undefined
                ? []
                : [{ clearedUpTo: agentUsage.clearedUpTo ?? 0, deviceId: _id, lastReportAt: agentUsage.reportedAt, name }],
        );
        const wanted = computers.filter((computer) => deviceId === undefined || computer.deviceId === deviceId);
        const [only] = wanted;
        const { page: read } =
            only === undefined
                ? { page: [] }
                : await ctx.db.agentUsageDaily.findMany({
                      limit: READ_ROW_LIMIT + 1,
                      orderBy: [{ date: "desc" }],
                      where: { date: { gte: fromDate }, userId, ...(deviceId !== undefined && { deviceId: only.deviceId }) },
                  });
        const truncated = read.length > READ_ROW_LIMIT;
        // The oldest day of a cut read may be there in part, and a part of a day is a wrong number.
        const cutDay = truncated ? read.at(-1)?.date : undefined;
        const clearedUpTo = new Map(wanted.map((computer) => [computer.deviceId, computer.clearedUpTo]));
        // Rows of a computer that was switched off or removed may still wait for their deletion.
        const { conflicts, rows } = mergeComputers(read.filter((row) => row.date !== cutDay && row.issuedAt > (clearedUpTo.get(row.deviceId) ?? Infinity)));

        if (conflicts > 0) {
            console.warn(`[agent-usage] ${String(conflicts)} rows have another computer's check code and other counts: the higher ones are shown`);
        }

        return {
            computers: computers.map(({ deviceId: id, lastReportAt, name }) => {
                return { deviceId: id as string, lastReportAt, name };
            }),
            rows,
            truncated,
        };
    });
