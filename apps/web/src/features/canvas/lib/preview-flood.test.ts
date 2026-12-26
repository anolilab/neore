import { expect, it } from "vitest";

import { createFloodGate, createReloadGate, FLOOD_PER_SECOND, MESSAGES_PER_SECOND } from "./preview-flood";

it("reads a page's messages up to the limit, drops the rest, reports a flood, and starts over each second", () => {
    const gate = createFloodGate();
    const results = Array.from({ length: FLOOD_PER_SECOND + 1 }, () => gate(1, 0));

    expect(results[MESSAGES_PER_SECOND - 1]).toBe("ok");
    expect(results[MESSAGES_PER_SECOND]).toBe("drop");
    expect(results.at(-1)).toBe("flood");
    expect(gate(1, 1000)).toBe("ok");
});

it("counts two frames that take turns each on its own, so neither escapes the limit", () => {
    const gate = createFloodGate();
    const results = Array.from({ length: 2 * (FLOOD_PER_SECOND + 1) }, (_, index) => gate((index % 2) + 1, 0));

    expect(results.filter((result) => result === "flood").length).toBeGreaterThan(0);
    expect(gate(3, 0)).toBe("ok");
    expect(gate(1, 1000)).toBe("ok");
});

it("lets a page that restarts itself have its document again, unless it does so without a pause", () => {
    const isAllowed = createReloadGate();

    expect(Array.from({ length: 30 }, (_, index) => isAllowed(index * 3000)).every(Boolean)).toBe(true);
    expect(Array.from({ length: 30 }, () => isAllowed(200_000)).filter(Boolean)).toHaveLength(5);
});
