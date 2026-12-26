/**
 * Creating a device row: the one place a device secret is generated and stored. `registerDevice` (a desktop, or a
 * server a desktop holds) and `registerHeadlessDevice` (a machine that paired itself by code) both end here.
 */
import { LunoraError } from "lunorash/server";

import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { encryptKey } from "../../lib/encryption";
import { notify } from "../../notifications/notify";
import { isAccountDeletionUnderway } from "../../gdpr/deletion-guard";
import { setShardRoute } from "../../lib/shard-routes";
import { recordAccountAuditEvent } from "../../organization-security/audit-record";
import { DEVICE_LIMIT_CODE, MAX_DEVICES_PER_USER } from "./constants";
import { generateDeviceSecret } from "./signing";

type NewDevice = Partial<Pick<Doc<"devices">, "alertPending" | "pairedByCode" | "projectIds" | "transport" | "viaDeviceId">> &
    Pick<Doc<"devices">, "name" | "platform" | "userId">;

/** Refuses a guest and an account that is being deleted: a device acts for the real person at it. */
export const assertMayPair = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const account = await ctx.db.user.findFirst({ where: { _id: ctx.db.asId("user", userId) } });

    if (!account || account.isAnonymous === true) {
        throw new LunoraError("FORBIDDEN", "Pairing a device requires an account");
    }

    if (await isAccountDeletionUnderway(ctx, userId)) {
        throw new LunoraError("FORBIDDEN", "This account is being deleted");
    }
};

/** Refuses when the account already holds as many devices as it may. */
export const assertRoomForDevice = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<void> => {
    const { page } = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER + 1, where: { userId } });

    if (page.length >= MAX_DEVICES_PER_USER) {
        throw new LunoraError("BAD_REQUEST", `At most ${String(MAX_DEVICES_PER_USER)} devices can be paired. Remove one first.`, {
            data: { code: DEVICE_LIMIT_CODE },
        });
    }
};

/** Inserts the row with a fresh encrypted secret and the host-ingest route. Returns the plaintext secret ONCE. */
export const insertDevice = async (ctx: Pick<MutationCtx, "db" | "now">, device: NewDevice): Promise<{ deviceId: string; secret: string }> => {
    const secret = generateDeviceSecret();
    const deviceId = await ctx.db.insert("devices", {
        createdAt: ctx.now,
        encryptedSecret: await encryptKey(secret, "device-secrets"),
        name: device.name,
        platform: device.platform,
        userId: device.userId,
        ...(device.pairedByCode !== undefined && { pairedByCode: device.pairedByCode }),
        ...(device.transport !== undefined && { transport: device.transport }),
        ...(device.projectIds !== undefined && { projectIds: device.projectIds }),
        ...(device.viaDeviceId !== undefined && { viaDeviceId: device.viaDeviceId }),
        ...(device.alertPending === true && { alertPending: true }),
    });

    // The host ingest has no session: it finds this device's owner, hence its shard, from this row.
    await setShardRoute(ctx, "device", deviceId as string, device.userId);
    await recordAccountAuditEvent(
        ctx,
        device.userId,
        { actorId: device.userId, itemId: deviceId as string, kind: "computer.paired", to: device.platform },
        `paired:${deviceId as string}`,
    );

    return { deviceId: deviceId as string, secret };
};

/**
 * The owner's "a device was paired" alert. Throws when the write fails, so a caller that retries it (a scheduled alert job)
 * sees the failure. Keyed per device, so a repeat is one notification.
 */
export const sendDevicePairedAlert = async (ctx: MutationCtx, device: { _id: string; name: string; userId: string }): Promise<void> => {
    await notify(ctx, {
        dedupeKey: `device-paired:${device._id}`,
        link: "/dashboard/settings/chat/devices",
        title: device.name,
        type: "device_paired",
        userId: device.userId,
    });
};

/**
 * Writes the owner's alert for a device that was just paired, once. `alertPending` is set when the row is created and cleared
 * here, in the same transaction as the alert, so a repeat call or a queued alert job finds nothing left to do. A failed write
 * throws and rolls the cleared flag back with it, so the alert is retried rather than lost.
 */
export const announceNewDevice = async (ctx: MutationCtx, device: Doc<"devices">): Promise<void> => {
    if (device.alertPending !== true) {
        return;
    }

    await ctx.db.patch("devices", device._id, { alertPending: false });
    await sendDevicePairedAlert(ctx, { _id: device._id as string, name: device.name, userId: device.userId });
};
