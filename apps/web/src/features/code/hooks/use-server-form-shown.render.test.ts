// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DEVICE_PAIRED_EVENT } from "@/features/devices/lib/device-events";

import { useServerFormShown } from "./use-server-form-shown";

const native = vi.hoisted(() => {
    return { deviceId: undefined as string | undefined };
});

vi.mock("@/lib/native/device-bridge", () => {
    return {
        getNativeDeviceStatus: async () => {
            return { deviceId: native.deviceId };
        },
        onNativeDeviceChanged: (handler: () => void) => {
            handler();

            return () => {};
        },
    };
});

describe(useServerFormShown, () => {
    it("shows the server form once this computer is paired, without waiting for a shell change", async () => {
        native.deviceId = undefined;
        const { result } = renderHook(() => useServerFormShown([{ _id: "d1" }]));

        // The read is a resolved promise: one flush settles it, no polling.
        await act(async () => {
            await Promise.resolve();
        });

        expect(result.current).toBe(false);

        native.deviceId = "d1";
        await act(async () => {
            globalThis.dispatchEvent(new Event(DEVICE_PAIRED_EVENT));
        });

        expect(result.current).toBe(true);
    });
});
