import { afterEach, describe, expect, it, vi } from "vitest";

import { getNativeDeviceLoad } from "./device-bridge";

const installShell = (loadReport: () => Promise<unknown>): void => {
    Object.assign(globalThis, {
        neoreNative: {
            capabilities: ["device"],
            device: { execute: vi.fn(), loadReport },
            notify: vi.fn(),
            onCompose: vi.fn(),
            takePendingCompose: vi.fn(),
        },
    });
};

afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { neoreNative?: unknown }).neoreNative;
});

describe("getNativeDeviceLoad", () => {
    it("gives up on a shell that never answers, so the heartbeat still goes out", async () => {
        vi.useFakeTimers();
        installShell(() => new Promise(() => {}));

        const load = getNativeDeviceLoad();

        await vi.advanceTimersByTimeAsync(2000);

        await expect(load).resolves.toBeUndefined();
    });

    it("passes on the shell's signed report", async () => {
        installShell(async () => {
            return { payload: "p", signature: "s" };
        });

        await expect(getNativeDeviceLoad()).resolves.toEqual({ payload: "p", signature: "s" });
    });
});
