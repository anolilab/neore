/**
 * The draft a snapshot is made from (`chat/snapshots.ts`), read on the chat's own shard.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../../_generated/server";
import { refuseHostThread } from "../../acp/lib/host-thread";
import type { ByteMeter } from "../../agent/branch-rows";
import { FORK_READ_BYTES, isPathTooLong, LEAF_DESCENT_MAX_STEPS, pathPageBefore, resolveLeafRowBounded, walkPath } from "../../agent/branch-rows";
import { getMaxMessage } from "../../agent/messages";
import { isOrgMember } from "../../agent/org-share";
import { checkThreadAccessBatchHandler } from "../../agent/threads";
import { toUIMessages } from "../../agent/ui-messages";
import type { MessageDoc } from "../../agent/validators";
import { isThreadLocked } from "../../lib/thread-lock";
import { buildSnapshotMessages, SNAPSHOT_MAX_BYTES, SNAPSHOT_MAX_MESSAGES, SNAPSHOT_MAX_ROWS, snapshotBytes, snapshotDigest, snapshotTitle } from "./snapshot";

/** What `error.data.code` carries, for the web app to word in the person's language. */
export const SNAPSHOT_ERROR_CODES = {
    notShareable: "SNAPSHOT_NOT_SHAREABLE",
    tooLong: "SNAPSHOT_TOO_LONG",
    tooMany: "SNAPSHOT_TOO_MANY",
} as const;

const tooLong = (): LunoraError =>
    new LunoraError("PAYLOAD_TOO_LARGE", "This chat is too long to share as a snapshot.", { data: { code: SNAPSHOT_ERROR_CODES.tooLong } });

export const notShareable = (message: string): LunoraError => new LunoraError("BAD_REQUEST", message, { data: { code: SNAPSHOT_ERROR_CODES.notShareable } });

/**
 * The chat's active path, newest first, at most `SNAPSHOT_MAX_ROWS + 1` rows and `FORK_READ_BYTES` of stored bytes in one transaction
 * (tool output is read whole though a snapshot without tool details keeps none of it): `complete` is false when either ended the read,
 * so a chat past the caps is refused with the typed size error and never left to the transaction's own read limit. A branched chat
 * shares the path its owner is looking at. A leaf that no longer exists is found from the top under the same budget.
 */
const readActivePath = async (
    context: QueryContext,
    threadId: Id<"threads">,
    activeLeafMessageId: string | undefined,
): Promise<{ complete: boolean; rows: Doc<"messages">[] }> => {
    const meter: ByteMeter = { limit: FORK_READ_BYTES, used: 0 };
    const limit = SNAPSHOT_MAX_ROWS + 1;
    let start;

    try {
        start = activeLeafMessageId
            ? await resolveLeafRowBounded(context, threadId, activeLeafMessageId, LEAF_DESCENT_MAX_STEPS, meter)
            : await getMaxMessage(context, threadId);
    } catch (error) {
        throw isPathTooLong(error) ? tooLong() : error;
    }

    if (!start) {
        return { complete: true, rows: [] };
    }

    const { next, rows } = activeLeafMessageId
        ? await walkPath(context, threadId, start, { limit, meter })
        : await pathPageBefore(context, threadId, start, { limit, meter });

    return { complete: next === null, rows: rows as Doc<"messages">[] };
};

/**
 * ON THE CHAT'S SHARD, for a caller who may administer it: the chat's active path as snapshot messages, the digest the owner
 * reviews and `create` re-checks. Refuses a locked, trashed, deleted, temporary or host-run chat, and one past the caps.
 */
export const buildSnapshotDraft = async (
    context: QueryContext,
    args: { includeToolDetails: boolean; threadId: Id<"threads">; userId: string },
): Promise<{
    canUseOrganization: boolean;
    digest: string;
    messages: ReturnType<typeof buildSnapshotMessages>;
    organizationId?: string;
    ownerId: string;
    title?: string;
}> => {
    const access = await checkThreadAccessBatchHandler(context, { requiredPermission: "admin", threadId: args.threadId, userId: args.userId });

    if (!access.hasAccess || !access.thread) {
        throw new LunoraError("FORBIDDEN", "Admin access required to share a snapshot of this chat");
    }

    const { thread } = access;

    if (isThreadLocked(thread)) {
        throw notShareable("Unlock and stop locking this chat before you share it.");
    }

    if (thread.deleted === true || thread.deletingAt !== undefined || thread.isTemporary === true) {
        throw notShareable("This chat cannot be shared.");
    }

    refuseHostThread(thread, "shared as a snapshot");

    if (thread.userId === undefined) {
        throw new LunoraError("NOT_FOUND", "Chat not found");
    }

    // One metered read, newest first: a chat past the row or byte cap is refused, never cut. Every stored row of the path counts toward
    // the row cap, a failed or pending one too; only successful rows are shared.
    const path = await readActivePath(context, args.threadId, thread.activeLeafMessageId);

    if (!path.complete || path.rows.length > SNAPSHOT_MAX_ROWS) {
        throw tooLong();
    }

    const rows = path.rows.filter((row) => row.status === "success");

    const messages = buildSnapshotMessages(toUIMessages(rows as unknown as MessageDoc[]), args.includeToolDetails);

    if (messages.length === 0) {
        throw notShareable("This chat has no messages to share.");
    }

    const bytes = snapshotBytes(messages);

    if (messages.length > SNAPSHOT_MAX_MESSAGES || bytes > SNAPSHOT_MAX_BYTES) {
        throw tooLong();
    }

    const title = snapshotTitle(thread.title);

    return {
        // Both must be members: a read needs the chat's owner to still be one (`chat/snapshots.ts#resolveSnapshot`), or the link never opens.
        canUseOrganization:
            thread.organizationId !== undefined &&
            (await isOrgMember(context, thread.organizationId, args.userId)) &&
            (await isOrgMember(context, thread.organizationId, thread.userId)),
        digest: await snapshotDigest(messages, title),
        messages,
        ...(thread.organizationId !== undefined && { organizationId: thread.organizationId }),
        ownerId: thread.userId,
        ...(title !== undefined && { title }),
    };
};
