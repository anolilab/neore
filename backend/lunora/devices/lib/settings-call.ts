/**
 * One device call that a click in the person's own settings starts, not a chat: the instruction files of "Import from this computer"
 * (`../global-instructions.ts`) and the skills in the home folder (`../computer-skills.ts`). Signed, relayed, approved in the desktop's window
 * (always asked, never "Always allow") and recorded like any other call; it has no thread, and no text of ours asks the computer for a path.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { decryptKey } from "../../lib/encryption";
import { checkRateLimit } from "../../lib/rate-limiter";
import { DEVICE_CALL_DEADLINE_MS, MAX_OPEN_CALLS_PER_DEVICE } from "./constants";
import { offlineDesktop, outdatedDesktop, refusedCall, requireOwnDesktop } from "./own-desktop";
import { signDevicePayload } from "./signing";
import { countOpenCalls, isDeviceOnline, usesActionBudget } from "./state";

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
    const { userId } = ctx.user;
    const { deviceId, input, originTitle, toolName } = call;

    const device = await requireOwnDesktop(ctx, deviceId);
    const { now } = ctx;

    if (call.isOutdated(device)) {
        throw outdatedDesktop();
    }

    if (!isDeviceOnline(device, now)) {
        throw offlineDesktop();
    }

    if ((await countOpenCalls(ctx, device._id, usesActionBudget, MAX_OPEN_CALLS_PER_DEVICE)) >= MAX_OPEN_CALLS_PER_DEVICE) {
        throw refusedCall("busy");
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
