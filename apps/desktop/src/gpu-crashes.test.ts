import { describe, expect, it, vi } from "vitest";

import { GPU_CRASH_SWITCH, surviveGpuCrashes } from "./gpu-crashes";

type Gone = (event: unknown, details: { exitCode: number; reason: string; type: string }) => void;

const start = () => {
    const appendSwitch = vi.fn();
    const log = vi.fn();
    let gone: Gone = () => {};

    surviveGpuCrashes(
        {
            commandLine: { appendSwitch },
            on: (_event, listener) => {
                gone = listener;
            },
        },
        log,
    );

    return { appendSwitch, crash: (type = "GPU", reason = "crashed") => gone({}, { exitCode: 11, reason, type }), log };
};

describe("surviveGpuCrashes", () => {
    it("asks Chromium not to end the app over a graphics process that keeps crashing", () => {
        expect(start().appendSwitch).toHaveBeenCalledExactlyOnceWith(GPU_CRASH_SWITCH);
    });

    it("logs the first crashes, then only now and then", () => {
        const { crash, log } = start();

        for (let count = 0; count < 250; count += 1) {
            crash();
        }

        expect(log).toHaveBeenCalledTimes(7);
        expect(log.mock.lastCall?.[0]).toContain("200 so far");
    });

    it("counts neither another process nor an orderly end", () => {
        const { crash, log } = start();

        crash("Utility");
        crash("GPU", "clean-exit");
        expect(log).not.toHaveBeenCalled();
    });
});
