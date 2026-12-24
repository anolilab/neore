import type { ViewedState } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import { countViewed, viewedStatesOf } from "./review";

describe("review helpers", () => {
    it("counts only the files marked viewed, not those changed since", () => {
        const states = new Map<string, ViewedState>([
            ["a", "viewed"],
            ["b", "changed"],
            ["c", "unviewed"],
        ]);

        expect(countViewed(["a", "b", "c", "d"], states)).toBe(1);
    });

    it("reads the viewed states of the pages that loaded", () => {
        const states = viewedStatesOf([
            { files: [{ path: "a", state: "viewed" }], status: "ok" },
            { status: "rate_limited" },
            { files: [{ path: "b", state: "changed" }], status: "ok" },
        ]);

        expect([...states]).toEqual([
            ["a", "viewed"],
            ["b", "changed"],
        ]);
    });
});
