import type { QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";

/**
 * The organization whose memories a run may use: `organizationId` when `userId` is a member of it NOW, else `null` (the person's own
 * rows alone). Read from the primary and FAILING CLOSED: a person who left the organization, or a read that failed, uses none of its
 * memories (`readRunPolicy` is the opposite for a lock: a lock must not lapse because a read failed, a memory must not leak).
 */
export const memoryOrganizationOf = async (ctx: Pick<QueryCtx, "db">, userId: string, organizationId: string | null | undefined): Promise<string | null> => {
    if (!organizationId) {
        return null;
    }

    try {
        return (await getMemberByOrganizationAndUser(ctx as QueryCtx, organizationId, userId, "primary")) === null ? null : organizationId;
    } catch {
        return null;
    }
};
