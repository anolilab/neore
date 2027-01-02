/**
 * The switch summary carries the thread owner's history, so a collaborator's switch must honour BOTH users'
 * model filter rules, not only the caller's.
 */
import { DEFAULT_MEMORY_EXTRACTION_MODEL } from "@neore/ai/constants";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { summariseWith } from "./agent-switch";
import { MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE } from "./lib/model-filter-rules";

const generateText = vi.hoisted(() => vi.fn());

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
vi.mock("@neore/ai/providers", async () => {
    const { MODEL_REGISTRY } = await import("@neore/ai/models");

    return { buildAgents: () => Object.fromEntries(MODEL_REGISTRY.map((model) => [model.id, { chat: { modelId: model.id } }])) };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const rulesByUser: Record<string, object> = {};
const claim = vi.hoisted(() => {
    return { held: true };
});
const owner = "owner-1";
const caller = "caller-1";

const ctx = {
    runQuery: vi.fn(async (reference: unknown, args: { userId?: string }) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("getThreadInternal")) {
            return { userId: owner };
        }

        if (name.includes("claimHeld")) {
            return claim.held;
        }

        if (name.includes("getUserRunPlanQuery")) {
            return { isAdmin: false, plan: null };
        }

        return { modelFilterRules: rulesByUser[args.userId ?? ""] ?? {} };
    }),
} as never;

const older = [{ role: "user", text: "hello" }] as never;

beforeEach(() => {
    claim.held = true;
    generateText.mockReset();
    generateText.mockResolvedValue({ text: "A summary." });

    for (const key of Object.keys(rulesByUser)) {
        delete rulesByUser[key];
    }
});

afterEach(() => {
    vi.useRealTimers();
});

describe("summariseWith", () => {
    it("uses the default utility model when neither user restricts it", async () => {
        await summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now());

        expect(generateText.mock.calls[0]![0].model.modelId).toBe(DEFAULT_MEMORY_EXTRACTION_MODEL);
    });

    it("does not summarise the owner's history on a model the owner forbids, though the caller allows it", async () => {
        rulesByUser[owner] = { blockedModels: [DEFAULT_MEMORY_EXTRACTION_MODEL] };

        await summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now());

        expect(generateText).toHaveBeenCalledOnce();
        expect(generateText.mock.calls[0]![0].model.modelId).not.toBe(DEFAULT_MEMORY_EXTRACTION_MODEL);
    });

    it("answers a readable BAD_REQUEST, not an internal error, when the rules allow no model", async () => {
        rulesByUser[caller] = { allowedModels: ["some/other-model"] };

        await expect(summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now())).rejects.toMatchObject({
            code: "BAD_REQUEST",
        });
        expect(generateText).not.toHaveBeenCalled();
    });

    it("answers a readable BAD_REQUEST when the settings could not be read", async () => {
        const failing = {
            runQuery: vi.fn(async (reference: unknown) => {
                if (String(reference).includes("getThreadInternal") || JSON.stringify(reference).includes("getThreadInternal")) {
                    return { userId: owner };
                }

                return { readFailed: true };
            }),
        } as never;

        await expect(summariseWith(failing, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now())).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE,
        });
    });

    it("makes no call once the claim of the summary was cancelled: a chat that closed is not sent", async () => {
        claim.held = false;

        await expect(summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now())).rejects.toMatchObject({
            code: "INTERNAL_SERVER_ERROR",
        });
        expect(generateText).not.toHaveBeenCalled();
    });

    it("makes no call when the claim has too little time left", async () => {
        await expect(summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now() - 110_000)).rejects.toMatchObject({
            code: "INTERNAL_SERVER_ERROR",
        });
        expect(generateText).not.toHaveBeenCalled();
    });

    it("cuts a call off before its claim lapses: the switch fails as a summary that could not be made, and stays as it was", async () => {
        vi.useFakeTimers();
        generateText.mockImplementation(
            async ({ abortSignal }: { abortSignal: AbortSignal }) =>
                await new Promise((_resolve, reject) => {
                    abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
                }),
        );

        // Taken a minute ago: 40 seconds remain before the margin of a 2-minute claim, less than the call's own minute.
        const outcome = summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now() - 60_000).catch(
            (error: unknown) => error,
        );

        await vi.advanceTimersByTimeAsync(39_000);
        expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(2000);
        await expect(outcome).resolves.toMatchObject({ code: "INTERNAL_SERVER_ERROR", data: { code: "AGENT_SWITCH_SUMMARY_FAILED" } });
    });

    it("gives the call a signal that ends it before the claim lapses", async () => {
        await summariseWith(ctx, { threadId: "thread-1", userId: caller })(older, false, undefined, Date.now());

        expect(generateText.mock.calls[0]![0].abortSignal).toBeInstanceOf(AbortSignal);
        expect(generateText.mock.calls[0]![0].abortSignal.aborted).toBe(false);
    });
});
