import { afterEach, describe, expect, it } from "vitest";

import { probeServer } from "./probe";
import type { TestHandler, TestServer } from "./testing";
import { routes, startServer } from "./testing";

let server: TestServer | undefined;

const serve = async (handler: TestHandler) => {
    server = await startServer(handler);

    return server;
};

afterEach(async () => {
    await server?.close();
    server = undefined;
});

describe(probeServer, () => {
    // The shapes are those of Ollama 0.40.25 and llama.cpp b13699, cut to the fields read.
    it("reads Ollama's chat models with their window, images and what is loaded", async () => {
        const { baseUrl } = await serve(({ body, url }, response) => {
            if (url === "/api/show") {
                const isVision = body.includes("moondream");

                response.end(
                    JSON.stringify({ capabilities: isVision ? ["completion", "vision"] : ["completion"], model_info: { "llama.context_length": 8192 } }),
                );

                return;
            }

            routes({
                "/api/ps": { models: [{ name: "moondream:latest" }] },
                "/v1/models": { data: [{ id: "moondream:latest", owned_by: "library" }, { id: "llama3.2:3b" }, { id: "nomic-embed-text:latest" }] },
            })({ body, headers: {}, url }, response);
        });

        await expect(probeServer({ baseUrl })).resolves.toMatchObject({
            kind: "Ollama",
            models: [
                { contextWindow: 8192, id: "moondream:latest", loaded: true, vision: true },
                { contextWindow: 8192, id: "llama3.2:3b", loaded: false, vision: false },
            ],
            state: "ready",
        });
    });

    it("reads llama.cpp's window, slots and cache", async () => {
        const { baseUrl } = await serve(
            routes({
                "/metrics":
                    "# HELP x\nllamacpp:prompt_tokens_total 25\nllamacpp:prompt_tokens_cached_total 75\nllamacpp:requests_processing 1\nllamacpp:requests_deferred 3\n",
                "/props": { default_generation_settings: { n_ctx: 512 }, modalities: { vision: false } },
                "/slots": [{ is_processing: true }, { is_processing: false }],
                "/v1/models": { data: [{ id: "smollm2", owned_by: "llamacpp" }] },
            }),
        );

        await expect(probeServer({ baseUrl })).resolves.toMatchObject({
            cache: { hitRate: 0.75 },
            kind: "llama.cpp",
            load: { running: 1, slots: 2, waiting: 3 },
            models: [{ contextWindow: 512, id: "smollm2", vision: false }],
        });
    });

    it("sums vLLM's labelled metrics and takes the window from the model list", async () => {
        const { baseUrl } = await serve(
            routes({
                "/metrics":
                    'vllm:num_requests_running{model_name="a"} 2.0\nvllm:num_requests_waiting{model_name="a"} 1.0\nvllm:prefix_cache_queries_total{model_name="a"} 3e+02\nvllm:prefix_cache_queries_total{model_name="b"} 100\nvllm:prefix_cache_hits_total{model_name="a"} 100.0\n',
                "/v1/models": { data: [{ id: "qwen", max_model_len: 32_768, owned_by: "vllm" }] },
            }),
        );

        await expect(probeServer({ baseUrl })).resolves.toMatchObject({
            cache: { hitRate: 0.25 },
            kind: "vLLM",
            load: { running: 2, waiting: 1 },
            models: [{ contextWindow: 32_768, id: "qwen" }],
        });
    });

    it("sends the key, and tells a refused one from a server that is down or something else", async () => {
        const locked = await serve(({ headers }, response) => {
            response.statusCode = headers.authorization === "Bearer right" ? 200 : 401;
            response.end(JSON.stringify({ data: [{ id: "m" }] }));
        });

        await expect(probeServer({ baseUrl: locked.baseUrl, key: "right" })).resolves.toMatchObject({ state: "ready" });
        await expect(probeServer({ baseUrl: locked.baseUrl, key: "wrong" })).resolves.toMatchObject({ models: [], state: "refused" });
        await locked.close();
        await expect(probeServer({ baseUrl: locked.baseUrl })).resolves.toMatchObject({ detail: "ECONNREFUSED", state: "down" });

        const { baseUrl } = await serve((_request, response) => {
            response.end("<html>");
        });

        await expect(probeServer({ baseUrl })).resolves.toMatchObject({ state: "error" });
    });

    it("does not follow a redirect with the key", async () => {
        const target = await startServer(routes({ "/v1/models": { data: [{ id: "m" }] } }));
        const { baseUrl } = await serve((_request, response) => {
            response.writeHead(302, { location: `${target.baseUrl}/models` }).end();
        });

        await expect(probeServer({ baseUrl, key: "secret" })).resolves.toMatchObject({ state: "error" });
        expect(target.requests).toHaveLength(0);
        await target.close();
    });
});
