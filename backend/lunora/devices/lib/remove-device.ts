import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { recordRemovedDeviceOptions } from "../../acp/lib/calls";
import { clearPlansOfDevice } from "../../acp/lib/checkpoint-rows";
import { endHostSessionsOfDevice } from "../../acp/lib/revoke";
import { eraseRowsOfRemovedComputer } from "../../agent-usage/erase";
import { deleteShardRoute } from "../../lib/shard-routes";
import { recordAccountAuditEvent } from "../../organization-security/audit-record";
import { scheduleClearDeviceProjects, scheduleRemovedDeviceAlert } from "../internal";
import { deleteSignInsOfDevice } from "./auth-end";
import { recordRemovalNotice } from "./removal-notice";
import { expireOpenCalls } from "./state";
import { deleteUsageAnswersOfDevice } from "./usage-end";

/** Unpairs one device, on its owner's shard: ends what runs on it, then deletes its row and with it the secret, so nothing is signed for it again. */
export const removeDevice = async (
    ctx: MutationCtx,
    revoked: Doc<"devices">,
    { actorId, userId }: { /** Who did it, for the audit log. */ actorId: string; userId: string },
): Promise<void> => {
    // An option change still waiting gets its answer first, as the session it belongs to is about to end.
    await recordRemovedDeviceOptions(ctx, revoked._id, ctx.now);

    // A machine that paired itself by code may still hold the code (a lost reply puts it back,
    // `auth/cli-device-auth.ts`). Remembered here, on this shard and in this mutation, so the code cannot
    // register a device again: `registerHeadlessDevice` runs on the same shard and refuses it.
    if (revoked.pairedByCode !== undefined) {
        await ctx.db.insert("devicePairingRevocations", { codeId: revoked.pairedByCode, revokedAt: ctx.now, userId });
    }

    await expireOpenCalls(ctx, revoked._id, "The device was removed");
    // A sign-in waiting on this computer has no link or words left once it is gone.
    await deleteSignInsOfDevice(ctx, revoked._id);
    await deleteUsageAnswersOfDevice(ctx, revoked._id);
    // A dry run's list of paths that nobody read yet is not an open call, so it is cleared here, not left to the ten-minute job.
    await clearPlansOfDevice(ctx, revoked._id);
    await endHostSessionsOfDevice(ctx, revoked._id, ctx.now);
    // What its coding agents used is the computer's own report: it goes with it.
    await eraseRowsOfRemovedComputer(ctx, { deviceId: revoked._id, userId: revoked.userId });
    await deleteShardRoute(ctx, "device", revoked._id as string);
    // While the secret is still there: what tells the computer, at its next contact, to stop its coding agents.
    await recordRemovalNotice(ctx, revoked);
    // The projects live in D1, outside this mutation's transaction, so the revoke writes none of them: a failed
    // device delete would leave them cleared. A scheduled run clears them instead, and the scheduler call commits
    // with the revoke, so a revoke that fails queues nothing and can be retried.
    await scheduleClearDeviceProjects(ctx.scheduler, { machineId: revoked._id, userId });

    // A device whose owner was not told yet is still announced when a revoke removes it: a quick revoke must not hide it.
    // It counts as confirmed once it has signed a request (`lastSeenAt`), or once a machine paired by code has redeemed its
    // code (`pairedByCode`). Queued, not sent here, so a failing notification write cannot keep the device from being removed.
    // A device that did neither was cancelled on the computer, and stays silent.
    if (revoked.alertPending === true && (revoked.lastSeenAt !== undefined || revoked.pairedByCode !== undefined)) {
        await scheduleRemovedDeviceAlert(ctx.scheduler, { deviceId: revoked._id as string, name: revoked.name, userId });
    }

    await ctx.db.delete("devices", revoked._id);
    await recordAccountAuditEvent(ctx, userId, { actorId, itemId: revoked._id as string, kind: "computer.removed" }, `removed:${revoked._id as string}`);
};
