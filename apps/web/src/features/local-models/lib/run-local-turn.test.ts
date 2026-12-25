import type { LocalModelFacts } from "@neore/ai/models";
import { describe, expect, it, vi } from "vitest";

import { classifyLocalError } from "./local-errors";
import { LocalImageError } from "./local-images";
import { LOCAL_IDLE_TIMEOUT_MS, LOCAL_LINE_REPEAT_LIMIT, LOCAL_REASONING_LIMIT_CHARS } from "./reply-guard";
import type { RunLocalTurnOptions } from "./run-local-turn";
import { buildLocalHistory, LOCAL_HISTORY_IMAGE_LIMIT, runLocalTurn } from "./run-local-turn";

const BASE = ["http", "//localhost:11434/v1"].join(":");

/** One SSE `data:` frame carrying a chat-completion delta. */
const frame = (delta: { content?: string; reasoning?: string }) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

/** Sends the frames, then stays open until the caller aborts — how a model that has stopped talking looks. */
const holdingFetch =
    (frames: string[]) =>
    async (_url: string, init?: RequestInit): Promise<Response> => {
        const encoder = new TextEncoder();

        return new Response(
            new ReadableStream({
                start(controller) {
                    for (const part of frames) {
                        controller.enqueue(encoder.encode(part));
                    }

                    init?.signal?.addEventListener("abort", () => {
                        controller.error(new DOMException("aborted", "AbortError"));
                    });
                },
            }),
        );
    };

const sseResponse = (parts: string[], tail: "done" | "error" = "done") => {
    const encoder = new TextEncoder();

    return new Response(
        new ReadableStream({
            start(controller) {
                for (const content of parts) {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
                }

                if (tail === "error") {
                    controller.enqueue(encoder.encode('data: {"error":{"message":"out of memory"}}\n\n'));
                } else {
                    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                }

                controller.close();
            },
        }),
    );
};

const setup = (fetchImpl: (url: string, init?: RequestInit) => Promise<Response>, overrides: Partial<RunLocalTurnOptions> = {}) => {
    const save = vi.fn(async () => {
        return { threadId: "thread-1" };
    });
    const updates: string[] = [];
    const options: RunLocalTurnOptions = {
        baseUrl: BASE,
        // No network probing in unit tests.
        diagnose: async (error) => classifyLocalError(error, { endpointUrl: BASE, pageProtocol: "https:" }),
        fetchImpl: fetchImpl as never,
        history: [],
        modelId: "llama3.2:3b",
        now: () => 0,
        onUpdate: (text) => {
            updates.push(text);
        },
        prompt: "hi",
        save,
        signal: new AbortController().signal,
        ...overrides,
    };

    return { options, save, updates };
};

describe(runLocalTurn, () => {
    it("streams, then saves the complete turn", async () => {
        expect.assertions(3);

        const { options, save, updates } = setup(async () => sseResponse(["Hel", "lo"]));

        await expect(runLocalTurn(options)).resolves.toStrictEqual({ outcome: "complete", saved: true, threadId: "thread-1" });
        expect(updates).toStrictEqual(["Hel", "Hello"]);
        expect(save).toHaveBeenCalledWith({ outcome: "complete", prompt: "hi", reasoning: "", reply: "Hello", usage: expect.any(Object) });
    });

    it("saves the server's token counts with the time to the first token and to the end", async () => {
        expect.assertions(1);

        const counts = {
            completion_tokens: 20,
            completion_tokens_details: { reasoning_tokens: 5 },
            prompt_tokens: 12,
            prompt_tokens_details: { cached_tokens: 8 },
        };
        const body = `${frame({ content: "Hi" })}data: ${JSON.stringify({ choices: [], usage: counts })}\n\ndata: [DONE]\n\n`;
        // Request, first token, end.
        const now = vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(1250).mockReturnValue(3000);
        const { options, save } = setup(async () => new Response(body), { now });

        await runLocalTurn(options);

        expect(save).toHaveBeenCalledWith(
            expect.objectContaining({
                usage: { cachedInputTokens: 8, completionTokens: 20, durationMs: 2000, promptTokens: 12, reasoningTokens: 5, ttftMs: 250 },
            }),
        );
    });

    describe("images", () => {
        const picture = new Blob(["x"], { type: "image/png" });
        const encodeImage = async (source: Blob | string) => {
            if (source === "expired") {
                throw new LocalImageError();
            }

            return `data:${typeof source === "string" ? source : source.type}`;
        };
        const facts = (known: LocalModelFacts) => async () => known;
        const earlier = (url: string) => {
            return { parts: [{ mediaType: "image/png", type: "file", url }], role: "user", text: "earlier" };
        };

        it("sends the prompt's images and earlier ones as data URLs, with a note for one that can no longer be read", async () => {
            expect.assertions(1);

            let sent: { messages?: unknown } = {};
            const { options } = setup(
                async (_url, init) => {
                    sent = JSON.parse(init?.body as string) as typeof sent;

                    return sseResponse(["ok"]);
                },
                { encodeImage, history: [earlier("kept"), earlier("expired")], images: [picture], readFacts: facts({ vision: true }) },
            );

            await runLocalTurn(options);

            const text = (value: string) => {
                return { text: value, type: "text" };
            };
            const imageUrl = (url: string) => {
                return { image_url: { url }, type: "image_url" };
            };

            expect(sent.messages).toStrictEqual([
                { content: [text("earlier"), imageUrl("data:kept")], role: "user" },
                { content: [text("earlier"), text("[Attached image, not included]")], role: "user" },
                { content: [text("hi"), imageUrl("data:image/png")], role: "user" },
            ]);
        });

        it("hands the prompt back, and asks the server nothing, when the model cannot read images", async () => {
            expect.assertions(3);

            const fetchImpl = vi.fn(async () => sseResponse(["I see a cat"]));
            const { options, save } = setup(fetchImpl, { encodeImage, images: [picture], readFacts: facts({ vision: false }) });

            await expect(runLocalTurn(options)).resolves.toStrictEqual({ error: { kind: "no-vision" }, saved: false });
            expect(fetchImpl).not.toHaveBeenCalled();
            expect(save).not.toHaveBeenCalled();
        });

        it("still sends the prompt's images to a server that does not say whether the model reads them", async () => {
            expect.assertions(2);

            const { options } = setup(async () => sseResponse(["ok"]), { encodeImage, images: [picture], readFacts: facts({}) });

            await expect(runLocalTurn(options)).resolves.toMatchObject({ outcome: "complete" });
            await expect(runLocalTurn({ ...options, images: ["expired"] })).resolves.toStrictEqual({ error: { kind: "image-unreadable" }, saved: false });
        });
    });

    it.each([
        ["nothing at all", [frame({})], { error: { kind: "empty" }, saved: false }],
        ["reasoning only", [frame({ reasoning: "hm" })], { error: { kind: "empty" }, outcome: "failed", saved: true }],
        ["a tool call", ['data: {"choices":[{"delta":{"tool_calls":[{"index":0}]}}]}\n\n'], { error: { kind: "tool-format" }, saved: false }],
    ])("does not call a reply of %s complete", async (_label, frames, expected) => {
        expect.assertions(1);

        const { options } = setup(async () => new Response(`${frames.join("")}data: [DONE]\n\n`));

        await expect(runLocalTurn(options)).resolves.toMatchObject(expected);
    });

    it("tells of a wait for a server on the network, and leaves it out of the reply's times", async () => {
        expect.assertions(2);

        const lines = [
            '{"neoreWait":{"position":2}}',
            '{"neoreWait":{"serverDown":"GPU box"}}',
            '{"neoreWait":{"over":true}}',
            '{"choices":[{"delta":{"content":"Hi"}}]}',
            "[DONE]",
        ];
        // Request, the two waits, their end, the first token, the end.
        const now = vi
            .fn()
            .mockReturnValueOnce(0)
            .mockReturnValueOnce(1000)
            .mockReturnValueOnce(2000)
            .mockReturnValueOnce(60_000)
            .mockReturnValueOnce(60_400)
            .mockReturnValue(61_000);
        const waits: unknown[] = [];
        const { options, save } = setup(async () => new Response(lines.map((line) => `data: ${line}\n\n`).join("")), {
            now,
            onWait: (wait) => {
                waits.push(wait);
            },
        });

        await runLocalTurn(options);

        expect(waits).toStrictEqual([{ position: 2 }, { serverDown: "GPU box" }, undefined]);
        expect(save).toHaveBeenCalledWith(expect.objectContaining({ usage: { durationMs: 1000, ttftMs: 400 } }));
    });

    it("reads attached text to the model before the prompt, and saves the prompt alone", async () => {
        const sent: { messages: unknown[] }[] = [];
        const { options, save } = setup(
            async (_url, init) => {
                sent.push(JSON.parse(String(init?.body)) as { messages: unknown[] });

                return sseResponse(["ok"]);
            },
            { attachedText: "[Document: a.pdf]\n\nprices" },
        );

        await runLocalTurn(options);

        expect(sent[0]?.messages).toStrictEqual([{ content: "[Document: a.pdf]\n\nprices\n\nhi", role: "user" }]);
        expect(save).toHaveBeenCalledWith(expect.objectContaining({ prompt: "hi" }));
    });

    it("saves nothing when the server was never reached, so the prompt can go back to the composer", async () => {
        expect.assertions(2);

        const { options, save } = setup(async () => {
            throw new TypeError("Failed to fetch");
        });

        await expect(runLocalTurn(options)).resolves.toStrictEqual({ error: { kind: "unreachable" }, saved: false });
        expect(save).not.toHaveBeenCalled();
    });

    it("keeps the partial reply and records the error when the stream fails midway", async () => {
        expect.assertions(2);

        const { options, save } = setup(async () => sseResponse(["partial"], "error"));
        const result = await runLocalTurn(options);

        expect(result).toMatchObject({ error: { kind: "stream" }, outcome: "failed", saved: true });
        expect(save).toHaveBeenCalledWith({
            error: "out of memory",
            outcome: "failed",
            prompt: "hi",
            reasoning: "",
            reply: "partial",
            usage: expect.any(Object),
        });
    });

    it("saves a localized sentence, not a bare code, when a failed reply has no server detail", async () => {
        expect.assertions(1);

        // Pulled, not started: erroring a stream in `start` would discard the partial chunk before it is read.
        const encoder = new TextEncoder();
        const partial = encoder.encode(frame({ content: "partial" }));
        let sent = false;
        const failing = new ReadableStream({
            pull(controller) {
                if (!sent) {
                    sent = true;
                    controller.enqueue(partial);

                    return;
                }

                controller.error(new TypeError("Failed to fetch"));
            },
        });
        const { options, save } = setup(async () => new Response(failing), { describeError: (info) => `described ${info.kind}` });

        await runLocalTurn(options);

        expect(save).toHaveBeenCalledWith({
            error: "described unreachable",
            outcome: "failed",
            prompt: "hi",
            reasoning: "",
            reply: "partial",
            usage: expect.any(Object),
        });
    });

    it("saves what arrived before a stop, and nothing for a stop before the first token", async () => {
        expect.assertions(3);

        const controller = new AbortController();
        const encoder = new TextEncoder();
        // A stream that sends one token, then hangs until aborted.
        const hanging = async () =>
            new Response(
                new ReadableStream({
                    start(streamController) {
                        streamController.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "half" } }] })}\n\n`));
                        controller.signal.addEventListener("abort", () => streamController.error(new DOMException("aborted", "AbortError")));
                    },
                }),
            );
        const stopped = setup(hanging, { onUpdate: () => controller.abort(), signal: controller.signal });

        await expect(runLocalTurn(stopped.options)).resolves.toMatchObject({ outcome: "aborted", saved: true });
        expect(stopped.save).toHaveBeenCalledWith({ outcome: "aborted", prompt: "hi", reasoning: "", reply: "half", usage: expect.any(Object) });

        const early = setup(async () => {
            throw new DOMException("aborted", "AbortError");
        });

        await expect(runLocalTurn(early.options)).resolves.toStrictEqual({ error: { kind: "aborted" }, saved: false });
    });

    it("sends the prior conversation and the system prompt ahead of the new prompt", async () => {
        expect.assertions(1);

        const fetchImpl = vi.fn(async () => sseResponse(["ok"]));
        const { options } = setup(fetchImpl, {
            history: [
                { role: "user", text: "first" },
                { role: "assistant", text: "reply" },
            ],
            systemPrompt: "Be brief.",
        });

        await runLocalTurn(options);

        const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];

        expect(JSON.parse(init.body as string).messages).toStrictEqual([
            { content: "Be brief.", role: "system" },
            { content: "first", role: "user" },
            { content: "reply", role: "assistant" },
            { content: "hi", role: "user" },
        ]);
    });
});

describe("reply guard stops", () => {
    it("stops a reply that repeats one line, keeps the text before the stop, and saves the cause", async () => {
        expect.assertions(2);

        const line = "I will try the same thing again.\n";
        const { options, save } = setup(holdingFetch(Array.from({ length: LOCAL_LINE_REPEAT_LIMIT + 2 }, () => frame({ content: line }))));

        await expect(runLocalTurn(options)).resolves.toStrictEqual({ error: { kind: "repeat-loop" }, outcome: "failed", saved: true, threadId: "thread-1" });
        expect(save).toHaveBeenCalledWith({
            error: "repeat-loop",
            outcome: "failed",
            prompt: "hi",
            reasoning: "",
            reply: line.repeat(LOCAL_LINE_REPEAT_LIMIT),
            usage: expect.any(Object),
        });
    });

    it("does not save text that arrives in the same chunk after the repeat", async () => {
        expect.assertions(2);

        const line = "I will try the same thing again.\n";
        const chunk = frame({ content: `${line.repeat(LOCAL_LINE_REPEAT_LIMIT)}after the loop` });
        const { options, save } = setup(holdingFetch([chunk]));

        await expect(runLocalTurn(options)).resolves.toMatchObject({ error: { kind: "repeat-loop" }, outcome: "failed" });
        expect(save).toHaveBeenCalledWith({
            error: "repeat-loop",
            outcome: "failed",
            prompt: "hi",
            reasoning: "",
            reply: line.repeat(LOCAL_LINE_REPEAT_LIMIT),
            usage: expect.any(Object),
        });
    });

    it("does not start the idle clock until the server has answered", async () => {
        expect.assertions(2);

        vi.useFakeTimers();

        try {
            const open = holdingFetch([]);
            let answer: () => void = () => undefined;
            const { options, save } = setup(
                (url, init) =>
                    new Promise<Response>((resolve) => {
                        answer = () => {
                            resolve(open(url, init));
                        };
                    }),
            );
            const pending = runLocalTurn(options);

            await vi.advanceTimersByTimeAsync(LOCAL_IDLE_TIMEOUT_MS * 2);
            expect(save).not.toHaveBeenCalled();

            answer();
            await vi.advanceTimersByTimeAsync(LOCAL_IDLE_TIMEOUT_MS);

            await expect(pending).resolves.toMatchObject({ error: { kind: "idle" } });
        } finally {
            vi.useRealTimers();
        }
    });

    it("stops a reply that sends nothing for the idle limit, even before the first token", async () => {
        expect.assertions(2);

        vi.useFakeTimers();

        try {
            const { options, save } = setup(holdingFetch([]));
            const pending = runLocalTurn(options);

            await vi.advanceTimersByTimeAsync(LOCAL_IDLE_TIMEOUT_MS);

            await expect(pending).resolves.toStrictEqual({ error: { kind: "idle" }, outcome: "failed", saved: true, threadId: "thread-1" });
            expect(save).toHaveBeenCalledWith({ error: "idle", outcome: "failed", prompt: "hi", reasoning: "", reply: "", usage: expect.any(Object) });
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not save a high surrogate that the reasoning limit split from its low half", async () => {
        expect.assertions(1);

        const before = "r".repeat(LOCAL_REASONING_LIMIT_CHARS - 1);
        // The first delta ends on a high surrogate exactly at the limit; the next starts with its low half, which passes the limit.
        const { options, save } = setup(holdingFetch([frame({ reasoning: `${before}\u{D83D}` }), frame({ reasoning: "\u{DE00}" })]));

        await runLocalTurn(options);

        expect(save).toHaveBeenCalledWith({
            error: "reasoning-limit",
            outcome: "failed",
            prompt: "hi",
            reasoning: before,
            reply: "",
            usage: expect.any(Object),
        });
    });

    it("stops a reply whose reasoning passes its limit", async () => {
        expect.assertions(2);

        const atLimit = "r".repeat(LOCAL_REASONING_LIMIT_CHARS);
        const frames = [frame({ reasoning: atLimit }), frame({ reasoning: "rr" })];
        const { options, save } = setup(holdingFetch(frames));

        await expect(runLocalTurn(options)).resolves.toMatchObject({ error: { kind: "reasoning-limit" }, outcome: "failed", saved: true });
        // The "rr" past the limit is not kept: the saved reasoning stays at the limit.
        expect(save).toHaveBeenCalledWith({
            error: "reasoning-limit",
            outcome: "failed",
            prompt: "hi",
            reasoning: atLimit,
            reply: "",
            usage: expect.any(Object),
        });
    });

    it("stops a reply whose last repeat has no newline when the stream ends", async () => {
        expect.assertions(2);

        const line = "I will try the same thing again.";
        const reply = `${`${line}\n`.repeat(LOCAL_LINE_REPEAT_LIMIT - 1)}${line}`;
        const { options, save } = setup(async () => sseResponse([`${line}\n`.repeat(LOCAL_LINE_REPEAT_LIMIT - 1), line]));

        await expect(runLocalTurn(options)).resolves.toMatchObject({ error: { kind: "repeat-loop" }, outcome: "failed", saved: true });
        expect(save).toHaveBeenCalledWith({ error: "repeat-loop", outcome: "failed", prompt: "hi", reasoning: "", reply, usage: expect.any(Object) });
    });
});

describe(buildLocalHistory, () => {
    it("keeps only user/assistant text and the most recent turns", () => {
        expect.assertions(1);
        expect(
            buildLocalHistory(
                [
                    { role: "user", text: "one" },
                    { role: "tool", text: "ignored" },
                    { role: "assistant", text: " ".repeat(3) },
                    { role: "assistant", text: "two" },
                    { role: "user", text: "three" },
                ],
                undefined,
                { limit: 2 },
            ),
        ).toStrictEqual([
            { content: "two", role: "assistant" },
            { content: "three", role: "user" },
        ]);
    });

    const image = (url: string) => {
        return { mediaType: "image/png", type: "file", url };
    };

    it("sends only the newest images a person attached, and notes every file it leaves out", () => {
        expect.assertions(2);

        const messages = [
            { parts: Array.from({ length: LOCAL_HISTORY_IMAGE_LIMIT }, (_, index) => image(`old-${index}`)), role: "user", text: "old" },
            { parts: [{ filename: "a.pdf", mediaType: "application/pdf", type: "file", url: "pdf" }, image("new")], role: "user", text: "new" },
            { parts: [image("drawn")], role: "assistant", text: "" },
        ];
        const [old, latest, drawn] = buildLocalHistory(messages, undefined, { withImages: true });

        expect([latest, drawn]).toStrictEqual([
            {
                content: [
                    { text: 'new\n[Attached file "a.pdf", not included]', type: "text" },
                    { image_url: { url: "new" }, type: "image_url" },
                ],
                role: "user",
            },
            { content: "[Attached image, not included]", role: "assistant" },
        ]);
        expect(old?.content).toStrictEqual([
            { text: "old\n[Attached image, not included]", type: "text" },
            ...Array.from({ length: LOCAL_HISTORY_IMAGE_LIMIT - 1 }, (_, index) => {
                return { image_url: { url: `old-${index}` }, type: "image_url" };
            }),
        ]);
    });

    it("leaves notes instead of images for a model not known to read them", () => {
        expect.assertions(1);
        expect(buildLocalHistory([{ parts: [image("x")], role: "user", text: "look" }])).toStrictEqual([
            { content: "look\n[Attached image, not included]", role: "user" },
        ]);
    });
});
