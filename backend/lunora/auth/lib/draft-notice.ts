/**
 * `userSettings.draftsRemovedByOrganizationAt`: the person's organization turned unsent text off and drafts of theirs were deleted
 * (`drafts/policy.ts`). Kept until one of their devices has told them. Server-written only, never through the settings write.
 */
import type { MutationCtx } from "../../_generated/server";
import { patchRow } from "../../lib/patch";

export const setDraftNotice = async (ctx: Pick<MutationCtx, "db">, userId: string, at: number | undefined): Promise<void> => {
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    if (settings && (settings.draftsRemovedByOrganizationAt === undefined) !== (at === undefined)) {
        await patchRow(ctx.db, "userSettings", settings, { draftsRemovedByOrganizationAt: at });
    }
};
