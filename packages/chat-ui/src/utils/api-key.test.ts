import { describe, expect, it } from "vitest";

import { apiKeyOf } from "./api-key";

describe(apiKeyOf, () => {
    it("names the key of a prompt one sent, wherever its part stands, and none for any other message", () => {
        const typed = { text: "hello", type: "text" };

        expect(apiKeyOf([null, typed, { ...typed, providerMetadata: { neore: { apiKey: "CI" } } }])).toBe("CI");
        expect(apiKeyOf([typed, { ...typed, providerMetadata: { neore: { apiKey: 1 } } }])).toBeUndefined();
        expect(apiKeyOf([])).toBeUndefined();
    });
});
