/**
 * A saved id of a model Cloudflare removed (a task, a bot thread, a switched thread) must reach the gateway through the
 * wrapper of the model that now runs it, not the provider's direct stub, which throws on generation.
 */
import { RETIRED_MODEL_ALIASES } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { NO_SERVICE_FETCH } from "../../lib/services";
import { GatewayLanguageModel } from "./gateway-language-model";
import getAgent from "./get-agent";

describe.each(Object.entries(RETIRED_MODEL_ALIASES))("getAgent on retired model id %s", (retired, replacement) => {
    it("wraps the model that now runs it in the gateway model, served as that model", async () => {
        const agent = await getAgent(retired, { gateway: NO_SERVICE_FETCH });
        const model = agent.options.languageModel;

        expect(model).toBeInstanceOf(GatewayLanguageModel);
        expect(model).toMatchObject({ modelId: replacement });
    });
});
