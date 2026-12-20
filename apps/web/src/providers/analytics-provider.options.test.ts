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

    it("does the same for a page whose redirect target is a snapshot link, and not for one whose target is something else", () => {
        const memoryOnly = { disable_session_recording: true, persistence: "memory", save_campaign_params: false, save_referrer: false };

        expect(posthogOptionsForPath("/auth/sign-in", "?redirectTo=%2Fsnapshot%2Fabc123")).toStrictEqual(memoryOnly);
        expect(posthogOptionsForPath("/de/auth/sign-in", "?redirectTo=%252Fsnapshot%252Fabc123")).toStrictEqual(memoryOnly);
        expect(posthogOptionsForPath("/auth/sign-in", "?redirectTo=%22%5Cu002fsnapshot%5Cu002fabc123%22")).toStrictEqual(memoryOnly);
        expect(posthogOptionsForPath("/auth/sign-in", "?redirectTo=%2Fchat%2Fthread-1")).toStrictEqual({});
        expect(posthogOptionsForPath("/auth/sign-in", "")).toStrictEqual({});
    });
});
