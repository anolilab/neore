/**
 * The sandbox module's erasure for account deletion (called by
 * `gdpr/steps/residual-deletion-steps.ts`). A plain function over the caller's
 * `ctx`; batching follows `gdpr/batch.ts`.
 */
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { BATCH, type BatchResult, deleteParentsWithChildren, full } from "../gdpr/batch";

/** The states of a session whose computer may still run (`sandbox/functions.ts`); every other one has ended. */
const LIVE_STATUSES = new Set(["active", "paused", "starting"]);

/**
 * Deletes one batch of a deleted thread's sandbox sessions with their command logs (the commands and what they printed). A computer that may
 * still run is killed by a job the page schedules, which carries its id because the row is gone by then. `true` when none are left; `false` means
 * the page runs again. A bot's own computer names no thread and is not reached.
 */
export const deleteSandboxSessionsOfThread = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const sessions = await ctx.db
        .query("sandboxSessions")
        .withIndex("by_threadId_status", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    const more = await deleteParentsWithChildren(
        sessions,
        async (session) =>
            await ctx.db
                .query("sandboxActions")
                .withIndex("by_sessionId_timestamp", (q) => q.eq("sessionId", session._id))
                .take(BATCH),
        {
            child: (action) => ctx.db.delete("sandboxActions", action._id),
            parent: async (session) => {
                if (session.sandboxId !== undefined && LIVE_STATUSES.has(session.status)) {
                    await ctx.scheduler.runAfter(0, internal.sandbox.cleanup.killSandboxById, { sandboxId: session.sandboxId });
                }

                await ctx.db.delete("sandboxSessions", session._id);
            },
        },
    );

    return !more;
};

/** Sandbox sessions with their command log. A session whose log is longer than one batch stays for the next round. */
export const eraseSandboxSessionsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const sessions = await ctx.db
        .query("sandboxSessions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    let hasMore = false;

    for (const session of sessions) {
        const actions = await ctx.db
            .query("sandboxActions")
            .withIndex("by_sessionId_timestamp", (q) => q.eq("sessionId", session._id))
            .take(BATCH);

        await Promise.all(actions.map((action) => ctx.db.delete("sandboxActions", action._id)));

        if (full(actions)) {
            hasMore = true;
            continue;
        }

        await ctx.db.delete("sandboxSessions", session._id);
    }

    return { hasMore: hasMore || full(sessions) };
};
