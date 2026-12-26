import { afterEach, describe, expect, it, vi } from "vitest";

import { localLimits, localWorkers } from "./local-limits";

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

describe(localLimits, () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("gives every config of a run the first answer", () => {
        vi.stubEnv("CI", "");
        vi.stubEnv("NEORE_LOCAL_WORKERS", "3");

        expect(localLimits()).toStrictEqual({ maxWorkers: 3 });
    });

    it("leaves CI to Vitest", () => {
        vi.stubEnv("CI", "true");

        expect(localLimits()).toStrictEqual({});
    });
});
