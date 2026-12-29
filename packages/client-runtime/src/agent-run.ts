/** The chats one message was sent to on a computer (`acp/fan-out.ts#getRun`), and stopping them together, for the web and the phone. */

/** What a Stop needs of one chat of a run. */
export interface RunChat {
    /** It goes on by itself when its usage limit resets. */
    continuesLater?: true;
    /** The turn that runs now. */
    liveStreamId?: string;
    state: string;
    threadId: string;
}

/**
 * What became of one chat: `stopped`; `not_reached` when its turn was ended and the computer did not hear of it, so the agent may go on; `went_on` when another
 * turn had begun by then; `failed` when nobody answered or the stop was refused.
 */
export type RunStopOutcome = "failed" | "not_reached" | "stopped" | "went_on";

interface RunStops {
    /** The chat's own Stop (`cancelHostTurn`): of the turn named, or with `start` of an agent that has not opened yet. */
    stop: (input: { start?: true; streamId?: string; threadId: string }) => Promise<{ cancelled: boolean; delivered?: boolean; reason?: string }>;
    /** Takes back the wish to go on at the reset (`cancelContinueAtReset`). */
    stopContinue: (threadId: string) => Promise<unknown>;
}

const isStarting = ({ liveStreamId, state }: RunChat): boolean => liveStreamId === undefined && state === "starting";

/** Whether anything of the chat runs, starts, or will go on by itself. */
export const canStopRunChat = (chat: RunChat): boolean => chat.liveStreamId !== undefined || isStarting(chat) || chat.continuesLater === true;

const stopOne = async (chat: RunChat, { stop, stopContinue }: RunStops): Promise<RunStopOutcome> => {
    const { liveStreamId, threadId } = chat;

    try {
        if (chat.continuesLater === true) {
            await stopContinue(threadId);
        }

        if (liveStreamId === undefined && !isStarting(chat)) {
            return "stopped";
        }

        const { cancelled, delivered, reason } = await stop({
            threadId,
            ...(liveStreamId === undefined ? { start: true as const } : { streamId: liveStreamId }),
        });

        if (cancelled) {
            return delivered === false ? "not_reached" : "stopped";
        }

        // A turn that had ended by then left nothing to stop. An agent that opened meanwhile is no longer starting, and may be at work.
        return reason === "other_turn" || liveStreamId === undefined ? "went_on" : "stopped";
    } catch {
        return "failed";
    }
};

/** Stops every chat of a run that does something, each with its own Stop, so one that fails keeps none of the others going. */
export const stopRun = async <Chat extends RunChat>(chats: ReadonlyArray<Chat>, stops: RunStops): Promise<{ chat: Chat; outcome: RunStopOutcome }[]> =>
    await Promise.all(
        chats
            .filter((chat) => canStopRunChat(chat))
            .map(async (chat) => {
                return { chat, outcome: await stopOne(chat, stops) };
            }),
    );
