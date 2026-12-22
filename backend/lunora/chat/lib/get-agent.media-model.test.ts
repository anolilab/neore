/**
 * An image, video or speech model has no chat model, but the media jobs and the send that saves their prompt still
 * build an agent for it: `generateImage` reads the provider's image model back from `agent.options.languageModel`.
 * Building it must not throw "is not a text model", or no image job and no follow-up image send in a saved chat runs.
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

describe("getAgent on a media model", () => {
    it.each([
        ["fal", "image"],
        ["openai", "image"],
        ["fal", "video"],
    ])("builds an agent for a %s %s model that hands back the provider's own model", async (provider, mode) => {
        const id = firstOf(provider, mode);
        const agent = await getAgent(id, { gateway: NO_SERVICE_FETCH });
        const model = agent.options.languageModel as unknown as { modelId?: string; provider?: string };

        expect(agent.options.name).toBe(id);
        expect(model).not.toBeInstanceOf(GatewayLanguageModel);
        expect(typeof model.provider).toBe("string");
        expect(typeof model.modelId).toBe("string");
    });

    it("keeps an image model served as a language model through the gateway", async () => {
        const id = firstOf("openrouter", "image");
        const agent = await getAgent(id, { gateway: NO_SERVICE_FETCH });

        expect(agent.options.languageModel).toBeInstanceOf(GatewayLanguageModel);
    });

    it("serves an id the registry does not know with the default chat model, as before", async () => {
        const agent = await getAgent("no-such-model", { gateway: NO_SERVICE_FETCH });

        expect(agent.options.languageModel).toBeInstanceOf(GatewayLanguageModel);
    });
});
