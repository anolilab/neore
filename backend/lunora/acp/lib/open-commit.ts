import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { hasOpenThreadCall } from "./open-calls";

/**
 * Whether a commit of this thread is still on its way on this computer. A pending call past its claim window, or any call past its
 * deadline, can no longer finish, so it does not count. A turn is not started while one is open: the commit stages whatever the files hold when it runs.
 */
export const hasOpenCommit = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> =>
    await hasOpenThreadCall(ctx, deviceId, threadId, ["acp_commit"], now);
