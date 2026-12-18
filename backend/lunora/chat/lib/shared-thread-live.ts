/**
 * Who may read the text of a reply while it is still being written. The stream's chunks and deltas hold the author's text with
 * their terms restored (a run's own view), and only the author's saved rows are masked (`shared-thread-mask.ts`). So in a thread
 * others can read, the live text is the author's alone until it is saved masked; everyone else sees the reply as running and no
 * words. A private thread, or an author known to have no terms, is read as before. Read-time: a thread shared mid-reply, a goal
 * round or an approval continuation is covered, which a flag stamped on the stream row would miss.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { threadSharedWithOthers } from "../../agent/live-grant";
import { systemDb } from "../../lib/rls/scope";

/**
 * Whether `viewer` may read the live text of a reply written by `authorId` in `thread`. `viewer` is `null` for a reader with no
 * person or an impersonating session, which is never the author. Only the thread owner's terms are known to this shard, so
 * a collaborator's live text is hidden from everyone but them.
 */
export const liveTextVisibleTo = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Pick<Doc<"threads">, "_id" | "isPublic" | "orgSharedWith" | "userId">,
    authorId: string | undefined,
    viewer: string | null,
    now: number,
): Promise<boolean> => {
    if (viewer !== null && viewer === authorId) {
        return true;
    }

    // The grants and the owner's preferences are read as the system: row-level security would hide them from the viewer, and a hidden
    // row must not read as "no terms".
    const db = systemDb(ctx);

    if (thread.isPublic !== true && !(await threadSharedWithOthers({ db }, thread, thread.userId ?? "", now))) {
        return true;
    }

    // The owner's own reply, when the owner has no terms at all: nothing in it is a term.
    if (authorId === undefined || authorId !== thread.userId) {
        return false;
    }

    const prefs = await db.aiUserPreferences.findFirst({ where: { userId: authorId } });

    return !prefs?.sensitiveTermsEncrypted;
};
