import { describe, expect, it, vi } from "vitest";

import { posthogOptionsForPath } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

describe("posthogOptionsForPath", () => {
    it("keeps a page load that starts on a snapshot link in memory, out of recordings and without a stored first address, and no other page", () => {
        const memoryOnly = { disable_session_recording: true, persistence: "memory", save_campaign_params: false, save_referrer: false };

        expect(posthogOptionsForPath("/snapshot/abc123")).toStrictEqual(memoryOnly);
        expect(posthogOptionsForPath("/snapshot")).toStrictEqual(memoryOnly);
        expect(posthogOptionsForPath("/de/snapshot/abc123")).toStrictEqual(memoryOnly);
        expect(posthogOptionsForPath("/chat/thread-1")).toStrictEqual({});
        expect(posthogOptionsForPath("/snapshots-of-chat")).toStrictEqual({});
        expect(posthogOptionsForPath("/thread/abc123")).toStrictEqual({});
    });
});
