/**
 * A provider error inside a streamed reply is recorded as a failed call: the
 * usage entry carries `errorCode`, so `recordGenAiSpan` exports the span with an
 * error status instead of OK. A stream that finishes cleanly carries no code.
 *
 * Covers the two internal stream routes the backend calls (`/internal/model/proxy`
 * and `/internal/stream`), driven through the real app with the binding env.
 */
import { streamText } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "../index.js";
import { createProviderModelForEnv } from "../providers/factory.js";
import { PricingService } from "../providers/pricing.js";
import { UsageReporter } from "../usage/reporter.js";
import type { UsageLogEntry } from "../usage/tracker.js";
import { UsageTracker } from "../usage/tracker.js";
import { bindingEnv } from "./helpers/internal.js";
import { createMockCtx, createMockEnv } from "./helpers/mock-env.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), streamText: vi.fn() };
});

vi.mock("../providers/factory.js", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../providers/factory.js")>()),
        createProviderModelForEnv: vi.fn(),
        resolveApiKey: vi.fn().mockReturnValue("test-api-key"),
    };
});

const fetchApp = useTrackedAppFetch();

const usage = { inputTokens: { cacheRead: 0, total: 10 }, outputTokens: { reasoning: 0, total: 5 } };

/** A model stream: some text, optionally a provider error, then the finish part. */
const modelParts = (hasError: boolean) => {
    const parts: unknown[] = [{ delta: "partial", id: "t1", type: "text-delta" }];

    if (hasError) {
        parts.push({ error: new Error("provider exploded"), type: "error" });
    }

    parts.push({ finishReason: { raw: "stop", unified: "stop" }, type: "finish", usage });

    return parts;
};

const readable = (parts: unknown[]) =>
    new ReadableStream({
        start(controller) {
            for (const part of parts) controller.enqueue(part);

            controller.close();
        },
    });

/** A `streamText` result whose full stream carries the given parts. */
const streamTextResult = (hasError: boolean) => {
    const parts = [
        { text: "partial", type: "text-delta" },
        ...(hasError ? [{ error: new Error("provider exploded"), type: "error" }] : []),
        { text: "", type: "text-delta" },
    ];

    return {
        finishReason: Promise.resolve("stop"),
        fullStream: (async function* partsOf() {
            for (const part of parts) yield part;
        })(),
        usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
    };
};

const recordedEntries = (spy: ReturnType<typeof vi.spyOn>): UsageLogEntry[] => (spy.mock.calls as [UsageLogEntry, unknown?][]).map(([entry]) => entry);

describe("streamed provider errors are recorded as failed calls", () => {
    let recordSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        recordSpy = vi.spyOn(UsageTracker.prototype, "record");
    });

    afterEach(() => {
        recordSpy.mockRestore();
        vi.mocked(streamText).mockReset();
        vi.mocked(createProviderModelForEnv).mockReset();
    });

    describe("POST /internal/model/proxy (action: stream)", () => {
        const proxy = (hasError: boolean) => {
            vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({
                doStream: async () => {
                    return { stream: readable(modelParts(hasError)) };
                },
            } as never);

            return fetchApp(
                new Request("http://localhost/internal/model/proxy", {
                    body: JSON.stringify({
                        action: "stream",
                        callOptions: { prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }] },
                        modelApiId: "gpt-test-1",
                        modelId: "gpt-test",
                        provider: "openai",
                        requestId: "req-proxy-1",
                        userId: "user-1",
                    }),
                    headers: { "Content-Type": "application/json" },
                    method: "POST",
                }),
                bindingEnv(createMockEnv()),
            );
        };

        it("tags the usage entry with errorCode when the stream carries an error part", async () => {
            const res = await proxy(true);

            await res.text();

            const [entry] = recordedEntries(recordSpy);

            expect(entry?.errorCode).toBe("PROVIDER_ERROR");
        });

        it("leaves errorCode off a stream that finishes cleanly", async () => {
            const res = await proxy(false);

            await res.text();

            const [entry] = recordedEntries(recordSpy);

            expect(entry).toBeDefined();
            expect(entry).not.toHaveProperty("errorCode");
        });
    });

    describe("POST /internal/stream", () => {
        const stream = (hasError: boolean) => {
            vi.mocked(streamText).mockReturnValueOnce(streamTextResult(hasError) as never);
            vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({} as never);

            return fetchApp(
                new Request("http://localhost/internal/stream", {
                    body: JSON.stringify({
                        messages: [{ content: "hi", role: "user" }],
                        modelApiId: "gpt-test-1",
                        modelId: "gpt-test",
                        provider: "openai",
                        requestId: "req-stream-1",
                        userId: "user-1",
                        warmupTimeoutMs: 0,
                    }),
                    headers: { "Content-Type": "application/json" },
                    method: "POST",
                }),
                bindingEnv(createMockEnv()),
            );
        };

        it("tags the usage entry with errorCode when the stream carries an error part", async () => {
            const res = await stream(true);

            await res.text();

            const [entry] = recordedEntries(recordSpy);

            expect(entry?.errorCode).toBe("PROVIDER_ERROR");
        });

        it("leaves errorCode off a stream that finishes cleanly", async () => {
            const res = await stream(false);

            await res.text();

            const [entry] = recordedEntries(recordSpy);

            expect(entry).toBeDefined();
            expect(entry).not.toHaveProperty("errorCode");
        });
    });
});

/**
 * "Stop generating" cancels the relay before the provider's `finish` part, so no
 * real usage arrives. The prompt and the text already streamed were still
 * produced, so they are billed on an estimate (chars / 4) with finishReason "cancelled".
 */
describe("a cancelled stream bills the tokens it already produced", () => {
    const PROMPT = "x".repeat(400); // 100 tokens
    const DELTA = "y".repeat(20); // two of them: 40 chars, 10 tokens
    // U+2028 is a line terminator for `.` but not for JSON.stringify, so it reaches the SSE frame raw.
    const SEPARATED_DELTA = `${"y".repeat(9)}\u{2028}${"y".repeat(10)}`;

    let recordSpy: ReturnType<typeof vi.spyOn>;
    let reportSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        recordSpy = vi.spyOn(UsageTracker.prototype, "record");
        reportSpy = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        vi.spyOn(PricingService.prototype, "getPricing").mockResolvedValue({ inputPerMillion: 1, outputPerMillion: 2 });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.mocked(streamText).mockReset();
        vi.mocked(createProviderModelForEnv).mockReset();
    });

    /** Reads two SSE events, then cancels the body the way an aborted backend fetch does. */
    const readTwoThenCancel = async (res: Response): Promise<void> => {
        const reader = res.body!.getReader();

        await reader.read();
        await reader.read();
        await reader.cancel("user stopped");
    };

    /** The usage entry and the usage report, once the background record has run. */
    const billed = async (): Promise<{ entry: UsageLogEntry | undefined; report: unknown }> => {
        await vi.waitFor(() => expect(reportSpy).toHaveBeenCalled());

        return { entry: recordedEntries(recordSpy)[0], report: reportSpy.mock.calls[0]?.[0] };
    };

    const ESTIMATED_ENTRY = { completionTokens: 10, finishReason: "cancelled", promptTokens: 100 };
    // 100 prompt tokens at $1/M + 10 completion tokens at $2/M = 120 microdollars.
    const ESTIMATED_REPORT = { completionTokens: 10, costMicrodollars: 120, promptTokens: 100 };

    it("POST /internal/model/proxy records the estimate when cancelled before finish", async () => {
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({
            doStream: async () => {
                return {
                    // Two deltas, then the provider keeps the stream open: the cancel ends it.
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ delta: DELTA, id: "t1", type: "text-delta" });
                            controller.enqueue({ delta: DELTA, id: "t1", type: "text-delta" });
                        },
                    }),
                };
            },
        } as never);

        const res = await fetchApp(
            new Request("http://localhost/internal/model/proxy", {
                body: JSON.stringify({
                    action: "stream",
                    callOptions: { prompt: [{ content: [{ text: PROMPT, type: "text" }], role: "user" }] },
                    modelApiId: "gpt-test-1",
                    modelId: "gpt-test",
                    provider: "openai",
                    requestId: "req-proxy-cancel",
                    userId: "user-1",
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
            bindingEnv(createMockEnv()),
        );

        await readTwoThenCancel(res);
        const { entry, report } = await billed();

        expect(entry).toMatchObject(ESTIMATED_ENTRY);
        expect(entry).not.toHaveProperty("errorCode");
        expect(report).toMatchObject(ESTIMATED_REPORT);
    });

    it("POST /internal/model/proxy marks a generate call cancelled before any response as an estimate", async () => {
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({
            // The provider call is under way and ends only when the caller's cancel aborts it.
            doGenerate: async ({ abortSignal }: { abortSignal: AbortSignal }) =>
                await new Promise((_resolve, reject) => {
                    abortSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                }),
        } as never);
        const controller = new AbortController();

        const pending = fetchApp(
            new Request("http://localhost/internal/model/proxy", {
                body: JSON.stringify({
                    action: "generate",
                    callOptions: { prompt: [{ content: [{ text: PROMPT, type: "text" }], role: "user" }] },
                    modelApiId: "gpt-test-1",
                    modelId: "gpt-test",
                    provider: "openai",
                    requestId: "req-proxy-generate-cancel",
                    userId: "user-1",
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
                signal: controller.signal,
            }),
            bindingEnv(createMockEnv()),
        );

        await vi.waitFor(() => expect(createProviderModelForEnv).toHaveBeenCalled());
        controller.abort("user stopped");
        await pending.catch(() => undefined);
        const { entry } = await billed();

        // `provider-cache-readings.ts` leaves `finish_reason = 'cancelled'` out, so this estimate is not booked as a cache miss.
        expect(entry).toMatchObject({ cachedTokens: 0, completionTokens: 0, finishReason: "cancelled", promptTokens: 100 });
        expect(entry).not.toHaveProperty("errorCode");
    });

    it("POST /internal/model/proxy bills a completed tool call's arguments when cancelled before finish", async () => {
        const args = JSON.stringify({ query: "z".repeat(40) });

        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({
            doStream: async () => {
                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ input: args, toolCallId: "call-1", toolName: "search", type: "tool-call" });
                        },
                    }),
                };
            },
        } as never);

        const res = await fetchApp(
            new Request("http://localhost/internal/model/proxy", {
                body: JSON.stringify({
                    action: "stream",
                    callOptions: { prompt: [{ content: [{ text: PROMPT, type: "text" }], role: "user" }] },
                    modelApiId: "gpt-test-1",
                    modelId: "gpt-test",
                    provider: "openai",
                    requestId: "req-proxy-tool-cancel",
                    userId: "user-1",
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
            bindingEnv(createMockEnv()),
        );

        const reader = res.body!.getReader();

        await reader.read();
        await reader.cancel("user stopped");

        const { entry } = await billed();

        expect(entry).toMatchObject({ completionTokens: Math.ceil(args.length / 4), finishReason: "cancelled" });
    });

    /** A `streamText` that yields `parts`, then stays open until the request is aborted, as a cancelled stream does. */
    const streamTextUntilAborted = (parts: object[], { failOnAbort = false } = {}) =>
        (({ abortSignal }: { abortSignal: AbortSignal }) => {
            const aborted = new Promise<void>((resolve) => {
                abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
            // AI SDK rejects its result promises when a stream is aborted before any step finished.
            const rejectOnAbort = aborted.then(() => {
                throw new Error("aborted");
            });

            rejectOnAbort.catch(() => undefined);

            return {
                finishReason: rejectOnAbort,
                fullStream: (async function* partsOf() {
                    yield* parts;
                    await aborted;

                    if (failOnAbort) {
                        throw new Error("aborted mid-iteration");
                    }
                })(),
                usage: rejectOnAbort,
            };
        }) as never;

    it("POST /internal/stream bills a completed tool call's arguments when cancelled before finish", async () => {
        const input = { query: "z".repeat(40) };

        vi.mocked(streamText).mockImplementationOnce(streamTextUntilAborted([{ input, toolCallId: "call-1", toolName: "search", type: "tool-call" }]));
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({} as never);

        const res = await fetchApp(
            new Request("http://localhost/internal/stream", {
                body: JSON.stringify({
                    messages: [{ content: PROMPT, role: "user" }],
                    modelApiId: "gpt-test-1",
                    modelId: "gpt-test",
                    provider: "openai",
                    requestId: "req-stream-tool-cancel",
                    userId: "user-1",
                    warmupTimeoutMs: 0,
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
            bindingEnv(createMockEnv()),
        );

        const reader = res.body!.getReader();

        await reader.read();
        await reader.cancel("user stopped");

        const { entry } = await billed();

        expect(entry).toMatchObject({ completionTokens: Math.ceil(JSON.stringify(input).length / 4), finishReason: "cancelled" });
    });

    it("POST /internal/stream does not tag a cancelled stream as a provider failure when its iteration throws on abort", async () => {
        vi.mocked(streamText).mockImplementationOnce(streamTextUntilAborted([{ text: DELTA, type: "text-delta" }], { failOnAbort: true }));
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({} as never);

        const res = await fetchApp(
            new Request("http://localhost/internal/stream", {
                body: JSON.stringify({
                    messages: [{ content: PROMPT, role: "user" }],
                    modelApiId: "gpt-test-1",
                    modelId: "gpt-test",
                    provider: "openai",
                    requestId: "req-stream-abort-error",
                    userId: "user-1",
                    warmupTimeoutMs: 0,
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
            bindingEnv(createMockEnv()),
        );

        const reader = res.body!.getReader();

        await reader.read();
        await reader.cancel("user stopped");

        const { entry } = await billed();

        expect(entry).toMatchObject({ finishReason: "cancelled" });
        expect(entry).not.toHaveProperty("errorCode");
    });

    it.each([
        ["a plain delta", DELTA],
        ["a delta with a U+2028 line separator", SEPARATED_DELTA],
    ])("POST /internal/stream records the estimate when cancelled before finish (%s)", async (_label, delta) => {
        vi.mocked(streamText).mockImplementationOnce(
            streamTextUntilAborted([
                { text: delta, type: "text-delta" },
                { text: delta, type: "text-delta" },
            ]),
        );
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({} as never);

        const res = await fetchApp(
            new Request("http://localhost/internal/stream", {
                body: JSON.stringify({
                    messages: [{ content: PROMPT, role: "user" }],
                    modelApiId: "gpt-test-1",
                    modelId: "gpt-test",
                    provider: "openai",
                    requestId: "req-stream-cancel",
                    userId: "user-1",
                    warmupTimeoutMs: 0,
                }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
            bindingEnv(createMockEnv()),
        );

        await readTwoThenCancel(res);
        const { entry, report } = await billed();

        expect(entry).toMatchObject(ESTIMATED_ENTRY);
        expect(entry).not.toHaveProperty("errorCode");
        expect(report).toMatchObject(ESTIMATED_REPORT);
    });
});

/**
 * A cancelled relay finishes AFTER the response has ended, behind a pricing read.
 * The runtime may cancel work that is not registered with `waitUntil` by then, so
 * the registration must exist before the Response is returned and settle only once
 * the usage is recorded and reported.
 */
describe("usage of a cancelled stream is registered with waitUntil before the response is returned", () => {
    const PROMPT = "x".repeat(400);
    const DELTA = "y".repeat(20);

    let recordSpy: ReturnType<typeof vi.spyOn>;
    let reportSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(null, { status: 204 })),
        );
        recordSpy = vi.spyOn(UsageTracker.prototype, "record");
        reportSpy = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        // A slow pricing read keeps the relay's tail running after the client has gone.
        vi.spyOn(PricingService.prototype, "getPricing").mockImplementation(async () => {
            await new Promise((resolve) => {
                // repo-rule-disable-next-line real-delay-in-test -- a slow pricing read keeps the relay's tail running after the client has gone
                setTimeout(resolve, 25);
            });

            return { inputPerMillion: 1, outputPerMillion: 2 };
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.mocked(streamText).mockReset();
        vi.mocked(createProviderModelForEnv).mockReset();
    });

    /** Runs the request with a context that logs when each `waitUntil` promise is registered and when it settles. */
    const send = async (path: string, payload: object) => {
        const context = createMockCtx();
        const registered: Promise<unknown>[] = [];
        const settledAt: number[] = [];
        const { waitUntil } = context;

        context.waitUntil = (promise) => {
            registered.push(promise);
            promise
                .then(() => {
                    settledAt.push(Date.now());

                    return undefined;
                })
                .catch(() => undefined);
            waitUntil(promise);
        };

        const res = await app.fetch(
            new Request(`http://localhost${path}`, {
                body: JSON.stringify({ modelApiId: "gpt-test-1", modelId: "gpt-test", provider: "openai", userId: "user-1", ...payload }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
            bindingEnv(createMockEnv()) as never,
            context as unknown as ExecutionContext,
        );

        return { context, registeredBeforeBody: registered.length, res, settledAt };
    };

    const cancelAfterFirstEvent = async (res: Response): Promise<void> => {
        const reader = res.body!.getReader();

        await reader.read();
        await reader.cancel("user stopped");
    };

    it("POST /internal/model/proxy", async () => {
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({
            doStream: async () => {
                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ delta: DELTA, id: "t1", type: "text-delta" });
                        },
                    }),
                };
            },
        } as never);

        const { context, registeredBeforeBody, res, settledAt } = await send("/internal/model/proxy", {
            action: "stream",
            callOptions: { prompt: [{ content: [{ text: PROMPT, type: "text" }], role: "user" }] },
            requestId: "req-proxy-wait-until",
        });

        expect(registeredBeforeBody).toBeGreaterThanOrEqual(1);
        expect(recordSpy).not.toHaveBeenCalled();

        await cancelAfterFirstEvent(res);
        await context.flush();

        // Flushing what was registered is enough: the tail ran inside that promise.
        expect(settledAt.length).toBeGreaterThanOrEqual(1);
        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(recordedEntries(recordSpy)[0]).toMatchObject({ completionTokens: 5, finishReason: "cancelled", promptTokens: 100 });
    });

    it("POST /internal/stream", async () => {
        const aborted = (({ abortSignal }: { abortSignal: AbortSignal }) => {
            const gone = new Promise<void>((resolve) => {
                abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
            const rejectOnAbort = gone.then(() => {
                throw new Error("aborted");
            });

            rejectOnAbort.catch(() => undefined);

            return {
                finishReason: rejectOnAbort,
                fullStream: (async function* partsOf() {
                    yield { text: DELTA, type: "text-delta" };
                    await gone;
                })(),
                usage: rejectOnAbort,
            };
        }) as never;

        vi.mocked(streamText).mockImplementationOnce(aborted);
        vi.mocked(createProviderModelForEnv).mockResolvedValueOnce({} as never);

        const { context, registeredBeforeBody, res, settledAt } = await send("/internal/stream", {
            messages: [{ content: PROMPT, role: "user" }],
            requestId: "req-stream-wait-until",
            warmupTimeoutMs: 0,
        });

        expect(registeredBeforeBody).toBeGreaterThanOrEqual(1);
        expect(recordSpy).not.toHaveBeenCalled();

        await cancelAfterFirstEvent(res);
        await context.flush();

        expect(settledAt.length).toBeGreaterThanOrEqual(1);
        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(reportSpy).toHaveBeenCalledTimes(1);
        expect(recordedEntries(recordSpy)[0]).toMatchObject({ completionTokens: 5, finishReason: "cancelled", promptTokens: 100 });
    });
});
