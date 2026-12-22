/* eslint-disable unicorn/no-await-expression-member */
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

const queue = vi.hoisted(() => {
    return { enqueue: vi.fn(async (..._args: unknown[]) => undefined) };
});

vi.mock("../lib/job-queue", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/job-queue")>()), enqueueJob: queue.enqueue };
});

const REFUSAL_ROW = "chat_media_refusal:failMediaPrompt";

/** The calls a run's charge (and anything else a run costs) makes: not the failed reply a refusal leaves for its prompt (`chat/media-refusal.ts`). */
const chargingCalls = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls.filter(([reference]) => (reference as { __lunoraRef?: string })?.__lunoraRef !== REFUSAL_ROW);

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
        // The stubbed charge refuses, so a call that passes the check stops at the daily limit; the failed reply of a refusal is written.
        runMutation = vi.fn(async (reference: { __lunoraRef?: string }) => (reference?.__lunoraRef === REFUSAL_ROW ? true : { ok: false }));
        runQuery = vi.fn();
    });

    it("refuses a flagged prompt with the text path's 400, charging and querying nothing further", async () => {
        runAction.mockResolvedValueOnce({ message: "Not allowed.", verdict: "flagged" });

        const response = await call();

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "BANNED_CONTENT", message: "Not allowed.", replySaved: true });
        expect(chargingCalls(runMutation)).toEqual([]);
        expect(runQuery).toHaveBeenCalledTimes(2);
    });

    it("refuses a flagged negative prompt the same way", async () => {
        runAction.mockResolvedValueOnce({ verdict: "flagged" });

        const response = await call({ negativePrompt: "damn" });

        expect(response.status).toBe(400);
        expect(runAction).toHaveBeenCalledWith(expect.anything(), { texts: ["a cat", "damn"] });
        expect(chargingCalls(runMutation)).toEqual([]);
    });

    it("refuses before the references are resolved, so a flagged prompt never takes their claims", async () => {
        runAction.mockResolvedValueOnce({ verdict: "flagged" });

        const response = await call({ referenceIds: ["msg:k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0"], referenceImages: ["https://x.test/a.png"] });

        expect(response.status).toBe(400);
        expect(runQuery).toHaveBeenCalledTimes(2);
        expect(chargingCalls(runMutation)).toEqual([]);
    });

    it("fails closed when the check cannot be made: a retryable 503 and no charge", async () => {
        runAction.mockResolvedValueOnce({ verdict: "unavailable" });

        const response = await call();

        expect(response.status).toBe(503);
        expect(response.headers.get("Retry-After")).not.toBeNull();
        expect(await response.json()).toMatchObject({ error: "PROMPT_CHECK_UNAVAILABLE" });
        expect(chargingCalls(runMutation)).toEqual([]);
    });

    it("fails closed when the action itself fails", async () => {
        runAction.mockRejectedValueOnce(new Error("action failed"));

        const response = await call();

        expect(response.status).toBe(503);
        expect(chargingCalls(runMutation)).toEqual([]);
    });

    it("goes on to the daily charge for a clean prompt, having asked about exactly its text", async () => {
        const response = await call({ negativePrompt: "blurry" });

        expect(runAction).toHaveBeenCalledOnce();
        expect(runAction).toHaveBeenCalledWith(expect.anything(), { texts: ["a cat", "blurry"] });
        expect(await response.json()).toMatchObject({ error: "DAILY_IMAGE_LIMIT_REACHED" });
        expect(chargingCalls(runMutation)).toHaveLength(1);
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

describe("/chat/media: a refusal after the prompt was saved leaves the prompt's failed reply", () => {
    let runAction: ReturnType<typeof vi.fn>;
    let runMutation: ReturnType<typeof vi.fn>;
    let runQuery: ReturnType<typeof vi.fn>;
    let wrote: boolean;

    const call = async (streamingConfig?: Record<string, unknown>, ...more: unknown[]) => {
        runQuery.mockReset();
        runQuery.mockResolvedValueOnce([{ _id: MESSAGE_ID, text: "a cat", threadId: THREAD_ID, userId: USER }]);
        runQuery.mockResolvedValueOnce({ outcome: "ok", ownerId: USER });

        for (const answer of more) {
            runQuery.mockResolvedValueOnce(answer);
        }

        return await mediaGenerationHttpAction({ runAction, runMutation, runQuery } as never, post(streamingConfig));
    };
    const refusals = () => runMutation.mock.calls.filter(([reference]) => (reference as { __lunoraRef?: string })?.__lunoraRef === REFUSAL_ROW);

    beforeEach(() => {
        currentUser.value = { _id: USER, isAnonymous: false };
        wrote = true;
        runAction = vi.fn(async () => {
            return { verdict: "clean" };
        });
        runMutation = vi.fn(async (reference: { __lunoraRef?: string }) => (reference?.__lunoraRef === REFUSAL_ROW ? wrote : { ok: false }));
        runQuery = vi.fn();
    });

    it("writes it for the daily limit, with the reason and the prompt's own ids, and says so in the answer so the web shows no second error", async () => {
        const response = await call();

        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: "DAILY_IMAGE_LIMIT_REACHED", replySaved: true });
        expect(refusals()).toHaveLength(1);
        expect(refusals()[0]?.[1]).toEqual({
            error: "You've reached your daily image generation limit.",
            label: "Image",
            model: "fal-ai/flux/schnell",
            promptMessageId: MESSAGE_ID,
            threadId: THREAD_ID,
        });
    });

    it("writes it for a prompt the safety screen flags, and for one it cannot screen, retryably", async () => {
        runAction.mockResolvedValueOnce({ message: "Not allowed.", verdict: "flagged" });
        expect(await (await call()).json()).toMatchObject({ error: "BANNED_CONTENT", replySaved: true });

        runAction.mockResolvedValueOnce({ verdict: "unavailable" });
        const unavailable = await call();

        expect(unavailable.status).toBe(503);
        expect(unavailable.headers.get("Retry-After")).not.toBeNull();
        expect(await unavailable.json()).toMatchObject({ error: "PROMPT_CHECK_UNAVAILABLE", replySaved: true });
        expect(refusals()).toHaveLength(2);
        expect(refusals()[0]?.[1]).toMatchObject({ error: "Not allowed." });
    });

    it("writes it for a reference the server refuses, with the 404 the web shows", async () => {
        // The resolver's own answer for an image that is gone.
        const response = await call(
            { referenceIds: ["msg:k58a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0"], referenceImages: ["https://x.test/a.png"] },
            { keys: [], refused: true },
        );

        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "File not found", replySaved: true });
        expect(refusals()).toHaveLength(1);
    });

    it("does not say a reply was saved when none was (the prompt already had one, or the write failed): the web keeps its own error", async () => {
        wrote = false;
        expect(await (await call()).json()).not.toHaveProperty("replySaved");

        runMutation.mockImplementation(async (reference: { __lunoraRef?: string }) => {
            if (reference?.__lunoraRef === REFUSAL_ROW) {
                throw new Error("the write failed");
            }

            return { ok: false };
        });

        const failed = await call();

        expect(failed.status).toBe(403);
        expect(await failed.json()).not.toHaveProperty("replySaved");
    });

    it("writes nothing for a refusal that comes before the prompt could be this caller's: a denied or locked write, a stranger's prompt", async () => {
        runQuery.mockReset();
        runQuery.mockResolvedValueOnce([{ _id: MESSAGE_ID, text: "a cat", threadId: THREAD_ID, userId: "someone-else" }]);
        runQuery.mockResolvedValueOnce({ outcome: "ok", ownerId: "owner-2" });

        const stranger = await mediaGenerationHttpAction({ runAction, runMutation, runQuery } as never, post());

        expect(stranger.status).toBe(403);

        runQuery.mockReset();
        runQuery.mockResolvedValueOnce([{ _id: MESSAGE_ID, text: "a cat", threadId: THREAD_ID, userId: USER }]);
        runQuery.mockResolvedValueOnce({ outcome: "denied" });

        expect((await mediaGenerationHttpAction({ runAction, runMutation, runQuery } as never, post())).status).toBe(403);
        expect(refusals()).toEqual([]);
    });

    it("gives the charge back at once and fails the prompt when the queue takes no job", async () => {
        runMutation.mockImplementation(async (reference: { __lunoraRef?: string }) =>
            reference?.__lunoraRef === REFUSAL_ROW ? true : { ok: true, windowStart: 1000 },
        );
        queue.enqueue.mockRejectedValueOnce(new Error("queue down"));

        const response = await call();

        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: "MEDIA_QUEUE_UNAVAILABLE", replySaved: true });
        expect(refusals()).toHaveLength(1);
        expect(runMutation.mock.calls.map(([reference]) => (reference as { __lunoraRef?: string })?.__lunoraRef)).toEqual([
            "lib_rate_limiter_mutations:applyRateLimit",
            "chat_daily_charge:refundDailyCharge",
            REFUSAL_ROW,
        ]);
    });
});
