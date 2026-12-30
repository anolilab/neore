/** What the commands that start a run and may wait for it share: the exit codes, what an unclear answer means, and the wait. */
import { ApiError } from "./client";
import type { Context } from "./commands";

const POLL_MS = 3000;

/** Exit codes of `thread start|send` for an answer: a reply (0), a failed run (1), no finished reply yet (2). */
export const THREAD_EXIT = { failed: 1, ok: 0, other: 2 } as const;

/** Error codes after which the run may have started, besides any 5xx: the send was lost, or a retry found it in progress or could not tell. */
const MAYBE_RUNNING_CODES: ReadonlySet<string> = new Set(["idempotency_in_progress", "idempotency_outcome_unknown", "network_error"]);

const readLaterHint = (threadId: string | undefined): string =>
    threadId
        ? `read it later with \`neore threads show ${threadId}\``
        : "find the new thread with `neore threads ls`, then read it with `neore threads show <thread-id>`";

/**
 * Whether the server may have run the send despite the error: a 5xx, one of {@link MAYBE_RUNNING_CODES}, or a success
 * status whose body could not be read.
 */
const isPossiblyRun = (error: ApiError): boolean =>
    error.status >= 500 || MAYBE_RUNNING_CODES.has(error.code) || (error.code === "invalid_response" && error.status >= 200 && error.status < 300);

/** A success answer to a send that names no thread: the run started, but the CLI cannot say where. */
export const requireThreadId = <T extends { threadId?: unknown }>(answer: T | null, status: number): T & { threadId: string } => {
    if (answer === null || typeof answer !== "object" || typeof answer.threadId !== "string" || answer.threadId === "") {
        throw new ApiError({ code: "invalid_response", message: "The API answered without a thread id.", status });
    }

    return answer as T & { threadId: string };
};

/** Runs one send; an error after which the run may have started names where to find it instead of inviting a resend. */
export const withReadLaterHint = async <T>(threadId: string | undefined, request: Promise<T>): Promise<T> => {
    try {
        return await request;
    } catch (error) {
        if (error instanceof ApiError && isPossiblyRun(error)) {
            // A new invocation sends a new idempotency key, so sending again could start and bill a second run.
            throw new ApiError({
                code: error.code,
                details: error.details,
                message: `${error.message} The run may have started; ${readLaterHint(threadId)} before sending it again.`,
                requestId: error.requestId,
                status: error.status,
            });
        }

        throw error;
    }
};

/** Asks with `read` until `isOver`, or for `maxMs` at most, and answers what it read last. */
export const pollUntil = async <T>(
    context: Pick<Context, "now" | "sleep">,
    read: () => Promise<T>,
    { isOver, maxMs }: { isOver: (run: T) => boolean; maxMs: number },
): Promise<T> => {
    const until = context.now() + maxMs;
    let run = await read();

    while (!isOver(run) && context.now() < until) {
        await context.sleep(POLL_MS);
        run = await read();
    }

    return run;
};
