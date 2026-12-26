/**
 * How a removed computer learns, for certain, that it was removed, so it can stop its coding agents.
 *
 * A bare 401 does not say it: a wrong clock, a deploy or a lookup that failed read the same. So the removal signs a notice with the computer's OWN secret, just
 * before that secret is deleted (`remove-device.ts`), under a domain nothing else is signed in. The computer checks it with the copy it holds
 * (`DeviceCore.removalNoticeHolds`): nobody without the secret can make one, whatever they do to the connection, and one for another pairing does not hold.
 *
 * The notice is a claim on the owner's shard, written with the removal. Its route is `.global()`, as the computer's own route is gone by the time it asks.
 * It is given out only while no device row stands (`devices/internal.ts#removalNoticeOf`). A notice holds ids and a time, no secret, and says something true.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { claimFence, claimRow, recordClaimResult } from "../../lib/claim-once";
import { decryptKey } from "../../lib/encryption";
import { deleteLapsedRoutes, setShardRoute } from "../../lib/shard-routes";
import { signDevicePayload } from "./signing";

const SCOPE = "device-removed";

/** Long enough for a computer that was asleep or offline when it was removed; its agents do not outlive a restart. */
const REMOVAL_NOTICE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

interface RemovalNotice {
    payload: string;
    signature: string;
}

/**
 * Signs and keeps the notice, while the secret is still there. A secret that cannot be read never keeps a computer from being removed. A machine paired by code
 * and a browser get none: they run no coding agents and never post to the ingest, the one route that gives a notice out.
 */
export const recordRemovalNotice = async (ctx: Pick<MutationCtx, "db" | "now">, device: Doc<"devices">): Promise<void> => {
    if (device.encryptedSecret === undefined || device.transport === "headless" || device.transport === "extension") {
        return;
    }

    const deviceId = device._id as string;
    let secret: string;

    try {
        secret = await decryptKey(device.encryptedSecret, "device-secrets");
    } catch {
        console.error("[devices] a removed computer's secret could not be read: it is not told of its removal");

        return;
    }

    const payload = JSON.stringify({ deviceId, kind: "removed", removedAt: ctx.now, v: 1 });
    const notice: RemovalNotice = { payload, signature: await signDevicePayload(secret, "removed", payload) };
    const claimedAt = await claimFence(ctx, SCOPE, deviceId, { ttlMs: REMOVAL_NOTICE_TTL_MS, userId: device.userId });

    if (claimedAt !== null) {
        await recordClaimResult(ctx, SCOPE, deviceId, claimedAt, JSON.stringify(notice));
    }

    // The owner's routes to notices that have lapsed go here, so they do not grow with each removal.
    await deleteLapsedRoutes(ctx, "device-removed", device.userId, ctx.now - REMOVAL_NOTICE_TTL_MS);
    await setShardRoute(ctx, "device-removed", deviceId, device.userId, { primary: true });
};

/** The notice of a computer that was removed, or `null`: never while its row still stands (a removal that did not happen after all). */
export const readRemovalNotice = async (ctx: Pick<QueryCtx, "db">, id: string): Promise<RemovalNotice | null> => {
    const deviceId = ctx.db.normalizeId("devices", id);

    if (!deviceId || (await ctx.db.devices.findFirst({ where: { _id: deviceId } }))) {
        return null;
    }

    const claim = await claimRow(ctx, SCOPE, id);

    return claim?.result ? (JSON.parse(claim.result) as RemovalNotice) : null;
};
