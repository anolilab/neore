/**
 * A summary the utility model wrote reaches here with the author's terms restored (the call's model does that). In a thread others can
 * read it is kept masked with the author's terms, since their runs read it and mask only with their own; in a private thread, or for an
 * author with no terms, it is kept as written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSensitiveTermMask } from "../chat/lib/sensitive-terms";

const { generateText, sharedMask } = vi.hoisted(() => {
    return { generateText: vi.fn(), sharedMask: vi.fn() };
});

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
// The thread's space is not what these tests are about: a personal one, so no organization's model list is read.
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});
vi.mock("../chat/lib/sensitive-terms-read", () => {
    return { withUserSensitiveTerms: async (_ctx: unknown, _userId: unknown, model: unknown) => model };
});
vi.mock("../chat/lib/shared-thread-mask", () => {
    return { sharedBatchMaskFor: sharedMask };
});

const { summariseTranscript } = await import("./thread-summaries");

const held = vi.hoisted(() => {
    return { value: true };
});
const ctx = { log: { event: vi.fn() }, runQuery: async () => held.value } as never;
const args = { claimedAt: Date.now(), previous: undefined, threadId: "thread-1" as never, transcript: "user: hi", userId: "author" };

beforeEach(() => {
    held.value = true;
    generateText.mockReset();
    sharedMask.mockReset();
    generateText.mockResolvedValue({ text: "The user writes to Anna Müller.", usage: { inputTokens: 1, outputTokens: 1 } });
});

describe(summariseTranscript, () => {
    it("keeps the summary masked with the author's terms in a shared thread", async () => {
        sharedMask.mockResolvedValue({ mask: createSensitiveTermMask([{ id: "0a1b2c3d", term: "Anna Müller" }]), owner: "author" });

        const summary = await summariseTranscript(ctx, args);

        expect(summary).not.toContain("Anna");
        expect(summary).toContain("0a1b2c3d");
        expect(sharedMask).toHaveBeenCalledWith(ctx, "thread-1", "author");
    });

    it("keeps another person's placeholder in the model's output as it is", async () => {
        sharedMask.mockResolvedValue({ mask: createSensitiveTermMask([{ id: "0a1b2c3d", term: "Anna Müller" }]), owner: "author" });
        generateText.mockResolvedValue({ text: "Anna Müller asked about ⟦N99999999⟧.", usage: { inputTokens: 1, outputTokens: 1 } });

        expect(await summariseTranscript(ctx, args)).toBe("⟦N0a1b2c3d⟧ asked about ⟦N99999999⟧.");
    });

    it("keeps the summary as written in a private thread or for an author with no terms", async () => {
        sharedMask.mockResolvedValue(undefined);

        expect(await summariseTranscript(ctx, args)).toBe("The user writes to Anna Müller.");
    });
});

describe("the call's time and claim", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("is not sent when its claim has too little time left to cover it", async () => {
        vi.useFakeTimers();

        // A claim of 3 minutes taken 170 seconds ago: what is left is less than the margin before it lapses.
        await expect(summariseTranscript(ctx, { ...args, claimedAt: Date.now() - 170_000 })).rejects.toThrow("too little time");
        expect(generateText).not.toHaveBeenCalled();
    });

    it("is not sent once its claim has been cancelled", async () => {
        held.value = false;

        await expect(summariseTranscript(ctx, args)).rejects.toThrow("closed to model requests");
        expect(generateText).not.toHaveBeenCalled();
    });

    it("is cut off before the claim lapses, and never later than its own limit", async () => {
        vi.useFakeTimers();
        generateText.mockImplementation(
            async ({ abortSignal }: { abortSignal: AbortSignal }) =>
                await new Promise((_resolve, reject) => {
                    abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
                }),
        );

        // Taken two minutes ago: 40 seconds remain before the margin of a 3-minute claim, less than the 60 s limit.
        const late = summariseTranscript(ctx, { ...args, claimedAt: Date.now() - 120_000 }).catch((error: unknown) => error);

        await vi.advanceTimersByTimeAsync(39_000);
        expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(true);
        await expect(late).resolves.toMatchObject({ name: "TimeoutError" });

        generateText.mockClear();

        // A fresh claim: the call's own limit of a minute ends it, well before the claim's 3 minutes.
        const fresh = summariseTranscript(ctx, { ...args, claimedAt: Date.now() }).catch((error: unknown) => error);

        await vi.advanceTimersByTimeAsync(59_000);
        expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(true);
        await expect(fresh).resolves.toMatchObject({ name: "TimeoutError" });
    });
});
