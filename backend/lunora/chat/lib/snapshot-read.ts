/**
 * The first half of reading a snapshot link, shared by every reader of one (`chat/snapshots.ts#getSnapshot`, the page, and
 * `chat/copy-shared-chat.ts#copySnapshot`, "Make my own copy"), so a new reader never decides "is this link live" a second way.
 */
import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { callOnShard } from "../../lib/cross-shard";
import { hashSnapshotToken, SNAPSHOT_TOKEN_MAX_LENGTH } from "./snapshot-store";

/** A link that is live now: where its frozen messages are, whose chat it was, and what the page shows of it. */
export interface LiveSnapshot {
    audience: "anyone" | "organization";
    bodyId: Id<"chatSnapshotBodies">;
    createdAt: number;
    expiresAt: number;
    ownerId: string;
    threadId: Id<"threads">;
    title?: string;
    tokenHash: string;
}

/**
 * The live link behind `token`, or `null` for every way it is not: too long or empty, unknown, expired, revoked, limited to an
 * organization the viewer is not in (or the owner left), or its chat locked, trashed, deleted, temporary or ended since. One answer for
 * all of them, so a caller cannot tell which. Read on the primary, so a revoke is effective on the next request; expiry is decided here
 * on every read, never by the sweep.
 *
 * `viewerId` comes from the action's own session, never from a client.
 */
export const findLiveSnapshot = async (context: Pick<ActionCtx, "runQuery">, token: string, viewerId?: string): Promise<LiveSnapshot | null> => {
    if (token.length === 0 || token.length > SNAPSHOT_TOKEN_MAX_LENGTH) {
        return null;
    }

    const tokenHash = await hashSnapshotToken(token);
    const found = await context.runQuery(internal.chat.snapshots.resolveSnapshot, { tokenHash, ...(viewerId !== undefined && { viewerId }) });

    if (!found) {
        return null;
    }

    // The chat lives on its owner's shard: a chat locked, trashed, deleted or made temporary since is no longer shown.
    const shareable = await callOnShard(
        internal.chat.snapshots.threadStillShareable,
        { createdAt: found.createdAt, threadId: found.threadId },
        { shardKey: found.ownerId },
    );

    return shareable ? { ...found, tokenHash } : null;
};
