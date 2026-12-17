import type { ModelMessage, TextStreamPart, ToolSet } from "ai";
import { describe, expect, it } from "vitest";

import { createSensitiveTermMask } from "./sensitive-terms";
import { createModelInputFilter, createUnmaskTransform } from "./sensitive-terms-model";

const mask = createSensitiveTermMask(["Anna Müller"]);

describe(createModelInputFilter, () => {
    it("masks the text a model reads, and leaves a tool call's own input as the model wrote it", () => {
        const filter = createModelInputFilter(mask);
        const messages: ModelMessage[] = [
            { content: "Write to Anna Müller", role: "user" },
            {
                content: [
                    { text: "Sure, Anna Müller.", type: "text" },
                    { input: { query: "⟦N0⟧ news" }, toolCallId: "c1", toolName: "search", type: "tool-call" },
                ],
                role: "assistant",
            },
            {
                content: [{ output: { type: "text", value: "Anna Müller news" }, toolCallId: "c1", toolName: "search", type: "tool-result" }],
                role: "tool",
            },
        ];

        const out = filter({ instructions: "You help Anna Müller.", messages });

        expect(out.instructions).toBe("You help ⟦N0⟧.");
        expect(out.messages).toEqual([
            { content: "Write to ⟦N0⟧", role: "user" },
            {
                content: [
                    { text: "Sure, ⟦N0⟧.", type: "text" },
                    { input: { query: "⟦N0⟧ news" }, toolCallId: "c1", toolName: "search", type: "tool-call" },
                ],
                role: "assistant",
            },
            {
                content: [{ output: { type: "text", value: "⟦N0⟧ news" }, toolCallId: "c1", toolName: "search", type: "tool-result" }],
                role: "tool",
            },
        ]);
    });

    it("masks the strings and the keys of a JSON tool result", () => {
        const filter = createModelInputFilter(mask);
        const out = filter({
            instructions: undefined,
            messages: [
                {
                    content: [
                        {
                            output: { type: "json", value: { "Anna Müller": ["Anna Müller", 3] } },
                            toolCallId: "c2",
                            toolName: "lookup",
                            type: "tool-result",
                        },
                    ],
                    role: "tool",
                },
            ],
        });

        expect(out.messages).toEqual([
            {
                content: [{ output: { type: "json", value: { "⟦N0⟧": ["⟦N0⟧", 3] } }, toolCallId: "c2", toolName: "lookup", type: "tool-result" }],
                role: "tool",
            },
        ]);
    });

    it("masks a term saved in a tool call's input, and keeps the placeholders the model wrote", () => {
        const filter = createModelInputFilter(mask);
        const out = filter({
            instructions: undefined,
            messages: [
                {
                    content: [
                        { input: { query: "⟦N0⟧ and Anna Müller", tags: { "Anna Müller": 1 } }, toolCallId: "c3", toolName: "lookup", type: "tool-call" },
                    ],
                    role: "assistant",
                },
            ],
        });

        expect(out.messages).toEqual([
            {
                content: [{ input: { query: "⟦N0⟧ and ⟦N0⟧", tags: { "⟦N0⟧": 1 } }, toolCallId: "c3", toolName: "lookup", type: "tool-call" }],
                role: "assistant",
            },
        ]);
    });

    it("masks a message once, so a message carried into the next step keeps its placeholders", () => {
        const filter = createModelInputFilter(mask);
        const first = filter({ instructions: "Helper for Anna Müller.", messages: [{ content: "Anna Müller here", role: "user" }] });
        const second = filter({
            instructions: first.instructions,
            messages: [...first.messages, { content: "Anna Müller again", role: "user" }],
        });

        expect(second.messages[0]).toBe(first.messages[0]);
        expect(second.messages[0]).toEqual({ content: "⟦N0⟧ here", role: "user" });
        expect(second.messages[1]).toEqual({ content: "⟦N0⟧ again", role: "user" });
        expect(second.instructions).toBe("Helper for ⟦N0⟧.");
    });
});

describe(createUnmaskTransform, () => {
    const run = async (parts: TextStreamPart<ToolSet>[]): Promise<TextStreamPart<ToolSet>[]> => {
        const transform = createUnmaskTransform(mask)({ stopStream: () => {}, tools: {} });
        const reader = new ReadableStream<TextStreamPart<ToolSet>>({
            start(controller) {
                for (const part of parts) {
                    controller.enqueue(part);
                }

                controller.close();
            },
        })
            .pipeThrough(transform)
            .getReader();
        const out: TextStreamPart<ToolSet>[] = [];

        for (let next = await reader.read(); !next.done; next = await reader.read()) {
            out.push(next.value);
        }

        return out;
    };

    const deltasOf = (parts: TextStreamPart<ToolSet>[]): string => parts.flatMap((part) => (part.type === "text-delta" ? [part.text] : [])).join("");

    it("restores a marker split across deltas, and keeps the start and end parts", async () => {
        const out = await run([
            { id: "t1", type: "text-start" },
            { id: "t1", text: "Hi ⟦", type: "text-delta" },
            { id: "t1", text: "N0⟧ and ", type: "text-delta" },
            { id: "t1", text: "⟦N0", type: "text-delta" },
            { id: "t1", text: "⟧!", type: "text-delta" },
            { id: "t1", type: "text-end" },
        ]);

        expect(deltasOf(out)).toBe("Hi Anna Müller and Anna Müller!");
        expect(out.at(0)).toEqual({ id: "t1", type: "text-start" });
        expect(out.at(-1)).toEqual({ id: "t1", type: "text-end" });
    });

    it("restores reasoning the same way, in its own block", async () => {
        const out = await run([
            { id: "r1", type: "reasoning-start" },
            { id: "r1", text: "think about ⟦N0⟧", type: "reasoning-delta" },
            { id: "r1", type: "reasoning-end" },
        ]);
        const reasoning = out.flatMap((part) => (part.type === "reasoning-delta" ? [part.text] : [])).join("");

        expect(reasoning).toBe("think about Anna Müller");
    });

    it("releases a marker that never closes before its block ends", async () => {
        const out = await run([
            { id: "t2", type: "text-start" },
            { id: "t2", text: "open ⟦N0", type: "text-delta" },
            { id: "t2", type: "text-end" },
        ]);

        expect(deltasOf(out)).toBe("open ⟦N0");
    });
});

describe("the term-only mask", () => {
    it("masks a term and keeps a placeholder, even one whose digits spell a term", () => {
        const digits = createSensitiveTermMask(["N0"]);

        expect(mask.maskTerms("⟦N0⟧ Anna Müller")).toBe("⟦N0⟧ ⟦N0⟧");
        expect(digits.maskTerms("⟦N0⟧ and N0")).toBe("⟦N0⟧ and ⟦N0⟧");
    });
});
