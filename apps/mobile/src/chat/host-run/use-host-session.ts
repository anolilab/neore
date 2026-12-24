import { useEffect, useState } from "react";

import type { HostSession, HostSessionClient } from "./host-session";
import { isHostChat, isMoving, isSessionClosed, watchHostSession } from "./host-session";
import type { HostRunText } from "./text";

/** Why the chat's session takes no message now, or `undefined` when it does. */
const sessionBlock = (session: HostSession | null | undefined, text: HostRunText): string | undefined => {
    if (!session) {
        return undefined;
    }

    if (isMoving(session)) {
        return text.moving;
    }

    if (!isSessionClosed(session)) {
        return undefined;
    }

    return session.signedOut === undefined ? text.session_ended : text.signedOut;
};

export interface HostSessionState {
    /** Why no message can be sent to the agent now: its session is over or moving, or it is still on the last message. */
    block: string | undefined;
    /** Whether a message naming `target` goes to a computer. Asks the server unless the live answer is in for that very chat. */
    isHostSend: (target: string | undefined) => Promise<boolean>;
    /** `null` for a chat that runs in the cloud, `undefined` until the server says which. */
    session: HostSession | null | undefined;
    /** The session, once the screen may show it. */
    shown: HostSession | undefined;
}

/** The coding agent's session behind the chat on screen. `threadId` is undefined until the chat can be read. */
export const useHostSession = ({
    client,
    isShown,
    isTurnRunning,
    text,
    threadId,
}: {
    client: () => HostSessionClient;
    /** False until the chat itself was read, and once it is refused (locked, gone): the session's read does not know a lock. */
    isShown: boolean;
    isTurnRunning: boolean;
    text: HostRunText;
    threadId: string | undefined;
}): HostSessionState => {
    const [live, setLive] = useState<{ session: HostSession | null; threadId: string }>();
    // Another chat's session never shows here.
    const session = live !== undefined && live.threadId === threadId ? live.session : undefined;

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        return watchHostSession(client(), threadId, (next) => setLive({ session: next, threadId }));
        // `client` answers the one client of the app.
    }, [threadId]);

    const isHostSend = async (target: string | undefined): Promise<boolean> => {
        if (target === undefined) {
            return false;
        }

        return target === threadId && session !== undefined ? session !== null : await isHostChat(client(), target);
    };

    return { block: sessionBlock(session, text) ?? (isTurnRunning ? text.turn_running : undefined), isHostSend, session, shown: isShown ? session ?? undefined : undefined };
};
