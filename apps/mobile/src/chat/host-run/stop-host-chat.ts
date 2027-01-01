import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

const waiting = new Map<string, Set<() => void>>();

/** A send of a chat waits for its agent to open: `giveBack` ends that wait and gives the message back, also while the chat's screen is under another one. */
export const registerWaitingSend = (threadId: string, giveBack: () => void): () => void => {
    const sends = waiting.get(threadId) ?? new Set();

    sends.add(giveBack);
    waiting.set(threadId, sends);

    return () => {
        sends.delete(giveBack);
    };
};

/** Gives back what still waits to be sent in the chat: once the chat is stopped, it would go to a fresh agent by itself. */
export const giveBackWaiting = (threadId: string): void => {
    const sends = waiting.get(threadId) ?? [];

    for (const giveBack of sends) {
        giveBack();
    }
};

interface StopInput {
    /** Of an agent that has not opened yet, in place of a turn. */
    start?: true;
    streamId?: string;
    threadId: string;
}

/** Stops a coding agent's chat, for its own Stop and for one of every agent of a message. `onlineOnly`: a stop held for later could end a turn started long after the press. */
export const stopHostChat = async (client: Pick<LunoraClient, "mutation">, { start, streamId, threadId }: StopInput) => {
    giveBackWaiting(threadId);

    return await client.mutation(
        api.acp.remote.cancelHostTurn,
        { ...start !== undefined && { start }, ...streamId !== undefined && { streamId: streamId as Id<"persistentStreams"> }, threadId: threadId as Id<"threads"> },
        { onlineOnly: true },
    );
};
