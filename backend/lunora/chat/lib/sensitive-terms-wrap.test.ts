import type { LanguageModelV3, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { createSensitiveTermMask } from "./sensitive-terms";
import { withSensitiveTerms } from "./sensitive-terms-model";

const mask = createSensitiveTermMask(["Anna Müller"]);

/** A V3 model that records the prompt it was called with and answers with the given content and stream parts. */
const fakeModel = (answer: { parts: LanguageModelV3StreamPart[]; text: string }) => {
    const seen: { prompt: LanguageModelV3Prompt | undefined } = { prompt: undefined };
    const model = {
        doGenerate: async (options: { prompt: LanguageModelV3Prompt }) => {
            seen.prompt = options.prompt;

            return { content: [{ text: answer.text, type: "text" as const }], finishReason: { raw: undefined, unified: "stop" as const }, usage: {} };
        },
        doStream: async (options: { prompt: LanguageModelV3Prompt }) => {
            seen.prompt = options.prompt;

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
        const { model, seen } = fakeModel({ parts: [], text: "Dear ⟦N0⟧, thanks." });
        const wrapped = withSensitiveTerms(model, mask);

        const result = await wrapped.doGenerate({ prompt } as never);

        expect(JSON.stringify(seen.prompt)).not.toContain("Anna");
        expect(JSON.stringify(seen.prompt)).toContain("⟦N0⟧");
        expect(result.content).toEqual([{ text: "Dear Anna Müller, thanks.", type: "text" }]);
    });

    it("restores a placeholder split across stream deltas, and keeps the stream's part ids", async () => {
        const { model } = fakeModel({
            parts: [
                { id: "a", type: "text-start" },
                { delta: "Dear ⟦N", id: "a", type: "text-delta" },
                { delta: "0⟧.", id: "a", type: "text-delta" },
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
                { delta: "Dear ⟦N", id: "a", type: "text-delta" },
                { delta: "0⟧.", id: "a", type: "text-delta" },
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
