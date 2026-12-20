import { describe, expect, it } from "vitest";

import type { ReviewView } from "../mcp-import";
import { ReviewTicks } from "./mcp-import-ticks";

const review = (reviewId: string, ids: string[]): ReviewView => {
    return {
        commands: 0,
        files: [{ note: "", rows: ids.map((id) => { return { id, issues: [], name: id, protocol: "http" as const, url: `https://${id}.example/mcp` }; }), skipped: [], source: "Cursor" }],
        reviewId,
        scope: "user",
    };
};

describe("the import review's ticks", () => {
    it("starts with nothing ticked and sends nothing until a row is", () => {
        const ticks = new ReviewTicks();

        ticks.receive(review("r1", ["0:0", "0:1"]));

        expect(ticks.count()).toBe(0);
        expect(ticks.send()).toBeUndefined();

        ticks.set("0:1", true);

        expect(ticks.send()).toStrictEqual({ ids: ["0:1"], reviewId: "r1" });

        ticks.set("0:1", false);

        expect(ticks.send()).toBeUndefined();
    });

    it("ignores a row the review on screen does not hold", () => {
        const ticks = new ReviewTicks();

        ticks.receive(review("r1", ["0:0"]));
        ticks.set("0:9", true);

        expect(ticks.count()).toBe(0);
    });

    it("keeps ticks while the same review is redrawn, and drops them for another review", () => {
        const ticks = new ReviewTicks();

        ticks.receive(review("r1", ["0:0", "0:1"]));
        ticks.set("0:0", true);
        ticks.receive(review("r1", ["0:0", "0:1"]));

        expect(ticks.isTicked("0:0")).toBe(true);

        // Another review reuses the same row ids: none of them is ticked.
        ticks.receive(review("r2", ["0:0", "0:1"]));

        expect(ticks.isTicked("0:0")).toBe(false);
        expect(ticks.send()).toBeUndefined();
    });

    it("forgets everything when no review is waiting any more", () => {
        const ticks = new ReviewTicks();

        ticks.receive(review("r1", ["0:0"]));
        ticks.set("0:0", true);
        ticks.receive(null);

        expect(ticks.send()).toBeUndefined();

        ticks.receive(review("r1", ["0:0"]));

        expect(ticks.isTicked("0:0")).toBe(false);
    });
});
