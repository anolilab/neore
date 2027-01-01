/** The coding-agent session behind the chat on screen (`getHostSession`, owner only), and what it lets the person do from the phone. */
import type { LunoraClient, ReturnOf, Unsubscribe } from "@lunora/client";
import { api } from "@neore/backend/api";

export type HostSessionClient = Pick<LunoraClient, "query" | "subscribe">;

export type HostSession = NonNullable<ReturnOf<typeof api.acp.functions.getHostSession>>;

/** Live: the chat's session, or `null` for a chat that runs in the cloud (or is not the reader's). */
export const watchHostSession = (client: HostSessionClient, threadId: string, onSession: (session: HostSession | null) => void): Unsubscribe =>
    client.subscribe(
        api.acp.functions.getHostSession,
        { threadId },
        // A reload gap passes no value: the last answer stands until the next.
        (session: HostSession | null | undefined) => {
            if (session !== undefined) {
                onSession(session);
            }
        },
        // A failed read leaves the last answer: a send asks again (`isHostChat`), so it never goes to the wrong runner.
        { onError: () => {} },
    );

/** Whether messages of the chat go to a computer. Read when the live answer is not in yet: a failure ends the send before anything went out. */
export const isHostChat = async (client: HostSessionClient, threadId: string): Promise<boolean> =>
    await client.query(api.acp.functions.getHostSession, { threadId }) !== null;

/** An ended session takes no message, except one the server lets the chat go on from (its start failed, or its app stopped): the next message opens a fresh one. */
export const isSessionClosed = (session: HostSession): boolean => session.status === "ended" && session.canReopen !== true;

/**
 * Why the agent of an ended session never started: it is not on the model the chat was started for, or only somebody at the computer can mend it, since it is
 * signed out there or the project's own agent settings are not trusted. The next message tries again, so this alone never blocks one.
 */
export const startFailureOf = (session: HostSession): "modelNotTaken" | "projectUntrusted" | "signedOut" | undefined => {
    if (session.status !== "ended") {
        return undefined;
    }

    if (session.modelNotTaken !== undefined) {
        return "modelNotTaken";
    }

    if (session.projectUntrusted === true) {
        return "projectUntrusted";
    }

    return session.signedOut === undefined ? undefined : "signedOut";
};

/** Whether the chat is on its way into a worktree of its own: its session is about to end, and the next one takes the messages. */
export const isMoving = (session: HostSession): boolean => session.move !== undefined && session.move.state !== "failed";

/** Whether the last turn stopped before it was done, by a restart or by going silent, and the agent can be asked to go on. */
export const canContinue = (session: HostSession): boolean =>
    session.liveStreamId === undefined && !isSessionClosed(session) && !isMoving(session) && (session.lastEndReason === "interrupted" || session.lastEndReason === "timeout");
