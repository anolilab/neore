import { describe, expect, it } from "vitest";

import { viewedStatesOf } from "./review";

describe("review helpers", () => {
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
