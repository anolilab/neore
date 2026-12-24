import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import type { HonoEnv } from "../env.js";
import { chatRouter, MAX_FORWARDED_BODY_BYTES } from "../routes/v1/chat.js";

const app = new Hono<HonoEnv>();

app.route("/", chatRouter);
// Stands in for the completions router, mounted after the chat router with its own, larger limit.
app.post("/v1/chat/completions", async (c) => {
    const body = await c.req.text();

    return c.text(String(body.length));
});

const post = async (path: string, body: BodyInit) => {
    const request = new Request(`http://localhost${path}`, {
        body,
        duplex: "half",
        headers: { "Content-Type": "application/json" },
        method: "POST",
    } as RequestInit);

    return await app.fetch(request, {});
};

const edit = (text: string) => JSON.stringify({ content: [{ text, type: "text" }], messageId: "m1", model: "openai/gpt" });

describe("chat forwarding body limit", () => {
    it("lets a very large edit through to the handler", async () => {
        // Two million characters, a whole database row's worth.
        const res = await post("/v1/chat/edit", edit("a".repeat(2_000_000)));

        // Refused by the handler for the missing token, so it passed the limit.
        expect(res.status).toBe(401);
    });

    it.each(["/v1/chat", "/v1/chat/media", "/v1/chat/edit", "/v1/chat/improve-prompt", "/v1/prompts/optimize"])(
        "answers 413 past the cap on %s",
        async (path) => {
            const res = await post(path, edit("a".repeat(MAX_FORWARDED_BODY_BYTES)));

            expect(res.status).toBe(413);
        },
    );

    it("counts a body that declares no length", async () => {
        const chunk = new Uint8Array(1024 * 1024).fill(97);
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                sent += 1;

                if (sent > 9) {
                    controller.close();
                } else {
                    controller.enqueue(chunk);
                }
            },
        });

        const res = await post("/v1/chat", body);

        expect(res.status).toBe(413);
    });

    it("leaves /v1/chat/completions to its own limit", async () => {
        const res = await post("/v1/chat/completions", edit("a".repeat(MAX_FORWARDED_BODY_BYTES)));

        expect(res.status).not.toBe(413);
    });
});
