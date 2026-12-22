/**
 * `/chat/media` checks the saved prompt and the request's negative prompt with the gateway's prompt check before it resolves the
 * references (which take claims) and before it charges the day's units: a flagged prompt is the text path's 400 `BANNED_CONTENT`, a check
 * that cannot be made refuses the call (503, fail closed), and neither charges or queues anything. The route carries its own check rather
 * than trusting `/chat/start` ran first: it is a route of its own, and a regenerate or "Run again" reaches it with a prompt `/chat/start`
 * never saw.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mediaGenerationHttpAction } from "./http";

const currentUser = vi.hoisted(() => {
    return { value: undefined as Record<string, unknown> | undefined };
});

vi.mock("../auth/lib/helper", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/helper")>()),
        getCurrentUserInternal: async () => currentUser.value,
    };
});

const MESSAGE_ID = "k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const THREAD_ID = "k17a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const USER = "user-1";
const PLACEHOLDER = { providerOptions: { neore: { placeholder: true } }, text: "Generate an image", type: "text" };

const post = (streamingConfig: Record<string, unknown> = {}) =>
    new Request("https://x/chat/media", {
        body: JSON.stringify({
            messageId: MESSAGE_ID,
            streamingConfig: { contentType: "image", model: "fal-ai/flux/schnell", ...streamingConfig },
            threadId: THREAD_ID,
        }),
        method: "POST",
    });

describe("/chat/media prompt check", () => {
    let runAction: ReturnType<typeof vi.fn>;
    let runMutation: ReturnType<typeof vi.fn>;
    let runQuery: ReturnType<typeof vi.fn>;

    const call = async (streamingConfig?: Record<string, unknown>, message?: Record<string, unknown>) => {
        runQuery.mockReset();
        // 1: the message. 2: the caller's access.
        runQuery.mockResolvedValueOnce([{ _id: MESSAGE_ID, threadId: THREAD_ID, userId: USER, ...(message ?? { text: "a cat" }) }]);
        runQuery.mockResolvedValueOnce({ outcome: "ok", ownerId: USER });

        return await mediaGenerationHttpAction({ runAction, runMutation, runQuery } as never, post(streamingConfig));
    };

    beforeEach(() => {
        currentUser.value = { _id: USER, isAnonymous: false };
        runAction = vi.fn(async () => {
            return { verdict: "clean" };
        });
        // The stubbed charge refuses, so a call that passes the check stops at the daily limit.
        runMutation = vi.fn(async () => {
            return { ok: false };
        });
        runQuery = vi.fn();
    });

    it("refuses a flagged prompt with the text path's 400, charging and querying nothing further", async () => {
        runAction.mockResolvedValueOnce({ message: "Not allowed.", verdict: "flagged" });

        const response = await call();

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "BANNED_CONTENT", message: "Not allowed." });
        expect(runMutation).not.toHaveBeenCalled();
        expect(runQuery).toHaveBeenCalledTimes(2);
    });

    it("refuses a flagged negative prompt the same way", async () => {
        runAction.mockResolvedValueOnce({ verdict: "flagged" });

        const response = await call({ negativePrompt: "damn" });

        expect(response.status).toBe(400);
        expect(runAction).toHaveBeenCalledWith(expect.anything(), { texts: ["a cat", "damn"] });
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("refuses before the references are resolved, so a flagged prompt never takes their claims", async () => {
        runAction.mockResolvedValueOnce({ verdict: "flagged" });

        const response = await call({ referenceIds: ["msg:k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0"], referenceImages: ["https://x.test/a.png"] });

        expect(response.status).toBe(400);
        expect(runQuery).toHaveBeenCalledTimes(2);
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("fails closed when the check cannot be made: a retryable 503 and no charge", async () => {
        runAction.mockResolvedValueOnce({ verdict: "unavailable" });

        const response = await call();

        expect(response.status).toBe(503);
        expect(response.headers.get("Retry-After")).not.toBeNull();
        expect(await response.json()).toMatchObject({ error: "PROMPT_CHECK_UNAVAILABLE" });
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("fails closed when the action itself fails", async () => {
        runAction.mockRejectedValueOnce(new Error("action failed"));

        const response = await call();

        expect(response.status).toBe(503);
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("goes on to the daily charge for a clean prompt, having asked about exactly its text", async () => {
        const response = await call({ negativePrompt: "blurry" });

        expect(runAction).toHaveBeenCalledOnce();
        expect(runAction).toHaveBeenCalledWith(expect.anything(), { texts: ["a cat", "blurry"] });
        expect(await response.json()).toMatchObject({ error: "DAILY_IMAGE_LIMIT_REACHED" });
        expect(runMutation).toHaveBeenCalledOnce();
    });

    it("asks nothing for the placeholder of an image sent with no prompt", async () => {
        const response = await call({}, { message: { content: [PLACEHOLDER], role: "user" }, text: "Generate an image" });

        expect(runAction).not.toHaveBeenCalled();
        expect(await response.json()).toMatchObject({ error: "DAILY_IMAGE_LIMIT_REACHED" });
    });

    it("screens every media kind the route serves", async () => {
        for (const contentType of ["image", "video", "audio"]) {
            runAction.mockResolvedValueOnce({ verdict: "flagged" });

            const response = await call({ contentType });

            expect(response.status, contentType).toBe(400);
        }
    });

    it("asks nothing of a guest, who is refused before any paid call", async () => {
        currentUser.value = { _id: USER, isAnonymous: true };

        const response = await call();

        expect(response.status).toBe(403);
        expect(runAction).not.toHaveBeenCalled();
    });
});
