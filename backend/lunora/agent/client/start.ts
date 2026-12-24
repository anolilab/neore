import {
    type CallSettings,
    type GenerateObjectResult,
    type IdGenerator,
    type LanguageModel,
    type ModelMessage,
    stepCountIs,
    type StepResult,
    type StopCondition,
    type ToolSet,
} from "ai";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import { applyLateCompression } from "../../chat/lib/auto-continue";
import { FallbackLanguageModel } from "../../chat/lib/fallback-language-model";
import { guardMemoryReplay } from "../../chat/lib/memory-replay-guard";
import { toUserFacingError } from "../../chat/lib/user-facing-error";
import { omit } from "../../lib/collections";
import { assert } from "../../lib/error-helpers";
import { serializeNewMessagesInStep, serializeObjectResult } from "../mapping";
import { continuationOrder } from "../branch-tree";
import { getModelName, getProviderName, type ModelOrMetadata } from "../shared";
import type { Message, MessageDoc } from "../validators";
import { type ToolCtx as ToolContext, wrapTools } from "./create-tool";
import type { Agent } from "./index";
import saveInputMessages from "./save-input-messages";
import { applyStepLabels } from "./step-labels";
import { inlineToolResultImages, isLocalOrigin } from "./files";
import { embedMessages, fetchContextWithPrompt } from "./search";
import { withApprovedToolModelOutputs } from "./tool-approval";
import type { ActionCtx as ActionContext, AgentComponent, Config, Options, TakeSteer } from "./types";
import { hearsVoiceNotes, withVoiceNotesFor } from "../../chat/lib/voice-note";

const startGeneration = async <T, Tools extends ToolSet = ToolSet, CustomContext extends object = object>(
    context_: ActionContext & CustomContext,
    component: AgentComponent,

    /**
     * These are the arguments you'll pass to the LLM call such as
     * `generateText` or `streamText`. This function will look up the context
     * and provide functions to save the steps, abort the generation, and more.
     * The type of the arguments returned infers from the type of the arguments
     * you pass here.
     */
    args: T & {
        _internal?: { generateId?: IdGenerator };

        /**
         * The abort signal to be passed to the LLM call. If triggered, it will
         * mark the pending message as failed. If the generation is asynchronously
         * aborted, it will trigger this signal when detected.
         */
        abortSignal?: AbortSignal;

        /**
         * If true, the new message will get a fresh order (one higher than the max
         * existing order) instead of using the promptMessageId's order. Useful for
         * continuing generation after tool approval where you want the continuation
         * to be a separate message from the original tool call.
         */
        forceNewOrder?: boolean;

        /**
         * If provided alongside prompt, the ordering will be:
         * 1. system prompt
         * 2. search context
         * 3. recent messages
         * 4. these messages
         * 5. prompt messages, including those already on the same `order` as
         *   the promptMessageId message, if provided.
         */
        messages?: (ModelMessage | Message)[];

        /**
         * The model to use for the LLM calls. This will override the model specified
         * in the Agent constructor.
         */
        model?: LanguageModel;

        /**
         * The single prompt message to use for the LLM call. This will be the
         * last message in the context. If it's a string, it will be a user role.
         */
        prompt?: string | (ModelMessage | Message)[];

        /**
         * If provided, this message will be used as the "prompt" for the LLM call,
         * instead of the prompt or messages.
         * This is useful if you want to first save a user message, then use it as
         * the prompt for the LLM call in another call.
         */
        promptMessageId?: string;
        stopWhen?: StopCondition<Tools> | StopCondition<Tools>[];

        /**
         * The tools to use for the tool calls. This will override tools specified
         * in the Agent constructor or createThread / continueThread.
         */
        tools?: Tools;
    },
    {
        threadId,
        ...options
    }: Config &
        Options & {
            agentForToolCtx?: Agent;
            agentName: string;
            threadId?: string;
            userId?: string | null;
        },
): Promise<{
    args: CallSettings &
        T & {
            messages: ModelMessage[];
            model: LanguageModel;
            prompt?: never;
            system?: string;
            tools?: Tools;
        };
    fail: (reason: string) => Promise<void>;
    getPendingMessageId: () => string | undefined;
    getSavedMessages: () => MessageDoc[];
    order: number;
    promptMessageId: string | undefined;
    save: <TOOLS extends ToolSet>(
        toSave: { step: StepResult<TOOLS> } | { object: GenerateObjectResult<unknown> },
        shouldCreatePendingMessage?: boolean,
    ) => Promise<void>;
    settleAbort: () => Promise<void>;
    stepOrder: number;
    /** Steering: delivers a queued message at a step boundary, after which saves follow it. */
    takeSteer: () => ReturnType<TakeSteer>;
    updateModel: (model: ModelOrMetadata | undefined) => void;
    userId: string | undefined;
}> => {
    // The thread read is hoisted out of the `??` chain rather than awaited inline.
    // The guard reproduces the short-circuit exactly: the query runs only when the
    // caller passed no userId (`undefined` or `null`) and there is a thread to read.
    const shouldReadThreadUser = (options.userId === undefined || options.userId === null) && Boolean(threadId);
    const threadForUserId = shouldReadThreadUser
        ? await context_.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> })
        : undefined;
    const userId = options.userId ?? (threadId && threadForUserId?.userId) ?? undefined;

    const context = await fetchContextWithPrompt(context_, component, {
        ...options,
        messages: args.messages,
        prompt: args.prompt,
        promptMessageId: args.promptMessageId,
        threadId,
        userId,
    });

    const model = args.model ?? options.languageModel;

    assert(model, "model is required");
    let activeModel: ModelOrMetadata = model;

    const saveMessages = options.storageOptions?.saveMessages ?? "promptAndOutput";
    // When forceNewOrder is true, skip creating a pendingMessage because it would
    // be created with the wrong order. The message will be created fresh when saved.
    const { pendingMessage, promptMessageId, savedMessages } =
        threadId && saveMessages !== "none" && !args.forceNewOrder
            ? await saveInputMessages(context_, {
                  ...options,
                  messages: args.messages,
                  prompt: args.prompt,
                  promptMessageId: args.promptMessageId,
                  storageOptions: { saveMessages },
                  threadId,
                  userId,
              })
            : {
                  pendingMessage: undefined,
                  promptMessageId: args.promptMessageId,
                  savedMessages: [] as MessageDoc[],
              };

    // Determine order for the new message
    // If forceNewOrder is set, increment from the context order to create a separate message
    let order = pendingMessage?.order ?? context.order;
    let stepOrder = pendingMessage?.stepOrder ?? context.stepOrder;
    // Both change once, when a steered message is delivered (`takeSteer`).
    let useForceNewOrder = args.forceNewOrder && order !== undefined;
    let savePromptMessageId = promptMessageId;

    if (useForceNewOrder) {
        // Past EVERY row, not just past the prompt's: in a branched thread a
        // sibling branch may already occupy `order + 1` (see `branch-tree.ts`).
        const maxOrder = threadId ? await context_.runQuery(internal.agent.branches.getMaxOrder, { threadId: threadId as Id<"threads"> }) : undefined;

        // TypeScript can't infer order is defined here from the compound condition above
        order = continuationOrder(order!, maxOrder);
        stepOrder = 0;
    }

    let pendingMessageId = pendingMessage?._id;

    const fail = async (reason: string) => {
        if (!pendingMessageId) {
            return;
        }

        // The persisted error is shown to the user on every reload: raw provider
        // text stays in the logs (callers log it), the row gets our wording.
        const provider = typeof activeModel === "string" ? undefined : activeModel.provider;

        await context_.runMutation(internal.agent.messages.finalizeMessage, {
            messageId: pendingMessageId as Id<"messages">,
            result: { error: toUserFacingError(reason, { customEndpoint: provider === "gateway/custom" }), status: "failed" },
        });
    };

    // The step save an abort waits for: it may still move the pending row.
    let inFlightSave: Promise<void> | undefined;

    // The abort's own work, kept so the run can wait for it (`settleAbort`): left loose, it lands after the run returned.
    let aborting: Promise<void> | undefined;

    if (args.abortSignal) {
        const { abortSignal } = args;

        abortSignal.addEventListener(
            "abort",
            () => {
                aborting = (async () => {
                    // A step save already under way may still move the pending row: let it land before failing what is left.
                    await inFlightSave?.catch(() => undefined);
                    await fail(abortSignal.reason?.toString() ?? "abortSignal");
                })().catch((error: unknown) => {
                    // Nobody can handle this failure: the run is over or ending, and the row stays for the stream's expiry.
                    console.error("[startGeneration] abort.fail_pending_message", {
                        error: error instanceof Error ? { message: error.message, name: error.name, stack: error.stack } : String(error),
                        messageId: pendingMessageId,
                        operation: "agent.messages.finalizeMessage",
                        threadId,
                    });
                });
            },
            { once: true },
        );
    }

    const toolContext = {
        ...(context_ as ActionContext & CustomContext),
        agent: options.agentForToolCtx,
        promptMessageId,
        threadId,
        userId,
    } satisfies ToolContext;
    // The pending row is saved and the caller gets `fail` only once this returns: a failure on the way there fails the row here,
    // or it would stay pending with no reply and no error.
    const { messages, tools } = await (async () => {
        const wrapped = wrapTools(toolContext, args.tools) as Tools;
        // Late compression: prevent context-exceeded errors by compressing messages
        // that are close to the model's context window limit before sending to LLM.
        // A call that may fall back must fit the smallest window among the models that could take it.
        const fallback = model instanceof FallbackLanguageModel ? model : undefined;
        const modelId = fallback ? fallback.primaryModelId : getModelName(model);
        // An approved call's saved result reaches the model as its tool's view, as a step's own result does.
        const approvedMessages = context.approvedToolCallIds
            ? await withApprovedToolModelOutputs(context.messages, wrapped, context.approvedToolCallIds, options.builtInToolFormatter)
            : undefined;
        // In local dev a view's signed screenshot URL points at localhost, which no provider can reach: its bytes are inlined, as
        // `fetchContextWithPrompt` inlines the messages' own files.
        const readableMessages =
            approvedMessages !== undefined && isLocalOrigin(process.env.PUBLIC_ORIGIN)
                ? await inlineToolResultImages(approvedMessages)
                : (approvedMessages ?? context.messages);
        // A resumed run's memory-tool results go out only while its guard lets them: before compression, which would copy them into text.
        const guardedMessages = await guardMemoryReplay(context_, readableMessages);
        // Before the SDK turns the messages into a call, which downloads every file in them for every step. A backup that hears keeps the
        // newest recording in; the gateway client leaves it out again for a model that does not.
        const hasTools = Object.keys(args.tools ?? {}).length > 0;
        const modelMessages = withVoiceNotesFor(
            guardedMessages,
            [modelId, ...(fallback?.backupsServing({ hasTools, messages: guardedMessages }) ?? [])].some((id) => hearsVoiceNotes(id)),
        );
        // A backup that would be skipped for this call (tools, images or documents it cannot take, including an approved
        // result's screenshot) does not size this prompt.
        const sizedForBackups = fallback?.backupsServing({ hasTools, messages: modelMessages });

        return { messages: applyLateCompression(modelMessages, modelId, sizedForBackups), tools: wrapped };
    })().catch(async (error: unknown) => {
        await fail(error instanceof Error ? error.message : String(error)).catch((failError: unknown) => {
            console.error("[startGeneration] prepare.fail_pending_message", {
                error: failError instanceof Error ? { message: failError.message, name: failError.name } : String(failError),
                messageId: pendingMessageId,
                operation: "agent.messages.finalizeMessage",
                threadId,
            });
        });

        throw error;
    });

    // The notes on the thread's older turns ride in the system prompt: they are reference material, not a turn.
    const system = [(args as { system?: string }).system, context.threadNotes].filter(Boolean).join("\n\n");
    const aiArgs = {
        ...options.callSettings,
        providerOptions: options.providerOptions,
        ...omit(args, ["promptMessageId", "messages", "prompt"]),
        ...(system !== "" && { system }),
        messages,
        model,
        stopWhen: args.stopWhen ?? (options.maxSteps ? stepCountIs(options.maxSteps) : undefined),
        tools,
    } as CallSettings &
        T & {
            _internal?: { generateId?: IdGenerator };
            messages: ModelMessage[];
            model: LanguageModel;
            prompt?: never;
            tools?: Tools;
        };

    if (pendingMessageId && !aiArgs._internal?.generateId) {
        aiArgs._internal = {
            ...aiArgs._internal,
            generateId: pendingMessageId ? () => pendingMessageId ?? crypto.randomUUID() : undefined,
        };
    }

    const saveStep = async <TOOLS extends ToolSet>(
        toSave: { step: StepResult<TOOLS> } | { object: GenerateObjectResult<unknown> },
        shouldCreatePendingMessage?: boolean,
    ) => {
        if (threadId && saveMessages !== "none") {
            const mediaOwner = userId ? { threadId, userId } : undefined;
            const serialized =
                "object" in toSave
                    ? await serializeObjectResult(context_, toSave.object, activeModel)
                    : await serializeNewMessagesInStep(context_, toSave.step, activeModel, mediaOwner);

            // The run labels its MCP calls as they are written, so a live step reads as the saved one does.
            const labelContent = options.labelStepContent;

            if (labelContent) {
                serialized.messages = applyStepLabels(serialized.messages, labelContent);
            }

            // Each row names the run that wrote it, so the reader can tell one reply's rows from another's.
            const replyId = options.runHold?.streamId;

            if (replyId) {
                serialized.messages = serialized.messages.map((row) => {
                    return { ...row, replyId };
                });
            }

            const embeddings = await embedMessages(
                context_,
                { threadId, ...options, userId },
                serialized.messages.map((m) => m.message),
            );

            if (shouldCreatePendingMessage) {
                serialized.messages.push({
                    message: { content: [], role: "assistant" },
                    status: "pending",
                });
                embeddings?.vectors.push(null);
            }

            const saved = await context_.runMutation(internal.agent.messages.addMessages, {
                agentName: options.agentName,
                embeddings,
                failPendingSteps: false,
                messages: serialized.messages as any, // Messages with string IDs cast to proper schema
                // Pass the computed order when forceNewOrder is true
                overrideOrder: useForceNewOrder ? order : undefined,
                // The continuation's fresh order has no row before it on its
                // branch, so its first row names the tool result it continues.
                parentMessageId: useForceNewOrder ? promptMessageId : undefined,
                pendingMessageId: pendingMessageId as Id<"messages"> | undefined,
                ...(options.runHold && { runHold: options.runHold as { epoch: number; streamId: Id<"persistentStreams"> } }),
                // When forceNewOrder is true, don't pass promptMessageId and use overrideOrder
                // to ensure the continuation message gets a fresh order (N+1)
                promptMessageId: (useForceNewOrder ? undefined : savePromptMessageId) as Id<"messages"> | undefined,
                threadId: threadId as Id<"threads">,
                userId,
            });
            const lastMessage = saved.messages.at(-1)!;

            if (shouldCreatePendingMessage) {
                if (lastMessage.status === "failed") {
                    pendingMessageId = undefined;
                    savedMessages.push(...saved.messages);
                    await fail(lastMessage.error ?? "Aborting - the pending message was marked as failed");
                } else {
                    pendingMessageId = lastMessage._id;
                    savedMessages.push(...saved.messages.slice(0, -1));
                }
            } else {
                pendingMessageId = undefined;
                savedMessages.push(...saved.messages);
            }
        }

        const output = "object" in toSave ? toSave.object : toSave.step;

        if (options.rawRequestResponseHandler) {
            await options.rawRequestResponseHandler(context_, {
                agentName: options.agentName,
                request: output.request,
                response: output.response,
                threadId,
                userId,
            });
        }

        if (options.usageHandler && output.usage) {
            await options.usageHandler(context_, {
                agentName: options.agentName,
                model: getModelName(activeModel),
                provider: getProviderName(activeModel),
                providerMetadata: output.providerMetadata,
                threadId,
                usage: output.usage,
                userId,
            });
        }
    };

    return {
        args: aiArgs,
        fail,
        getPendingMessageId: () => pendingMessageId,
        getSavedMessages: () => savedMessages,
        order: order ?? 0,
        promptMessageId,
        save: <TOOLS extends ToolSet>(
            toSave: { step: StepResult<TOOLS> } | { object: GenerateObjectResult<unknown> },
            shouldCreatePendingMessage?: boolean,
        ) => {
            inFlightSave = saveStep(toSave, shouldCreatePendingMessage);

            return inFlightSave;
        },
        settleAbort: async () => {
            await aborting;
        },
        stepOrder: stepOrder ?? 0,
        takeSteer: async () => {
            if (!options.takeSteer || !threadId || saveMessages === "none" || !pendingMessageId) {
                return null;
            }

            const delivered = await options.takeSteer({ pendingMessageId });

            if (delivered) {
                // The steered message took a fresh order and the pending row moved
                // under it (`agent/steer-rows.ts`). It is the prompt of every later
                // step, so they land in its order, after the pending row. That holds
                // for a tool-approval continuation too, which stops writing into
                // its own override order here.
                savePromptMessageId = delivered.messageId;
                useForceNewOrder = false;
            }

            return delivered;
        },
        updateModel: (modelValue: ModelOrMetadata | undefined) => {
            if (modelValue) {
                activeModel = modelValue;
            }
        },
        userId,
    };
};

export default startGeneration;
