import { REFERENCE_MEDIA_CAPS } from "@neore/ai/models";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import type { HonoEnv } from "../env.js";
import { chatInputValidationMiddleware, inputValidationMiddleware } from "../middleware/input-validation.js";

/**
 * Build a tiny app that mounts the middleware on the supplied path and
 * answers 200 + `{ ok: true }` for requests that pass validation.
 */
const buildApp = (path: string) => {
    const app = new Hono<HonoEnv>();

    app.post(path, chatInputValidationMiddleware, (c) => c.json({ ok: true }));

    return app;
};

const post = async (app: ReturnType<typeof buildApp>, path: string, body: unknown) =>
    app.fetch(
        new Request(`http://localhost${path}`, {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json" },
            method: "POST",
        }),
    );

describe("chatInputValidationMiddleware — /v1/chat (top-level shape)", () => {
    const app = buildApp("/v1/chat");

    it("passes a valid request through", async () => {
        const res = await post(app, "/v1/chat", { model: "gpt-4o-mini", prompt: "hi" });

        expect(res.status).toBe(200);
    });

    it("rejects missing model at the top level", async () => {
        const res = await post(app, "/v1/chat", { prompt: "hi" });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid model ID" });
    });

    it("rejects malformed thread IDs", async () => {
        const res = await post(app, "/v1/chat", { model: "gpt-4o-mini", threadId: "bad id!" });

        expect(res.status).toBe(400);
    });
});

describe("chatInputValidationMiddleware — /v1/chat/media (nested envelope)", () => {
    const app = buildApp("/v1/chat/media");

    const validMessageId = "k57abcd1234efgh5678ijklmn90";

    it("passes when model lives inside streamingConfig", async () => {
        // Regression: middleware used to read `body.model` and hard-400 every
        // media request because the model is nested under streamingConfig.
        const res = await post(app, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: {
                contentType: "image",
                imageSize: "1:1",
                model: "fal-ai/nano-banana/edit",
            },
        });

        expect(res.status).toBe(200);
    });

    it("rejects a missing messageId", async () => {
        const res = await post(app, "/v1/chat/media", {
            streamingConfig: { model: "fal-ai/nano-banana/edit" },
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid message ID format" });
    });

    it("rejects a malformed messageId", async () => {
        const res = await post(app, "/v1/chat/media", {
            messageId: "not a lunora id!",
            streamingConfig: { model: "fal-ai/nano-banana/edit" },
        });

        expect(res.status).toBe(400);
    });

    it("rejects a missing streamingConfig envelope", async () => {
        const res = await post(app, "/v1/chat/media", { messageId: validMessageId });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid streamingConfig payload" });
    });

    it("rejects when the nested model is missing", async () => {
        const res = await post(app, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: { imageSize: "1:1" },
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid model ID" });
    });

    it("accepts a valid referenceImages array in streamingConfig", async () => {
        const res = await post(app, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: {
                model: "fal-ai/nano-banana/edit",
                referenceImages: ["https://files.example.com/a.png", "https://files.example.com/b.png"],
            },
        });

        expect(res.status).toBe(200);
    });

    it("rejects more than 4 referenceImages", async () => {
        const res = await post(app, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: {
                model: "fal-ai/nano-banana/edit",
                referenceImages: Array.from({ length: 5 }, (_, i) => `https://files.example.com/${i}.png`),
            },
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid referenceImages payload" });
    });

    it("rejects malformed referenceImages URLs", async () => {
        const res = await post(app, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: {
                model: "fal-ai/nano-banana/edit",
                referenceImages: ["not-a-url"],
            },
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "referenceImages contains a malformed URL" });
    });

    it("rejects non-array referenceImages", async () => {
        const res = await post(app, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: {
                model: "fal-ai/nano-banana/edit",
                referenceImages: "https://files.example.com/a.png",
            },
        });

        expect(res.status).toBe(400);
    });
});

// ── Added coverage ───────────────────────────────────────────────────────────
//
// Everything above covers `chatInputValidationMiddleware`. `inputValidationMiddleware`
// — the `/internal/*` one — had none, despite being the same kind of
// trust-boundary check on a live route.

const buildInternalApp = () => {
    const app = new Hono<HonoEnv>();

    app.use("*", inputValidationMiddleware);
    app.all("*", (c) => c.json({ ok: true }));

    return app;
};

const postInternal = async (path: string, body: unknown) =>
    buildInternalApp().fetch(
        new Request(`http://localhost${path}`, {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json" },
            method: "POST",
        }),
    );

describe("inputValidationMiddleware — /internal/*", () => {
    it("rejects a model ID containing characters outside the allowed set", async () => {
        const res = await postInternal("/internal/generate", { modelId: "gpt-4o; drop table" });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid model ID" });
    });

    it("accepts the punctuation real model IDs use", async () => {
        const res = await postInternal("/internal/generate", { modelId: "openai/gpt-4o-mini:free@v1.2" });

        expect(res.status).toBe(200);
    });

    it("rejects an over-long model ID", async () => {
        const res = await postInternal("/internal/generate", { modelId: "a".repeat(201) });

        expect(res.status).toBe(400);
    });

    it("rejects a system prompt over 4000 characters", async () => {
        const res = await postInternal("/internal/generate", { system: "a".repeat(4001) });

        expect(res.status).toBe(400);
    });

    it("sums message content toward the prompt limit rather than checking each in isolation", async () => {
        // Each message is well under the cap; together they exceed it. Checking
        // per-message instead of cumulatively would let this straight through.
        const res = await postInternal("/internal/generate", {
            messages: Array.from({ length: 3 }, () => {
                return { content: "a".repeat(40_000), role: "user" };
            }),
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Prompt exceeds maximum allowed length" });
    });

    it("counts text parts inside array content toward the same limit", async () => {
        const res = await postInternal("/internal/generate", {
            messages: [{ content: [{ text: "a".repeat(100_001), type: "text" }], role: "user" }],
        });

        expect(res.status).toBe(400);
    });

    it("ignores paths outside /internal/", async () => {
        const res = await postInternal("/v1/chat", { modelId: "not a valid id!!" });

        expect(res.status).toBe(200);
    });

    it("passes an unparseable body downstream instead of rejecting it here", async () => {
        const res = await buildInternalApp().fetch(
            new Request("http://localhost/internal/generate", {
                body: "not json",
                headers: { "Content-Type": "application/json" },
                method: "POST",
            }),
        );

        expect(res.status).toBe(200);
    });
});

describe("chatInputValidationMiddleware — shapes the cases above do not reach", () => {
    const app = buildApp("/v1/chat");

    it('allows the literal "default" thread id', async () => {
        const res = await post(app, "/v1/chat", { model: "gpt-4o-mini", threadId: "default" });

        expect(res.status).toBe(200);
    });

    it("names the offending file id", async () => {
        const res = await post(app, "/v1/chat", { fileIds: ["ok_1", "bad id!"], model: "gpt-4o-mini" });

        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain("bad id!");
    });

    it("rejects an array as cinemaSettings", async () => {
        const res = await post(app, "/v1/chat", { cinemaSettings: [], model: "gpt-4o-mini" });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid cinemaSettings format" });
    });

    it("rejects a non-string referenceImages entry", async () => {
        const res = await post(app, "/v1/chat", { model: "gpt-4o-mini", referenceImages: [42] });

        expect(res.status).toBe(400);
    });
});

describe("chatInputValidationMiddleware — referenceIds", () => {
    const chatApp = buildApp("/v1/chat");
    const mediaApp = buildApp("/v1/chat/media");
    const validMessageId = "k57abcd1234efgh5678ijklmn90";
    const withIds = (referenceIds: unknown) => {
        return { model: "gpt-4o-mini", referenceIds };
    };

    it("accepts a vault row's id and an image of the chat's own messages, in any mix", async () => {
        for (const referenceIds of [["file:abc"], ["doc:a-b_c"], ["msg:k57abc:0"], ["msg:k57abc:12", "file:abc", "msg:k57abc:123"]]) {
            const res = await post(chatApp, "/v1/chat", withIds(referenceIds));

            expect(res.status).toBe(200);
        }
    });

    it("accepts the same ids in a media request's streamingConfig", async () => {
        const res = await post(mediaApp, "/v1/chat/media", {
            messageId: validMessageId,
            streamingConfig: {
                contentType: "image",
                model: "gpt-image-1",
                referenceIds: ["msg:k57abc:1"],
                referenceImages: ["https://files.example.com/a.png"],
            },
        });

        expect(res.status).toBe(200);
    });

    it.each([
        "msg:x",
        "msg:x:-1",
        "msg:x:1234",
        "msg::1",
        "msg:x:1:2",
        "MSG:x:1",
        "msg:x:1.5",
        "msg:x:",
        "msg:x y:1",
        "msg:x:+1",
        "msg:x:１",
        "file:",
        "other:x",
        "x",
    ])("refuses %s", async (id) => {
        const res = await post(chatApp, "/v1/chat", withIds([id]));

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid referenceIds format" });
    });

    it("refuses an id longer than the backend takes, a non-string and a non-array", async () => {
        for (const referenceIds of [[`msg:${"a".repeat(130)}:0`], [42], "msg:x:1", { 0: "msg:x:1" }]) {
            const res = await post(chatApp, "/v1/chat", withIds(referenceIds));

            expect(res.status).toBe(400);
        }
    });

    it("still caps the list: the most any model takes passes, one more does not", async () => {
        const ids = (count: number) => Array.from({ length: count }, (_, position) => `msg:k57abc:${position}`);

        const atCap = await post(chatApp, "/v1/chat", withIds(ids(REFERENCE_MEDIA_CAPS.images)));
        const overCap = await post(chatApp, "/v1/chat", withIds(ids(REFERENCE_MEDIA_CAPS.images + 1)));

        expect(atCap.status).toBe(200);
        expect(overCap.status).toBe(400);
    });
});

/**
 * The prompt routes post no `model`: the backend picks the optimizer's model from the person's settings. The web's own bodies, to the real
 * middleware on the real paths, must pass it, and the checks that do apply to them must still hold.
 */
describe("chatInputValidationMiddleware — the prompt routes that name no model", () => {
    const threadId = "k17abcd1234efgh5678ijklmn90";
    const BODIES = [
        ["/v1/chat/improve-prompt", { improvementInstructions: "shorter", prompt: "a cat", style: "image", threadId }],
        ["/v1/chat/improve-prompt", { prompt: "a cat" }],
        ["/v1/chat/optimize-system-prompt", { modelId: "gpt-4o", prompt: "be nice", style: "analytical", threadId }],
        ["/v1/chat/iterate-prompt", { iterateInput: "more", lastOptimizedPrompt: "a cat", mode: "user", threadId }],
        ["/v1/prompts/optimize", { content: "a cat", improvementInstructions: "shorter" }],
    ] as const;

    it.each(BODIES)("passes the web's own body for %s", async (path, body) => {
        const res = await post(buildApp(path), path, body);

        expect(res.status).toBe(200);
    });

    it("still checks the prompt's length, the thread id and the style on them", async () => {
        const app = buildApp("/v1/chat/improve-prompt");
        const send = async (body: unknown) => await post(app, "/v1/chat/improve-prompt", body);
        const tooLong = await send({ prompt: "x".repeat(100_001) });
        const badThread = await send({ prompt: "a", threadId: "bad id!" });
        const badStyle = await send({ prompt: "a", style: "not-a-style" });
        const imageStyle = await send({ prompt: "a", style: "image" });

        expect(tooLong.status).toBe(400);
        expect(badThread.status).toBe(400);
        expect(badStyle.status).toBe(400);
        expect(await badStyle.json()).toEqual({ error: "Invalid optimizer style" });
        expect(imageStyle.status).toBe(200);
    });

    it("checks a style of the system optimizer against ITS list, not the user list", async () => {
        const res = await post(buildApp("/v1/chat/optimize-system-prompt"), "/v1/chat/optimize-system-prompt", { prompt: "a", style: "image" });

        expect(res.status).toBe(400);
    });

    it("still checks a model one of them does send", async () => {
        const res = await post(buildApp("/v1/chat/improve-prompt"), "/v1/chat/improve-prompt", { model: "bad model!", prompt: "a" });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid model ID" });
    });

    it("still requires a model on every other chat route", async () => {
        const res = await post(buildApp("/v1/chat/start"), "/v1/chat/start", { prompt: "a" });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Invalid model ID" });
    });
});
