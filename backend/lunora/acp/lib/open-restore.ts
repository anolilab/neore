import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { ACP_CLAIM_WINDOW_MS } from "../../devices/lib/constants";
import { countOpenCalls } from "../../devices/lib/state";

/**
 * Whether a restore of this thread's folder is still on its way on this computer: a dry run or an apply that is queued, claimed or running. A pending call
 * past its claim window, or any call past its deadline, can no longer finish, so it does not count (as `hasOpenCommit`). A turn is not started, a commit not
 * made and a second restore not asked for while one is open: a restore replaces the files the others read or write.
 */
export const hasOpenRestore = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> => {
    const isOpen = (call: Doc<"deviceCalls">): boolean =>
        call.toolName === "acp_restore" &&
        call.threadId === threadId &&
        !(call.status === "pending" && call.claimedAt === undefined && now - call.createdAt > ACP_CLAIM_WINDOW_MS) &&
        now < call.deadline;

    return (await countOpenCalls(ctx, deviceId, isOpen, 1)) > 0;
};
