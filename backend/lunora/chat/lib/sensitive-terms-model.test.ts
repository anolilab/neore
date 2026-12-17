import type { ModelMessage, TextStreamPart, ToolSet } from "ai";
import { describe, expect, it } from "vitest";

import { createSensitiveTermMask, placeholderFor } from "./sensitive-terms";
import { createModelInputFilter, createUnmaskTransform } from "./sensitive-terms-model";
import { entriesOf } from "./sensitive-terms-fixtures";

const TERMS = ["Anna Müller"];
const P = placeholderFor(entriesOf(TERMS), "Anna Müller");
const mask = createSensitiveTermMask(entriesOf(TERMS));

describe(createModelInputFilter, () => {
    it("masks the text a model reads, and leaves a tool call's own input as the model wrote it", () => {
        const filter = createModelInputFilter(mask);
        const messages: ModelMessage[] = [
            { content: "Write to Anna Müller", role: "user" },
            {
                content: [
                    { text: "Sure, Anna Müller.", type: "text" },
                    { input: { query: `${P} news` }, toolCallId: "c1", toolName: "search", type: "tool-call" },
                ],
                role: "assistant",
            },
            {
                content: [{ output: { type: "text", value: "Anna Müller news" }, toolCallId: "c1", toolName: "search", type: "tool-result" }],
                role: "tool",
            },
        ];

        const out = filter({ instructions: "You help Anna Müller.", messages });

        expect(out.instructions).toBe(`You help ${P}.`);
        expect(out.messages).toEqual([
            { content: `Write to ${P}`, role: "user" },
            {
                content: [
                    { text: `Sure, ${P}.`, type: "text" },
                    { input: { query: `${P} news` }, toolCallId: "c1", toolName: "search", type: "tool-call" },
                ],
                role: "assistant",
            },
            {
                content: [{ output: { type: "text", value: `${P} news` }, toolCallId: "c1", toolName: "search", type: "tool-result" }],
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
                content: [{ output: { type: "json", value: { [P]: [P, 3] } }, toolCallId: "c2", toolName: "lookup", type: "tool-result" }],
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
                        { input: { query: `${P} and Anna Müller`, tags: { "Anna Müller": 1 } }, toolCallId: "c3", toolName: "lookup", type: "tool-call" },
                    ],
                    role: "assistant",
                },
            ],
        });

        expect(out.messages).toEqual([
            {
                content: [{ input: { query: `${P} and ${P}`, tags: { [P]: 1 } }, toolCallId: "c3", toolName: "lookup", type: "tool-call" }],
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
        expect(second.messages[0]).toEqual({ content: `${P} here`, role: "user" });
        expect(second.messages[1]).toEqual({ content: `${P} again`, role: "user" });
        expect(second.instructions).toBe(`Helper for ${P}.`);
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
        mask.mask("Anna Müller");

        const out = await run([
            { id: "t1", type: "text-start" },
            { id: "t1", text: `Hi ${P.slice(0, 2)}`, type: "text-delta" },
            { id: "t1", text: `${P.slice(2)} and `, type: "text-delta" },
            { id: "t1", text: P.slice(0, 5), type: "text-delta" },
            { id: "t1", text: `${P.slice(5)}!`, type: "text-delta" },
            { id: "t1", type: "text-end" },
        ]);

        expect(deltasOf(out)).toBe("Hi Anna Müller and Anna Müller!");
        expect(out.at(0)).toEqual({ id: "t1", type: "text-start" });
        expect(out.at(-1)).toEqual({ id: "t1", type: "text-end" });
    });

    it("restores reasoning the same way, in its own block", async () => {
        mask.mask("Anna Müller");

        const out = await run([
            { id: "r1", type: "reasoning-start" },
            { id: "r1", text: `think about ${P}`, type: "reasoning-delta" },
            { id: "r1", type: "reasoning-end" },
        ]);
        const reasoning = out.flatMap((part) => (part.type === "reasoning-delta" ? [part.text] : [])).join("");

        expect(reasoning).toBe("think about Anna Müller");
    });

    it("releases a marker that never closes before its block ends", async () => {
        const out = await run([
            { id: "t2", type: "text-start" },
            { id: "t2", text: `open ${P.slice(0, 3)}`, type: "text-delta" },
            { id: "t2", type: "text-end" },
        ]);

        expect(deltasOf(out)).toBe(`open ${P.slice(0, 3)}`);
    });
});

describe("the term-only mask", () => {
    it("masks a term and keeps a placeholder, even one whose digits spell a term", () => {
        const digits = createSensitiveTermMask(entriesOf(["N0"]));

        expect(mask.maskTerms(`${P} Anna Müller`)).toBe(`${P} ${P}`);
        expect(digits.maskTerms(`${P} and N0`)).toBe(`${P} and ${placeholderFor(entriesOf(["N0"]), "N0")}`);
    });
});
