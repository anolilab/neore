import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

/**
 * Whether a thread's turns run on a host (a coding agent on a paired device) rather than in the cloud. The one
 * helper every other plan reads: unset means cloud (`threads.runner`, acp-agent-host.md §5.1).
 */
export const isHostRunThread = (thread: Pick<Doc<"threads">, "runner"> | null | undefined): boolean => thread?.runner === "host";

/**
 * A host thread stays between its owner and their computer in v1 (acp-agent-host.md §5.1): a grant, a
 * public copy or a group would let someone else's request reach a device that never agreed to answer it.
 * Throws for the procedures that would widen who can reach the thread.
 */
export const refuseHostThread = (thread: Pick<Doc<"threads">, "runner"> | null | undefined, what: string): void => {
    if (isHostRunThread(thread)) {
        throw new LunoraError("BAD_REQUEST", `A coding-agent thread runs on your computer and cannot be ${what}.`);
    }
};

/** The chat of the session a computer names by its own id of it; `undefined` for one the backend holds none of for this owner. */
export const threadOfDeviceSession = async (
    ctx: Pick<QueryCtx, "db">,
    { deviceId, hostSessionId, userId }: { deviceId: Id<"devices">; hostSessionId: string; userId: string },
): Promise<Id<"threads"> | undefined> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId, hostSessionId } });

    return session?.userId === userId ? session.threadId : undefined;
};

/** The owner's host thread, or null: a stranger's thread, a cloud thread, a deleted one and a missing one read the same. */
export const ownHostThread = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, userId: string): Promise<Doc<"threads"> | null> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId, userId } });

    return thread && thread.deleted !== true && isHostRunThread(thread) ? thread : null;
};
