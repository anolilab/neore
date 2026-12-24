import type { Context as AiContext } from "@ai-sdk/provider-utils";
import { getErrorMessage } from "@ai-sdk/provider-utils";
import type { StepResult, StreamTextResult, StreamTextTransform, ToolSet, UIMessage as AIUIMessage, UserContent } from "ai";
import { streamText as streamTextAi } from "ai";

import { compressContextMessages, getModelContextWindow, isContextExceededError } from "../../chat/lib/auto-continue";
import { guardMemoryReplay } from "../../chat/lib/memory-replay-guard";
import { createModelInputFilter, createUnmaskTransform } from "../../chat/lib/sensitive-terms-model";
import { readSensitiveTermMask } from "../../chat/lib/sensitive-terms-read";
import { guestTextPart } from "../../chat/lib/attached-text";
import { TEAMMATE_STEER_GUEST_ID } from "../../lib/guest-text";
import { userTextContent, withNotTypedMarks } from "../../lib/not-typed-text";
import { getModelName, getProviderName } from "../shared";
import type { Agent } from "./index";
import startGeneration from "./start";
import { compressUIMessageChunks, DeltaStreamer, mergeTransforms, type StreamingOptions } from "./streaming";
import type { ActionCtx as ActionContext, AgentComponent, AgentPrompt, GenerationOutputMetadata, Options, Output, PendingMessageAccess } from "./types";
import { willContinue } from "./utilities";

/**
 * This behaves like {@link streamText} from the "ai" package except that
 * it add context based on the userId and threadId and saves the input and
 * resulting messages to the thread, if specified.
 * Use {@link continueThread} to get a version of this function already scoped
 * to a thread (and optionally userId).
 */
const streamText = async <TOOLS extends ToolSet, OUTPUT extends Output<any, any, any> = never>(
    context: ActionContext,
    component: AgentComponent,

    /**
     * The arguments to the streamText function, similar to the ai sdk's
     * {@link streamText} function, along with Agent prompt options.
     */
    streamTextArgs: AgentPrompt &
        Omit<Parameters<typeof streamTextAi<TOOLS, AiContext, OUTPUT>>[0], "model" | "prompt" | "messages"> & {
            /**
             * The tools to use for the tool calls. This will override tools specified
             * in the Agent constructor or createThread / continueThread.
             */
            tools?: TOOLS;
        },

    /**
     * The {@link ContextOptions} and {@link StorageOptions}
     * options to use for fetching contextual messages and saving input/output messages.
     */
    options: Options & {
        agentForToolCtx?: Agent;
        agentName: string;

        /**
         * Whether to save incremental data (deltas) from streaming responses.
         * Defaults to false.
         * If false, it will not save any deltas to the database.
         * If true, it will save deltas with {@link DEFAULT_STREAMING_OPTIONS}.
         *
         * Regardless of this option, when streaming you are able to use this
         * `streamText` function as you would with the "ai" package's version:
         * iterating over the text, streaming it over HTTP, etc.
         */
        saveStreamDeltas?: boolean | StreamingOptions;
        threadId?: string;
        userId?: string | null;
    },
): Promise<GenerationOutputMetadata & PendingMessageAccess & StreamTextResult<TOOLS, AiContext, OUTPUT>> =>
    _doStreamText(context, component, streamTextArgs, options, false);

/** A call's transforms as a list, however the caller gave them. */
const transformList = <TOOLS extends ToolSet>(
    transform: StreamTextTransform<TOOLS> | StreamTextTransform<TOOLS>[] | undefined,
): StreamTextTransform<TOOLS>[] => {
    if (transform === undefined) {
        return [];
    }

    return Array.isArray(transform) ? transform : [transform];
};

const _doStreamText = async <TOOLS extends ToolSet, OUTPUT extends Output<any, any, any> = never>(
    context: ActionContext,
    component: AgentComponent,
    streamTextArgs: AgentPrompt &
        Omit<Parameters<typeof streamTextAi<TOOLS, AiContext, OUTPUT>>[0], "model" | "prompt" | "messages"> & {
            tools?: TOOLS;
        },
    options: Options & {
        agentForToolCtx?: Agent;
        agentName: string;
        saveStreamDeltas?: boolean | StreamingOptions;
        threadId?: string;
        userId?: string | null;
    },
    isRetry: boolean,
    // One per generation, shared by a retry: every attempt's abort work, so the caller waits for the abandoned ones too.
    abortSettlements: (() => Promise<void>)[] = [],
): Promise<GenerationOutputMetadata & PendingMessageAccess & StreamTextResult<TOOLS, AiContext, OUTPUT>> => {
    const { threadId } = options ?? {};
    const { args, order, promptMessageId, stepOrder, userId, ...call } = await startGeneration(context, component, streamTextArgs, options);

    // The person's sensitive terms (`chat/lib/sensitive-terms.ts`): the model reads placeholders for them, and the text it streams back
    // gets the terms restored before anything keeps it. A user with no terms saved gets this call unchanged. Every agent call goes
    // through here, so the approval continuations, group turns and the cap wrap-up are covered too.
    // A failed read ends the call here, after the reply it started was saved as pending: the reply is finished first, so it is not left pending.
    const sensitiveMask = userId
        ? await readSensitiveTermMask(context, userId).catch(async (error: unknown) => {
              await call.fail(getErrorMessage(error));
              await call.settleAbort();

              throw error;
          })
        : undefined;
    const modelInputFilter = sensitiveMask ? createModelInputFilter(sensitiveMask, { adoptStored: true }) : undefined;
    const callerTransforms = transformList(streamTextArgs.experimental_transform);
    const experimentalTransform = sensitiveMask ? [createUnmaskTransform<TOOLS>(sensitiveMask), ...callerTransforms] : streamTextArgs.experimental_transform;

    abortSettlements.push(call.settleAbort);

    const settleAbort = async () => {
        await Promise.all(abortSettlements.map(async (settle) => await settle()));
    };

    const steps: StepResult<TOOLS>[] = [];

    const streamer =
        threadId && options.saveStreamDeltas
            ? new DeltaStreamer(
                  component,
                  context,
                  {
                      abortSignal: args.abortSignal,
                      compress: compressUIMessageChunks,
                      onAsyncAbort: call.fail,
                      throttleMs: typeof options.saveStreamDeltas === "object" ? options.saveStreamDeltas.throttleMs : undefined,
                  },
                  {
                      agentName: options?.agentName,
                      format: "UIMessageChunk",
                      model: getModelName(args.model),
                      order,
                      provider: getProviderName(args.model),
                      providerOptions: args.providerOptions,
                      // The run's stream id: the live row and the rows the run saves name the same reply.
                      runStreamId: options.runHold?.streamId,
                      stepOrder,
                      threadId,
                      userId,
                  },
              )
            : undefined;

    // Track whether the error was a context-exceeded error (for retry logic)
    let isContextExceededDetected = false;

    const result = streamTextAi<TOOLS, AiContext, OUTPUT>({
        ...args,
        abortSignal: streamer?.abortController.signal ?? args.abortSignal,
        experimental_transform: mergeTransforms(options?.saveStreamDeltas, experimentalTransform),
        onError: async (error) => {
            const errorMessage = getErrorMessage(error.error);

            // On first attempt, check if this is a context-exceeded error we can retry
            if (!isRetry && isContextExceededError(errorMessage)) {
                console.warn("[streamText] Context exceeded detected, will retry with compressed messages");
                isContextExceededDetected = true;
                // Don't fail the call yet — the retry will handle it.
                // Still notify the streamer so the client sees the retry happening.
                await streamer?.fail("Context exceeded — retrying with compression...", { failed: false });

                return streamTextArgs.onError?.(error);
            }

            console.error("onError", error);
            await call.fail(errorMessage);
            await streamer?.fail(errorMessage);

            return streamTextArgs.onError?.(error);
        },
        onStepFinish: async (step) => {
            steps.push(step);
            const shouldCreatePendingMessage = await willContinue(steps, args.stopWhen);

            await call.save({ step }, shouldCreatePendingMessage);

            return args.onStepFinish?.(step);
        },
        prepareStep: async (callOptions) => {
            const stepResult = await streamTextArgs.prepareStep?.(callOptions);

            if (stepResult) {
                const model = stepResult.model ?? callOptions.model;

                call.updateModel(model);
            }

            // Steering: a message the user sent into the run, at the boundary
            // before this step (never before the first). Appended after the
            // caller's compression, so it is never summarised away; a `messages`
            // override carries forward to later steps.
            const steer = callOptions.stepNumber > 0 ? await call.takeSteer() : null;

            const next = steer
                ? {
                      ...stepResult,
                      // Marked as the saved row is (`agent/steer-rows.ts`): the step's messages are read as they are.
                      messages: [
                          ...(stepResult?.messages ?? callOptions.messages),
                          // `userTextContent` marks a part with `providerOptions` typed looser than the SDK's: the value is plain JSON either way.
                          {
                              content: (steer.teammate
                                  ? [withNotTypedMarks(guestTextPart(steer.text, TEAMMATE_STEER_GUEST_ID), steer.notTyped ?? {})]
                                  : userTextContent(steer.text, steer.notTyped ?? {})) as UserContent,
                              role: "user" as const,
                          },
                      ],
                  }
                : stepResult;

            if (!modelInputFilter) {
                return next ?? undefined;
            }

            // Last, so a steering message is masked too. The SDK reads `instructions` ahead of `system` for this step.
            const filtered = modelInputFilter({
                instructions: next?.instructions ?? next?.system ?? callOptions.instructions,
                messages: next?.messages ?? callOptions.messages,
            });

            return { ...next, instructions: filtered.instructions, messages: filtered.messages };
        },
    }) as StreamTextResult<TOOLS, AiContext, OUTPUT>;
    const stream = streamer?.consumeStream(result.toUIMessageStream<AIUIMessage<TOOLS>>());
    let isStreamConsumed = false;

    try {
        if ((typeof options?.saveStreamDeltas === "object" && !options.saveStreamDeltas.returnImmediately) || options?.saveStreamDeltas === true) {
            await stream;
            await result.consumeStream();
            isStreamConsumed = true;
        }
    } catch (error) {
        // Auto-retry on context exceeded: compress messages and try once more
        if (isContextExceededDetected && !isRetry) {
            console.warn("[streamText] Retrying with aggressively compressed context");

            // Fail the pending message from the first attempt so a fresh one is created
            try {
                await call.fail("Context exceeded — retrying with compression");
            } catch (failError) {
                // The retry never starts, so the abort work of the attempts so far must land before this rejects.
                await settleAbort();

                throw failError;
            }

            // Compress the messages that were too large
            const modelId = getModelName(args.model);
            const contextWindow = getModelContextWindow(modelId);
            // A resumed run's guard sees the messages first: compression would copy a memory result it withholds into text.
            const compressed = compressContextMessages(await guardMemoryReplay(context, args.messages), contextWindow);

            // Override the prompt with compressed messages for the retry
            const retryArgs = {
                ...streamTextArgs,
                messages: compressed,
                prompt: undefined,
                promptMessageId: undefined,
            } as typeof streamTextArgs;

            // Awaited so a retry that rejects before it has a handle is seen here, not past this attempt's cleanup.
            return await _doStreamText(context, component, retryArgs, options, true, abortSettlements).catch(async (retryError: unknown) => {
                // This attempt's abort work is in the shared list: let it land before the rejection reaches a caller with no handle.
                await settleAbort();

                throw retryError;
            });
        }

        // If an error occurs during streaming (e.g., in onStepFinish callbacks),
        // make sure to abort the streaming message so it doesn't get stuck
        try {
            if (streamer && !isStreamConsumed) {
                await streamer.fail(getErrorMessage(error));
            }
        } finally {
            // The caller gets no hook from a throw: let the abort work of every attempt land before it propagates,
            // even when failing the stream itself rejects.
            await settleAbort();
        }

        throw error;
    }

    const metadata: GenerationOutputMetadata = {
        order,
        promptMessageId,
        savedMessages: call.getSavedMessages(),
    };

    return Object.assign(result, metadata, { getPendingMessageId: call.getPendingMessageId, settleAbort });
};

export default streamText;
