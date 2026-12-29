import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { sessionOfThread } from "./sessions";

/** The first sessions of a run are made together, so its chats are among this many of its oldest, however often one of them went on since. */
const RUN_ROWS = 20;

/** One chat of a run, with its newest session. */
export interface RunChat {
    session: Doc<"acpSessions">;
    thread: Doc<"threads">;
}

/**
 * The chats one message was sent to, in the order they were started, for a chat that is one of them: found by the id on their sessions alone (`fanOutId`), and
 * only the caller's own. Chats in the trash are left out. `null` for a chat that was started alone, another person's and an unknown one.
 */
export const runOf = async (ctx: Pick<QueryCtx, "db">, userId: string, id: string): Promise<{ chats: RunChat[]; runId: string } | null> => {
    const threadId = ctx.db.normalizeId("threads", id);
    const own = threadId ? await sessionOfThread(ctx, threadId) : null;

    if (own?.fanOutId === undefined || own.userId !== userId) {
        return null;
    }

    const { page } = await ctx.db.acpSessions.findMany({
        limit: RUN_ROWS,
        orderBy: [{ _creationTime: "asc" }],
        where: { fanOutId: own.fanOutId, userId },
    });
    const chats = await Promise.all(
        [...new Set(page.map((session) => session.threadId))].map(async (chatId) => {
            const [thread, session] = await Promise.all([ctx.db.threads.findFirst({ where: { _id: chatId, userId } }), sessionOfThread(ctx, chatId)]);

            return thread && session && thread.deleted !== true && thread.deletingAt === undefined ? [{ session, thread }] : [];
        }),
    );

    return { chats: chats.flat(), runId: own.fanOutId };
};
