import type { StartedChat } from "./chat-api";
import { ChatError, isClientMessageIdReused, isSessionStarting, isStartInProgress } from "./chat-api";

/**
 * The `clientMessageId` of a send: the id of the returned prompt it resends (a retry, which the server answers with the
 * first send's ids if that one was saved), or a new one for any other send. A returned prompt whose id the server
 * refused (`null`) takes a new one.
 */
export const clientMessageIdFor = (returned: { clientMessageId: string | null } | undefined, newId: () => string): string => returned?.clientMessageId ?? newId();

/** How long a send whose first try is still being saved (409) is waited for: past the server's 2-minute lease, after which it is resumed. */
export const START_IN_PROGRESS_WAIT_MS = 150_000;

/**
 * How long a send whose chat's agent is still opening (409 `session_starting`) is waited for: past the minute a computer has to take a start and the two its
 * agent then has to open. A try after that is told what became of the session. The time an agent takes to load a long chat does not count (`isLoading`): the server
 * ends a load that takes too long.
 */
export const SESSION_STARTING_WAIT_MS = 200_000;

/** The pause between tries while the first one is still being saved, or the agent is still opening. */
export const START_IN_PROGRESS_RETRY_MS = 3000;

/** The pauses before each retry of a send whose outcome is unknown (a timeout, a dropped connection, a 5xx). */
export const START_UNKNOWN_RETRY_DELAYS_MS = [1000, 3000] as const;

/**
 * A try's failure with no answer that it was refused: a timeout, a network failure, a 5xx, a body that would not parse.
 * The same send sent again cannot save twice, so it is retried.
 */
const isUnknownOutcome = (error: unknown): boolean => !(error instanceof ChatError && error.isRefusal) && !isStartInProgress(error);

/**
 * How long to wait before trying a failed send again, or `undefined` when it must not be: a 409 `chat_start_in_progress`
 * is waited out until {@link START_IN_PROGRESS_WAIT_MS}, a 409 `session_starting` until {@link SESSION_STARTING_WAIT_MS}, a try with no answer is retried after each of
 * {@link START_UNKNOWN_RETRY_DELAYS_MS}, and anything else (a refusal, a 422 `client_message_id_reused`) ends it.
 */
const retryDelay = (error: unknown, { elapsedMs, unknownRetries }: { elapsedMs: number; unknownRetries: number }): number | undefined => {
    if (isClientMessageIdReused(error)) {
        return undefined;
    }

    if (isStartInProgress(error)) {
        return elapsedMs < START_IN_PROGRESS_WAIT_MS ? START_IN_PROGRESS_RETRY_MS : undefined;
    }

    if (isSessionStarting(error)) {
        return elapsedMs < SESSION_STARTING_WAIT_MS ? START_IN_PROGRESS_RETRY_MS : undefined;
    }

    return isUnknownOutcome(error) ? START_UNKNOWN_RETRY_DELAYS_MS[unknownRetries] : undefined;
};

/**
 * Starts the chat, trying the same send (`attempt`, which reuses one `clientMessageId`) again while that is safe:
 * - a 409 `chat_start_in_progress` (the first try is still being saved) is waited out, never shown as a failure;
 * - a 409 `session_starting` (the chat's coding agent is still opening) is waited out too, so the message goes by itself once the agent is ready;
 * - a try with no answer is sent again, up to the delays in {@link START_UNKNOWN_RETRY_DELAYS_MS};
 * - a refusal, a 422 `client_message_id_reused` and a stop (`signal`) end it at once.
 * A resend the server already took answers like a first send, with `duplicate: true` and that send's ids.
 */
export const startWithRetries = async ({
    attempt,
    isLoading = () => false,
    now = Date.now,
    signal,
    sleep,
}: {
    attempt: () => Promise<StartedChat>;
    /** Whether the chat's agent loads its saved session right now. */
    isLoading?: () => boolean;
    now?: () => number;
    signal?: AbortSignal;
    sleep: (ms: number) => Promise<void>;
}): Promise<StartedChat> => {
    // A send stopped before its first try (the screen left while the token was fetched) sends nothing at all.
    if (signal?.aborted) {
        throw new ChatError("The send was stopped.");
    }

    let startedAt = now();
    const tryFrom = async (unknownRetries: number): Promise<StartedChat> => {
        try {
            return await attempt();
        } catch (error) {
            if (isSessionStarting(error) && isLoading()) {
                startedAt = now();
            }

            const delay = signal?.aborted ? undefined : retryDelay(error, { elapsedMs: now() - startedAt, unknownRetries });

            if (delay === undefined) {
                throw error;
            }

            await sleep(delay);

            if (signal?.aborted) {
                throw error;
            }

            return await tryFrom(isUnknownOutcome(error) ? unknownRetries + 1 : unknownRetries);
        }
    };

    return await tryFrom(0);
};

/**
 * The reply stream to follow after a start, or `undefined` when there is none (`streaming: false`): a resend whose reply
 * has no stream left to follow, which the chat's saved messages show instead. Following an absent token would fail and
 * call a delivered message's reply unfinished.
 */
export const replyStreamOf = (started: StartedChat): { streamId: string; streamToken: string } | undefined => {
    if (!started.streaming || started.streamId === null || started.streamToken === undefined) {
        return undefined;
    }

    return { streamId: started.streamId, streamToken: started.streamToken };
};

/**
 * Waits `ms`, or until `signal` aborts: it then resolves at once and clears its timer, so a stopped send leaves its retry
 * delay at once. It resolves rather than rejects, so `startWithRetries` still ends the send with its own error.
 */
export const abortableSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
        return;
    }

    await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
        };

        timer = setTimeout(done, ms);
        signal?.addEventListener("abort", done, { once: true });
    });
};

/**
 * What a send does once its start answered: go on, or, when it was stopped while the start was out, change nothing more on
 * the screen (the server has the message). A send a sign-out stopped (`signed-out`) also drops its local rows and hold.
 */
export const afterStart = ({ isAborted, isSignedOut }: { isAborted: boolean; isSignedOut: boolean }): "continue" | "signed-out" | "stopped" => {
    if (!isAborted) {
        return "continue";
    }

    return isSignedOut ? "signed-out" : "stopped";
};
