/**
 * One device call that a click in the person's own settings starts, not a chat: the instruction files of "Import from this computer"
 * (`../global-instructions.ts`) and the skills in the home folder (`../computer-skills.ts`). Signed, relayed, approved in the desktop's window
 * (always asked, never "Always allow") and recorded like any other call; it has no thread, and no text of ours asks the computer for a path.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isAccountDeletionUnderway } from "../../gdpr/deletion-guard";
import { decryptKey } from "../../lib/encryption";
import { checkRateLimit } from "../../lib/rate-limiter";
import { DEVICE_CALL_DEADLINE_MS, MAX_OPEN_CALLS_PER_DEVICE } from "./constants";
import { signDevicePayload } from "./signing";
import { countOpenCalls, isDeviceOnline, usesActionBudget } from "./state";

/** The `data.code` of a refusal the settings page words itself. */
export const SETTINGS_CALL_REFUSALS = { BUSY: "DEVICE_BUSY", OFFLINE: "DEVICE_OFFLINE", OUTDATED: "DEVICE_OUTDATED" } as const;

/**
 * Starts one such call on the caller's own desktop. Refused (NOT_FOUND, like a missing one) for a device that is not the caller's, and for a
 * server reached over SSH or a machine paired by code: only a desktop that is the person's own computer takes it.
 */
export const startSettingsCall = async (
    ctx: MutationCtx & { user: { impersonatedBy?: string | null; userId: string } },
    call: {
        deviceId: Id<"devices">;
        input: Record<string, unknown>;
        isOutdated: (device: Doc<"devices">) => boolean;
        /** What the desktop's approval window names as the call's origin, where a chat call names its thread. */
        originTitle: string;
        toolName: string;
    },
): Promise<{ callId: string }> => {
    const { impersonatedBy, userId } = ctx.user;
    const { deviceId, input, originTitle, toolName } = call;

    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A device cannot be used while impersonating");
    }

    if (await isAccountDeletionUnderway(ctx, userId)) {
        throw new LunoraError("FORBIDDEN", "This account is being deleted");
    }

    const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } });

    if (!device || device.viaDeviceId !== undefined || device.transport !== undefined || device.encryptedSecret === undefined) {
        throw new LunoraError("NOT_FOUND", "Device not found");
    }

    const { now } = ctx;

    if (call.isOutdated(device)) {
        throw new LunoraError("CONFLICT", "This computer's app is out of date", { data: { code: SETTINGS_CALL_REFUSALS.OUTDATED } });
    }

    if (!isDeviceOnline(device, now)) {
        throw new LunoraError("CONFLICT", "This computer is offline", { data: { code: SETTINGS_CALL_REFUSALS.OFFLINE } });
    }

    if ((await countOpenCalls(ctx, device._id, usesActionBudget, MAX_OPEN_CALLS_PER_DEVICE)) >= MAX_OPEN_CALLS_PER_DEVICE) {
        throw new LunoraError("TOO_MANY_REQUESTS", "This computer is busy", { data: { code: SETTINGS_CALL_REFUSALS.BUSY } });
    }

    const limited = await checkRateLimit(ctx, "devices/call:free", { key: userId });

    if (!limited.ok) {
        throw new LunoraError("TOO_MANY_REQUESTS", "Too many requests");
    }

    const deadline = now + DEVICE_CALL_DEADLINE_MS;
    const callId = await ctx.db.insert("deviceCalls", {
        createdAt: now,
        deadline,
        deviceId: device._id,
        deviceName: device.name,
        envelope: "",
        input: JSON.stringify(input),
        signature: "",
        status: "pending",
        taintedBy: [],
        toolName,
        userId,
    });
    const envelope = JSON.stringify({
        callId,
        deviceId: device._id,
        expiresAt: deadline,
        input,
        issuedAt: now,
        kind: "call",
        nonce: crypto.randomUUID(),
        taintedBy: [],
        threadTitle: originTitle,
        tool: toolName,
        v: 1,
    });
    const secret = await decryptKey(device.encryptedSecret, "device-secrets");

    await ctx.db.patch("deviceCalls", callId, { envelope, signature: await signDevicePayload(secret, "call", envelope) });

    return { callId: callId as string };
};
