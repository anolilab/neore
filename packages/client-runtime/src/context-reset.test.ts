import { describe, expect, it } from "vitest";

import { hasClearDivider } from "./context-reset";

describe(hasClearDivider, () => {
    it("knows a clear from a task run's mark and from any other part", () => {
        expect(
            hasClearDivider([
                { text: "Hi", type: "text" },
                { data: { reason: "clear" }, type: "data-contextReset" },
            ]),
        ).toBe(true);
        expect(hasClearDivider([null, { data: { reason: "task_run" }, type: "data-contextReset" }, { type: "data-contextReset" }])).toBe(false);
    });
});
