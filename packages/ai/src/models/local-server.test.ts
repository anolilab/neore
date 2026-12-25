import { describe, expect, it } from "vitest";

import { localRefusalOf, parseLlamaCppProps, parseLmStudioModel, parseOllamaShow, servesModel } from "./local-server";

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

describe(localRefusalOf, () => {
    // The first five are what llama.cpp b13699 and Ollama 0.40.25 answered.
    it.each([
        [400, "request (12031 tokens) exceeds the available context size (512 tokens), try increasing it", "context-overflow"],
        [500, "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj", "no-vision"],
        [400, "Multimodal data provided, but model does not support multimodal requests.", "no-vision"],
        [400, "registry.ollama.ai/library/moondream:latest does not support tools", "tool-format"],
        [404, "model 'nope' not found", "model-missing"],
        [400, "This model's maximum context length is 8192 tokens.", "context-overflow"],
        [413, undefined, "context-overflow"],
        [401, "Invalid API key", "unauthorized"],
        [422, "stream_options: Extra inputs are not permitted", "unsupported-field"],
        [500, "out of memory", undefined],
    ])("reads HTTP %i %j as %s", (status, message, cause) => {
        expect(localRefusalOf(status, message)).toBe(cause);
    });
});

describe(servesModel, () => {
    it("takes Ollama's :latest as the bare name, and no other tag", () => {
        expect(servesModel(["llama3.2:latest"], "llama3.2")).toBe(true);
        expect(servesModel(["llama3.2"], "llama3.2:latest")).toBe(true);
        expect(servesModel(["llama3.2:3b"], "llama3.2")).toBe(false);
    });
});
