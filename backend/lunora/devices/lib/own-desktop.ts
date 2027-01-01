/** The one computer a screen of the person's own may ask: their desktop app itself, and only when they ask themselves. */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isAccountDeletionUnderway } from "../../gdpr/deletion-guard";
import type { AcpCallResult } from "./acp-call";
import { isDesktopApp } from "./state";

/** The `data.code` of a refusal the screen words itself. */
export const DESKTOP_REFUSALS = { BUSY: "DEVICE_BUSY", OFFLINE: "DEVICE_OFFLINE", OUTDATED: "DEVICE_OUTDATED" } as const;

/**
 * The caller's own paired desktop. Refused (NOT_FOUND, like a missing one) for a device that is not the caller's, and for a server reached over SSH
 * or a machine paired by code. An admin acting as the person is refused before anything is read.
 */
export const requireOwnDesktop = async (
    ctx: MutationCtx & { user: { impersonatedBy?: string | null; userId: string } },
    deviceId: Id<"devices">,
): Promise<Doc<"devices"> & { encryptedSecret: string }> => {
    const { impersonatedBy, userId } = ctx.user;

    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A device cannot be used while impersonating");
    }

    if (await isAccountDeletionUnderway(ctx, userId)) {
        throw new LunoraError("FORBIDDEN", "This account is being deleted");
    }

    const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } });

    if (!device || !isDesktopApp(device) || device.encryptedSecret === undefined) {
        throw new LunoraError("NOT_FOUND", "Device not found");
    }

    return { ...device, encryptedSecret: device.encryptedSecret };
};

export const outdatedDesktop = (): LunoraError =>
    new LunoraError("CONFLICT", "This computer's app is out of date", { data: { code: DESKTOP_REFUSALS.OUTDATED } });

export const offlineDesktop = (): LunoraError => new LunoraError("CONFLICT", "This computer is offline", { data: { code: DESKTOP_REFUSALS.OFFLINE } });

/** What the screen is told when `createAcpCall` made no call. */
export const refusedCall = (error: Extract<AcpCallResult, { error: unknown }>["error"]): LunoraError => {
    switch (error) {
        case "busy": {
            return new LunoraError("TOO_MANY_REQUESTS", "This computer is busy", { data: { code: DESKTOP_REFUSALS.BUSY } });
        }
        case "offline": {
            return offlineDesktop();
        }
        case "outdated": {
            return outdatedDesktop();
        }
        default: {
            return new LunoraError("NOT_FOUND", "Device not found");
        }
    }
};
