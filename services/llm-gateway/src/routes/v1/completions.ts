/**
 * POST /v1/chat/completions — OpenAI-compatible SaaS API.
 *
 * Supports both streaming and non-streaming modes. Uses Bearer token
 * auth (gk_* keys) validated via bearerAuth middleware.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import type { LanguageModelUsage, ModelMessage, ToolChoice, ToolSet, UserContent } from "ai";
import { generateText, streamText } from "ai";
import { z } from "zod";

import type { HonoEnv } from "../../env.js";
import type { StreamMeter } from "../../lib/cancelled-usage.js";
import { createStreamMeter } from "../../lib/cancelled-usage.js";
import { contextPreflight } from "../../lib/context-preflight.js";
import { GatewayError, toSafeErrorPayload, toSafeValidationPayload } from "../../lib/errors.js";
import { DEFAULT_GUARDRAIL_CONFIG, scanInput, scanOutput } from "../../lib/guardrails.js";
import { inlineRemoteImages, MAX_REMOTE_IMAGES, MAX_REMOTE_IMAGES_TOTAL_BYTES } from "../../lib/remote-image.js";
import type { JSONSchema } from "../../lib/structured-output.js";
import { healJsonResponse, repairWithModel, validateJsonResponse } from "../../lib/structured-output.js";
import type { TokenCounts } from "../../lib/token-counter.js";
import { extractTokenCounts } from "../../lib/token-counter.js";
import { estimateMessageTokens } from "../../lib/token-estimator.js";
import { openAIToolsToToolSet } from "../../lib/tool-set.js";
import { buildEvent, deliverEvent, validateWebhookUrl } from "../../lib/webhook-delivery.js";
import { scopedBearerAuth } from "../../middleware/auth.js";
import { dailyLimitMiddleware } from "../../middleware/daily-limit.js";
import { idempotencyMiddleware } from "../../middleware/idempotency.js";
import { rateLimitMiddleware } from "../../middleware/rate-limit.js";
import { GATEWAY_MODELS, MODEL_MAP } from "../../models.js";
import { createProviderModelForEnv, resolveApiKey } from "../../providers/factory.js";
import { ProviderHealthService } from "../../providers/health.js";
import { isMockLlmEnabled, MOCK_PROVIDER } from "../../providers/mock-model.js";
import type { ModelPricing } from "../../providers/pricing.js";
import { PricingService } from "../../providers/pricing.js";
import { candidatesForRequest, classifyFailure, extractProviderErrorInfo, selectFallback } from "../../routing/fallback.js";
import { scoreQuery } from "../../routing/scorer.js";
import { selectModel } from "../../routing/selector.js";
import type { CallCost } from "../../usage/call-cost.js";
import { listPriceOf, priceCall } from "../../usage/call-cost.js";
import type { BudgetedCall, CallCharge } from "../../usage/key-budget.js";
import { hasReportedUsage, startBudgetedCall } from "../../usage/key-budget.js";
import { UsageReporter } from "../../usage/reporter.js";
import type { UsageLogEntry } from "../../usage/tracker.js";
import { UsageTracker } from "../../usage/tracker.js";

const completionsRouter = new OpenAPIHono<HonoEnv>();

/** One `chat.completion.chunk` SSE frame, as the OpenAI streaming API defines it. */
interface ChatCompletionChunk {
    choices: {
        delta: {
            content?: string;
            tool_calls?: { function: { arguments: string; name: string }; id: string; index: number; type: string }[];
        };
        finish_reason: string | null;
        index: number;
    }[];
    created: number;
    id: string;
    model: string;
    object: string;
    /** Only on the final chunk of a stream that asked for `stream_options.include_usage`. */
    usage?: ChatUsage;
}

export interface ChatUsage {
    completion_tokens: number;
    completion_tokens_details: { reasoning_tokens: number };
    /** US dollars: what this call is charged. Absent when the model has no price. */
    cost?: number;
    prompt_tokens: number;
    /** Both counts are part of `prompt_tokens`, not on top of it. */
    prompt_tokens_details: { cache_write_tokens: number; cached_tokens: number };
    total_tokens: number;
}

/**
 * What a caller without a budget is charged for a stream they stopped before the provider said what it used: an estimate
 * of the prompt and of what was sent, priced like any call. A budgeted key's estimate is its budget's (`finish`).
 */
const priceStoppedStream = async (
    meter: StreamMeter,
    pricingRead: Promise<ModelPricing | null> | null,
    provider: string,
): Promise<CallCost & { tokens: TokenCounts }> => {
    const tokens = meter.estimate();

    return { ...priceCall({ pricing: await pricingRead, provider, tokens }), tokens };
};

/** A call a model answered, as `recordUsage` takes it: what differs from one way out of the route to the next. */
interface AnsweredCall extends Pick<
    UsageLogEntry,
    "errorCode" | "fallbackReason" | "finishReason" | "guardrailViolations" | "healed" | "isStreaming" | "latencyMs"
> {
    answeredBy: Pick<UsageLogEntry, "modelApiId" | "modelId" | "provider">;
    costMicrodollars: number;
    /** The provider failed inside the stream. */
    isError?: boolean;
    tokens: TokenCounts;
}

/** A tool call as the AI SDK returns it, before it is written in the chat wire shape. */
interface ToolCallLike {
    input: unknown;
    toolCallId: string;
    toolName: string;
}

const toolCallSchema = z.object({
    function: z.object({ arguments: z.string(), name: z.string() }),
    id: z.string(),
    type: z.literal("function"),
});

const requestSchema = z.object({
    frequency_penalty: z.number().optional(),
    max_tokens: z.number().optional(),
    messages: z.array(
        z.object({
            content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]).nullish(),
            name: z.string().optional(),
            role: z.enum(["system", "user", "assistant", "tool"]),
            tool_call_id: z.string().optional(),
            tool_calls: z.array(toolCallSchema).optional(),
        }),
    ),
    model: z.string(),
    presence_penalty: z.number().optional(),
    /** Structured output format. json_object or json_schema trigger validation + healing. */
    response_format: z
        .union([
            z.object({ type: z.literal("json_object") }),
            z.object({ json_schema: z.record(z.string(), z.unknown()), type: z.literal("json_schema") }),
            z.object({ type: z.literal("text") }),
        ])
        .optional(),
    stop: z.union([z.string(), z.array(z.string())]).optional(),
    stream: z.boolean().optional().default(false),
    /** Only `include_usage` is read: when set, a streamed reply ends with a usage chunk. */
    stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
    temperature: z.number().optional(),
    tool_choice: z
        .union([z.enum(["auto", "none", "required"]), z.object({ function: z.object({ name: z.string() }), type: z.literal("function") })])
        .optional(),
    tools: z
        .array(
            z.object({
                function: z.object({
                    description: z.string().optional(),
                    name: z.string(),
                    parameters: z.record(z.string(), z.unknown()).optional(),
                }),
                type: z.literal("function"),
            }),
        )
        .optional(),
    top_p: z.number().optional(),
    /** Optional transforms (OpenRouter-compatible). Supported: `"middle-out"`. */
    transforms: z.array(z.string()).optional(),
});

type RequestMessage = z.infer<typeof requestSchema>["messages"][number];

/** The text of a message's content: a string as is, a parts array as its text parts joined. */
const plainText = (content: RequestMessage["content"]): string => {
    if (typeof content === "string") {
        return content;
    }

    return (content ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).join("");
};

/**
 * A tool result's text. A parts array (`[{ type: "text", text }]`, which the schema accepts) is its
 * text parts joined, not its JSON, which would cost the model extra tokens and read as noise; an
 * array with no text part at all is passed as JSON so nothing is dropped.
 */
const toolResultText = (content: RequestMessage["content"]): string => {
    if (typeof content === "string") {
        return content;
    }

    if (content == null) {
        return "";
    }

    return content.some((part) => typeof part.text === "string") ? plainText(content) : JSON.stringify(content);
};

/** Clients send tool arguments as a JSON string; the model wants the object. Text that is not JSON is passed as sent. */
const parseArguments = (raw: string): unknown => {
    try {
        return JSON.parse(raw) as unknown;
    } catch {
        return raw;
    }
};

/** The largest image a request may carry inline, as the characters of its `data:` URL (about 15 MB of picture). */
const MAX_INLINE_IMAGE_LENGTH = 20_000_000;
const INLINE_IMAGE_RE = /^data:image\/(?:gif|jpe?g|png|webp);base64,[\d+/A-Za-z]+={0,2}$/u;

/** Whether `payload` (already in the base64 alphabet) is whole groups of four, the last padded, or unpadded with a decodable length. */
const isValidBase64 = (payload: string): boolean => (payload.endsWith("=") ? payload.length % 4 === 0 : payload.length % 4 !== 1);

/** The address of an OpenAI `image_url` part: `{ image_url: { url } }`, or the bare string some clients send. */
const imageUrlOf = (part: Record<string, unknown>): string | undefined => {
    const value = part.image_url;

    if (typeof value === "string") {
        return value;
    }

    const url = (value as { url?: unknown } | null | undefined)?.url;

    return typeof url === "string" ? url : undefined;
};

/**
 * Why an `image_url` part cannot be sent, or `undefined` when it can. Only a base64 `data:` image of a common type, or an
 * `https:` address the webhook guard accepts (no private, loopback, link-local or metadata host). The gateway downloads an
 * address itself, under its own limits (`inlineRemoteImages`); neither the AI SDK nor a provider ever receives one.
 */
export const imageUrlError = (url: string | undefined): string | undefined => {
    if (url === undefined || url === "") {
        return "An image_url part needs a url";
    }

    if (url.startsWith("data:")) {
        if (url.length > MAX_INLINE_IMAGE_LENGTH) {
            return "An inline image is too large";
        }

        if (!INLINE_IMAGE_RE.test(url)) {
            return "An inline image must be a base64 data: URL of a gif, jpeg, png or webp";
        }

        return isValidBase64(url.slice(url.indexOf(",") + 1)) ? undefined : "An inline image is not valid base64";
    }

    const reason = validateWebhookUrl(url);

    return reason === null ? undefined : `image_url rejected: ${reason}`;
};

/** The largest request body the route reads, in bytes (by its `content-length`). */
const MAX_REQUEST_BYTES = 40_000_000;

/** The bytes a base64 `data:` image decodes to, from its length. */
const inlineImageBytes = (url: string): number => Math.floor(((url.length - url.indexOf(",") - 1) * 3) / 4);

/**
 * What `messages` carry as images, or the first reason they cannot be sent: each `image_url` part of a user message is checked
 * (`imageUrlError`), the request may hold at most `MAX_REMOTE_IMAGES` of them whatever their kind, and the decoded bytes of
 * its inline images count against the request's image budget, of which `remainingBytes` is what the downloads may still use.
 * A native AI SDK `image` or `file` part is refused: it would reach the model unchecked.
 */
export const inspectImages = (messages: RequestMessage[]): { count: number; error?: string; remainingBytes: number } => {
    let count = 0;
    let remainingBytes = MAX_REMOTE_IMAGES_TOTAL_BYTES;

    for (const message of messages) {
        // Only a user message's images are handed on; a tool result's array is replayed as text, whatever it holds.
        if (message.role !== "user" || !Array.isArray(message.content)) {
            continue;
        }

        for (const part of message.content) {
            if (part.type === "image" || part.type === "file") {
                return { count, error: "Send an image as an image_url part", remainingBytes };
            }

            if (part.type !== "image_url") {
                continue;
            }

            const url = imageUrlOf(part);
            const error = imageUrlError(url);

            count += 1;

            if (error !== undefined) {
                return { count, error, remainingBytes };
            }

            if (count > MAX_REMOTE_IMAGES) {
                return { count, error: `A request may carry at most ${MAX_REMOTE_IMAGES} images`, remainingBytes };
            }

            if (url?.startsWith("data:")) {
                remainingBytes -= inlineImageBytes(url);

                if (remainingBytes < 0) {
                    return { count, error: "The images of a request may total at most 20 MB", remainingBytes: 0 };
                }
            }
        }
    }

    return { count, remainingBytes };
};

/** The first image in `messages` that cannot be sent, as a message for the caller, or `undefined`. */
export const findImageError = (messages: RequestMessage[]): string | undefined => inspectImages(messages).error;

/** A user message's parts in the AI SDK's shape: an `image_url` part becomes an image, a text part its text, anything else is passed as sent. */
const userContent = (parts: Record<string, unknown>[]): UserContent =>
    parts.map((part) => {
        if (part.type === "image_url") {
            const url = imageUrlOf(part);
            const error = imageUrlError(url);

            if (error !== undefined || url === undefined) {
                // The handler refuses such a request first (`findImageError`); this keeps a direct caller from sending one.
                throw new Error(error ?? "An image_url part needs a url");
            }

            // A remote address was fetched into a data: URL before this (`inlineRemoteImages`); nothing else is handed on.
            if (!url.startsWith("data:")) {
                throw new Error("An image_url part must be an inline image here");
            }

            return { image: url, type: "image" as const };
        }

        return part;
    }) as unknown as UserContent; // parts of another type are passed as sent, as they always were

/**
 * Convert OpenAI-format messages to AI SDK ModelMessage format. An assistant's
 * `tool_calls` become tool-call parts, and each tool result takes its tool's name
 * from the call it answers, matched by id: the AI SDK needs both to replay a
 * tool round trip. Ids are reused across turns (`call_0` every time), so the
 * map follows the walk: a result takes the nearest call before it with its id.
 */
export const convertMessages = (messages: RequestMessage[]): ModelMessage[] => {
    const toolNames = new Map<string, string>();

    return messages.map((message): ModelMessage => {
        const calls = message.tool_calls ?? [];

        for (const call of calls) {
            toolNames.set(call.id, call.function.name);
        }

        if (message.role === "tool") {
            const toolCallId = message.tool_call_id ?? "";
            const value = toolResultText(message.content);

            return {
                content: [
                    {
                        output: { type: "text", value },
                        toolCallId,
                        toolName: toolNames.get(toolCallId) ?? message.name ?? "",
                        type: "tool-result",
                    },
                ],
                role: "tool",
            };
        }

        if (message.role === "assistant" && message.tool_calls?.length) {
            const text = plainText(message.content);

            return {
                content: [
                    ...(text === "" ? [] : [{ text, type: "text" as const }]),
                    ...message.tool_calls.map((call) => {
                        return {
                            input: parseArguments(call.function.arguments),
                            toolCallId: call.id,
                            toolName: call.function.name,
                            type: "tool-call" as const,
                        };
                    }),
                ],
                role: "assistant",
            };
        }

        if (message.role === "user" && Array.isArray(message.content)) {
            return { content: userContent(message.content), role: "user" };
        }

        return {
            content: message.content ?? "",
            role: message.role as "system" | "user" | "assistant",
        } as ModelMessage;
    });
};

/** A tool call in the chat wire shape. Arguments are a JSON string, as OpenAI sends them. */
const chatToolCall = (call: ToolCallLike) => {
    return {
        function: { arguments: JSON.stringify(call.input ?? {}), name: call.toolName },
        id: call.toolCallId,
        type: "function" as const,
    };
};

/** A whole tool call as one stream delta. `index` numbers the calls within the stream, so clients can tell two apart. */
const toolCallDelta = (call: ToolCallLike, index: number) => {
    return { ...chatToolCall(call), index };
};

const usageJson = (tokens: TokenCounts, { costMicrodollars, pricingAvailable }: CallCost): ChatUsage => {
    return {
        completion_tokens: tokens.completionTokens,
        completion_tokens_details: { reasoning_tokens: tokens.reasoningTokens },
        ...(pricingAvailable && { cost: costMicrodollars / 1_000_000 }),
        prompt_tokens: tokens.promptTokens,
        prompt_tokens_details: { cache_write_tokens: tokens.cacheWriteTokens, cached_tokens: tokens.cachedTokens },
        total_tokens: tokens.promptTokens + tokens.completionTokens,
    };
};

/** A stored reply as a replay sends it: `usage.cost` is 0, because a replay makes no call and is not charged. An error has no usage. */
const asReplay = (reply: { usage?: ChatUsage }): { usage?: ChatUsage } =>
    reply.usage?.cost === undefined ? reply : { ...reply, usage: { ...reply.usage, cost: 0 } };

/** Writes a reply's SSE frames. After the client has gone nothing is written: the stream refuses it. */
const sseWriter = (controller: ReadableStreamDefaultController, isCancelled: () => boolean) => {
    const encoder = new TextEncoder();
    const send = (text: string): void => {
        if (!isCancelled()) {
            controller.enqueue(encoder.encode(text));
        }
    };

    return {
        send,
        sendChunk: (data: ChatCompletionChunk): void => {
            send(`data: ${JSON.stringify(data)}\n\n`);
        },
    };
};

/** The AI SDK's tool choice for the request's `tool_choice`. `undefined` leaves the SDK default, `auto`. */
const toolChoiceOf = (choice: z.infer<typeof requestSchema>["tool_choice"]): ToolChoice<ToolSet> | undefined => {
    if (choice === undefined) {
        return undefined;
    }

    return typeof choice === "string" ? choice : { toolName: choice.function.name, type: "tool" };
};

// Standard Hono route (not openapi) because streaming returns raw Response,
// which is incompatible with OpenAPIHono's typed response system.
// scopedBearerAuth must run before rateLimitMiddleware so that userId/userTier are
// available for the per-user KV counter check.
// The one route a `host-agent` token may call, and the one that meters a budgeted key (`middleware/auth.ts`).
completionsRouter.use("/v1/chat/completions", scopedBearerAuth({ metered: true, method: "POST", scope: "host-agent" }));
completionsRouter.use("/v1/chat/completions", rateLimitMiddleware);
// Idempotency runs before the daily cap: a retry of a completed call replays its
// cached reply without a new call, so the cap must not refuse it. A cap 429 is
// transient and never cached, so it cannot poison a later replay.
completionsRouter.use("/v1/chat/completions", idempotencyMiddleware(asReplay));
completionsRouter.use("/v1/chat/completions", dailyLimitMiddleware);
completionsRouter.post("/v1/chat/completions", async (c) => {
    const requestId = c.get("requestId") ?? crypto.randomUUID();
    // Refused before the body is read: the images of a request are limited to 20 MB decoded, so anything near twice that is no chat.
    const declaredLength = Number(c.req.header("content-length"));

    if (declaredLength > MAX_REQUEST_BYTES) {
        return c.json({ error: { message: "The request body is too large", type: "invalid_request_error" } }, 413);
    }

    const rawBody = await c.req.json();
    const parsed = requestSchema.safeParse(rawBody);

    if (!parsed.success) {
        return c.json({ error: { ...toSafeValidationPayload(parsed.error.flatten(), { env: c.env, requestId }), type: "invalid_request_error" } }, 400);
    }

    const body = parsed.data;

    // Without tools (none, or an empty array) there is nothing to require or name, and a silent drop would hand back a plain reply the caller asked us not to give.
    if ((body.tools === undefined || body.tools.length === 0) && body.tool_choice !== undefined && body.tool_choice !== "auto" && body.tool_choice !== "none") {
        return c.json({ error: { message: "tool_choice requires a tools array", param: "tool_choice", type: "invalid_request_error" } }, 400);
    }

    const images = inspectImages(body.messages);

    if (images.error !== undefined) {
        return c.json({ error: { message: images.error, param: "messages", type: "invalid_request_error" } }, 400);
    }

    const hasImages = images.count > 0;

    if (hasImages) {
        const inlined = await inlineRemoteImages(body.messages, images.remainingBytes);

        if ("error" in inlined) {
            return c.json({ error: { message: inlined.error, param: "messages", type: "invalid_request_error" } }, 400);
        }

        body.messages = inlined.messages;
    }

    // A request that carries an image is only retried on a model that accepts one.
    const fallbackPool = candidatesForRequest(GATEWAY_MODELS, hasImages);

    const userId = c.get("userId");
    const orgId = c.get("orgId");
    const apiKeyId = c.get("apiKeyId");
    const startTime = Date.now();
    const isUsageRequested = body.stream_options?.include_usage === true;

    const healthService = new ProviderHealthService(c.env);
    const pricingService = new PricingService(c.env);
    const usageTracker = new UsageTracker(c.env);
    const usageReporter = new UsageReporter(c.env);

    /**
     * The two records the model that answered leaves, the fallback included: its usage row and its report to the backend, which
     * deducts credits once per request id. They go together, so no recorded call is free. A first model that failed over to a
     * fallback leaves neither, so a request is one charge.
     */
    const recordUsage = ({ answeredBy, costMicrodollars, isError = false, tokens, ...entry }: AnsweredCall): Promise<unknown>[] => [
        usageTracker.recordAndEvaluate(
            {
                ...entry,
                apiKeyId,
                cachedTokens: tokens.cachedTokens,
                completionTokens: tokens.completionTokens,
                costMicrodollars,
                // A provider error inside the stream is a failed call, so its GenAI span must not export as OK.
                ...(isError && { errorCode: "PROVIDER_ERROR" }),
                modelApiId: answeredBy.modelApiId,
                modelId: answeredBy.modelId,
                operation: "chat",
                orgId,
                promptTokens: tokens.promptTokens,
                provider: answeredBy.provider,
                reasoningTokens: tokens.reasoningTokens,
                requestId,
                source: "saas_api",
                userId,
            },
            c.var.telemetry,
        ),
        usageReporter.report({
            // Platform env keys only on this route, the fallback's included — never BYOK.
            billingMode: "platform",
            completionTokens: tokens.completionTokens,
            costMicrodollars,
            modelId: answeredBy.modelId,
            orgId,
            promptTokens: tokens.promptTokens,
            requestId,
            tokenRef: c.get("tokenRef"),
            userId,
        }),
    ];

    // Resolve model — "auto" triggers smart routing
    let provider: string;
    let modelApiId: string;
    let modelId: string;

    if (body.model === "auto") {
        const messages = convertMessages(body.messages);
        const score = scoreQuery({
            messages,
            // Distinct tool names, matching the keyed map this used to build —
            // two entries sharing a name counted once.
            toolCount: body.tools ? new Set(body.tools.map((t) => t.function.name)).size : 0,
            userTier: c.get("userTier") ?? "free",
        });

        // The scoring window is the last few messages; an image anywhere in the history still needs a model that accepts one.
        const route = await selectModel(
            { ...score, multimodal: hasImages ? Math.max(score.multimodal, 1) : score.multimodal },
            GATEWAY_MODELS,
            healthService,
            undefined,
            pricingService,
        );

        provider = route.provider;
        modelApiId = route.modelApiId;
        modelId = route.modelId;
    } else if (isMockLlmEnabled(c.env) && body.model.startsWith(`${MOCK_PROVIDER}/`)) {
        // `mock/echo` is in no catalogue; it exists only while MOCK_LLM is on.
        provider = MOCK_PROVIDER;
        modelApiId = body.model.slice(MOCK_PROVIDER.length + 1);
        modelId = body.model;
    } else {
        const candidate = MODEL_MAP.get(body.model);

        if (!candidate) {
            return c.json(
                { error: { message: `Model '${body.model}' not found. Use GET /v1/models to see available models.`, type: "invalid_request_error" } },
                400,
            );
        }

        if (hasImages && !candidate.supportsMultimodal) {
            return c.json(
                {
                    error: {
                        message: `Model '${body.model}' does not accept images. Pick a model that does, or use "auto".`,
                        param: "model",
                        type: "invalid_request_error",
                    },
                },
                400,
            );
        }

        provider = candidate.provider;
        modelApiId = candidate.modelApiId;
        modelId = candidate.modelId;
    }

    // Resolve API key
    let apiKey: string;

    try {
        apiKey = resolveApiKey(provider, c.env);
    } catch (error) {
        if (error instanceof GatewayError) {
            return c.json({ error: { message: error.message, type: "server_error" } }, 502);
        }

        return c.json({ error: { message: "Failed to resolve provider API key", type: "server_error" } }, 500);
    }

    let aiMessages = convertMessages(body.messages);

    // Context window pre-flight check
    let candidateContextWindow = MODEL_MAP.get(modelId)?.contextWindow;
    const preflight = contextPreflight(aiMessages as { content: unknown; role: string }[], candidateContextWindow, undefined, body.transforms);

    const compressionHeaders: Record<string, string> = {};

    if (preflight.status === "overflow") {
        // Pre-flight context overflow: try to route to a larger-context model before returning error
        const preflightFallback = await selectFallback("context_overflow", modelId, candidateContextWindow, fallbackPool, healthService);

        if (preflightFallback) {
            // Silently upgrade to the larger-context model
            provider = preflightFallback.provider;
            modelApiId = preflightFallback.modelApiId;
            modelId = preflightFallback.modelId;
            candidateContextWindow = preflightFallback.contextWindow;
            compressionHeaders["X-Gateway-Fallback-Model"] = preflightFallback.modelId;
            compressionHeaders["X-Gateway-Fallback-Reason"] = "context_overflow";
        } else {
            return c.json(
                {
                    error: {
                        code: "context_limit_exceeded",
                        contextWindow: preflight.contextWindow,
                        estimatedTokens: preflight.estimatedTokens,
                        message: `Estimated prompt tokens (${preflight.estimatedTokens}) exceed model context window (${preflight.contextWindow}). Use 'transforms: ["middle-out"]' to enable automatic compression.`,
                        type: "invalid_request_error",
                    },
                },
                413,
            );
        }
    } else if (preflight.status === "compressed") {
        aiMessages = preflight.messages as typeof aiMessages;
        compressionHeaders["X-Gateway-Compressed"] = "true";
        compressionHeaders["X-Gateway-Compressed-Tokens-Before"] = String(preflight.originalTokens);
        compressionHeaders["X-Gateway-Compressed-Tokens-After"] = String(preflight.compressedTokens);
    }

    // Capture estimated prompt tokens for fallback classification (after possible compression)
    const estimatedPromptTokens = estimateMessageTokens(aiMessages as { content: unknown; role: string }[]);

    // ── Guardrail scan (SaaS Bearer auth: always enforce defaults, no bypass) ──
    const guardrailResult = scanInput(aiMessages as Parameters<typeof scanInput>[0], DEFAULT_GUARDRAIL_CONFIG);

    if (!guardrailResult.passed) {
        const isInjection = guardrailResult.violations.some((v) => v.type === "injection");

        // Fire guardrail webhook (non-blocking, best-effort)
        c.executionCtx.waitUntil(
            deliverEvent(
                c.env.USAGE_DB,
                buildEvent(
                    "guardrail_triggered",
                    userId,
                    {
                        isInjection,
                        requestId,
                        violations: guardrailResult.violations,
                    },
                    orgId,
                ),
            ),
        );

        return c.json(
            {
                error: {
                    code: isInjection ? "prompt_injection_detected" : "pii_detected",
                    message: isInjection ? "Request blocked: prompt injection detected." : "Request blocked: PII detected in messages.",
                    type: "invalid_request_error",
                    violations: guardrailResult.violations,
                },
            },
            400,
        );
    }

    // Use masked messages if PII was redacted
    const effectiveMessages = guardrailResult.maskedMessages ?? aiMessages;
    const guardrailViolationsJson = guardrailResult.violations.length > 0 ? JSON.stringify(guardrailResult.violations) : undefined;

    const completionId = `chatcmpl-${crypto.randomUUID().replaceAll("-", "").slice(0, 29)}`;
    const created = Math.floor(Date.now() / 1000);

    // Convert OpenAI-format tools to AI SDK tool definitions. The tool choice only means
    // something alongside tools, so both travel in one spread.
    const aiTools = openAIToolsToToolSet(body.tools);
    const toolOptions = aiTools ? { toolChoice: toolChoiceOf(body.tool_choice), tools: aiTools } : {};

    // A budgeted key: the call is reserved against the key's budget before a provider is called, and every way out of it below
    // charges it once (`usage/key-budget.ts`). The caller's `max_tokens` and request body decide nothing about what it may spend.
    let budget: BudgetedCall | undefined;

    if (c.get("keyBudget") !== undefined) {
        try {
            const started = await startBudgetedCall(c.env.USAGE_DB, {
                apiKeyId,
                maxTokens: body.max_tokens,
                messages: effectiveMessages,
                pricing: await pricingService.getPricing(modelApiId, provider),
                provider,
                requestId,
                tools: body.tools,
                waitUntil: (promise) => c.executionCtx.waitUntil(promise),
            });

            if (!started.ok) {
                if (started.reason === "inactive") {
                    return c.json({ error: "Invalid API key" }, 401);
                }

                if (started.reason === "unpriced") {
                    // Not a client error: a missing price is usually a failed price fetch, and a 4xx would be cached and replayed.
                    return c.json(
                        {
                            error: {
                                code: "pricing_unavailable",
                                message: `Model '${modelId}' has no price right now, so a budgeted key cannot call it`,
                                type: "server_error",
                            },
                        },
                        503,
                    );
                }

                return c.json({ error: { code: "budget_exhausted", message: "This key's budget is spent", type: "insufficient_budget" } }, 402);
            }

            budget = started.call;
        } catch {
            // Fails closed: a call that cannot be reserved is not made.
            return c.json({ error: { message: "Budget service unavailable", type: "server_error" } }, 503);
        }
    }

    const maxOutputTokens = budget?.maxOutputTokens ?? body.max_tokens;
    // Read while the model runs, so the cost is known when the reply ends.
    const pricingRead = budget ? null : listPriceOf(pricingService.getPricing(modelApiId, provider));
    /** What a finished call cost: the budget's charge when it was metered, else its price. */
    const costOf = async (charge: CallCharge | undefined, tokens: TokenCounts, usage: LanguageModelUsage): Promise<CallCost> =>
        charge ? { costMicrodollars: charge.costMicrodollars, pricingAvailable: true } : priceCall({ pricing: await pricingRead, provider, tokens, usage });

    try {
        const model = await createProviderModelForEnv(c.env, provider, modelApiId, apiKey);

        if (body.stream) {
            // ── Streaming mode ──
            const abortController = new AbortController();
            const result = streamText({
                abortSignal: abortController.signal,
                maxOutputTokens,
                messages: effectiveMessages as Parameters<typeof streamText>[0]["messages"],
                model,
                temperature: body.temperature,
                topP: body.top_p,
                ...toolOptions,
            } as Parameters<typeof streamText>[0]);

            const execContext = c.executionCtx;
            let isCancelled = false;
            const meter = createStreamMeter(effectiveMessages, body.tools);
            // A stopped stream is still recorded, after the client has gone: the Worker must stay until it is.
            const { promise: ended, resolve: end } = Promise.withResolvers<undefined>();

            const stream = new ReadableStream({
                cancel(reason) {
                    isCancelled = true;
                    execContext.waitUntil(ended);
                    abortController.abort(reason);
                },
                async start(controller) {
                    const { send, sendChunk } = sseWriter(controller, () => isCancelled);
                    let hasFailed = false;
                    let toolCallCount = 0;
                    let charge: CallCharge | undefined;

                    try {
                        for await (const part of result.fullStream) {
                            budget?.noteOutput(part);
                            meter.note(part);

                            switch (part.type) {
                                case "error": {
                                    hasFailed = true;
                                    sendChunk({
                                        choices: [{ delta: {}, finish_reason: "error", index: 0 }],
                                        created,
                                        id: completionId,
                                        model: modelId,
                                        object: "chat.completion.chunk",
                                    });
                                    break;
                                }

                                case "text-delta": {
                                    sendChunk({
                                        choices: [{ delta: { content: part.text }, finish_reason: null, index: 0 }],
                                        created,
                                        id: completionId,
                                        model: modelId,
                                        object: "chat.completion.chunk",
                                    });
                                    break;
                                }

                                case "tool-call": {
                                    sendChunk({
                                        choices: [{ delta: { tool_calls: [toolCallDelta(part, toolCallCount++)] }, finish_reason: null, index: 0 }],
                                        created,
                                        id: completionId,
                                        model: modelId,
                                        object: "chat.completion.chunk",
                                    });
                                    break;
                                }
                                default: {
                                    // Other stream parts carry no OpenAI-compatible delta.
                                    break;
                                }
                            }
                        }

                        // Final chunk with finish_reason
                        const finishReason = await result.finishReason;
                        const finalUsage = await result.usage;

                        // A budgeted call is charged here, once: the provider's usage, else what a cancelled or failed stream consumed.
                        charge = budget?.finish({ hasFailed, isCancelled, usage: finalUsage });

                        const stopped =
                            !budget && isCancelled && !hasFailed && !hasReportedUsage(finalUsage)
                                ? await priceStoppedStream(meter, pricingRead, provider)
                                : undefined;
                        const tokens = charge?.tokens ?? stopped?.tokens ?? extractTokenCounts(finalUsage);

                        // A failed reply already ended with its error finish chunk: a second one would read as a normal stop.
                        if (!hasFailed) {
                            sendChunk({
                                choices: [{ delta: {}, finish_reason: mapFinishReason(finishReason), index: 0 }],
                                created,
                                id: completionId,
                                model: modelId,
                                object: "chat.completion.chunk",
                            });
                        }

                        const cost = stopped ?? (await costOf(charge, tokens, finalUsage));

                        if (isUsageRequested) {
                            sendChunk({
                                choices: [],
                                created,
                                id: completionId,
                                model: modelId,
                                object: "chat.completion.chunk",
                                usage: usageJson(tokens, cost),
                            });
                        }

                        send("data: [DONE]\n\n");

                        // Record usage
                        const latencyMs = Date.now() - startTime;
                        const { costMicrodollars } = cost;

                        await charge?.settled;

                        execContext.waitUntil(
                            Promise.allSettled([
                                ...recordUsage({
                                    answeredBy: { modelApiId, modelId, provider },
                                    costMicrodollars,
                                    finishReason: stopped ? "cancelled" : finishReason,
                                    guardrailViolations: guardrailViolationsJson,
                                    isError: hasFailed,
                                    isStreaming: true,
                                    latencyMs: Date.now() - startTime,
                                    tokens,
                                }),
                                ...(isCancelled
                                    ? []
                                    : [
                                          hasFailed
                                              ? healthService.recordFailure(provider, modelApiId)
                                              : healthService.recordSuccess(provider, modelApiId, latencyMs),
                                      ]),
                                // Fire completion webhook (non-blocking)
                                ...(hasFailed || isCancelled
                                    ? []
                                    : [
                                          deliverEvent(
                                              c.env.USAGE_DB,
                                              buildEvent(
                                                  "completion",
                                                  userId,
                                                  {
                                                      completionTokens: tokens.completionTokens,
                                                      costMicrodollars,
                                                      finishReason,
                                                      latencyMs,
                                                      modelId,
                                                      promptTokens: tokens.promptTokens,
                                                      requestId,
                                                  },
                                                  orgId,
                                              ),
                                          ),
                                      ]),
                            ]),
                        );
                    } catch (error) {
                        // The provider was called: a budgeted call is charged what the stream consumed before it broke, and recorded like any other.
                        if (budget && charge === undefined) {
                            charge = budget.finish({ hasFailed: !isCancelled, isCancelled, usage: undefined });
                            execContext.waitUntil(
                                Promise.allSettled(
                                    recordUsage({
                                        answeredBy: { modelApiId, modelId, provider },
                                        costMicrodollars: charge.costMicrodollars,
                                        finishReason: isCancelled ? "cancelled" : "error",
                                        guardrailViolations: guardrailViolationsJson,
                                        isError: !isCancelled,
                                        isStreaming: true,
                                        latencyMs: Date.now() - startTime,
                                        tokens: charge.tokens,
                                    }),
                                ),
                            );
                            await charge.settled;
                        } else if (!budget && isCancelled && !hasFailed) {
                            const { costMicrodollars, tokens } = await priceStoppedStream(meter, pricingRead, provider);

                            execContext.waitUntil(
                                Promise.allSettled(
                                    recordUsage({
                                        answeredBy: { modelApiId, modelId, provider },
                                        costMicrodollars,
                                        finishReason: "cancelled",
                                        guardrailViolations: guardrailViolationsJson,
                                        isStreaming: true,
                                        latencyMs: Date.now() - startTime,
                                        tokens,
                                    }),
                                ),
                            );
                        }

                        const errorMessage = error instanceof Error ? error.message : "Unknown error";
                        // SSE frame to client: sanitized payload with requestId.
                        const safe = toSafeErrorPayload(error, { code: "PROVIDER_ERROR", env: c.env, requestId });

                        send(`data: ${JSON.stringify({ error: { ...safe, type: "server_error" } })}\n\n`);

                        if (!isCancelled) {
                            execContext.waitUntil(
                                Promise.allSettled([
                                    healthService.recordFailure(provider, modelApiId),
                                    deliverEvent(
                                        c.env.USAGE_DB,
                                        buildEvent(
                                            "provider_error",
                                            userId,
                                            {
                                                errorMessage,
                                                latencyMs: Date.now() - startTime,
                                                modelId,
                                                requestId,
                                            },
                                            orgId,
                                        ),
                                    ),
                                ]),
                            );
                        }
                    } finally {
                        end(undefined);

                        if (!isCancelled) {
                            controller.close();
                        }
                    }
                },
            });

            const origin = c.req.header("Origin");
            const allowedOrigins = c.env.ALLOWED_ORIGINS?.split(",").map((o) => o.trim()) ?? [];
            const corsHeaders: Record<string, string> = {};

            if (origin && allowedOrigins.length > 0 && allowedOrigins.includes(origin)) {
                corsHeaders["Access-Control-Allow-Origin"] = origin;
                corsHeaders["Vary"] = "Origin";
            }

            return new Response(stream, {
                headers: {
                    "Cache-Control": "no-cache",
                    Connection: "keep-alive",
                    "Content-Type": "text/event-stream",
                    "X-Request-Id": requestId,
                    ...corsHeaders,
                    ...compressionHeaders,
                },
                status: 200,
            });
        }

        // ── Non-streaming mode ──
        const result = await generateText({
            maxOutputTokens,
            messages: effectiveMessages as Parameters<typeof generateText>[0]["messages"],
            model,
            temperature: body.temperature,
            topP: body.top_p,
            ...toolOptions,
        } as Parameters<typeof generateText>[0]);

        const latencyMs = Date.now() - startTime;
        const charge = budget?.finish({ usage: result.usage });
        const tokens = charge?.tokens ?? extractTokenCounts(result.usage);
        const cost = await costOf(charge, tokens, result.usage);
        const { costMicrodollars } = cost;

        // Settled before anything below can return (the 422 included): the provider has been paid either way.
        await charge?.settled;

        // Scan output for PII before returning to client
        const outputScan = scanOutput(result.text, DEFAULT_GUARDRAIL_CONFIG);
        let responseText = outputScan.action === "mask" && outputScan.maskedContent !== undefined ? outputScan.maskedContent : result.text;
        const allViolationsJson = guardrailViolationsJson ?? (outputScan.violations.length > 0 ? JSON.stringify(outputScan.violations) : undefined);

        // ── Structured output validation and healing ──
        // A turn that calls tools has no final answer to validate yet; its text is empty by design.
        let isHealed = false;
        const responseFormat = body.response_format;

        if (responseFormat && responseFormat.type !== "text" && result.toolCalls.length === 0) {
            const schema = responseFormat.type === "json_schema" ? (responseFormat.json_schema as JSONSchema) : undefined;
            const schemaDesc = schema ? JSON.stringify(schema).slice(0, 500) : "JSON object";

            const validation = validateJsonResponse(responseText, schema);

            if (!validation.valid) {
                // Tier 1: heuristic heal
                const healed1 = healJsonResponse(responseText);

                if (healed1 !== null && validateJsonResponse(healed1, schema).valid) {
                    responseText = healed1;
                    isHealed = true;
                } else {
                    // Tier 2: model-based repair (single pass, max 1 attempt). A budgeted key skips it: the repair is a second provider call that is neither reserved nor settled.
                    const healed2 = budget ? null : await repairWithModel(model, responseText, schemaDesc);

                    if (healed2 !== null && validateJsonResponse(healed2, schema).valid) {
                        responseText = healed2;
                        isHealed = true;
                    } else {
                        // Cannot heal — return 422. It is recorded, so it can be counted. A key without a budget pays nothing for
                        // a reply it cannot use; a budgeted key has paid from its budget already, so its credits follow.
                        c.executionCtx.waitUntil(
                            Promise.allSettled(
                                recordUsage({
                                    answeredBy: { modelApiId, modelId, provider },
                                    costMicrodollars: budget ? costMicrodollars : 0,
                                    errorCode: "structured_output_failed",
                                    finishReason: result.finishReason,
                                    guardrailViolations: allViolationsJson,
                                    isStreaming: false,
                                    latencyMs,
                                    tokens,
                                }),
                            ),
                        );

                        return c.json(
                            {
                                error: {
                                    code: "structured_output_failed",
                                    message: "Structured output validation failed and could not be repaired.",
                                    rawResponse: responseText,
                                    type: "invalid_response_error",
                                },
                            },
                            422,
                        );
                    }
                }
            }
        }

        // Record usage
        c.executionCtx.waitUntil(
            Promise.allSettled([
                ...recordUsage({
                    answeredBy: { modelApiId, modelId, provider },
                    costMicrodollars,
                    finishReason: result.finishReason,
                    guardrailViolations: allViolationsJson,
                    healed: isHealed,
                    isStreaming: false,
                    latencyMs,
                    tokens,
                }),
                healthService.recordSuccess(provider, modelApiId, latencyMs),
                // Fire completion webhook (non-blocking)
                deliverEvent(
                    c.env.USAGE_DB,
                    buildEvent(
                        "completion",
                        userId,
                        {
                            completionTokens: tokens.completionTokens,
                            costMicrodollars,
                            finishReason: result.finishReason,
                            latencyMs,
                            modelId,
                            promptTokens: tokens.promptTokens,
                            requestId,
                        },
                        orgId,
                    ),
                ),
            ]),
        );

        const jsonResp = c.json(
            {
                choices: [
                    {
                        finish_reason: mapFinishReason(result.finishReason),
                        index: 0,
                        message: {
                            content: responseText === "" ? null : responseText,
                            role: "assistant",
                            ...(result.toolCalls.length > 0 && { tool_calls: result.toolCalls.map((call) => chatToolCall(call)) }),
                        },
                    },
                ],
                created,
                id: completionId,
                model: modelId,
                object: "chat.completion",
                usage: usageJson(tokens, cost),
            },
            200,
        );

        for (const [key, value] of Object.entries(compressionHeaders)) {
            jsonResp.headers.set(key, value);
        }

        if (isHealed) jsonResp.headers.set("X-Gateway-Healed", "true");

        return jsonResp;
    } catch (error) {
        // The call produced nothing to charge (a no-op after a settle).
        await budget?.release();
        c.executionCtx.waitUntil(healthService.recordFailure(provider, modelApiId));

        if (error instanceof GatewayError) {
            return c.json({ error: { code: error.code, message: error.message, type: "server_error" } }, error.statusCode as 502);
        }

        // ── Typed fallback: classify failure and attempt retry with appropriate model ──
        const { body: errorBody, statusCode: errorStatus } = extractProviderErrorInfo(error);
        const fallbackReason = classifyFailure(errorStatus, errorBody, estimatedPromptTokens, candidateContextWindow);
        // A budgeted key is not retried on another model: the fallback is neither reserved nor settled against the budget.
        const fallbackCandidate = budget ? undefined : await selectFallback(fallbackReason, modelId, candidateContextWindow, fallbackPool, healthService);

        if (fallbackCandidate) {
            try {
                const fallbackApiKey = resolveApiKey(fallbackCandidate.provider, c.env);
                const fallbackModel = await createProviderModelForEnv(c.env, fallbackCandidate.provider, fallbackCandidate.modelApiId, fallbackApiKey);
                const fallbackMessages = guardrailResult.maskedMessages ?? aiMessages;

                const fallbackCompletionId = `chatcmpl-${crypto.randomUUID().replaceAll("-", "").slice(0, 29)}`;
                const fallbackCreated = Math.floor(Date.now() / 1000);
                const fallbackPricingRead = listPriceOf(pricingService.getPricing(fallbackCandidate.modelApiId, fallbackCandidate.provider));

                if (body.stream) {
                    const abortController = new AbortController();
                    const fbResult = streamText({
                        abortSignal: abortController.signal,
                        maxOutputTokens: body.max_tokens,
                        messages: fallbackMessages as Parameters<typeof streamText>[0]["messages"],
                        model: fallbackModel,
                        temperature: body.temperature,
                        topP: body.top_p,
                        ...toolOptions,
                    } as Parameters<typeof streamText>[0]);

                    const execContext = c.executionCtx;
                    let isCancelled = false;
                    const meter = createStreamMeter(fallbackMessages, body.tools);
                    const { promise: ended, resolve: end } = Promise.withResolvers<undefined>();
                    const stream = new ReadableStream({
                        cancel(reason) {
                            isCancelled = true;
                            execContext.waitUntil(ended);
                            abortController.abort(reason);
                        },
                        async start(controller) {
                            const { send, sendChunk } = sseWriter(controller, () => isCancelled);
                            let toolCallCount = 0;
                            let hasFailed = false;

                            try {
                                for await (const part of fbResult.fullStream) {
                                    meter.note(part);

                                    switch (part.type) {
                                        case "error": {
                                            hasFailed = true;
                                            sendChunk({
                                                choices: [{ delta: {}, finish_reason: "error", index: 0 }],
                                                created: fallbackCreated,
                                                id: fallbackCompletionId,
                                                model: fallbackCandidate.modelId,
                                                object: "chat.completion.chunk",
                                            });
                                            break;
                                        }
                                        case "text-delta": {
                                            sendChunk({
                                                choices: [{ delta: { content: part.text }, finish_reason: null, index: 0 }],
                                                created: fallbackCreated,
                                                id: fallbackCompletionId,
                                                model: fallbackCandidate.modelId,
                                                object: "chat.completion.chunk",
                                            });
                                            break;
                                        }
                                        case "tool-call": {
                                            sendChunk({
                                                choices: [{ delta: { tool_calls: [toolCallDelta(part, toolCallCount++)] }, finish_reason: null, index: 0 }],
                                                created: fallbackCreated,
                                                id: fallbackCompletionId,
                                                model: fallbackCandidate.modelId,
                                                object: "chat.completion.chunk",
                                            });
                                            break;
                                        }
                                        default: {
                                            break;
                                        }
                                    }
                                }

                                const finishReason = await fbResult.finishReason;
                                const finalUsage = await fbResult.usage;
                                const stopped =
                                    isCancelled && !hasFailed && !hasReportedUsage(finalUsage)
                                        ? await priceStoppedStream(meter, fallbackPricingRead, fallbackCandidate.provider)
                                        : undefined;
                                const tokens = stopped?.tokens ?? extractTokenCounts(finalUsage);

                                // A failed reply already ended with its error finish chunk: a second one would read as a normal stop.
                                if (!hasFailed) {
                                    sendChunk({
                                        choices: [{ delta: {}, finish_reason: mapFinishReason(finishReason), index: 0 }],
                                        created: fallbackCreated,
                                        id: fallbackCompletionId,
                                        model: fallbackCandidate.modelId,
                                        object: "chat.completion.chunk",
                                    });
                                }

                                const cost =
                                    stopped ??
                                    priceCall({ pricing: await fallbackPricingRead, provider: fallbackCandidate.provider, tokens, usage: finalUsage });

                                if (isUsageRequested) {
                                    sendChunk({
                                        choices: [],
                                        created: fallbackCreated,
                                        id: fallbackCompletionId,
                                        model: fallbackCandidate.modelId,
                                        object: "chat.completion.chunk",
                                        usage: usageJson(tokens, cost),
                                    });
                                }

                                send("data: [DONE]\n\n");

                                const latencyMs = Date.now() - startTime;
                                const { costMicrodollars } = cost;

                                execContext.waitUntil(
                                    Promise.allSettled([
                                        ...recordUsage({
                                            answeredBy: fallbackCandidate,
                                            costMicrodollars,
                                            fallbackReason,
                                            finishReason: stopped ? "cancelled" : finishReason,
                                            guardrailViolations: guardrailViolationsJson,
                                            isError: hasFailed,
                                            isStreaming: true,
                                            latencyMs,
                                            tokens,
                                        }),
                                        // A provider error inside the stream is a failed call: the circuit breaker must see it as one.
                                        ...(isCancelled
                                            ? []
                                            : [
                                                  hasFailed
                                                      ? healthService.recordFailure(fallbackCandidate.provider, fallbackCandidate.modelApiId)
                                                      : healthService.recordSuccess(fallbackCandidate.provider, fallbackCandidate.modelApiId, latencyMs),
                                              ]),
                                    ]),
                                );
                            } catch {
                                if (isCancelled && !hasFailed) {
                                    const { costMicrodollars, tokens } = await priceStoppedStream(meter, fallbackPricingRead, fallbackCandidate.provider);

                                    execContext.waitUntil(
                                        Promise.allSettled(
                                            recordUsage({
                                                answeredBy: fallbackCandidate,
                                                costMicrodollars,
                                                fallbackReason,
                                                finishReason: "cancelled",
                                                guardrailViolations: guardrailViolationsJson,
                                                isStreaming: true,
                                                latencyMs: Date.now() - startTime,
                                                tokens,
                                            }),
                                        ),
                                    );
                                }

                                send(`data: ${JSON.stringify({ error: { message: "Fallback provider error", type: "server_error" } })}\n\n`);
                            } finally {
                                end(undefined);

                                if (!isCancelled) {
                                    controller.close();
                                }
                            }
                        },
                    });

                    return new Response(stream, {
                        headers: {
                            "Cache-Control": "no-cache",
                            Connection: "keep-alive",
                            "Content-Type": "text/event-stream",
                            "X-Gateway-Fallback-Model": fallbackCandidate.modelId,
                            "X-Gateway-Fallback-Reason": fallbackReason,
                            "X-Request-Id": requestId,
                            ...compressionHeaders,
                        },
                        status: 200,
                    });
                }

                // Non-streaming fallback
                const fbResult = await generateText({
                    maxOutputTokens: body.max_tokens,
                    messages: fallbackMessages as Parameters<typeof generateText>[0]["messages"],
                    model: fallbackModel,
                    temperature: body.temperature,
                    topP: body.top_p,
                    ...toolOptions,
                } as Parameters<typeof generateText>[0]);

                const latencyMs = Date.now() - startTime;
                const tokens = extractTokenCounts(fbResult.usage);
                const cost = priceCall({ pricing: await fallbackPricingRead, provider: fallbackCandidate.provider, tokens, usage: fbResult.usage });
                const { costMicrodollars } = cost;

                const outputScan = scanOutput(fbResult.text, DEFAULT_GUARDRAIL_CONFIG);
                const responseText = outputScan.action === "mask" && outputScan.maskedContent !== undefined ? outputScan.maskedContent : fbResult.text;
                const allViolationsJson = guardrailViolationsJson ?? (outputScan.violations.length > 0 ? JSON.stringify(outputScan.violations) : undefined);

                c.executionCtx.waitUntil(
                    Promise.allSettled([
                        ...recordUsage({
                            answeredBy: fallbackCandidate,
                            costMicrodollars,
                            fallbackReason,
                            finishReason: fbResult.finishReason,
                            guardrailViolations: allViolationsJson,
                            isStreaming: false,
                            latencyMs,
                            tokens,
                        }),
                        healthService.recordSuccess(fallbackCandidate.provider, fallbackCandidate.modelApiId, latencyMs),
                    ]),
                );

                const jsonResp = c.json(
                    {
                        choices: [
                            {
                                finish_reason: mapFinishReason(fbResult.finishReason),
                                index: 0,
                                message: {
                                    content: responseText === "" ? null : responseText,
                                    role: "assistant",
                                    ...(fbResult.toolCalls.length > 0 && { tool_calls: fbResult.toolCalls.map((call) => chatToolCall(call)) }),
                                },
                            },
                        ],
                        created: fallbackCreated,
                        id: fallbackCompletionId,
                        model: fallbackCandidate.modelId,
                        object: "chat.completion",
                        usage: usageJson(tokens, cost),
                    },
                    200,
                );

                jsonResp.headers.set("X-Gateway-Fallback-Model", fallbackCandidate.modelId);
                jsonResp.headers.set("X-Gateway-Fallback-Reason", fallbackReason);

                for (const [key, value] of Object.entries(compressionHeaders)) jsonResp.headers.set(key, value);

                return jsonResp;
            } catch {
                // Fallback also failed — fall through to generic error
                c.executionCtx.waitUntil(healthService.recordFailure(fallbackCandidate.provider, fallbackCandidate.modelApiId));
            }
        }

        // All retries exhausted — fire provider_error webhook and return 502.
        // Webhook receives the full error message for support; client gets
        // a sanitized payload.
        const errorMessage = error instanceof Error ? error.message : "Unknown provider error";

        c.executionCtx.waitUntil(
            deliverEvent(
                c.env.USAGE_DB,
                buildEvent(
                    "provider_error",
                    userId,
                    {
                        errorMessage,
                        latencyMs: Date.now() - startTime,
                        modelId,
                        requestId,
                    },
                    orgId,
                ),
            ),
        );

        return c.json({ error: { ...toSafeErrorPayload(error, { code: "PROVIDER_ERROR", env: c.env, requestId }), type: "server_error" } }, 502);
    }
});

/** Map AI SDK finish reasons to OpenAI-compatible finish_reason values. */
const mapFinishReason = (reason: string): string => {
    switch (reason) {
        case "content-filter": {
            return "content_filter";
        }
        case "end-turn":
        case "stop": {
            return "stop";
        }
        case "length":
        case "max-tokens": {
            return "length";
        }
        case "tool-calls": {
            return "tool_calls";
        }
        default: {
            return "stop";
        }
    }
};

export { completionsRouter };
