/// <reference types="node" />

/**
 * How a budgeted call settles on each way out of the chat route, with `generateText` mocked so the provider's
 * usage is whatever the test says: reported, missing, an error, or a reply the structured-output check rejects (422).
 * `streamText` is mocked too, for streams that are cancelled or fail with no usage.
 */
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppEnv } from "../env.js";
import { app } from "../index.js";
import { MOCK_PRICING } from "../providers/mock-model.js";
import { BUDGETED_MAX_OUTPUT_TOKENS, RESERVATION_TTL_MS, sweepExpiredHolds } from "../usage/key-budget.js";
import { UsageReporter } from "../usage/reporter.js";
import { chatRequest, heldAmount, holds, insertKey, keyRow, scopedEnv, statusOf } from "./helpers/scoped-token.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

// What each call held when it reached the provider; `read` is pointed at the current test's database by `freshEnv`.
const reserved = vi.hoisted(() => {
    return { amounts: [] as number[], read: (): number | undefined => undefined };
});
const generate = vi.hoisted(() => {
    return { fn: vi.fn() };
});
const stream = vi.hoisted(() => {
    return { fn: vi.fn() };
});

vi.mock("ai", async (importOriginal) => {
    const actual = await importOriginal<typeof import("ai")>();
    const noteHold = (): void => {
        const held = reserved.read();

        if (held !== undefined) {
            reserved.amounts.push(held);
        }
    };

    return {
        ...actual,
        generateText: (...args: unknown[]) => {
            noteHold();

            return generate.fn(...args);
        },
        streamText: (...args: unknown[]) => {
            noteHold();

            return stream.fn(...args);
        },
    };
});

const fetchApp = useTrackedAppFetch();

// The database the "outlives its hold" test sweeps from inside the provider call.
const sweeping = { database: undefined as unknown as D1Database, released: 0 };

const freshEnv = (): ReturnType<typeof scopedEnv> => {
    const fresh = scopedEnv();

    reserved.read = () => heldAmount(fresh.db);

    return fresh;
};

const BODY = { messages: [{ content: "ping", role: "user" }], model: "mock/echo" };
const HOST = { budget: 1_000_000, scope: "host-agent", sessionId: "session-1" } as const;

beforeEach(() => {
    generate.fn.mockReset();
    stream.fn.mockReset();
    reserved.amounts.length = 0;
});

describe("the usage report of a budgeted call", () => {
    it("names the token that made the call, so the backend can tell what each token has spent, and names none for any other key", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } });

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();

        await insertKey(db, "gk_ref_budgeted", { ...HOST, sessionId: "ledger-row-7" });
        await insertKey(db, "gk_ref_plain", { budget: null, scope: null });

        expect(await statusOf(() => fetchApp(chatRequest("gk_ref_budgeted", BODY), env))).toBe(200);
        expect(await statusOf(() => fetchApp(chatRequest("gk_ref_plain", BODY), env))).toBe(200);

        const [budgeted, plain] = report.mock.calls.map(([usage]) => usage);

        expect(budgeted).toMatchObject({ tokenRef: "ledger-row-7" });
        expect(plain?.tokenRef).toBeUndefined();
        report.mockRestore();
    });

    it("names the token on a streamed call too", async () => {
        stream.fn.mockImplementation(() => {
            return {
                finishReason: Promise.resolve("stop"),
                fullStream: (async function* sendText() {
                    yield { text: "hi", type: "text-delta" };
                })(),
                usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            };
        });

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();

        await insertKey(db, "gk_ref_stream", { ...HOST, sessionId: "ledger-row-8" });
        const streamed = await fetchApp(chatRequest("gk_ref_stream", { ...BODY, stream: true }), env);

        await streamed.text();

        expect(report.mock.calls.map(([usage]) => usage)).toEqual([expect.objectContaining({ tokenRef: "ledger-row-8" })]);
        report.mockRestore();
    });
});

describe("settling a budgeted call", () => {
    it("charges the cost of the usage the provider reported", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500 } });

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_settle_usage", HOST);

        expect(await statusOf(() => fetchApp(chatRequest("gk_settle_usage", BODY), env))).toBe(200);
        expect(keyRow(db, keyHash).spent).toBe(1000 * MOCK_PRICING.inputPerMillion + 500 * MOCK_PRICING.outputPerMillion);
        expect(holds(db)).toEqual([]);
    });

    it("settles a reply with no usage at the reserved amount", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: undefined });

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_settle_nousage", HOST);

        expect(await statusOf(() => fetchApp(chatRequest("gk_settle_nousage", BODY), env))).toBe(200);
        expect(reserved.amounts).toHaveLength(1);
        expect(keyRow(db, keyHash).spent).toBe(reserved.amounts[0]);
        expect(holds(db)).toEqual([]);
    });

    it("releases the whole hold when the provider fails, and does not retry on another model", async () => {
        generate.fn.mockRejectedValue(new Error("provider down"));

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_settle_error", HOST);

        const response = await fetchApp(chatRequest("gk_settle_error", BODY), env);

        expect(response.status).toBe(502);
        expect(generate.fn).toHaveBeenCalledTimes(1);
        expect(keyRow(db, keyHash).spent).toBe(0);
        expect(holds(db)).toEqual([]);
    });

    it("charges a reply the structured-output check rejects: the provider was paid", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "not json at all", toolCalls: [], usage: { inputTokens: 40, outputTokens: 10 } });

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_settle_422", HOST);

        const response = await fetchApp(chatRequest("gk_settle_422", { ...BODY, response_format: { type: "json_object" } }), env);

        expect(response.status).toBe(422);
        // The repair would be a second provider call, which is neither reserved nor settled.
        expect(generate.fn).toHaveBeenCalledTimes(1);
        expect(keyRow(db, keyHash).spent).toBeGreaterThanOrEqual(40 * MOCK_PRICING.inputPerMillion + 10 * MOCK_PRICING.outputPerMillion);
        expect(keyRow(db, keyHash).spent).toBeLessThan(reserved.amounts[0] ?? 0);
        expect(holds(db)).toEqual([]);

        // What left the budget is also recorded and reported, so the credits follow.
        const { spent } = keyRow(db, keyHash);

        await vi.waitFor(() => {
            expect(db.prepare("SELECT cost_microdollars, error_code FROM usage_log").all()).toEqual([
                { cost_microdollars: spent, error_code: "structured_output_failed" },
            ]);
        });
        expect(report.mock.calls.map(([usage]) => usage)).toEqual([expect.objectContaining({ costMicrodollars: spent, tokenRef: "session-1" })]);
        report.mockRestore();
    });

    it("records a rejected reply of a key without a budget, and charges nothing for it", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "not json at all", toolCalls: [], usage: { inputTokens: 40, outputTokens: 10 } });

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();

        await insertKey(db, "gk_plain_422", { budget: null, scope: null });

        expect(await statusOf(() => fetchApp(chatRequest("gk_plain_422", { ...BODY, response_format: { type: "json_object" } }), env))).toBe(422);
        await vi.waitFor(() => {
            expect(db.prepare("SELECT completion_tokens, cost_microdollars, error_code, prompt_tokens FROM usage_log").all()).toEqual([
                { completion_tokens: 10, cost_microdollars: 0, error_code: "structured_output_failed", prompt_tokens: 40 },
            ]);
        });
        expect(report.mock.calls.map(([usage]) => usage)).toEqual([expect.objectContaining({ costMicrodollars: 0 })]);
        report.mockRestore();
    });

    it("never charges an unscoped key without a budget, whatever it costs", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500 } });

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_settle_plain", {});

        expect(await statusOf(() => fetchApp(chatRequest("gk_settle_plain", BODY), env))).toBe(200);
        expect(reserved.amounts).toEqual([]);
        expect(keyRow(db, keyHash).spent).toBe(0);
    });

    it("sends the provider the gateway's output cap, whatever max_tokens the caller asks for", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } });

        const { db, env } = freshEnv();

        await insertKey(db, "gk_settle_cap", HOST);

        for (const asked of [100_000_000, undefined, 50]) {
            await fetchApp(chatRequest("gk_settle_cap", { ...BODY, max_tokens: asked }), env);
        }

        const sent = generate.fn.mock.calls.map(([options]) => (options as { maxOutputTokens?: number }).maxOutputTokens);

        expect(sent).toEqual([BUDGETED_MAX_OUTPUT_TOKENS, BUDGETED_MAX_OUTPUT_TOKENS, 50]);
    });

    it("leaves max_tokens as the caller sent it for a key with no budget", async () => {
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } });

        const { db, env } = freshEnv();

        await insertKey(db, "gk_settle_plain_cap", {});
        await fetchApp(chatRequest("gk_settle_plain_cap", { ...BODY, max_tokens: 100_000_000 }), env);
        await fetchApp(chatRequest("gk_settle_plain_cap", BODY), env);

        const sent = generate.fn.mock.calls.map(([options]) => (options as { maxOutputTokens?: number }).maxOutputTokens);

        expect(sent).toEqual([100_000_000, undefined]);
    });
});

/** A provider stream that sends `text`, then waits until the caller cancels it. It reports no usage. */
const streamUntilCancelled = (text: string) => (options: { abortSignal: AbortSignal }) => {
    return {
        finishReason: Promise.resolve("stop"),
        fullStream: (async function* sendThenWait() {
            yield { text, type: "text-delta" };
            await new Promise((_resolve, reject) => {
                options.abortSignal.addEventListener("abort", () => {
                    reject(new Error("aborted"));
                });
            });
        })(),
        usage: Promise.resolve(undefined),
    };
};

/** Asks the model for its stream, as `streamText` does: the provider has accepted the call once this resolves. */
const askProvider = (model: unknown): PromiseLike<unknown> => (model as LanguageModelV4).doStream({ prompt: [] });

/** As `streamText` behaves when a stream is stopped: it ends the parts as usual and rejects the usage. */
const sdkStreamUntilCancelled = (text: string) => (options: { abortSignal: AbortSignal; model: unknown }) => {
    const stopped = new Promise<never>((_resolve, reject) => {
        options.abortSignal.addEventListener("abort", () => {
            reject(new Error("aborted"));
        });
    });

    stopped.catch(() => undefined);

    return {
        finishReason: stopped,
        fullStream: (async function* sendThenWait() {
            await askProvider(options.model);
            yield { text, type: "text-delta" };
            await stopped.catch(() => undefined);
        })(),
        usage: stopped,
    };
};

/** Starts a streamed call, reads its first frame, and abandons it. */
const abandonStream = async (token: string, env: never): Promise<void> => {
    const response = await fetchApp(chatRequest(token, { ...BODY, stream: true }), env);
    const reader = response.body?.getReader();

    await reader?.read();
    await reader?.cancel();
};

describe("a stream that ends with no reported usage", () => {
    it("is charged the estimate for its input and the output already sent, not released", async () => {
        stream.fn.mockImplementation(streamUntilCancelled("x".repeat(400)));

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_stream_cancel", HOST);

        await abandonStream("gk_stream_cancel", env);
        await vi.waitFor(() => {
            expect(holds(db)).toEqual([]);
        });

        // 400 characters is about 100 output tokens at the mock's 2 microdollars, plus a handful of input tokens: far under the reserve.
        expect(keyRow(db, keyHash).spent).toBeGreaterThanOrEqual(100 * MOCK_PRICING.outputPerMillion);
        expect(keyRow(db, keyHash).spent).toBeLessThan(reserved.amounts[0] ?? 0);
        expect(keyRow(db, keyHash).spent).toBeLessThan(100 * MOCK_PRICING.outputPerMillion + 100);
    });

    it("is never charged above its reservation, however much it had sent", async () => {
        stream.fn.mockImplementation(streamUntilCancelled("x".repeat(BUDGETED_MAX_OUTPUT_TOKENS * 4 * 2)));

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_stream_cap", HOST);

        await abandonStream("gk_stream_cap", env);
        await vi.waitFor(() => {
            expect(holds(db)).toEqual([]);
        });

        expect(keyRow(db, keyHash).spent).toBe(reserved.amounts[0]);
    });

    it("is charged for its input when the provider fails it before any output", async () => {
        stream.fn.mockReturnValue({
            finishReason: Promise.resolve("error"),
            fullStream: (async function* failImmediately() {
                yield { error: new Error("provider failed"), type: "error" };
            })(),
            usage: Promise.resolve(undefined),
        });

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_stream_fail", HOST);
        const response = await fetchApp(chatRequest("gk_stream_fail", { ...BODY, stream: true }), env);

        await response.text();

        expect(keyRow(db, keyHash).spent).toBeGreaterThan(0);
        expect(keyRow(db, keyHash).spent).toBeLessThan(reserved.amounts[0] ?? 0);
        expect(holds(db)).toEqual([]);
    });

    it("is released in full when the request never reached the provider", async () => {
        stream.fn.mockImplementation(() => {
            throw new Error("could not start the request");
        });

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_stream_never", HOST);
        const response = await fetchApp(chatRequest("gk_stream_never", { ...BODY, stream: true }), env);

        expect(response.status).toBe(502);
        expect(keyRow(db, keyHash).spent).toBe(0);
        expect(holds(db)).toEqual([]);
    });
});

describe("a stopped stream of a key without a budget", () => {
    it("is charged the estimate for its input and the output already sent, and recorded", async () => {
        stream.fn.mockImplementation(sdkStreamUntilCancelled("x".repeat(400)));

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();

        await insertKey(db, "gk_plain_stop", { budget: null, scope: null });
        await abandonStream("gk_plain_stop", env);
        await vi.waitFor(() => {
            expect(report).toHaveBeenCalledTimes(1);
        });

        // "ping" is one input token and 400 characters are 100 output tokens.
        const cost = MOCK_PRICING.inputPerMillion + 100 * MOCK_PRICING.outputPerMillion;

        expect(report.mock.calls[0]?.[0]).toMatchObject({ completionTokens: 100, costMicrodollars: cost, promptTokens: 1 });
        await vi.waitFor(() => {
            expect(db.prepare("SELECT cost_microdollars, error_code, finish_reason FROM usage_log").all()).toEqual([
                { cost_microdollars: cost, error_code: null, finish_reason: "cancelled" },
            ]);
        });
        report.mockRestore();
    });

    it("is recorded by what was registered with waitUntil, after the client has dropped the connection", async () => {
        stream.fn.mockImplementation(sdkStreamUntilCancelled("x".repeat(400)));

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();

        await insertKey(db, "gk_plain_waituntil", { budget: null, scope: null });

        const registered: Promise<unknown>[] = [];
        const context = {
            passThroughOnException: () => undefined,
            props: {},
            waitUntil: (promise: Promise<unknown>) => {
                registered.push(promise);
            },
        };
        const response = await app.fetch(
            chatRequest("gk_plain_waituntil", { ...BODY, stream: true }),
            env as unknown as AppEnv,
            context as unknown as ExecutionContext,
        );
        const reader = response.body?.getReader();

        await reader?.read();
        await reader?.cancel();
        await Promise.allSettled(registered);

        expect(report).toHaveBeenCalledTimes(1);
        report.mockRestore();
    });

    it("is not charged when the provider had already failed it", async () => {
        stream.fn.mockImplementation((options: { abortSignal: AbortSignal; model: unknown }) => {
            return {
                finishReason: Promise.resolve("error"),
                fullStream: (async function* failThenWait() {
                    await askProvider(options.model);
                    yield { error: new Error("provider failed"), type: "error" };
                    await new Promise((_resolve, reject) => {
                        options.abortSignal.addEventListener("abort", () => {
                            reject(new Error("aborted"));
                        });
                    });
                })(),
                usage: Promise.resolve(undefined),
            };
        });

        const report = vi.spyOn(UsageReporter.prototype, "report").mockResolvedValue(true);
        const { db, env } = freshEnv();

        await insertKey(db, "gk_plain_failed", { budget: null, scope: null });
        await abandonStream("gk_plain_failed", env);

        // A whole call after it: by its report, anything the stopped one had to say was said.
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } });

        const next = await fetchApp(chatRequest("gk_plain_failed", BODY), env);

        expect(report.mock.calls.map(([usage]) => usage.requestId)).toEqual([next.headers.get("X-Request-Id")]);
        report.mockRestore();
    });
});

describe("charging a budgeted call", () => {
    it("reserves a prompt of CJK text at its UTF-8 bytes, so calls that cost one token a character cannot all be admitted", async () => {
        // The reserve used to be characters / 4: 25,000 tokens for this prompt, which really costs about 100,000.
        generate.fn.mockResolvedValue({ finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 100_000, outputTokens: 10 } });

        const prompt = { messages: [{ content: "日".repeat(100_000), role: "user" }], model: "mock/echo" };
        const { db, env } = freshEnv();
        const small = await insertKey(db, "gk_cjk_small", { ...HOST, budget: 200_000 });
        const large = await insertKey(db, "gk_cjk_large", { ...HOST, budget: 400_000 });

        expect(await statusOf(() => fetchApp(chatRequest("gk_cjk_small", prompt), env))).toBe(402);
        expect(keyRow(db, small).spent).toBe(0);
        expect(generate.fn).not.toHaveBeenCalled();

        expect(await statusOf(() => fetchApp(chatRequest("gk_cjk_large", prompt), env))).toBe(200);
        expect(reserved.amounts[0]).toBeGreaterThanOrEqual(300_000);
        expect(keyRow(db, large).spent).toBe(100_000 * MOCK_PRICING.inputPerMillion + 10 * MOCK_PRICING.outputPerMillion);
    });

    it("charges a call that outlives its hold exactly its cost: the sweeper's refund is no discount, and nothing is charged twice", async () => {
        generate.fn.mockImplementation(async () => {
            // The call runs past the lease: the sweeper releases its hold before the provider answers.
            const { database } = sweeping;

            sweeping.released = await sweepExpiredHolds(database, Date.now() + RESERVATION_TTL_MS + 5000);

            return { finishReason: "stop", text: "ok", toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500 } };
        });

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_late_settle", HOST);

        sweeping.database = (env as unknown as AppEnv).USAGE_DB;

        expect(await statusOf(() => fetchApp(chatRequest("gk_late_settle", BODY), env))).toBe(200);
        expect(sweeping.released).toBe(1);
        expect(keyRow(db, keyHash).spent).toBe(1000 * MOCK_PRICING.inputPerMillion + 500 * MOCK_PRICING.outputPerMillion);
        expect(holds(db)).toEqual([]);
    });

    it("records a cancelled stream's usage with the cost it was charged: spent and usage_log agree", async () => {
        stream.fn.mockImplementation(streamUntilCancelled("x".repeat(400)));

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_stream_agree", HOST);

        await abandonStream("gk_stream_agree", env);
        await vi.waitFor(() => {
            expect(db.prepare("SELECT COUNT(*) AS n FROM usage_log").get()).toEqual({ n: 1 });
        });

        const row = db.prepare("SELECT cost_microdollars, completion_tokens, prompt_tokens FROM usage_log").get() as {
            completion_tokens: number;
            cost_microdollars: number;
            prompt_tokens: number;
        };

        expect(row.cost_microdollars).toBe(keyRow(db, keyHash).spent);
        expect(row.completion_tokens).toBe(100);
        expect(row.prompt_tokens).toBeGreaterThan(0);
    });

    it("registers the settle with waitUntil, so it lands after the client has dropped the connection", async () => {
        stream.fn.mockImplementation(streamUntilCancelled("x".repeat(400)));

        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_stream_waituntil", HOST);
        const registered: Promise<unknown>[] = [];
        const context = {
            passThroughOnException: () => undefined,
            props: {},
            waitUntil: (promise: Promise<unknown>) => {
                registered.push(promise);
            },
        };
        const response = await app.fetch(
            chatRequest("gk_stream_waituntil", { ...BODY, stream: true }),
            env as unknown as AppEnv,
            context as unknown as ExecutionContext,
        );
        const reader = response.body?.getReader();

        await reader?.read();

        // The call's hold is open and the one promise registered for it is still pending: the settle has not run.
        const sentinel = Symbol("pending");

        expect(holds(db)).toHaveLength(1);
        expect(registered.length).toBeGreaterThan(0);
        expect(await Promise.race([registered[0], Promise.resolve(sentinel)])).toBe(sentinel);

        // The client goes away. Only what was registered with waitUntil may still run, and it settles the hold.
        await reader?.cancel();
        await Promise.allSettled(registered);

        expect(holds(db)).toEqual([]);
        expect(keyRow(db, keyHash).spent).toBeGreaterThan(0);
    });
});
