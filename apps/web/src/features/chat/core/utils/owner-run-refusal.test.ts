import { beforeEach, describe, expect, it, vi } from "vitest";

const { setPaused } = vi.hoisted(() => {
    return { setPaused: vi.fn() };
});

vi.mock("@/features/chat/core/stores/prompt-queue-store", () => {
    return {
        usePromptQueueStore: {
            getState: () => {
                return { queues: { paused: { paused: true } }, setPaused };
            },
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: String.raw };
        },
    };
});

const { liftQueuePauseOnRefusal, pauseQueueForStop } = await import("./owner-run-refusal");

const OWNER_RUN = { code: "CONFLICT", data: { code: "OWNER_RUN" } };

describe("the queue pause of a stop", () => {
    beforeEach(() => {
        setPaused.mockClear();
    });

    it("is lifted when the server refuses the stop because the reply is the owner's", () => {
        const resume = pauseQueueForStop("t1");

        resume(OWNER_RUN);

        expect(setPaused.mock.calls).toStrictEqual([
            ["t1", true],
            ["t1", false],
        ]);
    });

    it("stays when the stop failed for another reason, and when the queue was already paused", () => {
        pauseQueueForStop("t1")(new Error("boom"));
        pauseQueueForStop("paused")(OWNER_RUN);

        expect(setPaused.mock.calls).toStrictEqual([
            ["t1", true],
            ["paused", true],
        ]);
    });

    it("is lifted for the composer's own pause only on that refusal", () => {
        liftQueuePauseOnRefusal("t1", new Error("boom"));
        liftQueuePauseOnRefusal(undefined, OWNER_RUN);
        liftQueuePauseOnRefusal("t1", OWNER_RUN);

        expect(setPaused.mock.calls).toStrictEqual([["t1", false]]);
    });
});
