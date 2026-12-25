/**
 * Pure render-core for music generation jobs.
 *
 * Mirrors `video-render.ts` (see that module for the architectural rationale
 * — same producer/consumer split, same idempotency model, same KV API-key
 * indirection). The differences are music-specific:
 *
 *   - No AI SDK V3 primitive for music: we call FAL via the queue submit/
 *     poll HTTP flow in {@link runFalMusicGeneration}.
 *   - Pricing is flat per-generation, not per-second.
 *   - Output blobs land in `MUSIC_BUCKET` under `music/{userId}/{jobId}.wav`.
 *
 * The render core decides retryability via {@link isTransient}; the consumer
 * (`queue/music-render-consumer.ts`) reads {@link RenderOutcome} and chooses
 * ack-vs-retry from there. Transient failures leave the job `in_progress`
 * for a queue retry to resume; the consumer finalises terminal state when
 * the retry budget runs out via {@link markRenderFailed}.
 */
import type { JSONObject, JSONValue } from "@ai-sdk/provider";

import type { AppEnv } from "../../env.js";
import { GatewayError } from "../../lib/errors.js";
import { JOB_STATE_TTL_SECONDS, musicJobKvKey, musicRenderSecretKvKey } from "../../lib/job-kv-keys.js";
import type { RequestTelemetry } from "../../lib/otel/index.js";
import { validateWebhookUrl } from "../../lib/webhook-delivery.js";
import type { FalQueueUrls } from "../../providers/music-factory.js";
import { MUSIC_MODELS, runFalMusicGeneration } from "../../providers/music-factory.js";
import { deferUsageReport } from "../../usage/pending.js";
import type { UsageReport } from "../../usage/reporter.js";
import { UsageReporter } from "../../usage/reporter.js";
import { UsageTracker } from "../../usage/tracker.js";
import type { MusicRenderMessage } from "./music-types.js";

// ─── Job state (KV — small, fast, eventually consistent) ────────────────────────

export type JobStatus = "pending" | "in_progress" | "completed" | "failed";

export interface MusicJobState {
    callbackUrl?: string;
    completedAt?: number;
    costMicrodollars?: number;
    createdAt: number;
    durationSeconds?: number;
    errorMessage?: string;
    id: string;
    isByok?: boolean;
    mimeType?: string;
    modelApiId: string;
    modelId: string;
    orgId?: string;
    prompt: string;
    provider: string;
    r2Key?: string;
    sampleRate?: number;
    startedAt?: number;
    status: JobStatus;
    /** A charge the backend has not accepted yet; a redelivery of the render message retries it. */
    usagePending?: UsageReport;
    userId: string;
}

/**
 * Music renders typically finish in &lt;30s; if a job has been `in_progress`
 * longer than this, the consumer that owned it almost certainly hit a
 * runtime limit. Pollers mark such jobs `failed` so callers don't wait
 * indefinitely. With queue retries this is purely defensive.
 */
export const RENDER_STALL_THRESHOLD_MS = 5 * 60 * 1000;

export const getJob = async (kv: KVNamespace, jobId: string): Promise<MusicJobState | null> =>
    (await kv.get(musicJobKvKey(jobId), "json")) as MusicJobState | null;

export const putJob = async (kv: KVNamespace, job: MusicJobState): Promise<void> => {
    await kv.put(musicJobKvKey(job.id), JSON.stringify(job), { expirationTtl: JOB_STATE_TTL_SECONDS });
};

// ─── Webhook delivery ──────────────────────────────────────────────────────────

export const buildPollingUrl = (origin: string, jobId: string): string => `${origin}/v1/music/${jobId}`;
export const buildContentUrl = (origin: string, jobId: string): string => `${origin}/v1/music/${jobId}/content`;

const eventTypeFor = (status: JobStatus): string => {
    switch (status) {
        case "completed": {
            return "music.generation.completed";
        }
        case "failed": {
            return "music.generation.failed";
        }
        default: {
            return `music.generation.${status}`;
        }
    }
};

/** The fields the render webhooks put inside `data`, next to `id` and `status`. */
interface RenderWebhookPayload {
    error?: string;
    generation_id: string;
    model: string;
    polling_url: string;
    unsigned_urls?: string[];
    usage?: { cost: string; is_byok: boolean };
}

/**
 * Posts a job's end to its callback. The address is the customer's and often carries their secret (a token in the path or the
 * query, a login), so no log line has any part of it: a line names the job, which holds the address.
 */
export const fireWebhook = async (callbackUrl: string, jobId: string, status: JobStatus, payload: RenderWebhookPayload): Promise<void> => {
    const urlError = validateWebhookUrl(callbackUrl);

    if (urlError) {
        console.warn(`[music] callback of job ${jobId} rejected: ${urlError}`);

        return;
    }

    try {
        const body = {
            created_at: new Date().toISOString(),
            data: { id: jobId, status, ...payload },
            type: eventTypeFor(status),
        };

        const response = await fetch(callbackUrl, {
            body: JSON.stringify(body),
            headers: {
                "Content-Type": "application/json",
                "X-OpenRouter-Idempotency-Key": `${jobId}-${status}`,
            },
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
        });

        // Nothing reads the reply; cancel it so the Worker releases the connection.
        await response.body?.cancel();

        if (!response.ok) {
            console.warn(`[music] callback of job ${jobId} returned ${response.status}`);
        }
    } catch (error) {
        // The name only: a fetch error's message can quote the address.
        console.warn(`[music] callback of job ${jobId} was not delivered: ${error instanceof Error ? error.name : "unknown error"}`);
    }
};

// ─── Render core ───────────────────────────────────────────────────────────────

export type RenderOutcome =
    | { costMicrodollars: number; kind: "completed"; latencyMs: number }
    | { kind: "requeued" }
    | { kind: "skipped"; reason: "already-completed" }
    | { errorMessage: string; kind: "failed"; retryable: boolean };

const USAGE_NOT_ACCEPTED: RenderOutcome = { errorMessage: "Usage report not accepted by the backend", kind: "failed", retryable: true };

/** Report a job's pending charge and clear it. `false` while the backend has not accepted it. */
const settlePendingUsage = async (env: AppEnv, job: MusicJobState): Promise<boolean> => {
    if (!job.usagePending) {
        return true;
    }

    if (!(await new UsageReporter(env).report(job.usagePending))) {
        return false;
    }

    await putJob(env.RATE_LIMIT_KV, { ...job, usagePending: undefined }).catch(() => {});

    return true;
};

/** Hand a charge the queue's retries could not settle to the usage sweeper. */
export const deferPendingUsage = async (env: AppEnv, jobId: string): Promise<void> => {
    const job = await getJob(env.RATE_LIMIT_KV, jobId);

    if (job?.usagePending) {
        await deferUsageReport(env.USAGE_DB, job.usagePending);
    }
};

/** How many times a submitted render may be resumed from its FAL URLs before it fails. */
export const MUSIC_RENDER_MAX_RESUMES = 5;

/**
 * Persist terminal failure for a job. Idempotent — no-ops on rows that are
 * already `completed`/`failed`, so it's safe to invoke from both the render
 * core (terminal exceptions) and the consumer (transient retries exhausted)
 * without coordinating between them. A provider cost passed for a job that is
 * already `failed` is still stored on it, and that job is returned to settle.
 */
export const markRenderFailed = async (
    env: AppEnv,
    message: MusicRenderMessage,
    errorMessage: string,
    usagePending?: UsageReport,
): Promise<MusicJobState | undefined> => {
    const existing = await getJob(env.RATE_LIMIT_KV, message.jobId);

    if (usagePending && existing?.status === "failed") {
        const owedJob: MusicJobState = { ...existing, usagePending };

        await putJob(env.RATE_LIMIT_KV, owedJob).catch(() => {});

        return owedJob;
    }

    if (existing?.status === "completed" || existing?.status === "failed") {
        return undefined;
    }

    const failedJob: MusicJobState = {
        callbackUrl: message.body.callback_url,
        completedAt: Date.now(),
        createdAt: existing?.createdAt ?? message.enqueuedAt,
        errorMessage,
        id: message.jobId,
        isByok: message.isByok,
        modelApiId: message.modelInfo.modelApiId,
        modelId: message.body.model,
        orgId: message.orgId,
        prompt: message.body.prompt,
        provider: message.modelInfo.provider,
        startedAt: existing?.startedAt,
        status: "failed",
        usagePending,
        userId: message.userId,
    };

    await putJob(env.RATE_LIMIT_KV, failedJob).catch(() => {});
    await env.USAGE_DB.prepare(
        `UPDATE music_jobs SET status = 'failed', error_message = ?, completed_at = datetime('now') WHERE id = ? AND status != 'completed'`,
    )
        .bind(errorMessage, message.jobId)
        .run()
        .catch(() => {});

    await env.CACHE_KV.delete(musicRenderSecretKvKey(message.jobId)).catch(() => {});

    if (message.body.callback_url) {
        await fireWebhook(message.body.callback_url, message.jobId, "failed", {
            error: errorMessage,
            generation_id: message.jobId,
            model: message.body.model,
            polling_url: buildPollingUrl(message.origin, message.jobId),
        });
    }

    return failedJob;
};

/**
 * Build the FAL inputs object for a music generation. Honours the
 * registry's `allowedPassthroughParameters` whitelist so callers can't
 * inject arbitrary provider-specific fields (only the model definition
 * decides which extras flow through).
 */
const buildFalInputs = (body: MusicRenderMessage["body"], allowedPassthrough: ReadonlyArray<string>): JSONObject => {
    const inputs: JSONObject = { prompt: body.prompt };

    if (body.negative_prompt !== undefined) inputs.negative_prompt = body.negative_prompt;

    if (body.duration !== undefined) inputs.seconds_total = body.duration;

    if (body.seed !== undefined) inputs.seed = body.seed;

    const providerParams = body.provider?.options?.fal?.parameters;

    if (providerParams) {
        for (const key of allowedPassthrough) {
            const value = providerParams[key];

            // The whitelisted value came out of a JSON request body, so it is JSON.
            if (value !== undefined) inputs[key] = value as JSONValue;
        }
    }

    return inputs;
};

/**
 * Render a single music job. Idempotent: completed/failed jobs are
 * no-ops so a re-delivered queue message doesn't double-charge or
 * double-fire webhooks.
 */
export const runMusicRender = async (message: MusicRenderMessage, env: AppEnv, telemetry?: RequestTelemetry): Promise<RenderOutcome> => {
    const { apiKeyId, body, isByok, jobId, modelInfo, orgId, origin, requestId, userId } = message;
    const startTime = Date.now();

    const existing = await getJob(env.RATE_LIMIT_KV, jobId);

    // Only a charge still pending from a prior attempt is retried, never the provider call.
    if (existing?.status === "completed" || existing?.status === "failed") {
        return (await settlePendingUsage(env, existing)) ? { kind: "skipped", reason: "already-completed" } : USAGE_NOT_ACCEPTED;
    }

    const apiKey = await env.CACHE_KV.get(musicRenderSecretKvKey(jobId));

    if (!apiKey) {
        const errorMessage = "Provider API key reference expired before render";

        await markRenderFailed(env, message, errorMessage);

        return { errorMessage, kind: "failed", retryable: false };
    }

    const inProgressJob: MusicJobState = {
        callbackUrl: body.callback_url,
        createdAt: existing?.createdAt ?? message.enqueuedAt,
        id: jobId,
        isByok,
        modelApiId: modelInfo.modelApiId,
        modelId: body.model,
        orgId,
        prompt: body.prompt,
        provider: modelInfo.provider,
        startedAt: Date.now(),
        status: "in_progress",
        userId,
    };

    await putJob(env.RATE_LIMIT_KV, inProgressJob);
    await env.USAGE_DB.prepare(`UPDATE music_jobs SET status = 'in_progress', started_at = datetime('now') WHERE id = ?`)
        .bind(jobId)
        .run()
        .catch(() => {});

    // Once FAL has been called, a retry would start a second, billed job. Errors
    // after that point (including persisting the result) are terminal.
    let isProviderCalled = false;
    // The FAL URLs of the submission, once there is one: a resume reuses them, and a
    // poll failure after submit re-queues the render with them.
    let falUrls: FalQueueUrls | undefined = message.resume ? { responseUrl: message.resume.responseUrl, statusUrl: message.resume.statusUrl } : undefined;
    // Set once FAL has returned a result: from then on its cost is owed.
    let usage: UsageReport | undefined;

    try {
        // Passthrough whitelist comes from the registry (single source of truth)
        // rather than the message envelope — that way a registry change rolls
        // out without re-versioning the queue schema.
        const allowedPassthrough = MUSIC_MODELS[body.model]?.allowedPassthroughParameters ?? [];
        const inputs = buildFalInputs(body, allowedPassthrough);

        isProviderCalled = true;

        const result = await runFalMusicGeneration(modelInfo.modelApiId, apiKey, inputs, {
            onSubmitted: (urls) => {
                falUrls = urls;
            },
            resume: falUrls,
        });

        const latencyMs = Date.now() - startTime;
        const extension = result.mimeType.includes("mpeg") || result.mimeType.includes("mp3") ? "mp3" : "wav";
        const r2Key = `music/${userId}/${jobId}.${extension}`;
        const costMicrodollars = modelInfo.costPerMusicGenerationMicrodollars;

        if (costMicrodollars > 0) {
            usage = {
                billingMode: "platform",
                completionTokens: 0,
                costMicrodollars,
                modelId: body.model,
                orgId,
                promptTokens: 0,
                requestId,
                userId,
            };
        }

        await env.MUSIC_BUCKET.put(r2Key, result.bytes, {
            customMetadata: { jobId, modelId: body.model, userId },
            httpMetadata: { contentType: result.mimeType },
        });

        const completedJob: MusicJobState = {
            ...inProgressJob,
            completedAt: Date.now(),
            costMicrodollars,
            durationSeconds: body.duration,
            mimeType: result.mimeType,
            r2Key,
            sampleRate: result.sampleRate,
            status: "completed",
            usagePending: usage,
        };

        await putJob(env.RATE_LIMIT_KV, completedJob);

        await env.USAGE_DB.prepare(
            `UPDATE music_jobs SET status = 'completed', r2_key = ?, mime_type = ?, sample_rate = ?, cost_microdollars = ?, latency_ms = ?, completed_at = datetime('now') WHERE id = ?`,
        )
            .bind(r2Key, result.mimeType, result.sampleRate ?? null, costMicrodollars, latencyMs, jobId)
            .run()
            .catch((error) => console.error("[music] failed to update music_job:", error));

        const usageTracker = new UsageTracker(env);

        await usageTracker
            .record(
                {
                    apiKeyId,
                    cachedTokens: 0,
                    completionTokens: 0,
                    costMicrodollars,
                    finishReason: "stop",
                    isStreaming: false,
                    latencyMs,
                    modelApiId: modelInfo.modelApiId,
                    modelId: body.model,
                    orgId,
                    // Music has no token semantics — record a single unit so
                    // analytics can count generations without contorting
                    // the usage_log schema.
                    promptTokens: 1,
                    provider: modelInfo.provider,
                    reasoningTokens: 0,
                    requestId,
                    source: "saas_api",
                    userId,
                },
                telemetry,
            )
            .catch((error) => console.error("[music] failed to record usage:", error));

        if (body.callback_url) {
            await fireWebhook(body.callback_url, jobId, "completed", {
                generation_id: jobId,
                model: body.model,
                polling_url: buildPollingUrl(origin, jobId),
                unsigned_urls: [buildContentUrl(origin, jobId)],
                usage: { cost: (costMicrodollars / 1_000_000).toFixed(6), is_byok: isByok },
            });
        }

        await env.CACHE_KV.delete(musicRenderSecretKvKey(jobId)).catch(() => {});

        if (!(await settlePendingUsage(env, completedJob))) {
            return USAGE_NOT_ACCEPTED;
        }

        return { costMicrodollars, kind: "completed", latencyMs };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        const resumes = message.resume?.resumes ?? 0;

        // A transient poll failure after submit does not end the job: the render is re-sent
        // with its FAL URLs and polls those. A plain retry would submit it again and bill it
        // twice. If the re-send fails, the render falls through to the terminal path below.
        if (isProviderCalled && falUrls && isTransient(error) && resumes < MUSIC_RENDER_MAX_RESUMES) {
            try {
                await env.MUSIC_RENDER_QUEUE.send({ ...message, resume: { ...falUrls, resumes: resumes + 1 } });

                return { kind: "requeued" };
            } catch (sendError) {
                console.error("[music] failed to re-queue a submitted render; failing it:", sendError);
            }
        }

        // Only a failure before the provider was called can be retried. After it, a
        // poll or a 429 can still be the same job, and a retry would bill it again.
        const isRetryable = !isProviderCalled && isTransient(error);

        if (!isRetryable) {
            const failedJob = await markRenderFailed(env, message, errorMessage, usage);

            if (failedJob && !(await settlePendingUsage(env, failedJob))) {
                return USAGE_NOT_ACCEPTED;
            }
        }

        return { errorMessage, kind: "failed", retryable: isRetryable };
    }
};

/**
 * Heuristic: which errors are worth retrying via the queue?
 *
 * - Network/abort/timeout from `fetch` → transient.
 * - `GatewayError` with statusCode 5xx / 429 → transient.
 * - Validation, auth, model-not-found → terminal.
 */
/** DOM/fetch error names that map to a retryable network condition. */
const TRANSIENT_ERROR_NAMES = new Set(["AbortError", "TimeoutError", "TypeError"]);

/** Retryable HTTP status codes as they surface inside provider error messages. */
const TRANSIENT_STATUS_IN_MESSAGE_RE = /\b(?:500|502|503|504|429)\b/;

const isTransient = (error: unknown): boolean => {
    if (!error) return false;

    if (error instanceof GatewayError) {
        const status = error.statusCode;

        if (typeof status === "number" && (status === 429 || status >= 500)) return true;
    }

    if (error instanceof Error) {
        if (TRANSIENT_ERROR_NAMES.has(error.name)) {
            return true;
        }

        const message = error.message.toLowerCase();

        if (TRANSIENT_STATUS_IN_MESSAGE_RE.test(message)) return true;

        if (message.includes("econnreset") || message.includes("etimedout") || message.includes("network")) return true;
    }

    const status = (error as { status?: number; statusCode?: number }).statusCode ?? (error as { status?: number; statusCode?: number }).status;

    return typeof status === "number" && (status >= 500 || status === 429);
};
