import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { GatewayLanguageModel } from "./gateway-language-model";

const OPTIONS = { prompt: [] } as unknown as LanguageModelV3CallOptions;

const modelAnswering = (response: Response) =>
    new GatewayLanguageModel({ gateway: async () => response, modelApiId: "m", modelId: "m", provider: "openrouter" });

describe("GatewayLanguageModel errors", () => {
    it.each(["doGenerate", "doStream"] as const)("%s carries the gateway's fallback reason and status", async (method) => {
        const model = modelAnswering(Response.json({ error: { code: "PROVIDER_ERROR", fallbackReason: "infra", message: "upstream down" } }, { status: 502 }));

        await expect(model[method](OPTIONS)).rejects.toMatchObject({ fallbackReason: "infra", statusCode: 502 });
    });

    it("doStream carries the fallback reason of an error event sent after the 200", async () => {
        const body = `data: ${JSON.stringify({ error: "upstream reset", fallbackReason: "infra", type: "error" })}\n\n`;
        const { stream } = await modelAnswering(new Response(body, { status: 200 })).doStream(OPTIONS);

        await expect(stream.getReader().read()).rejects.toMatchObject({ fallbackReason: "infra", message: "upstream reset" });
    });

    it("doStream closes the gateway response when it errors the stream on an error event", async () => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            cancel() {
                cancelled = true;
            },
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(`data: ${JSON.stringify({ error: "upstream reset", fallbackReason: "infra", type: "error" })}\n\n`),
                );
            },
        });
        const { stream } = await modelAnswering(new Response(body, { status: 200 })).doStream(OPTIONS);

        await expect(stream.getReader().read()).rejects.toThrow("upstream reset");

        expect(cancelled).toBe(true);
    });

    it("doStream closes the gateway response when the consumer cancels, and a response that cannot close is not an unhandled failure", async () => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            cancel() {
                cancelled = true;
                throw new Error("connection already reset");
            },
            start(controller) {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "stream-start", warnings: [] })}\n\n`));
            },
        });
        const { stream } = await modelAnswering(new Response(body, { status: 200 })).doStream(OPTIONS);

        await expect(stream.cancel()).resolves.toBeUndefined();
        // The unhandled rejection of the old fire-and-forget close is reported by the runner after the test body ends.
        await setImmediate();

        expect(cancelled).toBe(true);
    });

    it("leaves the reason off an error the gateway did not classify", async () => {
        const model = modelAnswering(Response.json({ error: { code: "MODEL_BLOCKED", message: "blocked" } }, { status: 403 }));
        const error = await model.doGenerate(OPTIONS).catch((error_: unknown) => error_);

        expect(error).toMatchObject({ statusCode: 403 });
        expect(error).not.toHaveProperty("fallbackReason");
    });

    it("ignores a reason that is not a string", async () => {
        const model = modelAnswering(Response.json({ error: { fallbackReason: 7, message: "odd" } }, { status: 502 }));
        const error = await model.doGenerate(OPTIONS).catch((error_: unknown) => error_);

        expect(error).not.toHaveProperty("fallbackReason");
    });
});
