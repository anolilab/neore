/**
 * Pipes an AI SDK `fullStream` into `persistentChunks`, the table the gateway
 * polls and the client's streaming placeholder reads.
 *
 * Text and reasoning are buffered and flushed at sentence delimiters (and at the
 * reasoning → answer boundary), with two exceptions that bound what a reader
 * waits for: the FIRST delta is written at once — it is the user's
 * time-to-first-token, and a long opening sentence used to hold it back until
 * its full stop — and a buffer older than {@link MAX_FLUSH_INTERVAL_MS} is
 * written whatever it ends with, so text without sentence punctuation (code,
 * tables, CJK) still streams instead of landing in one piece at the end. The
 * FINAL chunk is not written here — the caller decides when the stream is
 * done, because the interactive run has more to do before it may close the
 * stream.
 *
 * Steering (`chat/steering.ts`): when `steeredBefore` says a message was
 * delivered before the step that is starting, the text so far is flushed and a
 * `restart` marker chunk follows. Everything before the marker is a saved
 * message above the steered one by then, so readers show only what follows.
 *
 * A stream `error` part is not swallowed the way `textStream` swallowed it: the
 * stream is drained, whatever text arrived is flushed, and a
 * {@link StreamFailedError} is thrown so the caller's catch writes the error
 * chunk and marks the thread failed.
 *
 * A tool call shows while the model writes its arguments and while it runs (`live-tool-calls.ts`), until its step is saved.
 *
 * A sidebar stop ends the stream row, which a run notices on its next chunk write. A
 * long tool step writes none, so the pipe also looks at the row: while no part has
 * arrived for {@link STOP_POLL_MS}. A stop found that way
 * is thrown as a refused write, the same as one found on a write, so the caller's
 * `endStoppedRun` saves the owed text and aborts the model call and its tools.
 */
import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import { stepCountIs } from "ai";
import type { ActionCtx } from "../../_generated/server";
import { createToolProgressWriter, ProgressStreamClosedError } from "./mcp-progress";
import type { LiveToolCalls } from "./live-tool-calls";
import { isRunReplaced } from "./run-epoch";
import type { ToolProgressSink } from "./mcp-progress";

/** Sentence delimiter check — same as persistent/client.ts:30. */
const hasDelimeter = (text: string) => text.includes(".") || text.includes("!") || text.includes("?");

/**
 * The longest buffered text waits for a delimiter before it is written anyway.
 * The gateway relay reads new chunks within ~50ms (`/chat/chunks` long-poll), so
 * this, not the relay, sets the update cadence of punctuation-free text.
 */
export const MAX_FLUSH_INTERVAL_MS = 150;

/** How long the pipe waits without a part before it asks whether the stream was stopped. */
export const STOP_POLL_MS = 2000;

/** The model stream yielded an `error` part. `cause` is the part's raw error. */
export class StreamFailedError extends Error {
    public constructor(cause: unknown) {
        // The caller's catch matches on `message` ("Rate limit", "not found") to
        // pick a safe user-facing text, so carry the provider's message through.
        let message = "Model stream failed";

        if (cause instanceof Error) {
            ({ message } = cause);
        } else if (typeof cause === "string") {
            message = cause;
        }

        super(message, { cause });
        this.name = "StreamFailedError";
    }
}

/** Brands a refused chunk write, so a caller can tell it from any other failure. */
const WRITE_REFUSED = Symbol.for("neore.stream-write-refused");

/** Text a run still owes its reply, as a refused write leaves it. */
export interface StreamText {
    reasoning: string;
    text: string;
}

/** A refused chunk write: the run's stream was ended while it was writing (a stop). */
export interface StreamWriteRefused extends Error {
    /** What the reply still needs: the text since the run's last finished step, and what was not yet written. */
    pending: StreamText;
}

/**
 * Wraps a `CONFLICT` from `addChunk`, which is how a stop shows up on a write. The original
 * error is the `cause`, so a refusal that is not a stop can be rethrown as it was.
 */
export const streamWriteRefused = (pending: StreamText, cause: unknown): StreamWriteRefused =>
    Object.assign(new Error("Stream write refused: the stream was ended", { cause }), { pending, [WRITE_REFUSED]: true });

export const isStreamWriteRefused = (error: unknown): error is StreamWriteRefused => typeof error === "object" && error !== null && WRITE_REFUSED in error;

/** The error a caller should see: the original of a refused write, anything else as it was. */
export const originalWriteError = (error: unknown): unknown => (isStreamWriteRefused(error) ? error.cause : error);

/** Turns a `CONFLICT` from `addChunk` into a refused write that keeps `pending`; any other error passes through. */
export const asRefusedWrite = (error: unknown, pending: StreamText): unknown => {
    // A thrown `LunoraError` carries `code`; a wire-decoded one carries it in `data`.
    const { code, data } = (error ?? {}) as { code?: unknown; data?: { code?: unknown } };

    return code === "CONFLICT" || data?.code === "CONFLICT" ? streamWriteRefused(pending, error) : error;
};

const STOPPED = Symbol("stopped");

/**
 * Whether a sidebar stop ended the stream row: `done` is only ever written to a run's live stream by
 * `stopActiveForThread`. A failed read is not a stop. Without `runQuery` there is nothing to ask.
 */
export const isStreamStopped = async (ctx: Partial<Pick<ActionCtx, "runQuery">>, streamId: string): Promise<boolean> => {
    if (ctx.runQuery === undefined) {
        return false;
    }

    // A try block, not a `.catch` on the call: a `runQuery` that throws before it returns a promise is a failed read too.
    try {
        return (await ctx.runQuery(internal.chat.streaming.persistent.library.getStreamStatus, { streamId: streamId as Id<"persistentStreams"> })) === "done";
    } catch {
        return false;
    }
};

/**
 * The `stopWhen` for a run's `streamText`: the step cap, and a stop found after a step's tools finished, so the
 * next model call never starts. The pipe cannot gate it, because the SDK starts the next step without waiting for a reader.
 */
export const stopWhenStopped = (ctx: Partial<Pick<ActionCtx, "runQuery">>, streamId: string, maxSteps: number) => [
    stepCountIs(maxSteps),
    async () => await isStreamStopped(ctx, streamId),
];

/**
 * Where a run's MCP tool calls report progress: a chunk on `streamId`, throttled per call (`mcp-progress.ts`).
 * A refused write (the stream was stopped) is the writer's to swallow; it never fails the tool.
 */
export const toolProgressSink = (ctx: Pick<ActionCtx, "runMutation">, streamId: string, runEpoch?: number): ToolProgressSink =>
    createToolProgressWriter(async (toolProgress) => {
        try {
            await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
                final: false,
                ...(runEpoch !== undefined && { runEpoch }),
                streamId: streamId as Id<"persistentStreams">,
                text: "",
                toolProgress,
            });
        } catch (error) {
            // `addChunk` answers CONFLICT once the stream is no longer streaming; that one is final.
            if (
                (error as { code?: string; data?: { code?: string } }).code === "CONFLICT" ||
                (error as { data?: { code?: string } }).data?.code === "CONFLICT" ||
                isRunReplaced(error)
            ) {
                throw new ProgressStreamClosedError();
            }

            throw error;
        }
    });

export interface PipedStream {
    /** Wall-clock ms of the first non-empty delta, if any. */
    firstTokenTime: number | undefined;
    /** Buffered text/reasoning not yet flushed — pass to the final chunk. */
    pending: StreamText;
    /** Text written since the last finished step. Those steps' messages are saved by the agent; this is the rest. */
    unsaved: StreamText;
}

/**
 * Yields `source`'s parts, and throws `onStop()` once `isStopped` answers true after `pollMs` without `lastActivityAt()`
 * moving. The caller reports its last chunk write, not the last part: tool-input deltas and step markers never write one,
 * so a stop during them has to be found here. A part still pending then is abandoned: the abort the caller issues
 * next ends it, and returning the iterator now would wait on that pending read. Any other early exit closes the source.
 */
async function* untilStopped<T>(
    source: AsyncIterable<T>,
    isStopped: () => Promise<boolean>,
    onStop: () => Error,
    pollMs: number,
    lastActivityAt: () => number,
): AsyncGenerator<T> {
    const iterator = source[Symbol.asyncIterator]();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watching = true;
    let stopFound = false;
    // True only while the consumer holds a part: leaving then (a failed write) is an early exit that must close the source.
    let consumerHoldsPart = false;
    // The wait for the part being read, if there is one. Each wait is its own promise, so nothing long-lived holds on to a settled part.
    let wake: (() => void) | undefined;
    // `isStopped` answers false for a failed read, so a poll never rejects and always schedules the next one.
    const poll = async () => {
        if (watching && Date.now() - lastActivityAt() >= pollMs && (await isStopped())) {
            stopFound = true;
            wake?.();

            return;
        }

        if (watching) {
            tick();
        }
    };
    const tick = () => {
        timer = setTimeout(() => {
            void poll();
        }, pollMs);
    };

    tick();

    try {
        while (true) {
            // A stop found while the consumer was busy ends the run before another read, so no part is taken and dropped.
            if (stopFound) {
                throw onStop();
            }

            const next = iterator.next();
            const step: IteratorResult<T> | typeof STOPPED = await new Promise<IteratorResult<T> | typeof STOPPED>((resolve, reject) => {
                wake = () => {
                    resolve(STOPPED);
                };
                next.then(resolve).catch(reject);
            });

            wake = undefined;

            if (step === STOPPED) {
                // The abandoned read may still fail once the caller aborts: nobody is left to hear it.
                next.catch(() => undefined);

                throw onStop();
            }

            if (step.done) {
                return;
            }

            consumerHoldsPart = true;
            yield step.value;
            consumerHoldsPart = false;
        }
    } finally {
        watching = false;
        clearTimeout(timer);

        // A consumer that left on its own error would have closed the source with a plain `for await`; do the same, so the
        // model stream's reader is not left open. A stop leaves a read pending that the caller's abort ends, so it is not closed here.
        if (consumerHoldsPart) {
            await iterator.return?.().catch(() => undefined);
        }
    }
}

interface PipeOptions {
    /** Shows the tool calls the model writes and runs (`live-tool-calls.ts`); without it none is shown before its step is saved. */
    liveCalls?: LiveToolCalls;
    runEpoch?: number;
    steeredBefore?: () => boolean;
    stopPollMs?: number;
}

/** What a run writes with: without `runQuery` the pipe only learns of a stop from a refused write. */
type PipeCtx = Partial<Pick<ActionCtx, "runQuery">> & Pick<ActionCtx, "runMutation">;
type FullStream = AsyncIterable<{ error?: unknown; text?: string; type: string }>;

const pipeParts = async (
    ctx: PipeCtx,
    streamId: string,
    fullStream: FullStream,
    { liveCalls, runEpoch, steeredBefore, stopPollMs = STOP_POLL_MS }: PipeOptions,
): Promise<PipedStream> => {
    let pending: StreamText = { reasoning: "", text: "" };
    let unsaved: StreamText = { reasoning: "", text: "" };
    let firstTokenTime: number | undefined;
    let streamError: { error: unknown } | undefined;
    /** When the last chunk was written; `undefined` until the first one is. */
    let lastFlushAt: number | undefined;

    const flush = async (): Promise<void> => {
        const chunk = pending;
        const owed = { reasoning: unsaved.reasoning + chunk.reasoning, text: unsaved.text + chunk.text };

        try {
            await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
                final: false,
                reasoning: chunk.reasoning || undefined,
                ...(runEpoch !== undefined && { runEpoch }),
                streamId: streamId as Id<"persistentStreams">,
                text: chunk.text,
            });
        } catch (error) {
            throw asRefusedWrite(error, owed);
        }

        unsaved = owed;
        pending = { reasoning: "", text: "" };
        lastFlushAt = Date.now();
    };

    // Everything written so far belongs above the steered message: flush it, then mark the cut.
    const restartAfterSteer = async (): Promise<void> => {
        if (pending.text || pending.reasoning) {
            await flush();
        }

        try {
            await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
                final: false,
                restart: true,
                ...(runEpoch !== undefined && { runEpoch }),
                streamId: streamId as Id<"persistentStreams">,
                text: "",
            });
        } catch (error) {
            // A stop: the steps before the marker are saved, so nothing is owed.
            throw asRefusedWrite(error, unsaved);
        }

        lastFlushAt = Date.now();
    };

    const isStopped = async () => await isStreamStopped(ctx, streamId);
    const refusedByStop = () =>
        streamWriteRefused({ reasoning: unsaved.reasoning + pending.reasoning, text: unsaved.text + pending.text }, new Error("Stream was stopped"));

    // `fullStream`, not `textStream`: reasoning deltas only exist on the full
    // stream, and the client renders them live from `persistentChunks.reasoning`.
    const startedAt = Date.now();
    const parts = ctx.runQuery === undefined ? fullStream : untilStopped(fullStream, isStopped, refusedByStop, stopPollMs, () => lastFlushAt ?? startedAt);

    for await (const part of parts) {
        let delta: string;

        switch (part.type) {
            case "reasoning-delta": {
                delta = part.text ?? "";
                pending.reasoning += delta;
                break;
            }
            case "text-delta": {
                delta = part.text ?? "";
                pending.text += delta;
                break;
            }
            case "error": {
                // Keep draining: the SDK closes the stream after an error, and an
                // abandoned reader would leave the underlying response body open.
                streamError ??= { error: part.error };
                continue;
            }
            default: {
                // Flush at the reasoning → answer boundary so the client can collapse
                // the reasoning panel as soon as it ends, not a sentence later.
                if (part.type === "reasoning-end" && pending.reasoning) {
                    await flush();
                }

                // The same for the text before a tool call: it would wait for as long as the model writes the arguments.
                if (part.type === "tool-input-start" && (pending.text || pending.reasoning)) {
                    await flush();
                }

                liveCalls?.onPart(part);

                // A finished step is saved as its own message by the agent, so from here on its text is not the reply's to keep.
                if (part.type === "finish-step") {
                    if (pending.text || pending.reasoning) {
                        try {
                            await flush();
                        } catch (error) {
                            // The agent saves this step itself, so a refusal here owes nothing.
                            throw isStreamWriteRefused(error) ? streamWriteRefused({ reasoning: "", text: "" }, error.cause) : error;
                        }
                    }

                    unsaved = { reasoning: "", text: "" };
                    await liveCalls?.close();
                }

                // A step starts after its `prepareStep`, where a steer is delivered,
                // and after every part of the step before it, which `finish-step`
                // flushed: what was written belongs above the steered message.
                if (part.type === "start-step" && steeredBefore?.()) {
                    await restartAfterSteer();
                }

                continue;
            }
        }

        if (delta.length === 0) {
            continue;
        }

        firstTokenTime ??= Date.now();

        if (lastFlushAt === undefined || hasDelimeter(delta) || Date.now() - lastFlushAt >= MAX_FLUSH_INTERVAL_MS) {
            await flush();
        }
    }

    if (streamError) {
        // Keep the partial answer visible above the error line the caller appends.
        if (pending.text || pending.reasoning) {
            await flush();
        }

        // A model call that failed before its step started never reached `start-step`: mark the cut here, so readers do not show the
        // steps above the steered message as this reply's text.
        while (steeredBefore?.()) {
            await restartAfterSteer();
        }

        throw new StreamFailedError(streamError.error);
    }

    return { firstTokenTime, pending, unsaved };
};

export const pipeToPersistentChunks = async (ctx: PipeCtx, streamId: string, fullStream: FullStream, options: PipeOptions = {}): Promise<PipedStream> => {
    try {
        return await pipeParts(ctx, streamId, fullStream, options);
    } finally {
        // However it ended, nothing may keep saying that a call is being written.
        await options.liveCalls?.close();
    }
};
