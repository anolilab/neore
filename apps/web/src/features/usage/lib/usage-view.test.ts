import { describe, expect, it } from "vitest";

import { usageViewOf, validateUsageSearch } from "./usage-view";

describe("validateUsageSearch", () => {
    it("keeps the tab an address names, and drops the first one and what is no tab", () => {
        expect(validateUsageSearch({ view: "limits" })).toEqual({ view: "limits" });
        expect(validateUsageSearch({ view: "cost" })).toEqual({});
        expect(validateUsageSearch({ view: "nonsense" })).toEqual({});
        expect(usageViewOf(undefined)).toBe("cost");
    });
});
