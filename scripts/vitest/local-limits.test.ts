import { describe, expect, it } from "vitest";

import { localWorkers } from "./local-limits";

describe(localWorkers, () => {
    it.each([
        { cores: 18, expected: 9, load: 0 },
        { cores: 18, expected: 6, load: 12 },
        { cores: 18, expected: 4, load: 40 },
        { cores: 10, expected: 4, load: 30 },
        { cores: 4, expected: 2, load: 0 },
        { cores: 2, expected: 2, load: 0 },
    ])("takes $expected workers of $cores cores at load $load", ({ cores, expected, load }) => {
        expect(localWorkers(cores, load)).toBe(expected);
    });
});
