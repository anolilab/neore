/**
 * `allowedProviders` names this gateway's providers ("openrouter", "google", ...), which are not OpenRouter's upstream slugs, so it
 * is enforced on the model's own provider and never forwarded as OpenRouter's `only`: an allow-list holding "openrouter" would
 * otherwise leave OpenRouter no upstream provider to route to.
 */
import { describe, expect, it } from "vitest";

import { buildOpenRouterProviderPreferences } from "../providers/factory.js";

describe(buildOpenRouterProviderPreferences, () => {
    it("does not forward an allowed-providers list as OpenRouter's `only`", () => {
        expect(buildOpenRouterProviderPreferences({ allowedProviders: ["openrouter"] })).toBeUndefined();
        expect(buildOpenRouterProviderPreferences({ allowedProviders: ["openrouter", "google"], requireZDR: true })).toEqual({ zdr: true });
    });

    it("still maps the blocked providers and the privacy rules", () => {
        expect(buildOpenRouterProviderPreferences({ blockedProviders: ["x"], denyDataCollection: true, requireZDR: true })).toEqual({
            data_collection: "deny",
            ignore: ["x"],
            zdr: true,
        });
        expect(buildOpenRouterProviderPreferences(undefined)).toBeUndefined();
    });
});
