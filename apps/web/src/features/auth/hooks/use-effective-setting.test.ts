import { describe, expect, it } from "vitest";

import { effectiveSettingOf } from "./use-effective-setting";

const policy = (settings: Record<string, { locked: boolean; value: boolean }>) => {
    return { policy: { schemaVersion: 1 as const, settings }, revision: 1, updatedAt: 1 };
};

describe("effectiveSettingOf", () => {
    it("keeps the person's own value with no policy or none for the key", () => {
        expect(effectiveSettingOf(null, "memoryEnabled", false)).toBe(false);
        expect(effectiveSettingOf(undefined, "memoryEnabled", undefined)).toBeUndefined();
        expect(effectiveSettingOf(policy({}), "memoryEnabled", true)).toBe(true);
    });

    it("fills a default only where the person never chose, and lets a lock override what they stored", () => {
        const defaults = policy({ memoryEnabled: { locked: false, value: true } });

        expect(effectiveSettingOf(defaults, "memoryEnabled", undefined)).toBe(true);
        expect(effectiveSettingOf(defaults, "memoryEnabled", false)).toBe(false);
        expect(effectiveSettingOf(policy({ memoryEnabled: { locked: true, value: false } }), "memoryEnabled", true)).toBe(false);
    });
});
