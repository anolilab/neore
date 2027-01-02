/**
 * A trash or a delete is refused while a model request (a title, a suggestion, a remember request) is being sent for the chat
 * (`backend/lunora/agent/model-requests.ts`). The request is answered within seconds, so the client asks again by itself, a little
 * later each time, and gives the chat back with a message only when the refusal stays past the last wait.
 */

/** Waits between tries: about 17 seconds in all, the time a request may take. */
export const BUSY_RETRY_DELAYS_MS: ReadonlyArray<number> = [1000, 1500, 2000, 2500, 3000, 3500, 4000];

export interface BusyRetryOptions {
    delaysMs?: ReadonlyArray<number>;
    /** Aborted: the wait ends at once and nothing more is asked, so whatever takes a delete back can stop its retries. */
    signal?: AbortSignal;
    /** A test's own clock. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const wait = async (ms: number, signal?: AbortSignal): Promise<void> =>
    await new Promise<void>((resolve) => {
        if (signal?.aborted) {
            resolve();

            return;
        }

        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
        };
        const timer = setTimeout(done, ms);

        signal?.addEventListener("abort", done, { once: true });
    });

/** Runs `run`, and again after each wait while it is refused with an error `isBusy` names; any other error, or the last wait spent, is thrown. */
export const retryWhileBusy = async <T>(run: () => Promise<T>, isBusy: (error: unknown) => boolean, options: BusyRetryOptions = {}): Promise<T> => {
    const { delaysMs = BUSY_RETRY_DELAYS_MS, signal, sleep = wait } = options;

    for (let attempt = 0; ; attempt += 1) {
        try {
            return await run();
        } catch (error) {
            const delay = delaysMs[attempt];

            if (!isBusy(error) || delay === undefined || signal?.aborted) {
                throw error;
            }

            await sleep(delay, signal);

            if (signal?.aborted) {
                throw error;
            }
        }
    }
};

interface BulkDeleteAnswer {
    /** The rest of the answer, which the caller adds up. */
    [key: string]: unknown;
    /** The chats left out only because a request is being sent for them. Absent from an older server. */
    busyIds?: ReadonlyArray<string>;
}

/**
 * Calls a bulk delete, then again for the chats it left out as busy, after each wait. A chat left out for another reason is not asked
 * again. Returns every answer (the caller adds them up) and the chats still busy once the waits are spent.
 */
export const deleteWhileBusy = async <A extends BulkDeleteAnswer>(
    call: (ids: string[]) => Promise<A>,
    ids: ReadonlyArray<string>,
    options: BusyRetryOptions = {},
): Promise<{ answers: A[]; busyIds: string[] }> => {
    const { delaysMs = BUSY_RETRY_DELAYS_MS, signal, sleep = wait } = options;
    const answers: A[] = [];
    let remaining = [...ids];

    for (let attempt = 0; ; attempt += 1) {
        const answer = await call(remaining);
        const busy = [...(answer.busyIds ?? [])];
        const delay = delaysMs[attempt];

        answers.push(answer);

        if (busy.length === 0 || delay === undefined || signal?.aborted) {
            return { answers, busyIds: busy };
        }

        await sleep(delay, signal);

        if (signal?.aborted) {
            return { answers, busyIds: busy };
        }

        remaining = busy;
    }
};
