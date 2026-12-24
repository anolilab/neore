import type { HttpActionCtx } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hmacSha256Hex, sha256Hex } from "../lib/crypto";
import { chatStartHttpAction, MAX_CHAT_START_BODY_BYTES } from "./http";
import { PAGE_CONTEXT_LIMITS } from "./lib/page-context";

const SECRET = "test-signing-secret";

const signedRequest = async (body: string): Promise<Request> => {
    const timestamp = Date.now().toString();
    const bodyHash = await sha256Hex(new TextEncoder().encode(body));
    const signature = await hmacSha256Hex(SECRET, `POST\n/chat/start\n${timestamp}\n${bodyHash}`);

    return new Request("https://backend.test/chat/start", { body, headers: { "X-Signature": signature, "X-Timestamp": timestamp }, method: "POST" });
};

const context = {} as HttpActionCtx;

describe("/chat/start body limit", () => {
    beforeEach(() => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", SECRET);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("reads a send with every text field at its limit, escaped", async () => {
        // Six bytes on the wire for each character is JSON's worst case: every `~` below is sent as `\u0061`.
        const filled = (length: number) => "~".repeat(length);
        const body = JSON.stringify({
            customSystemPrompt: filled(4000),
            // Not a valid id: the send is refused right after the body is read and parsed, before any of the chat stack runs.
            guestMessageId: "not valid",
            model: "m",
            negativePrompt: filled(100_000),
            pageContext: {
                selection: filled(PAGE_CONTEXT_LIMITS.selection),
                text: filled(PAGE_CONTEXT_LIMITS.text),
                title: filled(PAGE_CONTEXT_LIMITS.title),
                url: `https://example.com/${"a".repeat(PAGE_CONTEXT_LIMITS.url - 20)}`,
            },
            prompt: filled(100_000),
        }).replaceAll("~", String.raw`\u0061`);

        const response = await chatStartHttpAction(context, await signedRequest(body));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ error: "Invalid guestMessageId" });
    });

    it("answers 413 for a body past the cap, even when signed", async () => {
        const response = await chatStartHttpAction(context, await signedRequest("x".repeat(MAX_CHAT_START_BODY_BYTES + 1)));

        expect(response.status).toBe(413);
    });
});
