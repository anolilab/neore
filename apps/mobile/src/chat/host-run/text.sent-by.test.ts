import { describe, expect, it } from "vitest";

import { hostRunText, sentByText } from "./text";

describe(sentByText, () => {
    it("names the key as it is, and has words for what this app does not know", () => {
        expect(sentByText({ kind: "api_key", name: "$& CI" })).toBe(hostRunText().sentWithKey.replace("{name}", () => "$& CI"));
        expect(sentByText({ kind: "other" })).toBe(hostRunText().notTyped);
    });
});
