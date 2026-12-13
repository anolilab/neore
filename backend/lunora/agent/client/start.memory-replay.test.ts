/**
 * A resumed run's guard (`memory-replay-guard.ts`) sees the model's messages before the call's first compression, which would
 * copy a memory tool's result into a plain summary no later step could recognise.
 */
import type { ModelMessage } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setMemoryReplayGuard } from "../../chat/lib/memory-replay-guard";
import startGeneration from "./start";

const mocks = vi.hoisted(() => {
    return {
        applyLateCompression: vi.fn((messages: ModelMessage[]) => messages),
        fetchContextWithPrompt: vi.fn(),
        saveInputMessages: vi.fn(),
    };
});

vi.mock(import("../../chat/lib/auto-continue"), async (importOriginal) => {
    return { ...(await importOriginal()), applyLateCompression: mocks.applyLateCompression };
});

vi.mock(import("./save-input-messages"), () => {
    return { default: mocks.saveInputMessages };
});

vi.mock(import("./search"), async (importOriginal) => {
    return { ...(await importOriginal()), fetchContextWithPrompt: mocks.fetchContextWithPrompt };
});

const SAVED = [
    {
        content: [{ output: { type: "json", value: { memories: [{ memory: "allergic to peanuts" }] } }, toolName: "searchMemory", type: "tool-result" }],
        role: "tool",
    },
];
const WITHHELD = [{ content: "withheld", role: "tool" }];

const start = async (ctx: object) =>
    await startGeneration(
        ctx as never,
        {} as never,
        { model: { modelId: "primary", provider: "test", specificationVersion: "v3" }, promptMessageId: "m1" } as never,
        { agentName: "agent", threadId: "thread-1", userId: "user-1" } as never,
    );

beforeEach(() => {
    mocks.applyLateCompression.mockClear();
    mocks.fetchContextWithPrompt.mockResolvedValue({ messages: SAVED, order: 1, stepOrder: 0 });
    mocks.saveInputMessages.mockResolvedValue({
        pendingMessage: { _id: "pending-1", order: 1, stepOrder: 1 },
        promptMessageId: "m1",
        savedMessages: [],
    });
});

describe("startGeneration compressing a resumed run's messages", () => {
    it("compresses what the run's guard lets through, not what was saved", async () => {
        const ctx = { runMutation: vi.fn(async () => null), runQuery: vi.fn(async () => null), storage: {} };

        setMemoryReplayGuard(ctx, async () => WITHHELD as never);
        await start(ctx);

        expect(mocks.applyLateCompression).toHaveBeenCalledWith(WITHHELD, "primary", undefined);
    });

    it("compresses the saved messages when the run has no guard", async () => {
        await start({ runMutation: vi.fn(async () => null), runQuery: vi.fn(async () => null), storage: {} });

        expect(mocks.applyLateCompression).toHaveBeenCalledWith(SAVED, "primary", undefined);
    });
});
