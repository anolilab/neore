/** The chats one message was sent to on a computer (`acp/fan-out.ts#getRun`), and stopping them together, for the web and the phone. */

/** What a Stop needs of one chat of a run. */
export interface RunChat {
    /** It goes on by itself when its usage limit resets. */
    continuesLater?: true;
    /** Its agent still opens, whether or not a message waits for it. */
    isOpening?: true;
    /** The turn that runs now, or waits for the agent to open. */
    liveStreamId?: string;
    threadId: string;
}

/**
 * What became of one chat: `stopped`, or asked to; `unreachable` when its computer is not online, and `not_reached` when the stop could not be handed to it, so
 * the agent may go on in both; `went_on` when something newer runs; `failed` when nobody answered or the stop was refused.
 */
export type RunStopOutcome = "failed" | "not_reached" | "stopped" | "unreachable" | "went_on";

interface StopAnswer {
    cancelled: boolean;
    delivered?: boolean;
    reason?: string;
    unreachable?: true;
}

interface RunStops<Chat> {
    /** Keeps what waits in the chat from being sent once it is stopped, as the chat's own Stop does. Called for every chat, first. */
    hold: (threadId: string) => void;
    /** The run as it is now. */
    read: () => Promise<ReadonlyArray<Chat>>;
    /** The chat's own Stop: of the turn named, or with `start` of an agent that has not opened yet. */
    stop: (input: { start?: true; streamId?: string; threadId: string }) => Promise<StopAnswer>;
    /** Takes back the wish to go on at the reset (`cancelContinueAtReset`). */
    stopContinue: (threadId: string) => Promise<unknown>;
}

/** Whether anything of the chat runs, starts, or will go on by itself. */
export const canStopRunChat = ({ continuesLater, isOpening, liveStreamId }: RunChat): boolean =>
    liveStreamId !== undefined || isOpening === true || continuesLater === true;

/** `undefined` when there was nothing left to stop by then: what the chat does now decides. */
const stopOne = async (
    { continuesLater, isOpening, liveStreamId, threadId }: RunChat,
    { stop, stopContinue }: Pick<RunStops<RunChat>, "stop" | "stopContinue">,
): Promise<RunStopOutcome | undefined> => {
    try {
        if (continuesLater === true) {
            await stopContinue(threadId);
        }

        // The turn first: ending the start with its message still waiting would tell the person that the agent failed.
        const answers = [
            ...(liveStreamId === undefined ? [] : [await stop({ streamId: liveStreamId, threadId })]),
            ...(isOpening === true ? [await stop({ start: true, threadId })] : []),
        ];

        if (answers.some(({ delivered }) => delivered === false)) {
            return "not_reached";
        }

        if (answers.some(({ unreachable }) => unreachable === true)) {
            return "unreachable";
        }

        return answers.every(({ cancelled }) => cancelled) ? "stopped" : undefined;
    } catch {
        return "failed";
    }
};

/** Stops every chat of a run that does something, each with its own Stop, so one that fails keeps none of the others going. */
export const stopRun = async <Chat extends RunChat>(
    chats: ReadonlyArray<Chat>,
    { hold, read, ...stops }: RunStops<Chat>,
): Promise<{ chat: Chat; outcome: RunStopOutcome }[]> => {
    for (const { threadId } of chats) {
        hold(threadId);
    }

    const asked = await Promise.all(
        chats
            .filter((chat) => canStopRunChat(chat))
            .map(async (chat) => {
                return { chat, outcome: await stopOne(chat, stops) };
            }),
    );
    let now: ReadonlyArray<Chat> | undefined;

    if (asked.some(({ outcome }) => outcome === undefined)) {
        now = await read().catch(() => undefined);
    }

    const judge = ({ liveStreamId, threadId }: Chat): RunStopOutcome => {
        if (now === undefined) {
            return "failed";
        }

        const after = now.find((chat) => chat.threadId === threadId);

        return after?.isOpening === true || (after?.liveStreamId !== undefined && after.liveStreamId !== liveStreamId) ? "went_on" : "stopped";
    };

    return asked.map(({ chat, outcome }) => {
        return { chat, outcome: outcome ?? judge(chat) };
    });
};
