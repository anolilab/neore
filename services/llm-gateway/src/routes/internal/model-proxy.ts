/**
 * POST /internal/model/proxy — Low-level LanguageModelV3 proxy.
 *
 * Accepts serialized LanguageModelV3CallOptions, creates the real provider
 * model, and proxies doGenerate() or doStream() directly. This enables
 * the backend to use a GatewayLanguageModel adapter that implements LanguageModelV3
 * and forwards calls to the gateway without double message conversion.
 *
 * The gateway handles: provider SDK instantiation, API key resolution,
 * actual token counting, cost tracking, and usage logging.
 * The backend handles: tool execution, message persistence, multi-step loops.
 */
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Usage } from "@ai-sdk/provider";
import { OpenAPIHono } from "@hono/zod-openapi";
import { CUSTOM_PROVIDER_FORMATS } from "@neore/ai/gateway";
import { isVisiblePart } from "@neore/ai/models";
import type { ModelMessage } from "ai";
import { z } from "zod";

import type { AppEnv, HonoEnv } from "../../env.js";
import { countPromptTextChars, estimateCancelledUsage } from "../../lib/cancelled-usage.js";
import { deferWaitUntil } from "../../lib/deferred-wait-until.js";
import { GatewayError } from "../../lib/errors.js";
import { deserializeFromWire, serializeForWire } from "../../lib/model-serialization.js";
import { readRateLimit } from "../../lib/retry-after.js";
import { internalAuth } from "../../middleware/auth.js";
import { MODEL_MAP } from "../../models.js";
import { injectPromptCaching } from "../../providers/adapters/prompt-cache.js";
import { createProviderModelForEnv, resolveApiKey } from "../../providers/factory.js";
import { ProviderHealthService } from "../../providers/health.js";
import type { ModelPricing } from "../../providers/pricing.js";
import { PricingService } from "../../providers/pricing.js";
import { classifyProviderFailure } from "../../routing/fallback.js";
import type { ModelFilterRules } from "../../routing/filters.js";
import { getModelRejectionReason, hasActiveFilters } from "../../routing/filters.js";
import type { BillingMode } from "../../usage/billing.js";
import { resolveBillingMode, resolveByokFeeRate } from "../../usage/billing.js";
import { priceCall } from "../../usage/call-cost.js";
import { UsageReporter } from "../../usage/reporter.js";
import { UsageTracker } from "../../usage/tracker.js";

const modelProxyRouter = new OpenAPIHono<HonoEnv>();

/** What the gateway does around one call, decided once from the provider. */
interface ProviderPolicy {
    /** Whether the org's model filter rules apply. */
    applyFilters: boolean;
    /** The model's price, or `null` when this call is not priced by us. */
    pricing: () => Promise<ModelPricing | null>;
    /** Feeds the shared provider-health tracker. */
    recordHealth: { failure: () => Promise<void>; success: (latencyMs: number) => Promise<void> };
}

const NO_HEALTH_TRACKING: ProviderPolicy["recordHealth"] = { failure: async () => {}, success: async () => {} };

/**
 * A user's own endpoint (`custom`) is not in MODEL_MAP, not priced by us, and its
 * failures say nothing about any shared provider's health — so it gets none of
 * the three. Every other provider gets all of them.
 */
const resolveProviderPolicy = (env: AppEnv, provider: string, modelApiId: string, billingMode: BillingMode): ProviderPolicy => {
    if (provider === "custom") {
        // A custom row billed as BYOK (`resolveBillingMode`: a provider-native
        // format, or a hosted provider's host) pays a fee that is a share of the
        // model's price — so price it when the model id is one we know. An
        // Azure deployment name or unknown id prices as null: free.
        const pricing = billingMode === "byok" ? async () => await new PricingService(env).getPricing(modelApiId) : async () => null;

        return { applyFilters: false, pricing, recordHealth: NO_HEALTH_TRACKING };
    }

    const pricingService = new PricingService(env);
    const healthService = new ProviderHealthService(env);

    return {
        applyFilters: true,
        pricing: async () => await pricingService.getPricing(modelApiId, provider),
        recordHealth: {
            failure: async () => await healthService.recordFailure(provider, modelApiId),
            success: async (latencyMs) => await healthService.recordSuccess(provider, modelApiId, latencyMs),
        },
    };
};

const proxyRequestSchema = z.object({
    action: z.enum(["generate", "stream"]),
    callOptions: z.record(z.string(), z.unknown()),

    /**
     * User-configured OpenAI-compatible endpoint. Required when
     * `provider === "custom"`; the backend resolves and decrypts it from the
     * user's `aiUserPreferences.customAIProviders`.
     */
    customProvider: z
        .object({
            accessKeyId: z.string().max(128).optional(),
            apiKey: z.string(),
            apiVersion: z.string().max(40).optional(),
            baseUrl: z.url(),
            format: z.enum(CUSTOM_PROVIDER_FORMATS),
            headers: z.record(z.string(), z.string()).optional(),
            id: z.string(),
            region: z.string().max(40).optional(),
        })
        .optional(),
    modelApiId: z.string(),

    /**
     * Model filter rules for geographic/compliance validation.
     * When set, the requested model is validated against these rules before execution.
     */
    modelFilterRules: z
        .object({
            allowedModels: z.array(z.string()).optional(),
            allowedProviders: z.array(z.string()).optional(),
            allowedRegions: z.array(z.string()).optional(),
            blockedModels: z.array(z.string()).optional(),
            blockedProviders: z.array(z.string()).optional(),
            blockedRegions: z.array(z.string()).optional(),
            denyDataCollection: z.boolean().optional(),
            requireZDR: z.boolean().optional(),
        })
        .optional(),
    modelId: z.string(),
    orgId: z.optional(z.string()),
    provider: z.string(),
    providerApiKey: z.optional(z.string()),
    // Metadata for usage tracking
    requestId: z.string(),
    threadId: z.optional(z.string()),
    userId: z.string(),
});

modelProxyRouter.openapi(
    {
        method: "post",
        middleware: [internalAuth] as const,
        path: "/internal/model/proxy",
        request: {
            body: {
                content: { "application/json": { schema: proxyRequestSchema } },
            },
        },
        responses: {
            200: {
                content: {
                    "application/json": { schema: z.record(z.string(), z.unknown()) },
                    "text/event-stream": { schema: z.string() },
                },
                description: "Model result (JSON for generate, SSE for stream)",
            },
            400: {
                content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
                description: "Bad request",
            },
            502: {
                content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
                description: "Provider error",
            },
        },
        summary: "Low-level LanguageModelV3 proxy (doGenerate / doStream)",
        tags: ["Internal"],
    },
    async (c) => {
        const body = c.req.valid("json");
        const startTime = Date.now();
        // Decided here, next to the key resolution, and carried explicitly to the
        // usage report so the backend never infers it from a key value.
        const billingMode = resolveBillingMode({
            customBaseUrl: body.customProvider?.baseUrl,
            customFormat: body.customProvider?.format,
            isCustom: body.provider === "custom",
            providerApiKey: body.providerApiKey,
        });
        const policy = resolveProviderPolicy(c.env, body.provider, body.modelApiId, billingMode);
        const byokFeeRate = resolveByokFeeRate(c.env.BYOK_FEE_RATE);
        // Classification runs on the error path, so it must never throw there: no reason is a safe answer.
        const failureReason = (error: unknown) => {
            try {
                return classifyProviderFailure(error, Math.ceil(countPromptTextChars(body.callOptions.prompt) / 4), MODEL_MAP.get(body.modelId)?.contextWindow);
            } catch {
                return undefined;
            }
        };

        // The provider's rate limit, as data, for the backend to pause a run on. Like the reason above, it never throws.
        const rateLimitOf = (error: unknown) => {
            try {
                return readRateLimit(error);
            } catch {
                return undefined;
            }
        };

        // Validate model against filter rules before proceeding
        const filterRules = body.modelFilterRules as ModelFilterRules | undefined;

        if (policy.applyFilters && hasActiveFilters(filterRules)) {
            const candidate = MODEL_MAP.get(body.modelId);

            if (!candidate) {
                return c.json(
                    {
                        error: {
                            code: "MODEL_UNKNOWN",
                            message: `Model ${body.modelId} is not registered in the gateway and cannot be validated against filter rules`,
                        },
                    },
                    403,
                );
            }

            const rejectionReason = getModelRejectionReason(candidate, filterRules);

            if (rejectionReason) {
                return c.json(
                    {
                        error: {
                            code: "MODEL_BLOCKED",
                            message: rejectionReason,
                        },
                    },
                    403,
                );
            }
        }

        const usageTracker = new UsageTracker(c.env);
        const usageReporter = new UsageReporter(c.env);
        // Set once the provider call is started: a cancel before that bills nothing, so only a cancel after it is estimated.
        let isProviderStarted = false;

        let apiKey: string;

        try {
            apiKey = resolveApiKey(body.provider, c.env, body.providerApiKey);
        } catch (error) {
            if (error instanceof GatewayError) {
                return c.json(error.toJSON(), error.statusCode);
            }

            return c.json({ error: { code: "INTERNAL_ERROR", message: "Failed to resolve API key" } }, 500);
        }

        try {
            const languageModel = await createProviderModelForEnv(c.env, body.provider, body.modelApiId, apiKey, filterRules, body.customProvider);

            // createProviderModel returns LanguageModel (V3 | string); assert V3 since we instantiate real models
            const model = languageModel as LanguageModelV3;

            // Deserialize call options (restores Uint8Array/URL from tagged JSON)
            const callOptions = deserializeFromWire(body.callOptions) as LanguageModelV3CallOptions;

            // Backend chat calls arrive only here, so the cache breakpoint is placed on the
            // prompt before the provider sees it. The adapter reads and writes the same message
            // shape (role, content, providerOptions) that a V3 prompt uses.
            const cachedPrompt = injectPromptCaching(callOptions.prompt as unknown as ModelMessage[], body.provider).messages;
            const providerCallOptions: LanguageModelV3CallOptions = {
                ...callOptions,
                prompt: cachedPrompt as unknown as LanguageModelV3CallOptions["prompt"],
            };

            if (body.action === "generate") {
                // ── Non-streaming: doGenerate() ──────────────────────────
                // Overlaps the model call; a rejection surfaces at the await below.
                const pricingRead = policy.pricing();

                pricingRead.catch(() => undefined);
                // The caller's cancel (its request's signal) stops the provider call, so an abandoned call is not paid for to the end.
                // A request already cancelled before this point never reaches the provider, so it is not counted as started.
                isProviderStarted = !c.req.raw.signal.aborted;
                const result = await model.doGenerate({ ...providerCallOptions, abortSignal: c.req.raw.signal });
                const latencyMs = Date.now() - startTime;

                // Extract usage and calculate cost
                const { usage } = result;
                const promptTokens = usage?.inputTokens?.total ?? 0;
                // `outputTokens.total` already includes reasoning (the pricing subtracts it): do not add `reasoning` on top.
                const completionTokens = usage?.outputTokens?.total ?? 0;
                const cachedTokens = usage?.inputTokens?.cacheRead ?? 0;
                const cacheWriteTokens = usage?.inputTokens?.cacheWrite ?? 0;
                const reasoningTokens = usage?.outputTokens?.reasoning ?? 0;

                // A pricing read that fails after the call succeeded costs nothing here: the provider's usage is still recorded as returned.
                // Read through the catch path, a failure would record the cancellation estimate instead of this call's actual usage.
                const pricing = await pricingRead.catch(() => null);
                const { costMicrodollars, pricingAvailable } = priceCall({
                    pricing,
                    provider: body.provider,
                    tokens: { cachedTokens, cacheWriteTokens, completionTokens, promptTokens, reasoningTokens },
                    usage,
                });

                // Non-blocking usage tracking
                c.executionCtx.waitUntil(
                    Promise.allSettled([
                        usageTracker.record(
                            {
                                cachedTokens,
                                completionTokens,
                                costMicrodollars,
                                finishReason: result.finishReason?.unified,
                                isStreaming: false,
                                latencyMs,
                                modelApiId: body.modelApiId,
                                modelId: body.modelId,
                                operation: "chat",
                                orgId: body.orgId,
                                promptTokens,
                                provider: body.provider,
                                reasoningTokens,
                                requestId: body.requestId,
                                source: "internal",
                                threadId: body.threadId,
                                userId: body.userId,
                            },
                            c.var.telemetry,
                        ),
                        policy.recordHealth.success(latencyMs),
                        usageReporter.report({
                            billingMode,
                            byokFeeRate,
                            completionTokens,
                            costMicrodollars,
                            modelId: body.modelId,
                            orgId: body.orgId,
                            promptTokens,
                            requestId: body.requestId,
                            userId: body.userId,
                        }),
                    ]),
                );

                // Serialize result for wire (converts Uint8Array back to tagged JSON)
                const serializedResult = serializeForWire(result);

                // Cost rides in headers so the body stays a plain serialized result;
                // `gateway-language-model.ts` folds it into `providerMetadata`, the same
                // place the streaming path's trailing `gateway-metadata` event lands.
                return c.json(serializedResult, 200, {
                    "x-gateway-cost-microdollars": String(costMicrodollars),
                    "x-gateway-pricing-available": String(pricingAvailable),
                });
            }

            // ── Streaming: doStream() ────────────────────────────────
            // Overlaps the stream; a rejection surfaces at the await after the last chunk.
            const pricingRead = policy.pricing();

            pricingRead.catch(() => undefined);
            const streamResult = await model.doStream(providerCallOptions);
            let ttftMs: number | undefined;
            const execContext = c.executionCtx;

            const reader = streamResult.stream.getReader();
            let isCancelled = false;
            // Set once the provider's own stream reported an error. The backend closes its end on such an event, which
            // arrives here as a cancel: that must not turn a failed call into a user stop (no health failure, no "cancelled" status).
            // Usage still follows the cancel rule: tokens the provider consumed before the close are estimated, not recorded as zero.
            let isErrored = false;
            // Registered before the Response is returned: a cancelled relay finishes after the response has
            // ended, and the pricing read it awaits first would otherwise be cancelled with the request.
            const settleBackground = deferWaitUntil(execContext);
            let backgroundWork: Promise<unknown> = Promise.resolve();

            const stream = new ReadableStream({
                async cancel(reason) {
                    isCancelled = true;
                    await reader.cancel(reason);
                },
                async start(controller) {
                    const encoder = new TextEncoder();
                    const send = (text: string): void => {
                        if (!isCancelled) {
                            controller.enqueue(encoder.encode(text));
                        }
                    };

                    let lastUsage:
                        | { cachedTokens: number; cacheWriteTokens: number; completionTokens: number; promptTokens: number; reasoningTokens: number }
                        | undefined;
                    let reportedUsage: LanguageModelV3Usage | undefined;
                    let lastFinishReason: string | undefined;
                    let emittedChars = 0;
                    let reasoningChars = 0;

                    // Until a part the user would see goes out, the caller can still retry the call elsewhere.
                    let hasContent = false;
                    // False once the provider's stream has ended: what follows (pricing, telemetry, usage reporting) is our own
                    // bookkeeping, and a failure there says nothing about the provider, so it never carries a retry reason.
                    let isReadingProvider = true;

                    try {
                        while (true) {
                            const { done, value } = await reader.read();

                            if (done) break;

                            if (ttftMs === undefined) {
                                ttftMs = Date.now() - startTime;
                            }

                            switch (value.type) {
                                case "error": {
                                    isErrored = true;
                                    break;
                                }

                                case "finish": {
                                    // Track usage from finish chunk
                                    const { usage } = value;

                                    reportedUsage = usage;

                                    lastUsage = {
                                        cachedTokens: usage?.inputTokens?.cacheRead ?? 0,
                                        cacheWriteTokens: usage?.inputTokens?.cacheWrite ?? 0,
                                        completionTokens: usage?.outputTokens?.total ?? 0,
                                        promptTokens: usage?.inputTokens?.total ?? 0,
                                        reasoningTokens: usage?.outputTokens?.reasoning ?? 0,
                                    };
                                    lastFinishReason = value.finishReason?.unified;
                                    break;
                                }

                                // Counted for the usage estimate of a stream cancelled before its finish.
                                case "reasoning-delta": {
                                    reasoningChars += value.delta.length;
                                    break;
                                }

                                case "text-delta": {
                                    emittedChars += value.delta.length;
                                    break;
                                }

                                // A completed tool call is output the provider billed for. Provider parts carry its arguments as a JSON string.
                                case "tool-call": {
                                    emittedChars += typeof value.input === "string" ? value.input.length : JSON.stringify(value.input ?? {}).length;
                                    break;
                                }

                                default: {
                                    // Other stream parts carry no usage or text to count.
                                    break;
                                }
                            }

                            // Serialize the stream part (handle Uint8Array in file parts)
                            const serialized = serializeForWire(value);

                            // An in-band provider error before any content is classified like a thrown one.
                            const fallbackReason = !hasContent && value.type === "error" ? failureReason(value.error) : undefined;
                            // A pause re-runs the step, so a rate limit is only reported while nothing of it has gone out.
                            const rateLimit = !hasContent && value.type === "error" ? rateLimitOf(value.error) : undefined;

                            if (isVisiblePart(value)) {
                                hasContent = true;
                            }

                            send(`data: ${JSON.stringify({ ...serialized, ...(fallbackReason && { fallbackReason }), ...(rateLimit && { rateLimit }) })}\n\n`);
                        }

                        isReadingProvider = false;

                        // Record usage even when the client cancelled: the provider already produced these tokens.
                        // A cancel before the `finish` part leaves no usage, so it is estimated from what was sent.
                        // A cancelled stream is not a successful one, so it does not count toward health.
                        const latencyMs = Date.now() - startTime;
                        const isEstimated = lastUsage === undefined && isCancelled;
                        const tokens =
                            lastUsage ??
                            (isEstimated
                                ? estimateCancelledUsage({ emittedChars, promptChars: countPromptTextChars(callOptions.prompt), reasoningChars })
                                : { cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, promptTokens: 0, reasoningTokens: 0 });

                        const pricing = await pricingRead;
                        const { costMicrodollars, pricingAvailable } = priceCall({ pricing, provider: body.provider, tokens, usage: reportedUsage });

                        // Send gateway metadata as final SSE event
                        const metaChunk = {
                            cost: { microdollars: costMicrodollars, pricingAvailable },
                            latencyMs,
                            ttftMs,
                            type: "gateway-metadata",
                        };

                        send(`data: ${JSON.stringify(metaChunk)}\n\n`);

                        backgroundWork = Promise.allSettled([
                            usageTracker.record(
                                {
                                    modelApiId: body.modelApiId,
                                    modelId: body.modelId,
                                    orgId: body.orgId,
                                    provider: body.provider,
                                    requestId: body.requestId,
                                    threadId: body.threadId,
                                    userId: body.userId,
                                    ...tokens,
                                    costMicrodollars,
                                    // A provider error inside the stream is a failed call, so its GenAI span must not export as OK.
                                    ...(isErrored && { errorCode: "PROVIDER_ERROR" }),
                                    // An errored stream stays an error, not a stop, though its usage is estimated the same way.
                                    finishReason: isEstimated && !isErrored ? "cancelled" : lastFinishReason,
                                    isStreaming: true,
                                    latencyMs,
                                    operation: "chat",
                                    source: "internal",
                                    ttftMs,
                                },
                                c.var.telemetry,
                            ),
                            ...(isCancelled || isErrored ? [] : [policy.recordHealth.success(latencyMs)]),
                            ...(isErrored ? [policy.recordHealth.failure()] : []),
                            usageReporter.report({
                                billingMode,
                                byokFeeRate,
                                completionTokens: tokens.completionTokens,
                                costMicrodollars,
                                modelId: body.modelId,
                                orgId: body.orgId,
                                promptTokens: tokens.promptTokens,
                                requestId: body.requestId,
                                userId: body.userId,
                            }),
                        ]);
                    } catch (error) {
                        // Retryable only while the call has produced nothing the user saw (the rule of `isVisiblePart`).
                        const isRetryable = !hasContent && isReadingProvider;
                        const fallbackReason = isRetryable ? failureReason(error) : undefined;
                        const rateLimit = isRetryable ? rateLimitOf(error) : undefined;
                        const errorChunk = {
                            error: error instanceof Error ? error.message : "Unknown stream error",
                            ...(fallbackReason && { fallbackReason }),
                            ...(rateLimit && { rateLimit }),
                            type: "error",
                        };

                        send(`data: ${JSON.stringify(errorChunk)}\n\n`);

                        if (!isCancelled) {
                            backgroundWork = Promise.allSettled([policy.recordHealth.failure()]);
                        }
                    } finally {
                        settleBackground(backgroundWork);

                        if (!isCancelled) {
                            controller.close();
                        }
                    }
                },
            });

            return new Response(stream, {
                headers: {
                    "Cache-Control": "no-cache",
                    "Content-Type": "text/event-stream",
                    "X-Request-Id": body.requestId,
                },
                status: 200,
            });
        } catch (error) {
            // A caller that cancelled ended the call itself: the provider did not fail, so the health tracker is not told it did.
            if (isProviderStarted && c.req.raw.signal.aborted) {
                // The provider may already have billed the prompt before the cancel, and no usage came back: record the lower-bound estimate
                // the stream path records for a cancelled stream, so a cancelled call is not free.
                const estimate = estimateCancelledUsage({ emittedChars: 0, promptChars: countPromptTextChars(body.callOptions.prompt), reasoningChars: 0 });

                // Registered before the pricing read, so the Worker keeps the settlement alive until it is recorded.
                c.executionCtx.waitUntil(
                    (async () => {
                        const pricing = await policy.pricing().catch(() => null);
                        const { costMicrodollars } = priceCall({ pricing, provider: body.provider, tokens: estimate });

                        await Promise.allSettled([
                            usageTracker.record(
                                {
                                    cachedTokens: 0,
                                    completionTokens: 0,
                                    costMicrodollars,
                                    // Marks the row as an estimate, as the stream path does: no cache count came back, so readers leave it out.
                                    finishReason: "cancelled",
                                    isStreaming: false,
                                    latencyMs: Date.now() - startTime,
                                    modelApiId: body.modelApiId,
                                    modelId: body.modelId,
                                    operation: "chat",
                                    orgId: body.orgId,
                                    promptTokens: estimate.promptTokens,
                                    provider: body.provider,
                                    reasoningTokens: 0,
                                    requestId: body.requestId,
                                    source: "internal",
                                    threadId: body.threadId,
                                    userId: body.userId,
                                },
                                c.var.telemetry,
                            ),
                            usageReporter.report({
                                billingMode,
                                byokFeeRate,
                                completionTokens: 0,
                                costMicrodollars,
                                modelId: body.modelId,
                                orgId: body.orgId,
                                promptTokens: estimate.promptTokens,
                                requestId: body.requestId,
                                userId: body.userId,
                            }),
                        ]);
                    })(),
                );
            } else if (!c.req.raw.signal.aborted) {
                // A request the caller already cancelled (before the provider was reached) is not the provider's failure either.
                c.executionCtx.waitUntil(policy.recordHealth.failure());
            }

            if (error instanceof GatewayError) {
                return c.json(error.toJSON(), error.statusCode);
            }

            // Tells the caller whether another model could serve this request:
            // only an `infra` failure is worth retrying elsewhere.
            const fallbackReason = failureReason(error);
            const rateLimit = rateLimitOf(error);

            return c.json(
                {
                    error: {
                        code: "PROVIDER_ERROR",
                        ...(fallbackReason && { fallbackReason }),
                        message: error instanceof Error ? error.message : "Unknown provider error",
                        ...(rateLimit && { rateLimit }),
                    },
                },
                502,
            );
        }
    },
);

export { modelProxyRouter };
