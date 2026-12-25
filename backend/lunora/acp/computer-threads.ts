/** The chats of one paired computer, for the sidebar's filter. */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { listThreadItem } from "../agent/threads";
import { vThreadDocFields as vThreadDocumentFields } from "../agent/validators";
import { authQuery } from "../lib/crpc";

/** The computer's sessions read, newest first. A chat has a session per agent it was switched to, so this covers fewer chats. */
export const COMPUTER_SESSIONS_READ = 300;

/**
 * The caller's chats that run on one of their computers, newest activity first, as the sidebar's list rows. A chat belongs to the
 * computer of its newest session: one that moved to another computer is listed there only. Trashed and temporary chats are left
 * out, and a locked one is its stub, as in the list. Older sessions past {@link COMPUTER_SESSIONS_READ} are not read; the log says so.
 *
 * Not live in the app (`NEVER_LIVE`): a session row is written on every report of a running agent.
 */
export const listComputerThreads = authQuery
    .input({ deviceId: v.id("devices") })
    .output(v.object({ threads: v.array(v.object(vThreadDocumentFields)) }))
    .query(async ({ args: { deviceId }, ctx }) => {
        const { userId } = ctx.user;
        // Scoped by the owner on every read, so another person's device id finds nothing.
        const { page: sessions } = await ctx.db.acpSessions.findMany({
            limit: COMPUTER_SESSIONS_READ,
            orderBy: [{ createdAt: "desc" }],
            where: { deviceId, userId },
        });

        if (sessions.length === 0) {
            return { threads: [] };
        }

        if (sessions.length >= COMPUTER_SESSIONS_READ) {
            ctx.log.event("acp.computer_threads_full", { sessions: sessions.length });
        }

        const newestHere = new Map<string, number>();

        for (const session of sessions) {
            newestHere.set(session.threadId, Math.max(newestHere.get(session.threadId) ?? 0, session.createdAt));
        }

        const threadIds = [...newestHere.keys()] as Doc<"threads">["_id"][];
        const [{ page: threads }, { page: elsewhere }] = await Promise.all([
            ctx.db.threads.findMany({ limit: threadIds.length, where: { _id: { in: threadIds }, runner: "host", userId } }),
            ctx.db.acpSessions.findMany({
                limit: COMPUTER_SESSIONS_READ,
                orderBy: [{ createdAt: "desc" }],
                where: { deviceId: { ne: deviceId }, threadId: { in: threadIds }, userId },
            }),
        ]);
        const moved = new Set(elsewhere.filter((session) => session.createdAt > (newestHere.get(session.threadId) ?? 0)).map((session) => session.threadId));
        const activityOf = (thread: { _creationTime: number; lastReplyAt?: number; updatedAt?: number }): number =>
            Math.max(thread.lastReplyAt ?? 0, thread.updatedAt ?? 0, thread._creationTime);

        return {
            threads: threads
                .filter((thread) => !thread.deleted && !thread.isTemporary && !moved.has(thread._id))
                .toSorted((a, b) => activityOf(b) - activityOf(a))
                .map((thread) => listThreadItem(thread as unknown as Doc<"threads">)),
        };
    });
