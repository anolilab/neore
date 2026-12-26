/**
 * The draft a snapshot is made from (`chat/snapshots.ts`), read on the chat's own shard.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../../_generated/server";
import { isHostRunThread } from "../../acp/lib/host-thread";
import { readActivePathBounded } from "../../agent/active-path";
import { isOrgMember } from "../../agent/org-share";
import { viewRowsFor } from "../sensitive-terms-store";
import { checkThreadAccessBatchHandler } from "../../agent/threads";
import { toUIMessages } from "../../agent/ui-messages";
import type { MessageDoc } from "../../agent/validators";
import { isErasing } from "../../lib/account-moves";
import { isThreadLocked } from "../../lib/thread-lock";
import { SNAPSHOT_ERROR_CODES } from "./snapshot-error-codes";
import { buildSnapshotMessages, SNAPSHOT_MAX_BYTES, SNAPSHOT_MAX_MESSAGES, SNAPSHOT_MAX_ROWS, snapshotBytes, snapshotDigest, snapshotTitle } from "./snapshot";

const tooLong = (): LunoraError =>
    new LunoraError("PAYLOAD_TOO_LARGE", "This chat is too long to share as a snapshot.", { data: { code: SNAPSHOT_ERROR_CODES.tooLong } });

export const notShareable = (message: string): LunoraError => new LunoraError("BAD_REQUEST", message, { data: { code: SNAPSHOT_ERROR_CODES.notShareable } });

/**
 * Why a chat may not show a snapshot now, or `null`: the one rule a draft refuses by and a read of a link re-checks
 * (`chat/snapshots.ts#threadStillShareable`), so a new refusal is added once.
 */
export const snapshotRefusal = (
    thread: Parameters<typeof isThreadLocked>[0] & Pick<Doc<"threads">, "deleted" | "deletingAt" | "isTemporary" | "runner">,
): string | null => {
    if (isThreadLocked(thread)) {
        return "Unlock and stop locking this chat before you share it.";
    }

    if (thread.deleted === true || thread.deletingAt !== undefined || thread.isTemporary === true) {
        return "This chat cannot be shared.";
    }

    if (isHostRunThread(thread)) {
        return "A coding-agent thread runs on your computer and cannot be shared as a snapshot.";
    }

    return null;
};

/**
 * Whether a link made at `createdAt` may still show `thread`: the chat is one a link may show, and the link was made after the last time the
 * chat's sharing ended (`threads.snapshotsEndedAt`, stamped by the lock, trash and make-temporary writes).
 */
export const snapshotStillShows = (thread: Parameters<typeof snapshotRefusal>[0] & Pick<Doc<"threads">, "snapshotsEndedAt">, createdAt: number): boolean =>
    snapshotRefusal(thread) === null && (thread.snapshotsEndedAt === undefined || createdAt > thread.snapshotsEndedAt);

/**
 * Whether the maker's or the chat owner's account is being erased (`lib/account-moves.ts#isErasing`, the marker the deletion sets before
 * it removes grants and drains the snapshot rows). A create asks it before it writes and again once its rows are in
 * (`chat/snapshots.ts#createSnapshot`): the marker is set before the drain, so a create that sees none is either before the drain,
 * which takes its rows, or sees the mark on the second look and backs them out.
 */
const accountBeingErased = async (context: QueryContext, accounts: ReadonlyArray<string | undefined>): Promise<boolean> => {
    const distinct = new Set(accounts);

    for (const account of distinct) {
        if (account !== undefined && (await isErasing(context, account))) {
            return true;
        }
    }

    return false;
};

/**
 * ON THE CHAT'S SHARD: whether `userId` still holds admin access to the chat, read on the primary, and the chat still allows a snapshot.
 * `createSnapshot` asks it again once its rows are in (the access it checked first can be withdrawn, an account's erasure removing its
 * grants, while the two global inserts run), and backs the rows out on a no. For an organization link (`organizationId` is the one it
 * was made for) the maker must also still be a member of it and the chat still in it: membership is what let them offer that audience.
 */
export const makerMayStillShare = async (
    context: QueryContext,
    args: { organizationId?: string; threadId: Id<"threads">; userId: string },
): Promise<boolean> => {
    const access = await checkThreadAccessBatchHandler(context, {
        primary: true,
        requiredPermission: "admin",
        threadId: args.threadId,
        unlockProof: undefined,
        userId: args.userId,
    });

    if (!access.hasAccess || access.thread === null || snapshotRefusal(access.thread) !== null) {
        return false;
    }

    if (await accountBeingErased(context, [args.userId, access.thread.userId])) {
        return false;
    }

    return (
        args.organizationId === undefined ||
        (access.thread.organizationId === args.organizationId && (await isOrgMember(context, args.organizationId, args.userId, { primary: true })))
    );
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
    const access = await checkThreadAccessBatchHandler(context, {
        primary: true,
        requiredPermission: "admin",
        threadId: args.threadId,
        unlockProof: undefined,
        userId: args.userId,
    });

    if (!access.hasAccess || !access.thread) {
        throw new LunoraError("FORBIDDEN", "Admin access required to share a snapshot of this chat");
    }

    const { thread } = access;

    const refusal = snapshotRefusal(thread);

    if (refusal !== null) {
        throw notShareable(refusal);
    }

    if (thread.userId === undefined) {
        throw new LunoraError("NOT_FOUND", "Chat not found");
    }

    if (await accountBeingErased(context, [args.userId, thread.userId])) {
        throw notShareable("This chat cannot be shared.");
    }

    // One metered read, newest first: a chat past the row or byte cap is refused, never cut. Every stored row of the path counts toward
    // the row cap, a failed or pending one too; only successful rows are shared.
    const path = await readActivePathBounded(context, args.threadId, thread.activeLeafMessageId, SNAPSHOT_MAX_ROWS);

    if (!path.complete || path.rows.length > SNAPSHOT_MAX_ROWS) {
        throw tooLong();
    }

    // A link's reader holds no one's terms: a masked row of a shared chat reads as the label, as it does on the public page.
    const viewed = await viewRowsFor(context, null, path.rows);
    const rows = viewed.filter((row) => row.status === "success");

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
        // Read on the primary, as the grant above and the reader are: a member removed a moment ago is not one on a replica that has not seen it.
        canUseOrganization:
            thread.organizationId !== undefined &&
            (await isOrgMember(context, thread.organizationId, args.userId, { primary: true })) &&
            (await isOrgMember(context, thread.organizationId, thread.userId, { primary: true })),
        digest: await snapshotDigest(messages, title, thread.organizationId),
        messages,
        ...(thread.organizationId !== undefined && { organizationId: thread.organizationId }),
        ownerId: thread.userId,
        ...(title !== undefined && { title }),
    };
};
