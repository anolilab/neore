/**
 * A run in a shared thread reads rows that hold their author's placeholders (the thread stores them masked). The model is sent those
 * placeholders as they are, never a term, and a reply that echoes one of the run's OWN placeholders reaches its author with the term
 * restored. Another person's placeholder, and one a utility call echoes, stay placeholders. The rows' own storage is covered with the
 * writers (`message-persistence`); the labels another person's rows get are covered with the reads (`model-reads.shared.test.ts`).
 */
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import streamText from "./stream-text";

const ENTRY = { id: "0a1b2c3d", term: "Anna Müller" };
const OWN = "⟦N0a1b2c3d⟧";
const FOREIGN = "⟦N4e5f6a7b⟧";

const rowsWith = (text: string) => [
    {
        _creationTime: 1,
        _id: "m1",
        message: { content: text, role: "user" },
        order: 1,
        status: "success",
        stepOrder: 0,
        text,
        threadId: "thread-1",
        tool: false,
    },
];

const run = async (reply: string, history: string) => {
    const runMutation = vi.fn(async (ref: unknown) =>
        ref === internal.agent.messages.addMessages ? { messages: [{ _id: "p1", order: 1, status: "pending", stepOrder: 1 }] } : null,
    );
    const runQuery = vi.fn(async (ref: unknown) => {
        if (ref === internal.chat.sensitive_terms_store.getSensitiveTermsQuery) {
            return [ENTRY];
        }

        if (ref === internal.agent.context_reset_read.getContextReset || ref === internal.agent.thread_summaries.getThreadSummaryForContext) {
            return null;
        }

        if (ref === internal.agent.agent_switch.getHandoffAbove) {
            return [];
        }

        return ref === internal.agent.branches.getContextPathIds ? null : { page: rowsWith(history) };
    });
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV3({
        doStream: async (options) => {
            prompts.push(options.prompt);

            return {
                stream: new ReadableStream({
                    start(controller) {
                        controller.enqueue({ type: "stream-start", warnings: [] });
                        controller.enqueue({ id: "t", type: "text-start" });
                        controller.enqueue({ delta: reply, id: "t", type: "text-delta" });
                        controller.enqueue({ id: "t", type: "text-end" });
                        controller.enqueue({
                            finishReason: { raw: "stop", unified: "stop" },
                            type: "finish",
                            usage: {
                                inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: undefined, total: 1 },
                                outputTokens: { reasoning: undefined, text: undefined, total: 1 },
                            },
                        });
                        controller.close();
                    },
                }),
            };
        },
    });
    const result = await streamText(
        { runMutation, runQuery, storage: {} } as never,
        {} as never,
        { model, promptMessageId: "m1" } as never,
        { agentName: "agent", saveStreamDeltas: false, threadId: "thread-1", userId: "owner" } as never,
    );

    const text = await result.text;

    return { prompt: JSON.stringify(prompts), text };
};

describe("a run reading a shared thread's stored rows", () => {
    it("sends the model the stored placeholder, never the term, and restores its echo for the author", async () => {
        const { prompt, text } = await run(`You asked about ${OWN}.`, `Tell me about ${OWN}`);

        expect(prompt).not.toContain("Anna");
        expect(prompt).toContain(OWN);
        expect(text).toBe("You asked about Anna Müller.");
    });

    it("masks the author's plain words in a private thread, as before", async () => {
        const { prompt, text } = await run("Noted.", "Tell me about Anna Müller");

        expect(prompt).not.toContain("Anna");
        expect(prompt).toContain(OWN);
        expect(text).toBe("Noted.");
    });

    it("does not restore another person's placeholder the model echoes", async () => {
        const { text } = await run(`And ${FOREIGN}?`, `They wrote ${FOREIGN}`);

        expect(text).toBe(`And ${FOREIGN}?`);
    });
});
