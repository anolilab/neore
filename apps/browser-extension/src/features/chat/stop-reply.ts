import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import { OWNER_RUN_CODE } from "@neore/backend/chat/owner-guard-codes";
import type { Id } from "@neore/backend/dataModel";

export type StopClient = Pick<LunoraClient, "mutation">;

export interface StopTarget {
    /** The prompt message `/v1/chat` created: the run answering it is the one that stops. */
    messageId: string;
    threadId: string;
}

export const STOP_FAILED_MESSAGE = "Could not stop the reply. It is still running. Try again.";
export const STOP_OWNER_RUN_MESSAGE = "The owner’s reply is running. Only they can stop it.";

export type StopResult = { ok: true } | { message: string; ok: false };

/**
 * Stops the reply to `messageId`, with the call the web app's Stop makes (`abortStreamByMessageId`). `onlineOnly`: a stop held
 * for later could end a reply started long after the press. Nothing to stop (`aborted: false`) means the reply had already
 * ended, which is what the person wanted. A failure is said, and the reply is left running.
 */
export const stopReply = async (client: StopClient, { messageId, threadId }: StopTarget): Promise<StopResult> => {
    try {
        await client.mutation(api.chat.functions.abortStreamByMessageId, { messageId, threadId: threadId as Id<"threads"> }, { onlineOnly: true });

        return { ok: true };
    } catch (error) {
        const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

        return { message: code === OWNER_RUN_CODE ? STOP_OWNER_RUN_MESSAGE : STOP_FAILED_MESSAGE, ok: false };
    }
};

export interface StopController {
    /** A send went out: until its ids arrive there is nothing to name yet. */
    beginSend: () => void;
    /** The reply ended (or none was started). */
    endRun: () => void;
    /** The send failed: a Stop waiting for it has nothing to stop. */
    failSend: () => void;
    /** The person pressed Stop. Settled when the press has been answered. */
    press: () => Promise<void>;
    /** The ids `/v1/chat` answered with, or `null` when it named no run. A Stop pressed meanwhile goes out now. */
    setRun: (run: StopTarget | null) => Promise<void>;
}

/**
 * When a Stop goes out. One at a time, however often the control is pressed. A press between Send and the ids waits for them
 * and stops that run, the moment it can be named; a press with nothing running does nothing. A failure is said and the reply
 * keeps running, so a second press tries again.
 */
export const createStopController = (dependencies: {
    client: StopClient;
    onFailed: (message: string) => void;
    onStopping: (isStopping: boolean) => void;
}): StopController => {
    let run: StopTarget | null = null;
    let isSending = false;
    let isWaiting = false;
    let isStopping = false;

    const stop = async (target: StopTarget): Promise<void> => {
        isStopping = true;
        dependencies.onStopping(true);

        const result = await stopReply(dependencies.client, target);

        isStopping = false;
        dependencies.onStopping(false);

        if (!result.ok) {
            dependencies.onFailed(result.message);
        }
    };

    return {
        beginSend: () => {
            isSending = true;
            isWaiting = false;
            run = null;
        },
        endRun: () => {
            run = null;
        },
        failSend: () => {
            isSending = false;

            if (isWaiting) {
                isWaiting = false;
                dependencies.onStopping(false);
            }
        },
        press: async () => {
            if (isStopping || isWaiting) {
                return;
            }

            if (run) {
                await stop(run);
            } else if (isSending) {
                isWaiting = true;
                dependencies.onStopping(true);
            }
        },
        setRun: async (next) => {
            isSending = false;
            run = next;

            if (!isWaiting) {
                return;
            }

            isWaiting = false;

            if (next) {
                await stop(next);
            } else {
                dependencies.onStopping(false);
            }
        },
    };
};
