/**
 * A call that overflows the context is retried on its messages compressed more. A resumed run's guard (`memory-replay-guard.ts`)
 * sees them first there too: the retry's compression would copy a withheld memory result into a plain summary.
 */
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { compressContextMessages } from "../../chat/lib/auto-continue";
import { setMemoryReplayGuard } from "../../chat/lib/memory-replay-guard";
import streamText from "./stream-text";

vi.mock(import("../../chat/lib/auto-continue"), async (importOriginal) => {
    return { ...(await importOriginal()), compressContextMessages: vi.fn((messages) => messages) };
});

const ROWS = [
    {
        _creationTime: 1,
        _id: "m1",
        message: { content: "the prompt", role: "user" },
        order: 1,
        status: "success",
        stepOrder: 0,
        text: "the prompt",
        threadId: "thread-1",
        tool: false,
    },
];

const never = async (): Promise<never> =>
    await new Promise<never>(() => {
        // intentionally never settles
    });

const MARK = "guarded";

describe("the retry of a call that overflowed the context", () => {
    it("compresses the messages after the run's guard has seen them", async () => {
        // Settled by the run itself: the overflow read as one, and the retry's call to the model starting.
        let overflowRead = () => {};
        let retryStarted = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node >= 22.11; the configured range starts at 22.0
        const overflow = new Promise<void>((resolve) => {
            overflowRead = resolve;
        });
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node >= 22.11; the configured range starts at 22.0
        const retrying = new Promise<void>((resolve) => {
            retryStarted = resolve;
        });
        const warn = vi.spyOn(console, "warn").mockImplementation((message: unknown) => {
            if (String(message).includes("Context exceeded detected")) {
                overflowRead();
            }
        });
        let creates = 0;
        const runMutation = vi.fn(async (ref: unknown) => {
            if (ref === internal.agent.messages.addMessages) {
                return { messages: [{ _id: "p1", order: 1, status: "pending", stepOrder: 1 }] };
            }

            if (ref === internal.agent.streams.create) {
                creates += 1;

                if (creates === 1) {
                    await overflow;

                    throw new Error("the stream could not be created");
                }

                return `stream-${creates}`;
            }

            return ref === internal.agent.streams.addDelta ? true : null;
        });
        const runQuery = vi.fn(async (ref: unknown) => {
            if (ref === internal.agent.context_reset_read.getContextReset || ref === internal.agent.thread_summaries.getThreadSummaryForContext) {
                return null;
            }

            if (ref === internal.agent.agent_switch.getHandoffAbove) {
                return [];
            }

            return ref === internal.agent.branches.getContextPathIds ? null : { page: ROWS };
        });
        const context = { runMutation, runQuery, storage: {} };
        const controller = new AbortController();
        let calls = 0;
        const model = new MockLanguageModelV3({
            doStream: async () => {
                calls += 1;

                if (calls === 1) {
                    throw new Error("prompt is too long: the context length was exceeded");
                }

                retryStarted();

                return await never();
            },
        });

        // Each pass through the guard leaves one mark: the call's first, then the retry's.
        setMemoryReplayGuard(context, async (messages) => [...messages, { content: MARK, role: "user" }]);
        vi.mocked(compressContextMessages).mockClear();

        const running = streamText(
            context as never,
            {} as never,
            { abortSignal: controller.signal, model, promptMessageId: "m1" } as never,
            { agentName: "agent", saveStreamDeltas: true, threadId: "thread-1", userId: "user-1" } as never,
        );

        await retrying;

        controller.abort("stopped");
        await running;

        const [retried] = vi.mocked(compressContextMessages).mock.calls[0] ?? [];

        expect((retried ?? []).filter((message) => message.content === MARK)).toHaveLength(2);

        warn.mockRestore();
    });
});
