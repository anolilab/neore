import { REFERENCE_MEDIA_CAPS } from "@neore/ai/models";
import type { HttpActionCtx } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ATTACHED_FILES } from "../agent/file-attach-claim";
import { withBodyLimit } from "../lib/http-shard";
import signRequest from "../lib/sign-request";
import { MAX_LENGTH } from "../lib/validators";
import { GOAL_TEXT_MAX } from "./goals/shared";
import { chatStartHttpAction, mediaGenerationHttpAction } from "./http";
import { MAX_CHAT_SEND_BODY_BYTES } from "./lib/body-limits";
import { PAGE_CONTEXT_LIMITS } from "./lib/page-context";

const SECRET = "test-signing-secret";
const URL_START = "https://backend.test/chat/start";

const signedRequest = async (body: string): Promise<Request> => {
    const headers = await signRequest("POST", URL_START, new TextEncoder().encode(body).buffer as ArrayBuffer, SECRET);

    return new Request(URL_START, { body, headers, method: "POST" });
};

// Signed out: a request that passes every check on its body stops at the sign-in, before any of the chat stack runs.
const context = { auth: { getIdentity: async () => null } } as unknown as HttpActionCtx;

const references = Array.from({ length: REFERENCE_MEDIA_CAPS.images }, () => `data:image/png;base64,${"A".repeat(MAX_LENGTH.document - 22)}`);
const referenceIds = references.map((_, index) => `doc:reference-${String(index)}`);

/** Every `~` is sent as `\u0061`: six bytes on the wire for one character, JSON's worst case. */
const filled = (length: number): string => "~".repeat(length);
const escaped = (value: unknown): string => JSON.stringify(value).replaceAll("~", String.raw`\u0061`);

describe("the body limit of a chat send", () => {
    beforeEach(() => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", SECRET);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("accepts a /chat/start with every large field at its limit", async () => {
        const body = escaped({
            clientMessageId: "c".repeat(128),
            customSystemPrompt: filled(4000),
            fileIds: Array.from({ length: MAX_ATTACHED_FILES }, () => "f".repeat(36)),
            goal: { text: filled(GOAL_TEXT_MAX) },
            model: "m",
            negativePrompt: filled(100_000),
            pageContext: {
                selection: filled(PAGE_CONTEXT_LIMITS.selection),
                text: filled(PAGE_CONTEXT_LIMITS.text),
                title: filled(PAGE_CONTEXT_LIMITS.title),
                url: `https://example.com/${"a".repeat(PAGE_CONTEXT_LIMITS.url - 20)}`,
            },
            prompt: filled(100_000),
            referenceIds,
            referenceImages: references,
        });

        const response = await chatStartHttpAction(context, await signedRequest(body));

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toStrictEqual({ error: "Not authenticated" });
    });

    it("answers 413 for a /chat/start past the cap", async () => {
        const response = await chatStartHttpAction(context, await signedRequest("x".repeat(MAX_CHAT_SEND_BODY_BYTES + 1)));

        expect(response.status).toBe(413);
    });

    it("accepts a /chat/media carrying the same references", async () => {
        const body = escaped({
            messageId: "message-1",
            streamingConfig: { contentType: "image", model: "m", negativePrompt: filled(100_000), referenceIds, referenceImages: references },
        });
        const route = withBodyLimit(MAX_CHAT_SEND_BODY_BYTES, mediaGenerationHttpAction);

        // Past the wrapper's sign-in check, with no profile behind the id: the handler's own sign-in refuses it.
        const unknownUser = { auth: { getIdentity: async () => null, userId: "user-1" }, runQuery: async () => null } as unknown as HttpActionCtx;
        const response = await route(unknownUser, new Request("https://backend.test/chat/media", { body, method: "POST" }));

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toStrictEqual({ error: "Not authenticated" });
    });
});
