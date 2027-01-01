import { describe, expect, it } from "vitest";

import { shownViewOf, usageViewOf, validateUsageSearch } from "./usage-view";

describe("validateUsageSearch", () => {
    it("keeps the tab an address names, and drops the first one and what is no tab", () => {
        expect(validateUsageSearch({ view: "limits" })).toEqual({ view: "limits" });
        expect(validateUsageSearch({ view: "cost" })).toEqual({});
        expect(validateUsageSearch({ view: "nonsense" })).toEqual({});
        expect(usageViewOf(undefined)).toBe("cost");
    });
});

describe("shownViewOf", () => {
    it.each([
        ["agents", true, "agents"],
        ["agents", false, "cost"],
        ["agents", undefined, undefined],
        // The other tabs do not wait for the answer.
        ["tokens", undefined, "tokens"],
        ["limits", false, "limits"],
    ] as const)("shows for %s, with a computer that reports: %s, the tab %s", (view, reports, shown) => {
        expect(shownViewOf(view, reports)).toBe(shown);
    });
});
