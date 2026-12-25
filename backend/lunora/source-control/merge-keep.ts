/**
 * The mark that keeps a chat out of the archive its merged pull request brings (`threads.keepAfterMerge`): the agent sets it
 * while work is left after the merge (`chat/tools/keep-chat-after-merge.ts`), and the owner sees it in the chat's context panel and
 * decides over it. Only the merge archive reads it (`agent/auto-archive.ts`): the idle archive keeps its own rules.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { setThreadKeepAfterMerge } from "../agent/table-writes";
import { requireOwnedThreadIgnoringLock } from "../agent/thread-read-access";
import { authMutation, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { linkedThreadOf } from "./issue-links";
import { agentLastingThread } from "./pr-agent";

/** Whether a run in this thread is offered the tool: only where a merge would archive the chat, so only with the owner's setting on. */
export const keepAfterMergeOffered = internalQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        if ((await agentLastingThread(ctx, args.threadId, args.userId)) === null) {
            return false;
        }

        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .unique();

        return settings?.autoArchiveMergedChats === true;
    });

/** Columns of one model comparison read to find another that still keeps it open: far more than one holds. */
const COMPARISON_COLUMNS_READ = 50;

/** Whether the agent of another column still keeps the comparison `holder` open, so this column's agent does not clear its mark. */
const keptByAnotherColumn = async (ctx: Pick<QueryCtx, "db">, holder: Doc<"threads">, column: Doc<"threads">): Promise<boolean> => {
    const links = await ctx.db
        .query("threadRelationships")
        .withIndex("by_parent_and_thread", (q) => q.eq("parentThreadId", holder._id))
        .filter((link) => link.branchType === "comparison")
        .take(COMPARISON_COLUMNS_READ);

    for (const link of links) {
        const other = link.threadId === column._id ? null : await ctx.db.get("threads", link.threadId);

        if (other?.keepAfterMerge?.keep === true && !other.deleted) {
            return true;
        }
    }

    return false;
};

/**
 * The agent's write. `threadId` and `userId` come from the run, only `keep` from the model. What the owner chose stands. A pull
 * request can be linked to a model comparison's column or to the chat that holds it, and a merge archives the chat it is linked
 * to, so a column's agent marks both.
 */
export const keepAfterMerge = internalMutation
    .input({ keep: v.boolean(), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ status: v.union(v.literal("not_allowed"), v.literal("owner_decided"), v.literal("saved")) }))
    .mutation(async ({ args: { keep, threadId, userId }, ctx }) => {
        const thread = await agentLastingThread(ctx, threadId, userId);

        if (!thread) {
            return { status: "not_allowed" as const };
        }

        const holderId = await linkedThreadOf(ctx, userId, thread._id);
        const holder = holderId === thread._id ? null : await agentLastingThread(ctx, holderId, userId);

        if (holderId !== thread._id && !holder) {
            return { status: "not_allowed" as const };
        }

        const chats = holder ? [thread, holder] : [thread];

        if (chats.some(({ keepAfterMerge: mark }) => mark?.by === "owner" && mark.keep !== keep)) {
            return { status: "owner_decided" as const };
        }

        const holderStays = !keep && holder !== null && (thread.keepAfterMerge === undefined || (await keptByAnotherColumn(ctx, holder, thread)));

        for (const chat of chats) {
            if (chat.keepAfterMerge?.by !== "owner" && !(holderStays && chat === holder)) {
                await setThreadKeepAfterMerge(ctx.db, chat, keep ? { by: "agent", keep } : undefined);
            }
        }

        ctx.log.event("source_control.keep_after_merge", { by: "agent", keep });

        return { status: "saved" as const };
    });

/** The owner's own choice for a chat. Refused while impersonating: it is stored, and shown, as the owner's. */
export const setKeepAfterMerge = authMutation
    .input({ keep: v.boolean(), threadId: v.id("threads") })
    .use(rateLimit("chat/update"))
    .output(v.null())
    .mutation(async ({ args: { keep, threadId }, ctx }) => {
        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "This cannot be changed while impersonating");
        }

        const thread = await requireOwnedThreadIgnoringLock(ctx, threadId, ctx.user.userId);

        await setThreadKeepAfterMerge(ctx.db, thread, { by: "owner", keep });
        ctx.log.event("source_control.keep_after_merge", { by: "owner", keep });

        return null;
    });
