import { describe, expect, it } from "vitest";

import { hostRunText, sentByText } from "./text";

describe(sentByText, () => {
    it("names the key and the task as they are, and has words for what this app does not know", () => {
        expect(sentByText({ kind: "api_key", name: "$& CI" })).toBe(hostRunText().sentWithKey.replace("{name}", () => "$& CI"));
        expect(sentByText({ kind: "unattended", name: "Nightly" })).toBe(hostRunText().sentByTask.replace("{name}", "Nightly"));
        expect(sentByText({ kind: "other" })).toBe(hostRunText().notTyped);
    });
});
