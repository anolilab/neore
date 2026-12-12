import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { ACP_CLAIM_WINDOW_MS } from "../../devices/lib/constants";
import { countOpenCalls } from "../../devices/lib/state";

/**
 * Whether a commit of this thread is still on its way on this computer. A pending call past its claim window or its deadline can no longer
 * be taken, so it does not count. A turn is not started while one is open: the commit stages whatever the files hold when it runs.
 */
export const hasOpenCommit = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> => {
    const isOpen = (call: Doc<"deviceCalls">): boolean =>
        call.toolName === "acp_commit" &&
        call.threadId === threadId &&
        !(call.status === "pending" && call.claimedAt === undefined && now - call.createdAt > ACP_CLAIM_WINDOW_MS) &&
        !(call.status === "pending" && now >= call.deadline);

    return (await countOpenCalls(ctx, deviceId, isOpen, 1)) > 0;
};
