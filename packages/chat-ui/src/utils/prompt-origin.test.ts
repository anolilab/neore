import { describe, expect, it } from "vitest";

import { promptOriginOf } from "./prompt-origin";

describe(promptOriginOf, () => {
    it("names what sent a prompt nobody typed, wherever its part stands, and nothing for any other message", () => {
        const typed = { text: "hello", type: "text" };
        const origin = { id: "k1", kind: "api_key", name: "CI" };

        expect(promptOriginOf([null, typed, { ...typed, providerMetadata: { neore: { origin } } }])).toBe(origin);
        expect(promptOriginOf([typed, { ...typed, providerMetadata: { neore: { origin: { kind: "api_key", name: 1 } } } }])).toBeUndefined();
        expect(promptOriginOf([])).toBeUndefined();
    });
});
