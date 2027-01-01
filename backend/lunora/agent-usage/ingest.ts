/**
 * What a computer's signed post about its coding agents does on its owner's shard (`http.ts`). An internal mutation runs without row-level security, so the
 * device is read again here and every row is written and deleted under its own id and its owner's: a post can touch no other computer's rows.
 *
 * Posts of one computer are ordered by their signed time (`devices.agentUsage.issuedAt`). One older than the last accepted is refused, so a delayed or
 * repeated post never brings back a day's old numbers, nor any row after the person switched the reporting off.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { verifyDeviceRequest } from "../acp/lib/verify-device";
import { isDesktopApp, recordFirstSignedUse } from "../devices/lib/state";
import { retentionExpiryOf, USAGE_DAILY_RETENTION_DAYS } from "../gdpr/retention";
import { checkRateLimit } from "../lib/rate-limiter";
import { readPersonTimeZone } from "../lib/schedule-zone";
import { noteRetentionWake } from "../lib/shard-housekeeping";
import { MAX_LENGTH } from "../lib/validators";
import { addDays, usageDayOf } from "../usage/activity-logic";
import { deletionUnderwayOnPrimary } from "../usage/gdpr";
import { clearedUpToOf } from "./current-rows";
import { eraseComputerRows } from "./erase";
import { vUsageAgent, vUsageDay } from "./validators";

/** Verifies a signed post: the device is live and the payload names it, under the `agent_usage` domain and a fresh time. */
export const verifyAgentUsagePost = internalQuery
    .input({ deviceId: v.string().max(MAX_LENGTH.id), now: v.number(), payload: v.string().max(MAX_LENGTH.document), signature: v.string().max(128) })
    .output(v.union(v.null(), v.object({ userId: v.string() })))
    .query(async ({ args, ctx }) => {
        const verified = await verifyDeviceRequest(ctx, { ...args, domain: "agent_usage" });

        return verified ? { userId: verified.userId } : null;
    });

const vRefused = v.object({ outcome: v.union(v.literal("limited"), v.literal("refused"), v.literal("stale")) });

type Refused = Infer<typeof vRefused>;

/**
 * The device a verified post comes from, or why nothing is written for it: it is gone, or is not the desktop app itself (a server over SSH, a machine paired by
 * code and a browser have no window to switch the reporting on in), or it posted too often.
 */
const admit = async (ctx: MutationCtx, id: string, limit: "hosts/agent-usage" | "hosts/agent-usage-clear"): Promise<Doc<"devices"> | Refused> => {
    const deviceId = ctx.db.normalizeId("devices", id);
    const device = deviceId ? await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: deviceId } }) : null;

    if (!device?.encryptedSecret || !isDesktopApp(device)) {
        return { outcome: "refused" };
    }

    await recordFirstSignedUse(ctx, device, ctx.now);

    // Keyed by the VERIFIED device, so a forged post cannot spend a victim's budget.
    const limited = await checkRateLimit(ctx, limit, { key: id });

    return limited.ok ? device : { outcome: "limited" };
};

/**
 * How many days back a day without rows is taken. The agents delete their old logs, so a computer that finds nothing of an older day has most likely lost its
 * logs, and the day it told of before stays.
 */
const EMPTY_DAYS_BACK = 14;

const vRecorded = v.union(
    v.object({ outcome: v.union(v.literal("out_of_range"), v.literal("stored")) }),
    // The days were not cut in the account's time zone: which one that is.
    v.object({ outcome: v.literal("time_zone"), timeZone: v.string() }),
    vRefused,
);

/** Replaces each day of the post whole for this computer and `agents`: a repeat never adds, and a day without rows is cleared. All of the post or nothing. */
export const recordAgentUsage = internalMutation
    .input({
        agents: v.array(vUsageAgent),
        days: v.array(vUsageDay),
        deviceId: v.string().max(MAX_LENGTH.id),
        issuedAt: v.number(),
        timeZone: v.string().max(MAX_LENGTH.id),
    })
    .output(vRecorded)
    .mutation(async ({ args: { agents, days, deviceId, issuedAt, timeZone }, ctx }): Promise<Infer<typeof vRecorded>> => {
        const device = await admit(ctx, deviceId, "hosts/agent-usage");

        if ("outcome" in device) {
            return device;
        }

        const { _id, agentUsage: last, userId } = device;

        // Asked for a report alone: what was sent can be taken back whatever becomes of the account, also after a deletion that failed.
        if (await deletionUnderwayOnPrimary(ctx, userId)) {
            return { outcome: "refused" };
        }

        if (last !== undefined && (issuedAt < last.issuedAt || agents.some((agent) => issuedAt <= clearedUpToOf(last, agent)))) {
            return { outcome: "stale" };
        }

        // The zone the rest of the usage page cuts days in, UTC when the person set none.
        const zone = (await readPersonTimeZone(ctx, userId)) ?? "UTC";

        if (timeZone !== zone) {
            return { outcome: "time_zone", timeZone: zone };
        }

        const today = usageDayOf(ctx.now, zone);
        const first = addDays(today, -USAGE_DAILY_RETENTION_DAYS);
        const tomorrow = addDays(today, 1);
        const firstEmpty = addDays(today, -EMPTY_DAYS_BACK);

        if (days.some(({ date, rows }) => date > tomorrow || date < (rows.length === 0 ? firstEmpty : first))) {
            return { outcome: "out_of_range" };
        }

        for (const { date, rows } of days) {
            const before = await ctx.db
                .query("agentUsageDaily")
                .withIndex("by_user_device_date", (q) => q.eq("userId", userId).eq("deviceId", _id).eq("date", date))
                .collect();

            for (const row of before) {
                if (agents.includes(row.agent)) {
                    await ctx.db.delete("agentUsageDaily", row._id);
                }
            }

            for (const row of rows) {
                await ctx.db.insert("agentUsageDaily", { ...row, date, deviceId: _id, issuedAt, userId });
            }
        }

        await ctx.db.patch("devices", _id, {
            agentUsage: { ...last, issuedAt, reportedAt: ctx.now },
        });

        const [usageDate] = days
            .filter(({ rows }) => rows.length > 0)
            .map(({ date }) => date)
            .toSorted((a, b) => a.localeCompare(b));
        const expiresAt = usageDate === undefined ? undefined : retentionExpiryOf({ usageDate });

        if (expiresAt !== undefined) {
            await noteRetentionWake(ctx, expiresAt);
        }

        return { outcome: "stored" };
    });

/** The person switched the reporting off at the computer, or took `agents` off it: those rows go, and no reader shows them from here on. */
export const clearAgentUsage = internalMutation
    .input({ agents: v.optional(v.array(vUsageAgent)), deviceId: v.string().max(MAX_LENGTH.id), issuedAt: v.number() })
    .output(v.union(v.object({ outcome: v.literal("cleared") }), vRefused))
    .mutation(async ({ args: { agents, deviceId, issuedAt }, ctx }) => {
        // A limit of its own: a computer that has spent its reports can still take them back.
        const device = await admit(ctx, deviceId, "hosts/agent-usage-clear");

        if ("outcome" in device) {
            return device;
        }

        if (device.agentUsage !== undefined && issuedAt < device.agentUsage.issuedAt) {
            return { outcome: "stale" as const };
        }

        await ctx.db.patch("devices", device._id, {
            agentUsage:
                agents === undefined
                    ? { clearedUpTo: issuedAt, issuedAt }
                    : {
                          ...device.agentUsage,
                          agentsClearedUpTo: { ...device.agentUsage?.agentsClearedUpTo, ...Object.fromEntries(agents.map((agent) => [agent, issuedAt])) },
                          issuedAt,
                      },
        });
        await eraseComputerRows(ctx, { deviceId: device._id, upTo: issuedAt, userId: device.userId, ...(agents !== undefined && { agents }) });

        return { outcome: "cleared" as const };
    });
