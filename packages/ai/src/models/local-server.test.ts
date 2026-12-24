import { describe, expect, it } from "vitest";

import { parseLlamaCppProps, parseLmStudioModel, parseOllamaShow } from "./local-server";

describe(parseOllamaShow, () => {
    // Both bodies are what Ollama 0.40.25 answered for these models, cut to the fields read.
    it("reads vision and the context length of a model that reads images", () => {
        expect(parseOllamaShow({ capabilities: ["completion", "vision"], model_info: { "phi2.context_length": 2048 } })).toStrictEqual({
            contextWindow: 2048,
            vision: true,
        });
    });

    it("says no for a text model, and leaves vision unknown when an older server names no capabilities", () => {
        const modelInfo = { "general.architecture": "llama", "llama.context_length": 8192 };

        expect(parseOllamaShow({ capabilities: ["completion"], model_info: modelInfo })).toStrictEqual({ contextWindow: 8192, vision: false });
        expect(parseOllamaShow({ model_info: modelInfo })).toStrictEqual({ contextWindow: 8192 });
    });
});

describe(parseLmStudioModel, () => {
    const body = {
        data: [
            { id: "qwen2-vl-7b", loaded_context_length: 4096, max_context_length: 32_768, type: "vlm" },
            { id: "llama-3.2-3b", max_context_length: 131_072, type: "llm" },
        ],
    };

    it("prefers the window the model is loaded with over its maximum", () => {
        expect(parseLmStudioModel(body, "qwen2-vl-7b")).toStrictEqual({ contextWindow: 4096, vision: true });
        expect(parseLmStudioModel(body, "llama-3.2-3b")).toStrictEqual({ contextWindow: 131_072, vision: false });
    });

    it("reads nothing from an unknown model or another server's model list", () => {
        expect(parseLmStudioModel(body, "gone")).toBeUndefined();
        expect(parseLmStudioModel({ data: [{ id: "m", object: "model" }] }, "m")).toBeUndefined();
    });
});

describe(parseLlamaCppProps, () => {
    it("reads the served window and image support", () => {
        expect(parseLlamaCppProps({ default_generation_settings: { n_ctx: 8192 }, modalities: { audio: false, vision: true } })).toStrictEqual({
            contextWindow: 8192,
            vision: true,
        });
        expect(parseLlamaCppProps({ default_generation_settings: { n_ctx: 8192 } })).toStrictEqual({ contextWindow: 8192 });
    });

    it.each([null, "ok", [], {}, { error: "not found" }])("reads nothing from %j", (body) => {
        expect(parseLlamaCppProps(body)).toBeUndefined();
    });
});
