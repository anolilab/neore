/**
 * Stopping the reply that runs in a chat, with the server's own stops: a cloud reply through `abortThreadStream`, a coding
 * agent's turn on a computer through `cancelHostTurn`. The server decides who may stop (a collaborator is refused the
 * owner's reply with `OWNER_RUN`; only the owner stops a computer's turn); this words what it answered.
 */
import type { LunoraClient, ReturnOf, Unsubscribe } from "@lunora/client";
import { api } from "@neore/backend/api";
import { OWNER_RUN_CODE } from "@neore/backend/chat/owner-guard-codes";
import type { Id } from "@neore/backend/dataModel";

import { isRateLimited } from "@/browser/browser-view-state";
import { isThreadRefusal } from "@/offline/message-read";

import type { StopText } from "./stop-text";

export type StopClient = Pick<LunoraClient, "mutation" | "subscribe">;

export interface ActiveReply {
    /** A coding agent's turn on a computer. */
    isHost: boolean;
    streamId: string;
}

type ActiveStream = ReturnOf<typeof api.chat.streaming.getActiveStreamForThread>;

/** Live: the reply running in the chat, `undefined` when none is (or the server no longer shows this chat). */
export const watchActiveReply = (client: StopClient, threadId: string, onReply: (reply: ActiveReply | undefined) => void): Unsubscribe =>
    client.subscribe(
        api.chat.streaming.getActiveStreamForThread,
        { threadId: threadId as Id<"threads"> },
        // The client passes no value while it reloads its queries for a new sign-in: the last answer stands until the next.
        (stream: ActiveStream | undefined) => {
            if (stream !== undefined) {
                onReply(stream === null ? undefined : { isHost: stream.hostState !== undefined, streamId: stream.streamId });
            }
        },
        {
            // Only a refusal of the chat takes the control away; a lapsed sign-in or a server hiccup leaves it as it was.
            onError: (error: unknown) => {
                if (isThreadRefusal(error)) {
                    onReply(undefined);
                }
            },
        },
    );

const failureText = (error: unknown, isHost: boolean, text: StopText): string => {
    if ((error as { data?: { code?: unknown } } | null)?.data?.code === OWNER_RUN_CODE) {
        return text.ownerRun;
    }

    if (isThreadRefusal(error)) {
        return isHost ? text.hostRefused : text.refused;
    }

    return isRateLimited(error) ? text.rateLimited : text.failed;
};

/** Stops `reply`. Answers what to tell the person, or `undefined` when there is nothing to say (it stopped, or had ended). */
export const stopReply = async (
    client: StopClient,
    { reply, text, threadId }: { reply: ActiveReply; text: StopText; threadId: string },
): Promise<string | undefined> => {
    const thread = threadId as Id<"threads">;

    try {
        // `onlineOnly`: a stop held for later could end a reply started long after the press.
        if (!reply.isHost) {
            await client.mutation(api.chat.functions.abortThreadStream, { threadId: thread }, { onlineOnly: true });

            return undefined;
        }

        const answer = await client.mutation(
            api.acp.remote.cancelHostTurn,
            { streamId: reply.streamId as Id<"persistentStreams">, threadId: thread },
            { onlineOnly: true },
        );

        if (answer.reason === "other_turn") {
            return text.otherTurn;
        }

        return answer.cancelled && answer.delivered === false ? text.hostNotReached : undefined;
    } catch (error) {
        return failureText(error, reply.isHost, text);
    }
};
