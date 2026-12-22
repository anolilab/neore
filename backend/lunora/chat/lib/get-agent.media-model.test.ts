/**
 * An image, video or speech model has no chat model, but the media jobs and the send that saves a media prompt still build an agent for
 * it. They ask for it (`media`) and read the provider's own client from `mediaModel`; `languageModel` never holds one. A text run on such a
 * model still gets the clear refusal, so it never reaches `streamText` with a client that is not a language model.
 */
import { MODEL_REGISTRY } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { NO_SERVICE_FETCH } from "../../lib/services";
import { GatewayLanguageModel } from "./gateway-language-model";
import getAgent from "./get-agent";

const firstOf = (provider: string, mode: string): string => {
    const found = MODEL_REGISTRY.find((model) => model.provider === provider && model.mode === mode);

    if (!found) {
        throw new Error(`no ${provider} ${mode} model in the registry`);
    }

    return found.id;
};

const MEDIA_MODELS = [
    ["fal", "image"],
    ["openai", "image"],
    ["fal", "video"],
    ["fal", "text-to-speech"],
] as const;

describe("getAgent on a media model", () => {
    it.each(MEDIA_MODELS)("gives a media job's agent the provider's own client of a %s %s model, and names the model by id", async (provider, mode) => {
        const id = firstOf(provider, mode);
        const agent = await getAgent(id, { gateway: NO_SERVICE_FETCH, media: true });
        const client = agent.options.mediaModel as unknown as { modelId?: string; provider?: string };

        expect(agent.options.name).toBe(id);
        expect(agent.options.languageModel).toBe(id);
        expect(agent.options.languageModel).not.toBeInstanceOf(GatewayLanguageModel);
        expect(typeof client.provider).toBe("string");
        expect(typeof client.modelId).toBe("string");
    });

    it.each(MEDIA_MODELS)("refuses a text run on a %s %s model with the clear error, never a client that is not a language model", async (provider, mode) => {
        await expect(getAgent(firstOf(provider, mode), { gateway: NO_SERVICE_FETCH })).rejects.toThrow(
            "is not a text model and cannot be used as a chat agent",
        );
    });

    it("keeps an image model that is a chat model (OpenRouter's) served as a language model through the gateway", async () => {
        const id = firstOf("openrouter", "image");

        for (const media of [true, undefined]) {
            const agent = await getAgent(id, { gateway: NO_SERVICE_FETCH, media });

            expect(agent.options.languageModel).toBeInstanceOf(GatewayLanguageModel);
            expect(agent.options.mediaModel).toBeUndefined();
        }
    });

    it("serves an id the registry does not know with the default chat model, as before", async () => {
        const agent = await getAgent("no-such-model", { gateway: NO_SERVICE_FETCH, media: true });

        expect(agent.options.languageModel).toBeInstanceOf(GatewayLanguageModel);
    });
});
