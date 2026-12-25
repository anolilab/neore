import { expect, it } from "vitest";

import { createFloodGate, FLOOD_PER_SECOND, MESSAGES_PER_SECOND } from "./preview-flood";

it("reads a page's messages up to the limit, drops the rest, reports a flood, and starts over each second", () => {
    const gate = createFloodGate();
    const results = Array.from({ length: FLOOD_PER_SECOND + 1 }, () => gate(1, 0));

    expect(results[MESSAGES_PER_SECOND - 1]).toBe("ok");
    expect(results[MESSAGES_PER_SECOND]).toBe("drop");
    expect(results.at(-1)).toBe("flood");
    expect(gate(1, 1000)).toBe("ok");
});
