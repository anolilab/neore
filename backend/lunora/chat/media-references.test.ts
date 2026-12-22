/**
 * `/chat/media` and its references: a `msg:` reference is resolved by the server alone. A valid one reaches the queued
 * `generateImage` job under a URL the server signed from the stored key, never the client's; a refused one answers 404 before
 * anything is charged or queued; and the other ids keep today's check, without the `msg:` ones in it.
 */
import { REFERENCE_MEDIA_CAPS } from "@neore/ai/models";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mediaGenerationHttpAction } from "./http";

const harness = vi.hoisted(() => {
    return {
        charge: vi.fn(async (..._args: unknown[]) => {
            return { ok: true };
        }),
        enqueue: vi.fn(async (..._args: unknown[]) => undefined),
        user: undefined as Record<string, unknown> | undefined,
    };
});

vi.mock("../auth/lib/helper", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../auth/lib/helper")>()), getCurrentUserInternal: async () => harness.user };
});

vi.mock("../lib/job-queue", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/job-queue")>()), enqueueJob: harness.enqueue };
});

vi.mock("./lib/daily-limit", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/daily-limit")>()), chargeDailyLimit: harness.charge };
});

const ROW_KIND = /^(?:file|doc):/u;
const MESSAGE_ID = "k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const REFERENCED_ID = "k58a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const THREAD_ID = "k17a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const USER = "media-user";
const KEY = "agent-files/aaaa/00000000-0000-4000-8000-000000000001";
const CLIENT_URL = "https://attacker.example.test/not-ours.png";
const SIGNED_URL = "https://files.example.test/signed-from-key.png";

let runQuery: ReturnType<typeof vi.fn>;
let gateQuery: ReturnType<typeof vi.fn>;
let getSignedUrl: ReturnType<typeof vi.fn>;
let messageKeys: { keys: string[]; refused: boolean };

const post = (referenceIds: string[], referenceImages: string[]) =>
    new Request("https://x/chat/media", {
        body: JSON.stringify({
            messageId: MESSAGE_ID,
            streamingConfig: { contentType: "image", model: "fal-ai/flux/schnell", referenceIds, referenceImages },
            threadId: THREAD_ID,
        }),
        method: "POST",
    });

const send = async (referenceIds: string[], referenceImages: string[]) => {
    // The vault check as `reference-gate.ts` answers an id of no kind it knows: refused.
    gateQuery = vi.fn(async (_reference: unknown, args: { referenceIds: string[] }) => {
        return { chatIds: [], refused: args.referenceIds.some((id) => !ROW_KIND.test(id)), storageKeys: [""] };
    });

    const context = {
        forShard: () => {
            return { runQuery: gateQuery };
        },
        // The prompt check of a media send (`lib/media-prompt-safety.ts`): clean here.
        runAction: async () => {
            return { verdict: "clean" };
        },
        runMutation: vi.fn(),
        runQuery,
        storage: { getSignedUrl },
    };

    return await mediaGenerationHttpAction(context as never, post(referenceIds, referenceImages));
};

beforeEach(() => {
    harness.user = { _id: USER, isAnonymous: false };
    harness.charge.mockClear();
    harness.enqueue.mockClear();
    getSignedUrl = vi.fn(async () => SIGNED_URL);
    messageKeys = { keys: [KEY], refused: false };
    runQuery = vi.fn(async (_reference: unknown, args: Record<string, unknown>) => {
        if ("messageIds" in args) {
            return [{ _id: MESSAGE_ID, text: "a cat", threadId: THREAD_ID, userId: USER }];
        }

        if ("level" in args) {
            return { outcome: "ok", ownerId: USER };
        }

        return messageKeys;
    });
});

describe("/chat/media: a message reference", () => {
    it("queues the job with the key's own signed URL, never the client's, and checks no vault row for it", async () => {
        const response = await send([`msg:${REFERENCED_ID}:0`], [CLIENT_URL]);

        expect(response.status).toBe(200);
        expect(runQuery).toHaveBeenCalledWith(expect.anything(), { references: [{ messageId: REFERENCED_ID, partIndex: 0 }], threadId: THREAD_ID });
        expect(getSignedUrl).toHaveBeenCalledWith(KEY, expect.anything());
        expect(gateQuery).not.toHaveBeenCalled();

        const [, job] = harness.enqueue.mock.calls[0] as [unknown, { referenceIds: string[]; referenceImages: string[] }];

        expect(job.referenceIds).toEqual([`msg:${REFERENCED_ID}:0`]);
        expect(job.referenceImages).toEqual([SIGNED_URL]);
        expect(JSON.stringify(job)).not.toContain(CLIENT_URL);
    });

    it("keeps the order of mixed references, and sends only the others to the vault check", async () => {
        messageKeys = { keys: [KEY], refused: false };

        const response = await send(["file:abc", `msg:${REFERENCED_ID}:2`], ["https://files.example.test/own.png", CLIENT_URL]);

        expect(response.status).toBe(200);
        expect(gateQuery).toHaveBeenCalledWith(expect.anything(), {
            referenceIds: ["file:abc"],
            referenceImages: ["https://files.example.test/own.png"],
            userId: USER,
        });

        const [, job] = harness.enqueue.mock.calls[0] as [unknown, { referenceImages: string[] }];

        expect(job.referenceImages).toEqual(["https://files.example.test/own.png", SIGNED_URL]);
    });

    it("answers 404 before charging or queueing when the server refuses it", async () => {
        messageKeys = { keys: [], refused: true };

        const response = await send([`msg:${REFERENCED_ID}:0`], [CLIENT_URL]);

        expect(response.status).toBe(404);
        expect(harness.charge).not.toHaveBeenCalled();
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it("takes the most any model takes, and answers 404 for one more, before reading a row", async () => {
        const ids = (count: number) => Array.from({ length: count }, (_, position) => `msg:${REFERENCED_ID}:${position}`);
        const urls = (count: number) => ids(count).map(() => CLIENT_URL);
        const statusOf = async (count: number): Promise<number> => {
            runQuery.mockClear();
            messageKeys = { keys: ids(count).map(() => KEY), refused: false };

            const response = await send(ids(count), urls(count));

            return response.status;
        };

        await expect(statusOf(REFERENCE_MEDIA_CAPS.images)).resolves.toBe(200);
        await expect(statusOf(REFERENCE_MEDIA_CAPS.images + 1)).resolves.toBe(404);
        expect(runQuery).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ references: expect.anything() }));
    });

    it("answers 404 for a malformed one, or a count that differs, without reading a row", async () => {
        harness.enqueue.mockClear();
        const statusOf = async (ids: string[], images: string[]): Promise<number> => {
            const response = await send(ids, images);

            return response.status;
        };

        for (const id of ["msg:abc:-1", "msg:abc:1.5", "msg::0", "msg:abc", "msg:abc:1234", "MSG:abc:1"]) {
            await expect(statusOf([id], [CLIENT_URL])).resolves.toBe(404);
        }

        await expect(statusOf([`msg:${REFERENCED_ID}:0`, `msg:${REFERENCED_ID}:1`], [CLIENT_URL])).resolves.toBe(404);
        expect(runQuery).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ references: expect.anything() }));
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it("hands the job the receipt of what it charged, as the limiter gave it, so a Stop before the provider's call can return it", async () => {
        const receipt = { count: 1, key: "chat/dailyImage:free", windowStart: 99 };

        harness.charge.mockResolvedValueOnce({ ok: true, receipt, windowStart: 99 } as never);

        const response = await send([`msg:${REFERENCED_ID}:0`], [CLIENT_URL]);

        expect(response.status).toBe(200);

        const [, job] = harness.enqueue.mock.calls[0] as [unknown, { charge?: unknown; requestedAt?: unknown }];

        expect(job.charge).toEqual(receipt);
        expect(job.requestedAt).toEqual(expect.any(Number));
    });

    it("keeps the receipt in the lapse handler's own args too (the claim row's), so a job the queue dropped can give it back, and names the owner", async () => {
        const receipt = { count: 1, key: "chat/dailyImage:free", windowStart: 99 };

        harness.charge.mockResolvedValueOnce({ ok: true, receipt, windowStart: 99 } as never);
        await send([`msg:${REFERENCED_ID}:0`], [CLIENT_URL]);

        const options = (harness.enqueue.mock.calls[0] as [unknown, unknown, { once: { onLapse: { args: Record<string, unknown> }; userId: string } }])[2];

        expect(options.once.onLapse.args).toEqual({ charge: receipt, threadId: THREAD_ID, userId: USER });
        expect(options.once.userId).toBe(USER);

        // Nothing was charged (an admin, a tier with no limit): nothing to give back, and none is carried.
        harness.enqueue.mockClear();
        await send([`msg:${REFERENCED_ID}:0`], [CLIENT_URL]);

        const uncharged = (harness.enqueue.mock.calls[0] as [unknown, unknown, { once: { onLapse: { args: Record<string, unknown> } } }])[2];

        expect(uncharged.once.onLapse.args).toEqual({ threadId: THREAD_ID });
    });

    it("answers 404 for reference ids with no images at all, before charging or queueing (the count does not match)", async () => {
        const response = await send([`msg:${REFERENCED_ID}:0`], []);

        expect(response.status).toBe(404);
        expect(harness.charge).not.toHaveBeenCalled();
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it("answers 404 for the same image named twice, before reading a row, charging or queueing", async () => {
        const id = `msg:${REFERENCED_ID}:0`;
        const response = await send([id, id], [CLIENT_URL, CLIENT_URL]);

        expect(response.status).toBe(404);
        expect(runQuery).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ references: expect.anything() }));
        expect(harness.charge).not.toHaveBeenCalled();
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it("counts a repeat as a refusal at the cap too: the full list of distinct images goes, the same list with its last one repeated does not", async () => {
        const distinct = Array.from({ length: REFERENCE_MEDIA_CAPS.images }, (_, position) => `msg:${REFERENCED_ID}:${position}`);
        const repeated = [...distinct.slice(0, -1), distinct[0] as string];

        messageKeys = { keys: distinct.map(() => KEY), refused: false };

        const full = await send(
            distinct,
            distinct.map(() => CLIENT_URL),
        );

        expect(full.status).toBe(200);
        harness.enqueue.mockClear();

        const withRepeat = await send(
            repeated,
            repeated.map(() => CLIENT_URL),
        );

        expect(withRepeat.status).toBe(404);
        expect(harness.enqueue).not.toHaveBeenCalled();
    });

    it("takes the same position of two different messages as two images", async () => {
        messageKeys = { keys: [KEY, KEY], refused: false };

        const response = await send([`msg:${REFERENCED_ID}:0`, `msg:${MESSAGE_ID}:0`], [CLIENT_URL, CLIENT_URL]);

        expect(response.status).toBe(200);
    });
});
