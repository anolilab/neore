/**
 * `POST /internal/content-safety` — the backend asks the gateway's own prompt check about text that never goes through a model call
 * (an image, video or speech prompt, which the provider's client receives directly). The route is the middleware plus an empty answer:
 * 204 for clean text, the middleware's 400 `BANNED_CONTENT` for a flagged one, and only the binding's own caller is let in.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import type { HonoEnv } from "../env.js";
import { asBindingCallerEnv } from "../lib/binding-caller.js";
import { contentSafetyRouter } from "../routes/internal/content-safety.js";

// The mildest term the dictionary flags (as in content-safety.test.ts).
const BANNED = "damn";

const app = new Hono<HonoEnv>().route("/", contentSafetyRouter);

const post = (body: unknown) =>
    new Request("http://localhost/internal/content-safety", {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
        method: "POST",
    });

const asBackend = (body: unknown) => app.fetch(post(body), asBindingCallerEnv({}) as never);

const user = (content: string) => {
    return { content, role: "user" };
};

describe("POST /internal/content-safety", () => {
    it("answers 204 with no body for a clean prompt", async () => {
        const res = await asBackend({ messages: [user("a cat on a windowsill, golden hour")] });

        expect(res.status).toBe(204);
        expect(await res.text()).toBe("");
    });

    it("answers 400 BANNED_CONTENT for a flagged prompt, without echoing the matched word", async () => {
        const res = await asBackend({ messages: [user(`a cat that says ${BANNED}`)] });
        const text = await res.text();

        expect(res.status).toBe(400);
        expect((JSON.parse(text) as { error: string }).error).toBe("BANNED_CONTENT");
        expect(text).not.toContain(BANNED);
    });

    it("scans every user message, so a flagged negative prompt sent as the second one is refused", async () => {
        const res = await asBackend({ messages: [user("a cat"), user(`no ${BANNED}`)] });

        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe("BANNED_CONTENT");
    });

    it("does not read a non-user message (nothing here is the person's own text)", async () => {
        const res = await asBackend({ messages: [user("a cat"), { content: BANNED, role: "assistant" }] });

        expect(res.status).toBe(204);
    });

    it("refuses a body that holds no user text instead of answering 204 for it", async () => {
        for (const body of [{}, { messages: [] }, { messages: "a cat" }, { messages: [{ content: 5, role: "user" }] }, "not json"]) {
            const res = await asBackend(body);

            expect(res.status, JSON.stringify(body)).toBe(400);
        }
    });

    it("answers 404 to a request that did not come through the binding, as the other /internal routes do", async () => {
        const res = await app.fetch(post({ messages: [user("a cat")] }), { NODE_ENV: "production" } as never);

        expect(res.status).toBe(404);
    });

    it("answers 404 to a non-binding caller even for a flagged prompt, so it is no banned-word oracle", async () => {
        const res = await app.fetch(post({ messages: [user(`a cat ${BANNED}`)] }), { NODE_ENV: "production" } as never);

        expect(res.status).toBe(404);
    });
});
