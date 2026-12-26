/**
 * Which of the chats a device keeps a copy of may no longer lie there. A device learns of a delete made elsewhere from its chat list only
 * as far down as it reads the list, so it names what it has saved and drops what this answers.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { GRANT_COPIES_SCANNED, isTombstonedGrant } from "../agent/live-grant";
import { orgShareOwnerFor } from "../agent/org-share-read";
import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";

/** Chats per call: a phone that holds more (its list, chats with saved messages, followed ones, and those of messages that did not go out) asks in several calls. */
const GONE_CHATS_MAX = 400;

/**
 * Chats with no row on the caller's shard that one call decides on: each takes one or two of the 50 `.global()` statements a call has. A
 * device holds at most 20 chats of other people, so every call gets past those, and it asks about the rest at its next list read.
 */
const NOT_OWN_MAX = 24;

export const getGoneChats = authQuery
    .input({ threadIds: v.array(v.string().max(MAX_LENGTH.id)).max(GONE_CHATS_MAX) })
    .output(
        v.object({
            /** Deleted for good, or being deleted. */
            gone: v.array(v.string()),
            /** Locked, or in the trash: nothing of it is shown, and it can come back. */
            hidden: v.array(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const gone: string[] = [];
        const hidden: string[] = [];
        const notOwn: Id<"threads">[] = [];

        const ids = new Set(args.threadIds);

        for (const id of ids) {
            const threadId = ctx.db.normalizeId("threads", id);

            if (threadId === null) {
                continue;
            }

            const thread = await ctx.db.get("threads", threadId);

            if (thread?.userId !== userId) {
                notOwn.push(threadId);
            } else if (thread.deletingAt !== undefined) {
                gone.push(id);
            } else if (thread.deleted === true || isThreadLocked(thread)) {
                hidden.push(id);
            }
        }

        // A chat somebody shared with the caller lives on its owner's shard: no row here says nothing of it while a grant or a share leads there.
        const asked = notOwn.slice(0, NOT_OWN_MAX);

        if (asked.length > 0) {
            const { page } = await ctx.db.threadAccess.findMany({ limit: asked.length * GRANT_COPIES_SCANNED, where: { threadId: { in: asked }, userId } });
            const granted = new Set(page.filter((grant) => !isTombstonedGrant(grant)).map((grant) => grant.threadId as string));

            for (const threadId of asked) {
                if (!granted.has(threadId) && (await orgShareOwnerFor(ctx, threadId, userId)) === null) {
                    gone.push(threadId);
                }
            }
        }

        return { gone, hidden };
    });
