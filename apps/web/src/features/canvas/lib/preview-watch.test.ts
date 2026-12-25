import { describe, expect, it } from "vitest";

import { PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";
import type { PreviewHealth } from "./preview-watch";
import { createPreviewWatch, parsePong, PING_INTERVAL_MS, SLOW_ANSWER_MS, SLOW_PINGS, STUCK_PINGS } from "./preview-watch";

/** Runs `ticks` pings, each answered after `delay`, or never. Returns the health after each. */
const run = (watch: ReturnType<typeof createPreviewWatch>, ticks: number, delay: number | undefined, from = 0): PreviewHealth[] =>
    Array.from({ length: ticks }, (_, index) => {
        const now = from + index * PING_INTERVAL_MS;
        const { health, ping } = watch.tick(now);

        if (delay !== undefined) {
            watch.answered(ping, now + delay);
        }

        return health;
    });

describe(createPreviewWatch, () => {
    it("says nothing about a page that answers in time, however long it runs", () => {
        const health = run(createPreviewWatch(), 100, 20);

        expect(health.every((state) => state === "ok")).toBe(true);
    });

    it("reports a page that never answers as slow, then as stuck", () => {
        const health = run(createPreviewWatch(), STUCK_PINGS + 1, undefined);

        expect(health.indexOf("slow")).toBe(SLOW_PINGS);
        expect(health.indexOf("stuck")).toBe(STUCK_PINGS);
    });

    it("reports a page that keeps answering late as slow, never as stuck, and as fine once it is", () => {
        const watch = createPreviewWatch();
        const health = run(watch, 50, SLOW_ANSWER_MS + 100);

        expect(health.at(-1)).toBe("slow");
        expect(health).not.toContain("stuck");
        expect(run(watch, 3, 20, 50 * PING_INTERVAL_MS).at(-1)).toBe("ok");
    });

    it("starts over after the app itself was asleep", () => {
        const watch = createPreviewWatch();

        run(watch, STUCK_PINGS - 1, undefined);

        expect(watch.tick(3_600_000).health).toBe("ok");
    });

    it("lets go of pings sent before the page could hear them, once it answers a later one", () => {
        const watch = createPreviewWatch();

        run(watch, SLOW_PINGS, undefined);

        expect(run(watch, 3, 20, SLOW_PINGS * PING_INTERVAL_MS).at(-1)).toBe("ok");
    });

    it("takes no answer to a ping it did not send", () => {
        const watch = createPreviewWatch();

        for (let index = 0; index < SLOW_PINGS; index += 1) {
            watch.tick(index * PING_INTERVAL_MS);
            watch.answered(999, index * PING_INTERVAL_MS);
        }

        expect(watch.tick(SLOW_PINGS * PING_INTERVAL_MS).health).toBe("slow");
    });
});

describe(parsePong, () => {
    it("reads only a well-formed answer", () => {
        expect(parsePong({ id: 3, source: PREVIEW_MESSAGE_SOURCE, type: "pong" })).toBe(3);
        expect(parsePong({ id: "3", source: PREVIEW_MESSAGE_SOURCE, type: "pong" })).toBeUndefined();
        expect(parsePong({ id: 3, source: "other", type: "pong" })).toBeUndefined();
        expect(parsePong(null)).toBeUndefined();
    });
});
