/**
 * The typed fallback on /v1/chat/completions: when the primary model cannot be
 * built, the retry must carry the same options as the primary (tools, tool
 * choice, stream usage) and reply in the same shape.
 *
 * The primary's model creation is made to fail once. The retry then gets the
 * mock model, which is the real factory's answer under MOCK_LLM.
 */
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MODEL_MAP } from "../../models.js";
import { ProviderHealthService } from "../../providers/health.js";
import { PricingService } from "../../providers/pricing.js";
import { UsageReporter } from "../../usage/reporter.js";
import { UsageTracker } from "../../usage/tracker.js";
import { createMockEnv, makeVirtualKeyRow } from "../helpers/mock-env.js";
import { useTrackedAppFetch } from "../helpers/tracked-app-fetch.js";

const state = vi.hoisted(() => {
    return {
        abortSignal: undefined as AbortSignal | undefined,
        failNextModel: false,
        hangNextStream: false,
        refuseNextStream: false,
        silentNextStream: false,
        streamErrorNext: false,
        topPs: [] as unknown[],
    };
});

vi.mock("../../providers/factory.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../providers/factory.js")>();

    return {
        ...actual,
        createProviderModelForEnv: vi.fn(async (...args: Parameters<typeof actual.createProviderModelForEnv>) => {
            if (state.failNextModel) {
                state.failNextModel = false;

                throw Object.assign(new Error("upstream unavailable"), { statusCode: 503 });
            }

            const model = (await actual.createProviderModelForEnv(...args)) as LanguageModelV3;

            return {
                ...model,
                doGenerate: async (options: LanguageModelV3CallOptions) => {
                    state.topPs.push(options.topP);

                    return model.doGenerate(options);
                },
                doStream: async (options: LanguageModelV3CallOptions) => {
                    state.topPs.push(options.topP);

                    if (state.refuseNextStream) {
                        state.refuseNextStream = false;
                        state.abortSignal = options.abortSignal;

                        // A busy provider: the SDK waits before it asks again.
                        throw new APICallError({ isRetryable: true, message: "busy", requestBodyValues: {}, statusCode: 429, url: "mock" });
                    }

                    if (state.silentNextStream) {
                        state.silentNextStream = false;
                        state.abortSignal = options.abortSignal;

                        // Accepted, and thinking: nothing arrives until the caller gives up.
                        return {
                            stream: new ReadableStream({
                                start(controller) {
                                    options.abortSignal?.addEventListener("abort", () => {
                                        controller.error(options.abortSignal?.reason);
                                    });
                                },
                            }),
                        };
                    }

                    if (state.hangNextStream) {
                        state.hangNextStream = false;
                        state.abortSignal = options.abortSignal;

                        // Some text, then nothing more until the caller gives up.
                        const stream = new ReadableStream({
                            start(controller) {
                                controller.enqueue({ type: "stream-start", warnings: [] });
                                controller.enqueue({ id: "t1", type: "text-start" });
                                controller.enqueue({ delta: "partial", id: "t1", type: "text-delta" });
                                options.abortSignal?.addEventListener("abort", () => {
                                    controller.error(options.abortSignal?.reason);
                                });
                            },
                        });

                        return { stream };
                    }

                    const streamed = await model.doStream(options);

                    if (!state.streamErrorNext) {
                        return streamed;
                    }

                    state.streamErrorNext = false;

                    // A provider error part ahead of the real output, as a failing upstream reports it.
                    const withError = new TransformStream({
                        start(controller) {
                            controller.enqueue({ error: new Error("provider exploded"), type: "error" });
                        },
                    });

                    return { ...streamed, stream: streamed.stream.pipeThrough(withError) };
                },
            };
        }),
        resolveApiKey: vi.fn().mockReturnValue("test-api-key"),
    };
});

const TOKEN = "gk_chat_fallback_integration_test";
// A model with an infra fallback candidate in the catalogue (see fallback.test.ts).
const MODEL = "gemini-2.5-flash";
const TOOLS = [{ function: { name: "get_weather", parameters: { type: "object" } }, type: "function" }];

const fetchApp = useTrackedAppFetch();

const env = async () => {
    const row = await makeVirtualKeyRow(TOKEN, { org_id: "org-1", tier: "pro" });

    return { ...createMockEnv({ apiKeyCacheRows: [row], nodeEnv: "development" }), MOCK_LLM: "1" } as never;
};

const chat = (body: Record<string, unknown>): Request =>
    new Request("http://localhost/v1/chat/completions", {
        body: JSON.stringify({ model: MODEL, ...body }),
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        method: "POST",
    });

const framesOf = async (res: Response): Promise<string[]> => {
    const text = await res.text();

    return text
        .split("\n\n")
        .filter((frame) => frame.startsWith("data: "))
        .map((frame) => frame.slice("data: ".length));
};

const toolPrompt = { content: 'Weather? [[tool:get_weather {"city":"Oslo"}]]', role: "user" };

describe("chat fallback: cost", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        ["whole", false],
        ["streamed", true],
    ])("charges once, what the fallback model costs, and nothing for the model that failed: %s", async (_name, isStream) => {
        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const primaryApiId = MODEL_MAP.get(MODEL)?.modelApiId;

        vi.spyOn(PricingService.prototype, "getPricing").mockImplementation(async (apiId) =>
            apiId === primaryApiId ? { inputPerMillion: 1, outputPerMillion: 2 } : { inputPerMillion: 30, outputPerMillion: 70 },
        );

        state.failNextModel = true;

        const res = await fetchApp(
            chat({ messages: [{ content: "ping", role: "user" }], stream: isStream, ...(isStream && { stream_options: { include_usage: true } }) }),
            await env(),
        );
        const frames = isStream ? await framesOf(res) : [await res.text()];
        const { usage } = JSON.parse((isStream ? frames.at(-2) : frames[0]) ?? "null") as {
            usage: { completion_tokens: number; cost: number; prompt_tokens: number };
        };

        expect(res.headers.get("X-Gateway-Fallback-Reason")).toBe("infra");
        expect(usage.completion_tokens).toBeGreaterThan(0);
        // Dollars per million tokens is microdollars per token.
        expect(usage.cost).toBe((usage.prompt_tokens * 30 + usage.completion_tokens * 70) / 1_000_000);

        // The backend charges once per request id, so a report sent again is still one charge.
        expect(report.mock.calls.map(([sent]) => sent)).toEqual([
            {
                billingMode: "platform",
                completionTokens: usage.completion_tokens,
                costMicrodollars: usage.prompt_tokens * 30 + usage.completion_tokens * 70,
                modelId: res.headers.get("X-Gateway-Fallback-Model"),
                orgId: "org-1",
                promptTokens: usage.prompt_tokens,
                requestId: res.headers.get("X-Request-Id"),
                tokenRef: undefined,
                userId: "user-test-001",
            },
        ]);
        expect(res.headers.get("X-Gateway-Fallback-Model")).not.toBe(MODEL);
    });

    it.each([
        ["the first model", false],
        ["the fallback", true],
    ])("stops %s and charges an estimate when the client leaves before the usage is known", async (_name, isFallback) => {
        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const fixture = await env();

        vi.spyOn(PricingService.prototype, "getPricing").mockResolvedValue({ inputPerMillion: 30, outputPerMillion: 70 });

        state.failNextModel = isFallback;
        state.hangNextStream = true;

        const res = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true }), fixture);
        const reader = res.body?.getReader();

        await reader?.read();
        await reader?.cancel();

        expect(res.headers.has("X-Gateway-Fallback-Model")).toBe(isFallback);
        expect(state.abortSignal?.aborted).toBe(true);
        await vi.waitFor(() => {
            expect(report).toHaveBeenCalled();
        });
        // "ping" is 1 input token, and the "partial" already sent is 2 output tokens.
        expect(report.mock.calls.map(([sent]) => sent)).toEqual([
            expect.objectContaining({ completionTokens: 2, costMicrodollars: 30 + 2 * 70, promptTokens: 1, requestId: res.headers.get("X-Request-Id") }),
        ]);
    });
});

describe("a stream stopped before the provider answered", () => {
    it("is not charged: the refused call was still waiting to be asked again", async () => {
        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const fixture = await env();

        state.abortSignal = undefined;
        state.refuseNextStream = true;

        const res = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true }), fixture);

        await vi.waitFor(() => {
            expect(state.abortSignal).toBeDefined();
        });
        await res.body?.cancel();

        // A whole call after it: by its report, anything the stopped one had to say was said.
        const next = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }] }), fixture);

        expect(report.mock.calls.map(([sent]) => sent.requestId)).toEqual([next.headers.get("X-Request-Id")]);
        report.mockRestore();
    });

    it("is charged for the prompt once the provider has accepted it, before its first word", async () => {
        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const fixture = await env();

        state.abortSignal = undefined;
        state.silentNextStream = true;

        const res = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true }), fixture);

        await vi.waitFor(() => {
            expect(state.abortSignal).toBeDefined();
        });
        await res.body?.cancel();

        await vi.waitFor(() => {
            expect(report).toHaveBeenCalled();
        });
        expect(report.mock.calls.map(([sent]) => sent)).toEqual([
            expect.objectContaining({ completionTokens: 0, promptTokens: 1, requestId: res.headers.get("X-Request-Id") }),
        ]);
        report.mockRestore();
    });
});

describe("chat fallback: top_p", () => {
    it("passes top_p to the fallback model, streamed and not", async () => {
        const fixture = await env();

        state.topPs.length = 0;
        state.failNextModel = true;
        const plain = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], top_p: 0.25 }), fixture);

        await plain.json();

        state.failNextModel = true;

        const streamed = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true, top_p: 0.25 }), fixture);

        await streamed.text();

        expect(state.topPs).toEqual([0.25, 0.25]);
    });
});

describe("chat fallback: non-streaming", () => {
    it("retries on the fallback model and returns its tool calls", async () => {
        state.failNextModel = true;

        const res = await fetchApp(chat({ messages: [toolPrompt], tools: TOOLS }), await env());
        const body = (await res.json()) as { choices: { finish_reason: string; message: { content: unknown; tool_calls?: { function: unknown }[] } }[] };

        expect(res.status).toBe(200);
        expect(res.headers.get("X-Gateway-Fallback-Reason")).toBe("infra");
        expect(body.choices[0]?.finish_reason).toBe("tool_calls");
        expect(body.choices[0]?.message.content).toBeNull();
        expect(body.choices[0]?.message.tool_calls?.[0]?.function).toEqual({ arguments: '{"city":"Oslo"}', name: "get_weather" });
    });
});

describe("chat fallback: streaming", () => {
    it("sends the fallback's usage chunk just before [DONE] when include_usage is set", async () => {
        state.failNextModel = true;

        const res = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true, stream_options: { include_usage: true } }), await env());
        const frames = await framesOf(res);
        const usage = JSON.parse(frames.at(-2) ?? "null") as { choices: unknown[]; usage: { total_tokens: number } } | null;

        expect(res.status).toBe(200);
        expect(res.headers.get("X-Gateway-Fallback-Reason")).toBe("infra");
        expect(frames.at(-1)).toBe("[DONE]");
        expect(usage?.choices).toEqual([]);
        expect(usage?.usage.total_tokens).toBeGreaterThan(0);
    });

    it("streams the fallback's tool call as a delta", async () => {
        state.failNextModel = true;

        const res = await fetchApp(chat({ messages: [toolPrompt], stream: true, tools: TOOLS }), await env());
        const lines = await framesOf(res);
        const frames = lines.filter((frame) => frame !== "[DONE]").map((frame) => JSON.parse(frame) as { choices: { delta: { tool_calls?: unknown[] } }[] });
        const calls = frames.flatMap((frame) => frame.choices[0]?.delta.tool_calls ?? []);

        expect(calls).toEqual([{ function: { arguments: '{"city":"Oslo"}', name: "get_weather" }, id: expect.any(String), index: 0, type: "function" }]);
    });

    it("records a fallback stream that carries a provider error as a failed call", async () => {
        state.failNextModel = true;
        state.streamErrorNext = true;

        const recordSpy = vi.spyOn(UsageTracker.prototype, "recordAndEvaluate");

        try {
            const res = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true }), await env());
            const streamedFrames = await framesOf(res);
            const streamedFinishReasons = streamedFrames
                .filter((frame) => frame !== "[DONE]")
                .map((frame) => (JSON.parse(frame) as { choices?: { finish_reason: string | null }[] }).choices?.[0]?.finish_reason);

            // Usage is written in waitUntil, so an earlier test's entry can land in this spy too: match this call, not the first one.
            const entries = recordSpy.mock.calls.map(([usageEntry]) => usageEntry);

            expect(entries).toContainEqual(expect.objectContaining({ errorCode: "PROVIDER_ERROR", fallbackReason: "infra" }));
            // The client sees the same error finish chunk the primary stream sends.
            expect(streamedFinishReasons).toContain("error");
            // ...and nothing after it that reads as a normal end.
            expect(streamedFinishReasons).not.toContain("stop");
        } finally {
            recordSpy.mockRestore();
        }
    });

    it("tells the circuit breaker a fallback stream with a provider error failed, not succeeded", async () => {
        state.failNextModel = true;
        state.streamErrorNext = true;

        const failure = vi.spyOn(ProviderHealthService.prototype, "recordFailure");
        const success = vi.spyOn(ProviderHealthService.prototype, "recordSuccess");

        try {
            const res = await fetchApp(chat({ messages: [{ content: "ping", role: "user" }], stream: true }), await env());

            await res.text();

            // The fallback candidate is the second provider recorded: the first (infra) failure came from the primary.
            expect(failure).toHaveBeenCalledTimes(2);
            expect(success).not.toHaveBeenCalled();
        } finally {
            failure.mockRestore();
            success.mockRestore();
        }
    });
});
