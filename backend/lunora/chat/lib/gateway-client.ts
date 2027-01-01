/**
 * Backend -> LLM Gateway client.
 *
 * Utilities for calling the LLM Gateway's internal API from actions, over the
 * gateway's service binding (`ctx.services.llmGateway`, its `InternalApi`
 * entrypoint — `lib/services.ts`). Uses `@neore/service-sdk` for the typed SDK
 * calls; nothing is signed, because the binding is the only way in.
 */
import type { JSONSchema7, JSONValue } from "@ai-sdk/provider";
import {
    createLlmGatewayClient,
    getUsage as sdkGetUsage,
    internalGenerate as sdkInternalGenerate,
    internalRoute as sdkInternalRoute,
} from "@neore/service-sdk/llm-gateway";

import type { ActionCtx as ActionContext } from "../../_generated/server";
import { FETCH_TIMEOUT_LONG_MS, FETCH_TIMEOUT_MS, fetchWithDeadline } from "../../lib/fetch-timeout";
import { gatewayFetch, SERVICE_ORIGIN, type ServicesContext } from "../../lib/services.js";
import { generateTraceparent } from "../../lib/traceparent.js";
import type { UsageRange } from "../../saas/usage-ranges";

// ── Types ────────────────────────────────────────────────────────────────────

export interface ModelFilterRules {
    allowedModels?: string[];
    allowedProviders?: string[];
    allowedRegions?: string[];
    blockedModels?: string[];
    blockedProviders?: string[];
    blockedRegions?: string[];
    denyDataCollection?: boolean;
    requireZDR?: boolean;
}

export interface GatewayStreamRequest {
    maxTokens?: number;
    messages: unknown[];
    modelApiId: string;
    modelFilterRules?: ModelFilterRules;
    modelId: string;
    orgId?: string;
    provider: string;
    providerApiKey?: string;
    providerOptions?: Record<string, JSONValue>;
    requestId: string;
    system?: string;
    temperature?: number;
    threadId?: string;
    toolSchemas?: Record<string, { description: string; parameters: JSONSchema7 }>;

    /**
     * Optional W3C `traceparent` to propagate. When unset, a fresh traceparent
     * is generated so each gateway call still produces a complete trace.
     */
    traceparent?: string;
    userId: string;
}

export interface GatewayGenerateRequest {
    maxTokens?: number;
    messages: unknown[];
    modelApiId: string;
    modelFilterRules?: ModelFilterRules;
    modelId: string;
    orgId?: string;
    provider: string;
    providerApiKey?: string;
    providerOptions?: Record<string, JSONValue>;
    requestId: string;
    system?: string;
    temperature?: number;
    threadId?: string;
    /** Optional W3C `traceparent` for cross-service trace propagation. */
    traceparent?: string;
    userId: string;
}

export interface GenerateResult {
    cost: { microdollars: number; pricingAvailable: boolean };
    finishReason: string;
    latencyMs: number;
    text: string;
    usage: {
        cachedTokens?: number;
        completionTokens: number;
        promptTokens: number;
        reasoningTokens?: number;
    };
}

export interface RouteRequest {
    /**
     * Optional user-pinned (provider, modelId) per specificity category.
     * Categories: coding, web_browsing, data_analysis, image_generation,
     * video_generation, social_media, email_management, calendar_management,
     * trading. When the active query classifies into a pinned category with
     * ≥ 0.9 confidence, the gateway uses the pin and bypasses tier routing.
     */
    categoryPins?: Record<string, { modelId: string; provider: string }>;
    /** Size of the conversation when `messages` carries only the latest turn. */
    contextTokens?: number;
    messages: unknown[];
    modelFilterRules?: ModelFilterRules;
    preferredModel?: string;
    preferredQuality?: number;
    /** The (provider, API model) pairs the caller can run: the gateway routes only among these (see the route's schema). */
    runnableModels?: { modelApiId: string; provider: string }[];
    threadId?: string;
    /** Built-in tools the send would offer. Counted from the tool set when `toolSchemas` is not sent. */
    toolCount?: number;
    toolSchemas?: Record<string, JSONSchema7>;
    /** Optional W3C `traceparent` for cross-service trace propagation. */
    traceparent?: string;

    /**
     * Optional thread/user identifiers for session momentum (sticky tier
     * routing). Both must be present for momentum to apply.
     */
    userId?: string;
    userTier: string;
}

export interface RouteClassification {
    confidence: number;
    isComplex: boolean;
    requiresPlanning: boolean;
    requiresValidation: boolean;
    searchMode: "chat" | "web" | "academic";
    taskType: "general" | "research" | "coding" | "data-analysis" | "writing";
}

export interface RouteResult {
    alternativeModelId?: string;
    classification?: RouteClassification;
    confidence: number;
    estimatedCost: number;
    modelApiId: string;
    modelId: string;
    provider: string;
    routingReason: string;
    tier: string;
}

export interface StreamChunk {
    [key: string]: unknown;
    type: "text-delta" | "reasoning" | "tool-call" | "step-finish" | "finish" | "error";
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * An SDK client on this action's gateway binding. Built per call, never cached
 * at module level: the binding belongs to the request whose `ctx` carries it.
 */
const getGatewayClient = (context: ServicesContext) => createLlmGatewayClient({ fetch: gatewayFetch(context) });

/** A URL on the gateway's internal API. The host is a placeholder; the binding routes by path. */
const gatewayUrl = (pathAndQuery: string): string => `${SERVICE_ORIGIN.llmGateway}${pathAndQuery}`;

/**
 * Non-streaming LLM call via the gateway.
 * Used for title generation, classification, memory extraction, etc.
 */
export const generateViaGateway = async (context: ActionContext, request: GatewayGenerateRequest): Promise<GenerateResult> => {
    const client = getGatewayClient(context);
    const traceparent = request.traceparent ?? generateTraceparent();

    const { data, error, response } = await sdkInternalGenerate({
        body: request as Parameters<typeof sdkInternalGenerate>[0]["body"],
        client,
        headers: { traceparent },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_LONG_MS),
    });

    if (error || !response?.ok) {
        throw new Error(`Gateway generate failed (${response?.status ?? "no response"}): ${JSON.stringify(error)}`);
    }

    return data as GenerateResult;
};

/**
 * Streaming LLM call via the gateway.
 * Returns an async iterable of parsed SSE chunks.
 */
export async function* streamViaGateway(context: ActionContext, request: GatewayStreamRequest): AsyncGenerator<StreamChunk> {
    const traceparent = request.traceparent ?? generateTraceparent();

    // Deliberately NOT `fetchWithDeadline`. This response is consumed as a
    // stream (`response.body.getReader()` below), and `AbortSignal.timeout`
    // bounds the WHOLE request including the body — so a deadline here would
    // truncate a long but perfectly healthy generation. The gateway's own
    // `cpu_ms` limit is what bounds this call.
    const response = await gatewayFetch(context)(gatewayUrl("/internal/stream"), {
        body: JSON.stringify(request),
        headers: {
            "Content-Type": "application/json",
            traceparent,
        },
        method: "POST",
    });

    if (!response.ok) {
        const errorBody = await response.text();

        throw new Error(`Gateway stream failed (${response.status}): ${errorBody}`);
    }

    if (!response.body) {
        throw new Error("Gateway stream returned no body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (done) break;

            buffer += decoder.decode(value, { stream: true });

            // Parse SSE lines
            const lines = buffer.split("\n\n");

            buffer = lines.pop() ?? "";

            for (const line of lines) {
                if (!line.startsWith("data: ")) continue;

                try {
                    const chunk = JSON.parse(line.slice(6)) as StreamChunk;

                    yield chunk;
                } catch {
                    // Skip malformed SSE lines
                }
            }
        }

        // Process remaining buffer
        if (buffer.startsWith("data: ")) {
            try {
                const chunk = JSON.parse(buffer.slice(6)) as StreamChunk;

                yield chunk;
            } catch {
                // Skip
            }
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * Smart model selection via the gateway.
 */
export const routeViaGateway = async (context: ActionContext, request: RouteRequest, options: { timeoutMs?: number } = {}): Promise<RouteResult> => {
    const client = getGatewayClient(context);
    const traceparent = request.traceparent ?? generateTraceparent();

    const { data, error, response } = await sdkInternalRoute({
        body: request as Parameters<typeof sdkInternalRoute>[0]["body"],
        client,
        headers: { traceparent },
        signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
    });

    if (error || !response?.ok) {
        throw new Error(`Gateway route failed (${response?.status ?? "no response"}): ${JSON.stringify(error)}`);
    }

    return data as RouteResult;
};

// ── Routing Analytics ─────────────────────────────────────────────────────────

export interface RoutingAnalytics {
    costTrend: { costMicrodollars: number; date: string; requestCount: number }[];
    modelBreakdown: {
        avgLatencyMs: number;
        costMicrodollars: number;
        count: number;
        errorCount: number;
        modelId: string;
        provider: string;
    }[];
    overview: {
        avgLatencyMs: number;
        cacheHitRate: number;
        errorRate: number;
        totalCostMicrodollars: number;
        totalRequests: number;
    };
    period: "24h" | "7d";
    providerHealth: {
        avgLatency5mMs: number;
        circuitBreakerUntil: string | null;
        errorRate5m: number;
        lastFailureAt: string | null;
        lastSuccessAt: string | null;
        modelApiId: string;
        provider: string;
        status: string;
    }[];
    tierDistribution: { count: number; tier: string }[];
}

/**
 * Fetch routing analytics from the gateway admin endpoint.
 */
export const getRoutingAnalytics = async (context: ActionContext, period: "24h" | "7d" = "24h"): Promise<RoutingAnalytics> => {
    // Defense-in-depth: pass the requesting admin's user ID so the gateway can
    // verify against its GATEWAY_ADMIN_USER_IDS allowlist. From `context.auth.userId`,
    // as in `getProviderCacheReadings`: the identity claims carry no `subject`.
    const adminUserId = context.auth.userId;

    if (typeof adminUserId !== "string") {
        throw new TypeError("Gateway analytics requires an authenticated admin user");
    }

    const params = new URLSearchParams({ adminUserId, period });

    const response = await fetchWithDeadline(gatewayUrl(`/internal/admin/routing-analytics?${params.toString()}`), {
        method: "GET",
        via: gatewayFetch(context),
    });

    if (!response.ok) {
        const errorBody = await response.text();

        throw new Error(`Gateway analytics failed (${response.status}): ${errorBody}`);
    }

    return (await response.json()) as RoutingAnalytics;
};

/** Prompt tokens a provider was sent, and how many it served from its own prompt cache. */
export interface ProviderCacheCounts {
    cachedTokens: number;
    promptTokens: number;
    requests: number;
}

/** The gateway's provider prompt-cache readings (`services/llm-gateway/src/usage/provider-cache-readings.ts`). */
export interface ProviderCacheReadings {
    /** Every answered row in the window, caching pair or not. */
    all: ProviderCacheCounts;
    days: 1 | 7 | 30;
    models: (ProviderCacheCounts & { modelId: string; provider: string })[];
    /** Provider/model pairs with traffic in the window; more than `models.length` when the list was cut. */
    pairs: number;
    /** Quarter hours from caching pairs, oldest first; `start` is the UTC start, so the card can sum them into any zone's hours. */
    quarters: (ProviderCacheCounts & { start: string })[];
    since: string;
}

/** Fetch the provider prompt-cache readings from the gateway admin endpoint, for the last `days`. */
export const getProviderCacheReadings = async (context: ActionContext, days: 1 | 7 | 30): Promise<ProviderCacheReadings> => {
    // `context.auth.userId`, as every action reads the caller (`auth/lib/helper.ts`): the identity claims carry neither
    // `subject` nor `userId`, so reading either made every call refuse.
    const adminUserId = context.auth.userId;

    if (typeof adminUserId !== "string") {
        throw new TypeError("Provider cache readings require an authenticated admin user");
    }

    const params = new URLSearchParams({ adminUserId, days: String(days) });
    const response = await fetchWithDeadline(gatewayUrl(`/internal/admin/provider-cache?${params.toString()}`), {
        method: "GET",
        via: gatewayFetch(context),
    });

    if (!response.ok) {
        const errorBody = await response.text();

        throw new Error(`Provider cache readings failed (${response.status}): ${errorBody}`);
    }

    return (await response.json()) as ProviderCacheReadings;
};

// ── User Usage ────────────────────────────────────────────────────────────────

/** One range of one model's usage, in microdollars and tokens. `date` is the range's name. */
export interface UserUsageDayModel {
    completionTokens: number;
    costMicrodollars: number;
    date: string;
    modelId: string;
    promptTokens: number;
    requestCount: number;
}

export interface UserUsageSummary {
    byDayModel: UserUsageDayModel[];
    byModel: Record<string, { cost: number; requests: number; tokens: number }>;
    dailyBreakdown: { completionTokens: number; costMicrodollars: number; date: string; promptTokens: number; requestCount: number }[];
    period: string;
    totalCompletionTokens: number;
    totalCostMicrodollars: number;
    totalPromptTokens: number;
    totalRequests: number;
}

/**
 * A person's usage summed over `ranges`, per range and model. A gateway from before it took ranges answers `days` times 24 hours
 * back, by UTC day.
 */
export const getUserUsageFromGateway = async (context: ActionContext, userId: string, days: number, ranges: UsageRange[]): Promise<UserUsageSummary> => {
    const client = getGatewayClient(context);

    const { data, error, response } = await sdkGetUsage({
        client,
        query: { period: String(days), ranges: ranges.map(({ from, name, to }) => `${name}:${from}:${to}`).join(","), userId },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (error || !response?.ok || !data) {
        throw new Error(`Gateway usage failed (${response?.status ?? "no response"}): ${JSON.stringify(error)}`);
    }

    const summary = data as unknown as UserUsageSummary;

    return {
        byDayModel: summary.byDayModel ?? [],
        byModel: summary.byModel ?? {},
        dailyBreakdown: summary.dailyBreakdown ?? [],
        period: summary.period ?? `${days}d`,
        totalCompletionTokens: summary.totalCompletionTokens ?? 0,
        totalCostMicrodollars: summary.totalCostMicrodollars ?? 0,
        totalPromptTokens: summary.totalPromptTokens ?? 0,
        totalRequests: summary.totalRequests ?? 0,
    };
};

// ── Notification Rules ────────────────────────────────────────────────────────

export interface NotificationRule {
    action: "notify" | "block" | "notify_and_block";
    createdAt: string;
    id: string;
    isActive: boolean;
    lastTriggeredAt: string | null;
    metric: "daily_cost" | "monthly_cost" | "request_count" | "token_count";
    modelFilter: string | null;
    name: string;
    orgId: string | null;
    period: "hour" | "day" | "month";
    threshold: number;
    userId: string;
}

export interface CreateNotificationRuleRequest {
    action?: NotificationRule["action"];
    metric: NotificationRule["metric"];
    modelFilter?: string;
    name: string;
    orgId?: string;
    period?: NotificationRule["period"];
    threshold: number;
    userId: string;
}

/**
 * List notification rules for a user.
 */
export const listNotificationRules = async (context: ActionContext, userId: string): Promise<NotificationRule[]> => {
    const response = await fetchWithDeadline(gatewayUrl(`/internal/notification-rules?userId=${encodeURIComponent(userId)}`), {
        method: "GET",
        via: gatewayFetch(context),
    });

    if (!response.ok) {
        const errorBody = await response.text();

        throw new Error(`Gateway notification rules fetch failed (${response.status}): ${errorBody}`);
    }

    const data = (await response.json()) as { rules: NotificationRule[] };

    return data.rules ?? [];
};

/**
 * Create a new notification rule.
 */
export const createNotificationRule = async (context: ActionContext, request: CreateNotificationRuleRequest): Promise<NotificationRule> => {
    const response = await fetchWithDeadline(gatewayUrl("/internal/notification-rules"), {
        body: JSON.stringify(request),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        via: gatewayFetch(context),
    });

    if (!response.ok) {
        const errorBody = await response.text();

        throw new Error(`Gateway create notification rule failed (${response.status}): ${errorBody}`);
    }

    return (await response.json()) as NotificationRule;
};

/**
 * Delete a notification rule by ID.
 */
export const deleteNotificationRule = async (context: ActionContext, ruleId: string, userId: string): Promise<void> => {
    const response = await fetchWithDeadline(gatewayUrl(`/internal/notification-rules/${encodeURIComponent(ruleId)}?userId=${encodeURIComponent(userId)}`), {
        method: "DELETE",
        via: gatewayFetch(context),
    });

    if (!response.ok) {
        const errorBody = await response.text();

        throw new Error(`Gateway delete notification rule failed (${response.status}): ${errorBody}`);
    }
};
