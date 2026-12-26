import { describe, expect, it } from "vitest";

import { restoreDraft } from "./draft";

describe(restoreDraft, () => {
    it("puts the failed text back alone when nothing was typed since", () => {
        expect(restoreDraft("What does it do?", "")).toBe("What does it do?");
        expect(restoreDraft("What does it do?", "  \n")).toBe("What does it do?");
    });

    it("puts the failed text in front of what was typed since", () => {
        expect(restoreDraft("What does it do?", "And the limit?")).toBe("What does it do?\nAnd the limit?");
    });
});
