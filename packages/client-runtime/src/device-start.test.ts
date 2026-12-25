import { describe, expect, it } from "vitest";

import { DEVICE_ONLINE_WINDOW_MS, isDeviceOnline } from "./device-start";

describe("isDeviceOnline", () => {
    it("is online within the heartbeat window only", () => {
        expect(isDeviceOnline(1000, 1000 + DEVICE_ONLINE_WINDOW_MS)).toBe(true);
        expect(isDeviceOnline(1000, 1001 + DEVICE_ONLINE_WINDOW_MS)).toBe(false);
        expect(isDeviceOnline(undefined, 0)).toBe(false);
    });
});
