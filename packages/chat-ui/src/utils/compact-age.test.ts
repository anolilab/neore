import { describe, expect, it } from "vitest";

import { formatCompactAge } from "./compact-age";

const NOW = Date.UTC(2026, 11, 26, 12);
const DAY = 24 * 3_600_000;

describe(formatCompactAge, () => {
    it("writes hours and days narrow", () => {
        expect(formatCompactAge(NOW - 2 * 3_600_000, "en", NOW)).toBe("2h");
        expect(formatCompactAge(NOW - 3 * DAY, "en", NOW)).toBe("3d");
    });

    it("writes months so they do not read as minutes", () => {
        const months = formatCompactAge(NOW - 65 * DAY, "en", NOW);
        const minutes = formatCompactAge(NOW - 5 * 60_000, "en", NOW);

        expect(months).toBe("2 mths");
        expect(months).not.toBe(minutes);
        expect(minutes).toBe("5m");
    });
});
