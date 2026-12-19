import type { LanguageModelV3, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { createSensitiveTermMask, placeholderFor } from "./sensitive-terms";
import { withSensitiveTerms } from "./sensitive-terms-model";
import { entriesOf } from "./sensitive-terms-fixtures";

const mask = createSensitiveTermMask(entriesOf(["Anna Müller"]));
const P = placeholderFor(entriesOf(["Anna Müller"]), "Anna Müller");

/** A V3 model that records the prompt it was called with and answers with the given content and stream parts. */
const fakeModel = (answer: { parts: LanguageModelV3StreamPart[]; text: string }) => {
    const seen: { prompt: LanguageModelV3Prompt | undefined; tools: unknown } = { prompt: undefined, tools: undefined };
    const model = {
        doGenerate: async (options: { prompt: LanguageModelV3Prompt; tools?: unknown }) => {
            seen.prompt = options.prompt;
            seen.tools = options.tools;

            return { content: [{ text: answer.text, type: "text" as const }], finishReason: { raw: undefined, unified: "stop" as const }, usage: {} };
        },
        doStream: async (options: { prompt: LanguageModelV3Prompt; tools?: unknown }) => {
            seen.prompt = options.prompt;
            seen.tools = options.tools;

            return {
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                    start(controller) {
                        for (const part of answer.parts) {
                            controller.enqueue(part);
                        }

                        controller.close();
                    },
                }),
            };
        },
        modelId: "fake",
        provider: "fake",
        specificationVersion: "v3" as const,
        supportedUrls: {},
    };

    return { model: model as unknown as LanguageModelV3, seen };
};

const prompt: LanguageModelV3Prompt = [
    { content: "Write to Anna Müller.", role: "system" },
    { content: [{ text: "Anna Müller asked for a reply.", type: "text" }], role: "user" },
];

describe(withSensitiveTerms, () => {
    it("returns the model itself when the person has no terms", () => {
        const { model } = fakeModel({ parts: [], text: "" });

        expect(withSensitiveTerms(model, undefined)).toBe(model);
    });

    it("masks the prompt the model reads and restores the terms in its answer", async () => {
        const { model, seen } = fakeModel({ parts: [], text: `Dear ${P}, thanks.` });
        const wrapped = withSensitiveTerms(model, mask);

        const result = await wrapped.doGenerate({ prompt } as never);

        expect(JSON.stringify(seen.prompt)).not.toContain("Anna");
        expect(JSON.stringify(seen.prompt)).toContain(P);
        expect(result.content).toEqual([{ text: "Dear Anna Müller, thanks.", type: "text" }]);
    });

    it("restores a placeholder split across stream deltas, and keeps the stream's part ids", async () => {
        const { model } = fakeModel({
            parts: [
                { id: "a", type: "text-start" },
                { delta: `Dear ${P.slice(0, 2)}`, id: "a", type: "text-delta" },
                { delta: `${P.slice(2)}.`, id: "a", type: "text-delta" },
                { id: "a", type: "text-end" },
            ],
            text: "",
        });
        const wrapped = withSensitiveTerms(model, mask);

        const streamed = await wrapped.doStream({ prompt } as never);
        const reader = streamed.stream.getReader();
        const parts: LanguageModelV3StreamPart[] = [];

        for (;;) {
            const next = await reader.read();

            if (next.done) {
                break;
            }

            parts.push(next.value);
        }

        const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("");

        expect(text).toBe("Dear Anna Müller.");
        expect(parts.map((part) => part.type)).toEqual(["text-start", "text-delta", "text-delta", "text-end"]);
        expect(parts.every((part) => !("id" in part) || part.id === "a")).toBe(true);
    });
    it("restores deltas that arrive with no start part", async () => {
        const { model } = fakeModel({
            parts: [
                { delta: `Dear ${P.slice(0, 2)}`, id: "a", type: "text-delta" },
                { delta: `${P.slice(2)}.`, id: "a", type: "text-delta" },
            ],
            text: "",
        });
        const wrapped = withSensitiveTerms(model, mask);

        const streamed = await wrapped.doStream({ prompt } as never);
        const reader = streamed.stream.getReader();
        let text = "";

        for (;;) {
            const next = await reader.read();

            if (next.done) {
                break;
            }

            if (next.value.type === "text-delta") {
                text += next.value.delta;
            }
        }

        expect(text).toBe("Dear Anna Müller.");
    });
});

describe("a term with quotes in a JSON answer", () => {
    const QUOTED_TERMS = ['ACME "Labs"'];
    const quoted = createSensitiveTermMask(entriesOf(QUOTED_TERMS));
    const Q = placeholderFor(entriesOf(QUOTED_TERMS), 'ACME "Labs"');
    const jsonFormat = { type: "json" as const };
    // The prompt holds the term, so the mask issues its placeholder and the answer's placeholder is restored.
    const quotedPrompt: LanguageModelV3Prompt = [{ content: [{ text: 'Name ACME "Labs" in the reply.', type: "text" }], role: "user" }];

    const readAll = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
        const parts: LanguageModelV3StreamPart[] = [];
        const reader = stream.getReader();

        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                return parts;
            }

            parts.push(value);
        }
    };

    it("keeps the JSON valid when the restored term has quotes, in a generated answer", async () => {
        const { model } = fakeModel({ parts: [], text: `{"name":"${Q}"}` });
        const wrapped = withSensitiveTerms(model, quoted);

        const result = await wrapped.doGenerate({ prompt: quotedPrompt, responseFormat: jsonFormat } as never);
        const text = result.content.find((part) => part.type === "text");

        expect(JSON.parse((text as { text: string }).text)).toEqual({ name: 'ACME "Labs"' });
    });

    it("keeps the JSON valid when a streamed placeholder is split across deltas", async () => {
        const deltas = [`{"name":"${Q.slice(0, 2)}`, `${Q.slice(2)}"}`];
        const parts: LanguageModelV3StreamPart[] = [
            { id: "1", type: "text-start" },
            ...deltas.map((delta) => {
                return { delta, id: "1", type: "text-delta" as const };
            }),
            { id: "1", type: "text-end" },
        ] as LanguageModelV3StreamPart[];
        const { model } = fakeModel({ parts, text: "" });
        const wrapped = withSensitiveTerms(model, quoted);

        const result = await wrapped.doStream({ prompt: quotedPrompt, responseFormat: jsonFormat } as never);
        const streamed = await readAll(result.stream);
        const text = streamed
            .filter((part): part is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => part.type === "text-delta")
            .map((part) => part.delta)
            .join("");

        expect(JSON.parse(text)).toEqual({ name: 'ACME "Labs"' });
    });

    it("keeps the JSON valid for a JSON answer read from the text, when the caller says so", async () => {
        const { model } = fakeModel({ parts: [], text: `{"name":"${Q}"}` });
        const wrapped = withSensitiveTerms(model, quoted, true);

        const result = await wrapped.doGenerate({ prompt: quotedPrompt } as never);
        const text = result.content.find((part) => part.type === "text");

        expect(JSON.parse((text as { text: string }).text)).toEqual({ name: 'ACME "Labs"' });
    });

    it("restores a text answer as it is, with no escaping", async () => {
        const { model } = fakeModel({ parts: [], text: `Hi ${Q} and "friends".` });
        const wrapped = withSensitiveTerms(model, quoted);

        const result = await wrapped.doGenerate({ prompt: quotedPrompt } as never);
        const text = result.content.find((part) => part.type === "text");

        expect((text as { text: string }).text).toBe('Hi ACME "Labs" and "friends".');
    });
});

describe("the tools a model is offered", () => {
    it("masks the description and title in a tool's schema, and keeps its names and enum values", async () => {
        const { model, seen } = fakeModel({ parts: [], text: "" });
        const wrapped = withSensitiveTerms(model, mask);
        const tool = {
            description: "Look up Anna Müller",
            inputSchema: {
                properties: {
                    notes: { description: "The Anna Müller record", enum: ["other", "none"], type: "string" },
                },
                title: "Anna Müller lookup",
                type: "object",
            },
            name: "lookup",
            type: "function",
        };

        await wrapped.doGenerate({ prompt, tools: [tool] } as never);

        const [offered] = seen.tools as { description: string; inputSchema: Record<string, unknown>; name: string }[];
        const schema = JSON.stringify(offered?.inputSchema);

        expect(offered?.name).toBe("lookup");
        expect(offered?.description).toBe(`Look up ${P}`);
        expect(schema).toContain(`"title":"${P} lookup"`);
        expect(schema).toContain(`"description":"The ${P} record"`);
        expect(schema).toContain('"notes"');
        expect(schema).toContain('"enum":["other","none"]');
    });

    it("does not offer a tool whose enum or const holds a term, since the model must write that value", async () => {
        const { model, seen } = fakeModel({ parts: [], text: "" });
        const wrapped = withSensitiveTerms(model, mask);
        const enumTool = {
            inputSchema: { properties: { who: { enum: ["Anna Müller", "other"], type: "string" } }, type: "object" },
            name: "pick",
            type: "function",
        };
        const constTool = {
            inputSchema: { properties: { who: { const: { name: "Anna Müller" } } }, type: "object" },
            name: "fix",
            type: "function",
        };

        await wrapped.doGenerate({ prompt, tools: [enumTool, constTool] } as never);

        expect(seen.tools).toBeUndefined();
    });

    it("does not offer a tool whose name holds a term, and keeps the other tools", async () => {
        const { model, seen } = fakeModel({ parts: [], text: "" });
        const wrapped = withSensitiveTerms(model, mask);
        const named = { description: "Look up", inputSchema: { type: "object" }, name: "Anna Müller", type: "function" };
        const kept = { description: "Look up", inputSchema: { type: "object" }, name: "lookup", type: "function" };

        await wrapped.doGenerate({ prompt, tools: [named, kept] } as never);

        expect((seen.tools as { name: string }[]).map((tool) => tool.name)).toEqual(["lookup"]);
    });

    it("does not offer a tool with a term as a property key", async () => {
        const { model, seen } = fakeModel({ parts: [], text: "" });
        const wrapped = withSensitiveTerms(model, mask);
        const keyed = {
            description: "Look up",
            inputSchema: { properties: { "Anna Müller": { type: "string" } }, type: "object" },
            name: "lookup",
            type: "function",
        };

        await wrapped.doGenerate({ prompt, toolChoice: { toolName: "lookup", type: "tool" }, tools: [keyed] } as never);

        expect(seen.tools).toBeUndefined();
    });

    it("falls back to automatic choice when the forced tool is dropped", async () => {
        let seenChoice: unknown;
        const model = {
            doGenerate: async (options: { toolChoice?: unknown }) => {
                seenChoice = options.toolChoice;

                return { content: [], finishReason: { raw: undefined, unified: "stop" as const }, usage: {} };
            },
            doStream: async () => {
                throw new Error("not used");
            },
            modelId: "m",
            provider: "p",
            specificationVersion: "v3" as const,
            supportedUrls: {},
        } as unknown as LanguageModelV3;
        const wrapped = withSensitiveTerms(model, mask);
        const named = { description: "Look up", inputSchema: { type: "object" }, name: "Anna Müller", type: "function" };
        const kept = { description: "Look up", inputSchema: { type: "object" }, name: "lookup", type: "function" };

        await wrapped.doGenerate({ prompt, toolChoice: { toolName: "Anna Müller", type: "tool" }, tools: [named, kept] } as never);

        expect(seenChoice).toEqual({ type: "auto" });
    });
});
