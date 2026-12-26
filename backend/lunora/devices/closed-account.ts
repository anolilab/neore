/** The paired computers of an account an organization's directory closed (`auth/account-access.ts`), on the account's own shard. */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { MAX_LENGTH } from "../lib/validators";
import { isClosedByDirectory } from "../organization-security/access-rows";
import { AUDIT_SYSTEM_ACTOR } from "../organization-security/audit-kinds";
import { removeDevice } from "./lib/remove-device";

/** Unpairs one device a run, until none is left. Asks each time whether the account is still closed: one that was let back in keeps its computers. */
export const removeDevices = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { userId }, ctx }) => {
        if (!(await isClosedByDirectory(ctx, userId))) {
            return null;
        }

        const { page } = await ctx.db.devices.findMany({ limit: 2, where: { userId } });
        const [device] = page;

        if (device) {
            await removeDevice(ctx, device, { actorId: AUDIT_SYSTEM_ACTOR, userId });
        }

        if (page.length > 1) {
            await enqueueJob(internal.devices.closed_account.removeDevices, { userId }, { shardKey: userId });
        }

        return null;
    });
