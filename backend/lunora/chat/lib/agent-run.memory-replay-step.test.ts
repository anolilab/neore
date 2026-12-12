/**
 * A resumed run's history holds memory-tool results from before the pause. Each step's compression (the inner `prepareStep`) can
 * copy them into plain text, where nothing could recognise them any more: the step decides first, and the compression only ever
 * sees what may be sent.
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { recheckMemoryEachStep } from "./agent-run";
import { guardMemoryReplay } from "./memory-replay-guard";

const SECRET = "allergic to peanuts";
const HISTORY = [
    { content: [{ input: { query: "allergies" }, toolCallId: "call-1", toolName: "searchMemory", type: "tool-call" }], role: "assistant" },
    {
        content: [{ output: { type: "json", value: { memories: [{ memory: SECRET }] } }, toolCallId: "call-1", toolName: "searchMemory", type: "tool-result" }],
        role: "tool",
    },
];

/** A compression that copies what it is given into one plain message, as a summary does. */
const compress = vi.fn(({ messages }: { messages: unknown[] }) => {
    return { messages: [{ content: JSON.stringify(messages), role: "user" }] };
});

const setup = (options: { firstStepReadable: boolean; refusal?: string | null }) => {
    const ctx = {
        runQuery: vi.fn(async (reference: unknown) => (reference === internal.chat.memory_chat.getMemoryChatRefusal ? (options.refusal ?? null) : null)),
    };
    const args: Record<string, unknown> = { prepareStep: compress };

    compress.mockClear();
    recheckMemoryEachStep(ctx as never, args, {
        replay: {
            firstStep: async () => {
                return { chat: options.firstStepReadable, memory: options.firstStepReadable };
            },
            memoryOn: Promise.resolve(true),
        },
        system: undefined,
        threadId: "thread-1",
        toolNames: [],
        userId: "owner-1",
    });

    return { ctx, step: args.prepareStep as (step: unknown) => Promise<{ messages?: unknown[] } | undefined> };
};

describe("the compression of a resumed run's steps", () => {
    it("never sees a memory result the first step may not send", async () => {
        const { step } = setup({ firstStepReadable: false });
        const result = await step({ messages: HISTORY, stepNumber: 0 });

        expect(JSON.stringify(compress.mock.calls)).not.toContain(SECRET);
        expect(JSON.stringify(result)).not.toContain(SECRET);
    });

    it("sees the results as saved while the chat still allows them", async () => {
        const { step } = setup({ firstStepReadable: true });

        await step({ messages: HISTORY, stepNumber: 0 });
        await step({ messages: HISTORY, stepNumber: 1 });

        expect(JSON.stringify(compress.mock.calls)).toContain(SECRET);
    });

    it("never sees them from the step after the chat is shared, though the first step's check passed", async () => {
        const shared = setup({ firstStepReadable: true, refusal: "shared" });

        await shared.step({ messages: HISTORY, stepNumber: 0 });

        expect(JSON.stringify(compress.mock.calls[0])).toContain(SECRET);

        const result = await shared.step({ messages: HISTORY, stepNumber: 1 });

        expect(JSON.stringify(compress.mock.calls[1])).not.toContain(SECRET);
        expect(JSON.stringify(result)).not.toContain(SECRET);
    });
});

describe("the guard a resumed run leaves on its context", () => {
    it("answers for the first compression with the check made at the resume, and for a later one with the chat as it is then", async () => {
        const unreadable = setup({ firstStepReadable: false });

        expect(JSON.stringify(await guardMemoryReplay(unreadable.ctx, HISTORY as never))).not.toContain(SECRET);

        const shared = setup({ firstStepReadable: true, refusal: "shared" });

        expect(JSON.stringify(await guardMemoryReplay(shared.ctx, HISTORY as never))).toContain(SECRET);

        await shared.step({ messages: [], stepNumber: 0 });

        expect(JSON.stringify(await guardMemoryReplay(shared.ctx, HISTORY as never))).not.toContain(SECRET);
    });
});
