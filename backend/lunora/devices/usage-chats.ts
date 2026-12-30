/** Whose chats the coding agent sessions on the Diagnostics page are. The computer knows its sessions by id alone. */
import { v } from "lunorash/server";

import { ownHostThread, sessionOfDevice } from "../acp/lib/host-thread";
import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";

/** A page shows the sessions of one week at most, and asks for the ones it shows. */
const MAX_SESSIONS = 50;
const MAX_SESSION_ID_CHARS = 200;

const vUsageChat = v.object({
    agentLabel: v.string(),
    /** A locked chat says so, and its title stays here. */
    isLocked: v.optional(v.literal(true)),
    sessionId: v.string(),
    threadId: v.id("threads"),
    title: v.optional(v.string()),
});

/**
 * The caller's chats behind sessions of one of their computers. A session that is not theirs, that has no chat any more or whose chat
 * is in the trash is left out.
 *
 * Not live in the app (`NEVER_LIVE`): a session row is written on every report of a running agent.
 */
export const listUsageChats = authQuery
    .input({ deviceId: v.id("devices"), sessionIds: v.array(v.string().max(MAX_SESSION_ID_CHARS)).max(MAX_SESSIONS) })
    .output(v.array(vUsageChat))
    .query(async ({ args: { deviceId, sessionIds }, ctx }) => {
        const { userId } = ctx.user;
        const chats = await Promise.all(
            [...new Set(sessionIds)].map(async (sessionId) => {
                const session = await sessionOfDevice(ctx, { deviceId, hostSessionId: sessionId, userId });
                const thread = session === undefined ? null : await ownHostThread(ctx, session.threadId, userId);

                if (session === undefined || thread === null) {
                    return [];
                }

                return [
                    {
                        agentLabel: session.agentLabel,
                        sessionId,
                        threadId: thread._id,
                        // Judged at each read: a lock can come at any time.
                        ...(isThreadLocked(thread) ? { isLocked: true as const } : thread.title !== undefined && { title: thread.title }),
                    },
                ];
            }),
        );

        return chats.flat();
    });
