/**
 * Stopping the reply that runs in a chat, with the server's own stops: a cloud reply through `stopRun`, a coding agent's
 * turn on a computer through `cancelHostTurn`, each naming the run on screen so a late Stop never ends a newer one. The
 * server decides who may stop (a collaborator is refused the owner's reply with `OWNER_RUN`; only the owner stops a
 * computer's turn); this words what it answered.
 */
import type { LunoraClient, ReturnOf, Unsubscribe } from "@lunora/client";
import { api } from "@neore/backend/api";
import { OWNER_RUN_CODE } from "@neore/backend/chat/owner-guard-codes";
import type { Id } from "@neore/backend/dataModel";

import { isRateLimited } from "@/browser/browser-view-state";
import { isThreadRefusal } from "@/offline/message-read";

import type { StopText } from "./stop-text";

export type StopClient = Pick<LunoraClient, "mutation" | "subscribe">;

/** How far a computer's turn got: `accepted` until the computer has the message, `received` until the agent starts, then `running`. */
export type HostStage = "accepted" | "received" | "running";

export interface ActiveReply {
    /** Set for a computer's turn. */
    hostStage?: HostStage;
    /** A coding agent's turn on a computer. */
    isHost: boolean;
    streamId: string;
}

type ActiveStream = ReturnOf<typeof api.chat.streaming.getActiveStreamForThread>;

const hostPart = ({ hostState }: NonNullable<ActiveStream>): Pick<ActiveReply, "hostStage" | "isHost"> => {
    if (hostState === undefined) {
        return { isHost: false };
    }

    return { hostStage: hostState === "ended" ? "running" : hostState, isHost: true };
};

/** Live: the reply running in the chat, `undefined` when none is (or the server no longer shows this chat). */
export const watchActiveReply = (client: StopClient, threadId: string, onReply: (reply: ActiveReply | undefined) => void): Unsubscribe =>
    client.subscribe(
        api.chat.streaming.getActiveStreamForThread,
        { threadId: threadId as Id<"threads"> },
        // The client passes no value while it reloads its queries for a new sign-in: the last answer stands until the next.
        (stream: ActiveStream | undefined) => {
            if (stream !== undefined) {
                onReply(stream === null ? undefined : { ...hostPart(stream), streamId: stream.streamId });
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

/**
 * `stopRun`'s two `CONFLICT`s carry no code, only their words (`stopActiveForThread`): a group chat's turn is stopped as a
 * whole, and a run is not stopped by id while another reply is live.
 */
const GROUP_CHAT_REFUSAL = "This is a group chat. Stop its turn from the app.";
const OTHER_REPLY_REFUSAL = "Another reply is running in this thread. Stop them from the app.";

const failureText = (error: unknown, isHost: boolean, text: StopText): string => {
    if ((error as { data?: { code?: unknown } } | null)?.data?.code === OWNER_RUN_CODE) {
        return text.ownerRun;
    }

    if (isThreadRefusal(error)) {
        return isHost ? text.hostRefused : text.refused;
    }

    if ((error as { message?: unknown } | null)?.message === OTHER_REPLY_REFUSAL) {
        return text.otherReply;
    }

    return isRateLimited(error) ? text.rateLimited : text.failed;
};

const stopCloudReply = async (client: StopClient, { reply, text, threadId }: { reply: ActiveReply; text: StopText; threadId: Id<"threads"> }) => {
    try {
        const answer = await client.mutation(api.chat.functions.stopRun, { streamId: reply.streamId, threadId }, { onlineOnly: true });

        if (answer.outcome === "superseded") {
            return text.otherTurn;
        }

        return answer.outcome === "not_found" ? text.failed : undefined;
    } catch (error) {
        if ((error as { message?: unknown } | null)?.message !== GROUP_CHAT_REFUSAL) {
            throw error;
        }

        // Ends the turn after the speaker now replying. Stopping that speaker too would take a stop of the whole thread, which
        // could end a newer turn.
        await client.mutation(api.chat.group.functions.stopGroupTurn, { threadId }, { onlineOnly: true });

        return text.groupStopping;
    }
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
            return await stopCloudReply(client, { reply, text, threadId: thread });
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
