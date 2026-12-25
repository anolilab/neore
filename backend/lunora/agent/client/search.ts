import { type EmbeddingModel, embedMany as embedMany_, type ModelMessage } from "ai";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import { assert } from "../../lib/error-helpers";
import { assembleHandoffContext, deltaOrphans, needsEarlierHandoff, withHandoff } from "../handoff-context";
import { docsToModelMessages, toModelMessage, withoutHumanCheckRun } from "../mapping";
import { DEFAULT_MESSAGE_RANGE, DEFAULT_RECENT_MESSAGES, extractText, getModelName, getProviderName, isTool, sorted } from "../shared";
import type { MessageDoc as MessageDocument } from "../validators";
import type { Message } from "../validators";
import { rowsAfterContextReset } from "../context-reset";
import { type CompactionBoundary, dropCompactedRows } from "../thread-compaction-logic";
import { summaryNotesBlock, SUMMARY_RECENT_ROWS } from "../thread-summary-logic";
import { validateVectorDimension, type VectorDimension } from "../vector/tables";
import { issuedStorageOrigins } from "../../lib/storage-ref";
import { signedReadUrl } from "../../lib/storage-read";
import { resolveDocsStoredMedia } from "../stored-media";
import { inlineMessagesFiles, isLocalOrigin } from "./files";
import { approvedToolCallIdsOf } from "./tool-approval";
import type {
    ActionCtx as ActionContext,
    AgentComponent,
    Config,
    ContextOptions,
    MutationCtx as MutationContext,
    Options,
    QueryCtx as QueryContext,
    RunnerCtx as RunnerContext,
} from "./types";

const DEFAULT_VECTOR_SCORE_THRESHOLD = 0;
// 10k characters should be more than enough for most cases, and stays under
// the 8k token limit for some models.
const MAX_EMBEDDING_TEXT_LENGTH = 10_000;

/**
 * A search hit is a row the search found, often in another chat, not one on the prompt's path: it reads like any user or
 * assistant message, so it carries a mark of its own (`providerOptions.neore.searchHit`) for whoever classifies the text
 * in front of the model (`vault/site-login-turn.ts#messageRefusal` refuses any message-level `neore` mark).
 */
const markSearchHit = (message: ModelMessage): ModelMessage =>
    ({ ...message, providerOptions: { ...message.providerOptions, neore: { searchHit: true } } }) as ModelMessage;

export type GetEmbedding = (text: string) => Promise<{
    embedding: number[];
    embeddingModel: EmbeddingModel;
}>;

/**
 * Fetch the context messages for a thread.
 * @param ctx Either a query, mutation, or action ctx.
 * If it is not an action context, you can't do text or
 * vector search.
 * @returns
 */
export const fetchContextMessages = async (
    ctx: QueryContext | MutationContext | ActionContext,
    component: AgentComponent,
    args: {
        /** Set only by an already-admitted background run (see `Options.admittedRun`). */
        admittedRun?: boolean;
        contextOptions: ContextOptions;

        getEmbedding?: GetEmbedding;

        /**
         * If targetMessageId is not provided, this text will be used
         * for text and vector search
         */
        searchText?: string;
        /**
         * If provided, it will use this message for text/vector search (if enabled)
         * and will only fetch messages up to (and including) this message's "order"
         */
        targetMessageId?: string;
        threadId: string | undefined;
        unlockProof?: string;
        userId: string | undefined;
    },
): Promise<MessageDocument[]> => {
    const { recentMessages, searchMessages } = await fetchRecentAndSearchMessages(ctx, component, args);

    return [...searchMessages, ...recentMessages];
};

export const fetchRecentAndSearchMessages = async (
    context: QueryContext | MutationContext | ActionContext,
    // Kept for the call signature; reads go through `internal` now.
    _component: AgentComponent,
    args: {
        /** Set only by an already-admitted background run (see `Options.admittedRun`). */
        admittedRun?: boolean;
        contextOptions: ContextOptions;

        getEmbedding?: GetEmbedding;

        /**
         * If targetMessageId is not provided, this text will be used
         * for text and vector search
         */
        searchText?: string;
        /**
         * If provided, it will use this message for text/vector search (if enabled)
         * and will only fetch messages up to (and including) this message's "order"
         */
        targetMessageId?: string;
        threadId: string | undefined;
        unlockProof?: string;
        userId: string | undefined;
    },
): Promise<{ recentMessages: MessageDocument[]; searchMessages: MessageDocument[] }> => {
    assert(args.userId || args.threadId, "Specify userId or threadId");
    const options = args.contextOptions;
    // Fetch the latest messages from the thread
    let included: Set<string> | undefined;
    let recentMessages: MessageDocument[] = [];
    let searchMessages: MessageDocument[] = [];
    const { targetMessageId } = args;
    // A branched thread holds sibling replies and edited prompts; only the
    // prompt's own path is history. `null` = unbranched, every row counts.
    // The path only filters the recent page, so both reads are issued together, and it is read as far back as that page can
    // reach. A search hit further up is dropped with it: whether it is on this path is not known.
    const readPathIds =
        args.threadId && targetMessageId
            ? context.runQuery(internal.agent.branches.getContextPathIds, {
                  promptMessageId: targetMessageId as Id<"messages">,
                  threadId: args.threadId as Id<"threads">,
                  window: { excludeToolMessages: options.excludeToolMessages, rows: options.recentMessages ?? DEFAULT_RECENT_MESSAGES },
              })
            : null;
    const readRecent = async () => {
        // Internal for the same reason as `listMessages`: the thread is already
        // authorized, and background runs carry no identity. A run admitted under
        // the lock state reads without a proof (`admittedRun`); any other read
        // carries the caller's validated proof, or the guard answers empty.
        const recentArgs = {
            excludeToolMessages: options.excludeToolMessages,
            order: "desc" as const,
            paginationOpts: {
                cursor: null,
                numItems: options.recentMessages ?? DEFAULT_RECENT_MESSAGES,
            },
            statuses: ["success" as const],
            threadId: args.threadId as Id<"threads">,
            upToAndIncludingMessageId: targetMessageId as Id<"messages"> | undefined,
        };
        // The model reads another person's masked rows in a shared thread as the label, never as a placeholder it cannot read: the run's own
        // person is named so their rows stay as stored (`labelOthersRows`). A run with no person names nobody and gets the rows as stored.
        const forRun = args.userId === undefined ? {} : { forRunOf: args.userId };
        const { page } = args.admittedRun
            ? await context.runQuery(internal.agent.messages.listMessagesByThreadIdAdmitted, { ...recentArgs, ...forRun })
            : await context.runQuery(internal.agent.messages.listMessagesByThreadIdInternal, { ...recentArgs, ...forRun, unlockProof: args.unlockProof });

        return page;
    };
    const [pathIds, recentPage] = await Promise.all([readPathIds, args.threadId && options.recentMessages !== 0 ? readRecent() : null]);
    const onPath = pathIds ? new Set(pathIds) : undefined;

    if (recentPage) {
        const pathPage = onPath ? recentPage.filter((m) => onPath.has(m._id)) : recentPage;

        included = new Set(pathPage.map((m) => m._id));
        recentMessages = filterOutOrphanedToolMessages(sorted(pathPage));
    }

    if ((options.searchOptions?.textSearch || options.searchOptions?.vectorSearch) && options.searchOptions?.limit) {
        if (!("runAction" in context)) {
            throw new Error("searchUserMessages only works in an action");
        }

        let text = args.searchText;
        let embedding: number[] | undefined;
        let embeddingModel: string | undefined;

        if (!text) {
            if (targetMessageId) {
                const targetMessage = recentMessages.find((m) => m._id === targetMessageId);

                if (targetMessage) {
                    text = targetMessage.text;
                } else {
                    const targetSearchFields = await context.runQuery(internal.agent.messages.getMessageSearchFields, {
                        messageId: targetMessageId as Id<"messages">,
                    });

                    text = targetSearchFields.text;
                    embedding = targetSearchFields.embedding;
                    embeddingModel = targetSearchFields.embeddingModel;
                }

                assert(text, "Target message has no text for searching");
            }

            assert(text, "No text to search - provide searchText or targetMessageId");
        }

        if (options.searchOptions?.vectorSearch && !embedding && args.getEmbedding) {
            const embeddingFields = await args.getEmbedding(text);

            embedding = embeddingFields.embedding;
            embeddingModel = getModelName(embeddingFields.embeddingModel);
            // TODO: if the text matches the target message, save the embedding
            // for the target message and return the embeddingId on the message.
        }

        // The thread read is hoisted out of the `??` chain rather than awaited inline.
        // The guard reproduces the short-circuit exactly.
        const shouldReadThreadUser = Boolean(options?.searchOtherThreads) && args.userId === undefined && Boolean(args.threadId);
        const threadForUserId = shouldReadThreadUser
            ? await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: args.threadId as Id<"threads"> })
            : undefined;

        const searchResults = await context.runAction(internal.agent.messages.searchMessages, {
            embedding,
            embeddingModel,
            limit: options.searchOptions?.limit ?? 10,
            messageRange: {
                ...DEFAULT_MESSAGE_RANGE,
                ...options.searchOptions?.messageRange,
            },
            searchAllMessagesForUserId: options?.searchOtherThreads ? (args.userId ?? (args.threadId && threadForUserId?.userId)) : undefined,
            targetMessageId: targetMessageId as Id<"messages"> | undefined,
            text,
            textSearch: options.searchOptions?.textSearch,
            threadId: args.threadId as Id<"threads"> | undefined,
            vectorScoreThreshold: options.searchOptions?.vectorScoreThreshold ?? DEFAULT_VECTOR_SCORE_THRESHOLD,
            vectorSearch: options.searchOptions?.vectorSearch,
        });

        // TODO: track what messages we used for context
        searchMessages = filterOutOrphanedToolMessages(
            sorted(searchResults.filter((m) => !included?.has(m._id) && (!onPath || m.threadId !== args.threadId || onPath.has(m._id)))),
        );
    }

    // Ensure we don't include tool messages without a corresponding tool call
    return { recentMessages, searchMessages };
};

/**
 * Filter out tool messages that don't have both a tool call and response.
 * Also filters out tool approval requests/responses that don't have corresponding tool calls/results.
 * @param docs The messages to filter.
 * @returns The filtered messages.
 */
export const filterOutOrphanedToolMessages = (docs: MessageDocument[]) => {
    const toolCallIds = new Set<string>();
    const toolResultIds = new Set<string>();
    const approvalRequestIds = new Set<string>();
    const approvalResponseIds = new Set<string>();
    // Map from toolCallId to approvalId for finding approved tool calls
    const toolCallIdToApprovalId = new Map<string, string>();
    const result: MessageDocument[] = [];

    // First pass: collect all IDs and mappings
    for (const documentRow of docs) {
        if (documentRow.message && Array.isArray(documentRow.message.content)) {
            for (const content of documentRow.message.content) {
                switch (content.type) {
                    case "tool-approval-request": {
                        approvalRequestIds.add(content.approvalId);
                        toolCallIdToApprovalId.set(content.toolCallId, content.approvalId);

                        break;
                    }
                    case "tool-approval-response": {
                        approvalResponseIds.add(content.approvalId);

                        break;
                    }
                    case "tool-call": {
                        toolCallIds.add(content.toolCallId);

                        break;
                    }
                    case "tool-result": {
                        toolResultIds.add(content.toolCallId);

                        break;
                    }
                    // No default
                    default: {
                        break;
                    }
                }
            }
        }
    }

    // Determine which tool calls have approved responses
    const approvedToolCallIds = new Set<string>();

    for (const [toolCallId, approvalId] of toolCallIdToApprovalId) {
        if (approvalResponseIds.has(approvalId)) {
            approvedToolCallIds.add(toolCallId);
        }
    }

    for (const documentRow of docs) {
        if (documentRow.message?.role === "assistant" && Array.isArray(documentRow.message.content)) {
            const content = documentRow.message.content.filter((p) => {
                if (p.type === "tool-call") {
                    // Keep tool-call if it has a result OR an approved approval response
                    return toolResultIds.has(p.toolCallId) || approvedToolCallIds.has(p.toolCallId);
                }

                // Keep approval-requests (they're informational even without a response)
                // Keep all other content types
                return true;
            });

            if (content.length > 0) {
                result.push({
                    ...documentRow,
                    message: {
                        ...documentRow.message,
                        content,
                    },
                });
            }
        } else if (documentRow.message?.role === "tool") {
            const content = documentRow.message.content.filter((c) => {
                // Tool content can be tool-result (has toolCallId) or tool-approval-response (has approvalId)
                if (c.type === "tool-result") {
                    return toolCallIds.has(c.toolCallId);
                }

                if (c.type === "tool-approval-response") {
                    return approvalRequestIds.has(c.approvalId);
                }

                return true;
            });

            if (content.length > 0) {
                result.push({
                    ...documentRow,
                    message: {
                        ...documentRow.message,
                        content,
                    },
                });
            }
        } else if (documentRow.message?.role === "user" && Array.isArray(documentRow.message.content)) {
            // User content parts don't include tool-approval-response in the type,
            // but we keep this check for compatibility in case it appears
            const content = documentRow.message.content.filter((c) => {
                const part = c as { approvalId?: string; type: string };

                return part.type !== "tool-approval-response" || approvalRequestIds.has(part.approvalId ?? "");
            });

            if (content.length > 0) {
                result.push({
                    ...documentRow,
                    message: {
                        ...documentRow.message,
                        content,
                    },
                });
            }
        } else {
            result.push(documentRow);
        }
    }

    return result;
};

/**
 * Embed a list of messages, including calling any usage handler.
 * This will not save the embeddings to the database.
 */
export const embedMessages = async (
    context: ActionContext | RunnerContext,
    {
        threadId,
        userId,
        ...options
    }: Pick<Config, "usageHandler" | "embeddingModel" | "callSettings"> & {
        agentName?: string;
        threadId: string | undefined;
        userId: string | undefined;
    },
    messages: (ModelMessage | Message)[],
): Promise<
    | {
          dimension: VectorDimension;
          model: string;
          vectors: (number[] | null)[];
      }
    | undefined
> => {
    if (!options.embeddingModel) {
        return undefined;
    }

    const messageTexts = messages.map((m) => !isTool(m) && extractText(m));
    // Find the indexes of the messages that have text.
    const textIndexes = messageTexts.map((t, i) => (t ? i : undefined)).filter((i) => i !== undefined);

    if (textIndexes.length === 0) {
        return undefined;
    }

    let embeddings:
        | {
              dimension: VectorDimension;
              model: string;
              vectors: (number[] | null)[];
          }
        | undefined;

    const values = messageTexts.map((t) => t && t.trim().slice(0, MAX_EMBEDDING_TEXT_LENGTH)).filter((t): t is string => !!t);
    // Then embed those messages.
    const textEmbeddings = await embedMany(context, {
        ...options,
        threadId,
        userId,
        values,
    });
    // Then assemble the embeddings into a single array with nulls for the messages without text.
    // One slot per message, annotated because the initial `null` fill infers
    // `null[]` where the old `Array(n)` inferred `any[]`; the slots for messages
    // that had text are overwritten below.
    const embeddingsOrNull: (number[] | null)[] = messages.map(() => null);

    textIndexes.forEach((i, j) => {
        // `?? null` keeps the "no embedding" slot as null rather than undefined.
        // `embeddings` is parallel to `textIndexes` by construction, so this should
        // never fire — but the array's contract is `number[] | null`, and the
        // previous `any[]` inference was the only thing hiding the difference.
        embeddingsOrNull[i] = textEmbeddings.embeddings[j] ?? null;
    });
    const firstEmbedding = textEmbeddings.embeddings[0];

    if (firstEmbedding) {
        const dimension = firstEmbedding.length;

        validateVectorDimension(dimension);
        const modelName = getModelName(options.embeddingModel);

        embeddings = { dimension, model: modelName, vectors: embeddingsOrNull };
    }

    return embeddings;
};

/**
 * Embeds many strings, calling any usage handler.
 * @param ctx The ctx parameter to an action.
 * @param args Arguments to AI SDK's embedMany, and context for the embedding,
 * passed to the usage handler.
 * @returns The embeddings for the strings, matching the order of the values.
 */
export const embedMany = async (
    ctx: ActionContext | RunnerContext,
    {
        abortSignal,
        agentName,
        callSettings,
        embeddingModel,
        headers,
        threadId,
        usageHandler,
        userId,
        values,
    }: Pick<Config, "usageHandler" | "embeddingModel" | "callSettings"> & {
        abortSignal?: AbortSignal;
        agentName?: string;
        headers?: Record<string, string>;
        threadId: string | undefined;
        userId: string | undefined;
        values: string[];
    },
): Promise<{ embeddings: number[][] }> => {
    assert(embeddingModel, "an embeddingModel is required for vector search");
    const result = await embedMany_({
        ...callSettings,
        abortSignal,
        headers,
        model: embeddingModel,
        values,
    });

    if (usageHandler && result.usage) {
        await usageHandler(ctx, {
            agentName,
            model: getModelName(embeddingModel),
            provider: getProviderName(embeddingModel),
            providerMetadata: undefined,
            threadId,
            usage: {
                inputTokenDetails: {
                    cacheReadTokens: undefined,
                    cacheWriteTokens: undefined,
                    noCacheTokens: undefined,
                },
                inputTokens: result.usage.tokens,
                outputTokenDetails: {
                    reasoningTokens: undefined,
                    textTokens: undefined,
                },
                outputTokens: 0,
                totalTokens: result.usage.tokens,
            },
            userId,
        });
    }

    return { embeddings: result.embeddings };
};

/**
 * Embed a list of messages, and save the embeddings to the database.
 * @param ctx The ctx parameter to an action.
 */
export const generateAndSaveEmbeddings = async (
    ctx: ActionContext,
    _component: AgentComponent,
    args: Pick<Config, "usageHandler" | "callSettings"> & {
        /** Set only by an already-admitted background run (see `Options.admittedRun`). */
        admittedRun?: boolean;
        agentName?: string;
        embeddingModel: EmbeddingModel;
        threadId: string | undefined;
        unlockProof?: string;
        userId: string | undefined;
    },
    messages: MessageDocument[],
) => {
    const toEmbed = messages.filter((m) => !m.embeddingId && m.message);

    if (toEmbed.length === 0) {
        return;
    }

    const embeddings = await embedMessages(
        ctx,
        args,
        toEmbed.map((m) => m.message!),
    );

    if (embeddings && embeddings.vectors.some((v) => v !== null)) {
        await ctx.runMutation(internal.agent.vector.insertBatch, {
            vectorDimension: embeddings.dimension,
            vectors: toEmbed
                .map((m, i) => {
                    return {
                        messageId: m._id as Id<"messages"> | undefined,
                        model: embeddings.model,
                        table: "messages" as const,
                        threadId: m.threadId,
                        userId: m.userId,
                        vector: embeddings.vectors[i],
                    };
                })
                .filter((v): v is typeof v & { vector: number[] } => v.vector != null),
        });
    }
};

/**
 * Similar to fetchContextMessages, but also combines the input messages,
 * with search context, recent messages, input messages, then prompt messages.
 * If there is a promptMessageId and prompt message(s) provided, it will splice
 * the prompt messages into the history to replace the promptMessageId message,
 * but still be followed by any existing messages that were in response to the
 * promptMessageId message.
 */
export const fetchContextWithPrompt = async (
    context: ActionContext,
    component: AgentComponent,
    args: Config &
        Options & {
            agentName?: string;
            messages: (ModelMessage | Message)[] | undefined;
            prompt: string | (ModelMessage | Message)[] | undefined;
            promptMessageId: string | undefined;
            statelessMode?: boolean; // If true, skip all context fetching
            threadId: string | undefined;
            userId: string | undefined;
        },
): Promise<{
    /** Calls whose result an approval saved; the run gives the model their tool's view (`withApprovedToolModelOutputs`). */
    approvedToolCallIds?: Set<string>;
    messages: ModelMessage[];
    order: number | undefined;
    stepOrder: number | undefined;
    /** Reference notes on the thread's older turns, for the system prompt (not a message: see `summaryNotesBlock`); absent for none. */
    threadNotes?: string;
}> => {
    const { embeddingModel, statelessMode, threadId, userId } = args;

    // If stateless mode is enabled, return ONLY the current input messages
    // No search context, no recent messages, no existing responses
    if (statelessMode) {
        const promptArray = getPromptArray(args.prompt);
        // A saved browser result among the explicit messages keeps its human check's reply key from the model here too.
        const inputMessages = (args.messages ?? []).map((item) => withoutHumanCheckRun(toModelMessage(item)));
        const inputPrompt = promptArray.map((item) => withoutHumanCheckRun(toModelMessage(item)));
        const approvedToolCallIds = approvedToolCallIdsOf([...(args.messages ?? []), ...promptArray]);

        // Return only the current input, no context
        return {
            ...(approvedToolCallIds.size > 0 && { approvedToolCallIds }),
            messages: [...inputMessages, ...inputPrompt],
            order: undefined,
            stepOrder: undefined,
        };
    }

    const promptArray = getPromptArray(args.prompt);

    const lastArgumentMessage = args.messages?.at(-1);
    let searchText: string | undefined;

    if (promptArray.length > 0) {
        searchText = extractText(promptArray.at(-1)!);
    } else if (!args.promptMessageId && lastArgumentMessage) {
        searchText = extractText(lastArgumentMessage);
    }

    // If only a messageId is provided, this will add that message to the end.
    const [{ recentMessages: windowMessages, searchMessages: foundMessages }, olderSummary, contextReset] = await Promise.all([
        fetchRecentAndSearchMessages(context, component, {
            admittedRun: args.admittedRun,
            contextOptions: args.contextOptions ?? {},
            getEmbedding: async (text) => {
                assert(embeddingModel, "An embeddingModel is required to be set on the Agent that you're doing vector search with");
                const result = await embedMany(context, {
                    ...args,
                    userId,
                    values: [text],
                });
                const embedding = result.embeddings[0];

                if (!embedding) {
                    throw new Error("Failed to generate embedding for text");
                }

                return { embedding, embeddingModel };
            },
            searchText,
            targetMessageId: args.promptMessageId,
            threadId,
            userId,
        }),
        // A context handler decides what the model reads (the group chats build their own history), so it gets no notes.
        args.contextHandler ? null : readOlderSummary(context, args),
        readContextReset(context, args),
    ]);

    // A compaction REPLACES the turns up to its boundary: the notes stand in for them, so neither the window nor the
    // search hits show them again. The thread's stored rows are untouched; this is only what the model is sent.
    // A context reset (`/clear`) cuts the same way: the rows before it are not sent, whatever the window holds.
    const fromOrder = args.contextOptions?.fromOrder;
    const inRun = (m: MessageDocument): boolean => fromOrder === undefined || m.threadId !== threadId || m.order >= fromOrder;
    const afterReset = rowsAfterContextReset(
        windowMessages.filter((m) => inRun(m)),
        contextReset,
    );
    const boundary = olderSummary?.boundary;
    // The window and the thread's own hits are on the prompt's path whenever that path is known (`fetchRecentAndSearchMessages`
    // keeps only those): an unbranched thread always has its path, and a branched one has it when the prompt is named. Then
    // a row at or below the boundary is covered by the notes. Without a known path the window also holds sibling rows the
    // summary never covered, so nothing is dropped by position: the notes may repeat a turn, but no turn goes missing.
    const pathKnown = olderSummary?.branched === false || args.promptMessageId !== undefined;
    const recentMessages = boundary && pathKnown ? filterOutOrphanedToolMessages(dropCompactedRows(afterReset, boundary)) : afterReset;
    // A hit from before the reset is cut too, when the hits are known to be on the prompt's path (an unbranched thread, or
    // a named prompt): a sibling branch (a regenerate of an earlier turn, made after the reset) holds orders below it that
    // it never crossed. A hit in another thread is not the reset's to cut.
    const hitsOnResetPath = contextReset !== null && (!contextReset.branched || args.promptMessageId !== undefined);
    const hitsInRun = foundMessages.filter((m) => inRun(m));
    const hitsAfterReset = contextReset && hitsOnResetPath ? hitsInRun.filter((m) => m.threadId !== threadId || m.order > contextReset.order) : hitsInRun;
    const searchMessages =
        boundary && pathKnown
            ? hitsAfterReset.filter(
                  (m) => m.threadId !== threadId || m.order > boundary.order || (m.order === boundary.order && m.stepOrder > boundary.stepOrder),
              )
            : hitsAfterReset;

    const promptMessageIndex = args.promptMessageId ? recentMessages.findIndex((m) => m._id === args.promptMessageId) : -1;
    const promptMessage = promptMessageIndex === -1 ? undefined : recentMessages[promptMessageIndex];
    let prePromptDocs = recentMessages;
    const messages = args.messages ?? [];
    let existingResponseDocs: MessageDocument[] = [];

    if (promptMessage) {
        prePromptDocs = recentMessages.slice(0, promptMessageIndex);
        existingResponseDocs = recentMessages.slice(promptMessageIndex + 1);

        // If they didn't override the prompt, use the existing prompt message.
        if (promptArray.length === 0 && promptMessage.message) {
            promptArray.push(promptMessage.message);
        }

        if (!promptMessage.embeddingId && embeddingModel) {
            // Lazily generate embeddings for the prompt message, if it doesn't have
            // embeddings yet. This can happen if the message was saved in a mutation
            // where the LLM is not available.
            await generateAndSaveEmbeddings(
                context,
                component,
                {
                    ...args,
                    embeddingModel,
                    userId,
                },
                [promptMessage],
            );
        }
    }

    // A switch's handoff stands in for the turns before it. A window cut below the divider that holds it asks for
    // the newest ones above (`agent/agent-switch.ts`); a thread that starts inside the window needs no lookup. A
    // switch back whose model left above the window asks for what that model had seen.
    const oldest = prePromptDocs[0];
    // The notes carry a compaction's summary, not a switch's handoff text, so the lookups run after a compaction too.
    const earlierHandoffs =
        threadId && oldest && oldest.order > 0 && needsEarlierHandoff(prePromptDocs)
            ? await context.runQuery(internal.agent.agent_switch.getHandoffAbove, {
                  belowMessageId: oldest._id,
                  // A run read from its own first turn gets no handoff of the turns before it.
                  ...(fromOrder !== undefined && { fromOrder }),
                  threadId: threadId as Id<"threads">,
              })
            : [];
    const deltaBases = new Map(
        await Promise.all(
            (threadId ? deltaOrphans(prePromptDocs) : []).map(
                async ({ id, model }) =>
                    [
                        model,
                        await context.runQuery(internal.agent.agent_switch.getHandoffBeforeDelta, {
                            dividerMessageId: id as Id<"messages">,
                            ...(fromOrder !== undefined && { fromOrder }),
                            threadId: threadId as Id<"threads">,
                        }),
                    ] as const,
            ),
        ),
    );
    const handoff = assembleHandoffContext(prePromptDocs, earlierHandoffs, deltaBases);

    prePromptDocs = handoff.docs;

    // Attachments and generated media are persisted as storage references (or,
    // in older rows, URLs that have since expired). Sign them NOW, for this call
    // only, so every turn — follow-ups included — hands the model live links.
    const signForModel = async <D extends MessageDocument>(docs: D[]): Promise<D[]> =>
        await resolveDocsStoredMedia(docs, {
            lookupKeys: async (fileIds) =>
                new Map(Object.entries(await context.runQuery(internal.agent.files.getStorageKeys, { fileIds: fileIds as Id<"chatFiles">[] }))),
            lookupOwnedKeys: async (owner, keys) => new Set(await context.runQuery(internal.agent.files.getOwnedStorageKeys, { keys, userId: owner })),
            origins: issuedStorageOrigins(),
            sign: async (key) => await signedReadUrl(context.storage, key),
        });
    const [signedSearch, signedPrePrompt, signedExisting, signedPrompt] = await Promise.all([
        signForModel(searchMessages),
        signForModel(prePromptDocs),
        signForModel(existingResponseDocs),
        promptMessage ? signForModel([promptMessage]) : Promise.resolve([]),
    ]);

    // The prompt doc's message was pushed onto `promptArray` above; swap in the signed copy.
    if (promptMessage?.message && signedPrompt[0]?.message) {
        const promptIndex = promptArray.indexOf(promptMessage.message);

        if (promptIndex !== -1) {
            promptArray[promptIndex] = signedPrompt[0].message;
        }
    }

    const search = docsToModelMessages(signedSearch).map((hit) => markSearchHit(hit));
    const recent = withHandoff(signedPrePrompt, handoff.blocks);
    // The prompt and input rows skip `docsToModelMessages`: the human check's reply key is dropped from them here.
    const inputMessages = messages.map((item) => withoutHumanCheckRun(toModelMessage(item)));
    const inputPrompt = promptArray.map((item) => withoutHumanCheckRun(toModelMessage(item)));
    const existingResponses = docsToModelMessages(signedExisting);
    const approvedToolCallIds = approvedToolCallIdsOf([
        ...[...signedSearch, ...signedPrePrompt, ...signedExisting].map((doc) => doc.message),
        ...messages,
        ...promptArray,
    ]);

    const allMessages = [...search, ...recent, ...inputMessages, ...inputPrompt, ...existingResponses];
    let processedMessages = args.contextHandler
        ? await args.contextHandler(context, {
              allMessages,
              existingResponses,
              inputMessages,
              inputPrompt,
              recent,
              search,
              threadId,
              userId,
          })
        : allMessages;

    // In local dev the signed URLs point at localhost, which no provider can
    // reach, so the bytes are inlined instead.
    if (isLocalOrigin(process.env.PUBLIC_ORIGIN)) {
        processedMessages = await inlineMessagesFiles(processedMessages);
    }

    return {
        messages: processedMessages,
        order: promptMessage?.order,
        stepOrder: promptMessage?.stepOrder,
        ...(olderSummary && { threadNotes: summaryNotesBlock(olderSummary.summary) }),
        ...(approvedToolCallIds.size > 0 && { approvedToolCallIds }),
    };
};

/**
 * The newest context reset (`/clear`) on the prompt's path, or `null`. Not caught: a read that fails must fail the run,
 * because continuing would send the turns the person cleared.
 */
const readContextReset = async (
    context: ActionContext,
    args: { promptMessageId: string | undefined; statelessMode?: boolean; threadId: string | undefined },
): Promise<{ branched: boolean; order: number } | null> => {
    if (!args.threadId || args.statelessMode) {
        return null;
    }

    return await context.runQuery(internal.agent.context_reset_read.getContextReset, {
        ...(args.promptMessageId && { promptMessageId: args.promptMessageId as Id<"messages"> }),
        threadId: args.threadId as Id<"threads">,
    });
};

/**
 * The stored summary of this thread's older turns (`agent/thread-summaries.ts`) when the recent window is the
 * one it was made for and the summary belongs to the path being answered; otherwise `null`, today's behaviour.
 * A failed read is not a failed run.
 */
const readOlderSummary = async (
    context: ActionContext,
    args: { contextOptions?: ContextOptions; promptMessageId: string | undefined; statelessMode?: boolean; threadId: string | undefined },
): Promise<{ boundary?: CompactionBoundary; branched: boolean; summary: string } | null> => {
    // A smaller window would leave rows uncovered between the summary and itself.
    // A run read from its own first turn (`fromOrder`) never read the turns a summary covers.
    if (
        !args.threadId ||
        args.statelessMode ||
        args.contextOptions?.fromOrder !== undefined ||
        (args.contextOptions?.recentMessages ?? DEFAULT_RECENT_MESSAGES) < SUMMARY_RECENT_ROWS
    ) {
        return null;
    }

    const { organizationId, sessionOrganizationUnknown } = context as { organizationId?: string | null; sessionOrganizationUnknown?: boolean };

    try {
        return await context.runQuery(internal.agent.thread_summaries.getThreadSummaryForContext, {
            // The run's space (`setRunOrganizationId`), for a chat with none of its own: the job that made the summary read it too.
            ...(organizationId && { organizationId }),
            // The caller's space could not be confirmed: the thread's idle notes are left out unless the thread has an organization of its own.
            ...(sessionOrganizationUnknown && { sessionOrganizationUnknown: true }),
            ...(args.promptMessageId && { promptMessageId: args.promptMessageId as Id<"messages"> }),
            threadId: args.threadId as Id<"threads">,
        });
    } catch (error) {
        console.warn("[agent/search] Reading the thread summary failed; continuing without it:", error);

        return null;
    }
};

export const getPromptArray = (prompt: string | (ModelMessage | Message)[] | undefined): (ModelMessage | Message)[] => {
    if (!prompt) {
        return [];
    }

    return Array.isArray(prompt) ? prompt : [{ content: prompt, role: "user" }];
};
