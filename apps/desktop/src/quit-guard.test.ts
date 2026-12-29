import { afterEach, describe, expect, it, vi } from "vitest";

import type { QuitGuardOptions } from "./quit-guard.js";
import { createQuitGuard, quitOnSignals, quitQuestionParent, SHUTDOWN_WINDOW_MS } from "./quit-guard.js";

const setup = (overrides: Partial<QuitGuardOptions> = {}) => {
    const options = {
        ask: vi.fn<QuitGuardOptions["ask"]>(async () => false),
        keepRunning: vi.fn<QuitGuardOptions["keepRunning"]>(),
        log: vi.fn<(message: string) => void>(),
        quit: vi.fn<QuitGuardOptions["quit"]>(),
        refocus: vi.fn<QuitGuardOptions["refocus"]>(),
        running: vi.fn<QuitGuardOptions["running"]>(() => ["agent"]),
        ...overrides,
    };
    const guard = createQuitGuard(options);
    const attempt = (): boolean => guard.holds({ preventDefault: () => {} });
    const settle = async (): Promise<void> => {
        await vi.waitFor(() => {
            expect(vi.mocked(options.quit).mock.calls.length + vi.mocked(options.keepRunning).mock.calls.length).toBeGreaterThan(0);
        });
    };

    return { attempt, guard, options, settle };
};

describe("quit guard", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("lets a quit through at once when nothing is running", () => {
        const { attempt, options } = setup({ running: () => undefined });

        expect(attempt()).toBe(false);
        expect(options.ask).not.toHaveBeenCalled();
    });

    it("keeps running when the person says so, and asks again next time", async () => {
        const { attempt, options, settle } = setup();

        expect(attempt()).toBe(true);
        await settle();

        expect(options.keepRunning).toHaveBeenCalledTimes(1);
        expect(options.quit).not.toHaveBeenCalled();
        expect(attempt()).toBe(true);
    });

    it("quits once confirmed, and only that one quit passes unasked", async () => {
        const { attempt, options, settle } = setup({ ask: vi.fn<QuitGuardOptions["ask"]>(async () => true) });

        attempt();
        await settle();

        expect(attempt()).toBe(false);
        expect(attempt()).toBe(true);
        expect(options.quit).toHaveBeenCalledTimes(1);
    });

    it("asks one question for repeated quits", async () => {
        const { attempt, options, settle } = setup();

        attempt();
        attempt();
        await settle();

        expect(options.ask).toHaveBeenCalledTimes(1);
        expect(options.refocus).toHaveBeenCalledTimes(1);
    });

    it("lets the quit through when the check for running work throws", () => {
        const { attempt, options } = setup({
            running: () => {
                throw new Error("no view");
            },
        });

        expect(attempt()).toBe(false);
        expect(options.log).toHaveBeenCalledTimes(1);
    });

    it("does not quit when coming back after Keep running fails", async () => {
        const { attempt, options } = setup({
            keepRunning: () => {
                throw new Error("no window");
            },
        });

        attempt();

        await vi.waitFor(() => {
            expect(options.log).toHaveBeenCalledTimes(1);
        });
        expect(options.quit).not.toHaveBeenCalled();
    });

    it("quits on a signal without a question, also after Keep running", async () => {
        const { attempt, guard, options, settle } = setup();
        const listeners = new Map<string, () => void>();

        quitOnSignals(guard, { on: (signal, listener) => listeners.set(signal, listener) }, "linux");
        attempt();
        await settle();
        listeners.get("SIGTERM")?.();

        expect(new Set(listeners.keys())).toStrictEqual(new Set(["SIGHUP", "SIGINT", "SIGTERM"]));
        expect(options.quit).toHaveBeenCalledTimes(1);
        expect(attempt()).toBe(false);
        expect(options.ask).toHaveBeenCalledTimes(1);
    });

    it("quits without a question when the check finds nothing", async () => {
        const { attempt, options, settle } = setup({ running: async () => [] });

        expect(attempt()).toBe(true);
        await settle();

        expect(options.ask).not.toHaveBeenCalled();
        expect(options.quit).toHaveBeenCalledTimes(1);
    });

    it("quits when the question cannot be asked", async () => {
        const { attempt, options, settle } = setup({
            ask: async () => {
                throw new Error("no dialog");
            },
        });

        attempt();
        await settle();

        expect(options.quit).toHaveBeenCalledTimes(1);
    });

    it("never holds up a system shutdown, even with the question open, and asks again if it was called off", () => {
        vi.useFakeTimers();

        const { attempt, guard, options } = setup({ ask: async () => new Promise<boolean>(() => {}) });

        attempt();
        guard.systemShutdown();

        expect(options.quit).toHaveBeenCalledTimes(1);
        expect(attempt()).toBe(false);

        vi.advanceTimersByTime(SHUTDOWN_WINDOW_MS);

        expect(attempt()).toBe(true);
    });
});

describe("quitQuestionParent", () => {
    const place = { focused: undefined, isRecording: true, main: "main window", platform: "darwin" as const };

    it.each([
        ["the focused window takes it", { ...place, focused: "a thread" }, "a thread", 0],
        ["the main window takes it when only the dictation window has the focus", place, "main window", 0],
        ["the recording ends first when no window can take it", { ...place, main: undefined }, undefined, 1],
        ["nothing is recorded", { ...place, isRecording: false }, undefined, 0],
        ["the question stops nothing on other systems", { ...place, platform: "win32" as const }, undefined, 0],
    ])("%s", async (_name, state, parent, ended) => {
        const endRecording = vi.fn(async () => {});

        expect(await quitQuestionParent({ ...state, endRecording })).toBe(parent);
        expect(endRecording).toHaveBeenCalledTimes(ended);
    });
});
