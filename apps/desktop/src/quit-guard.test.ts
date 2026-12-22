import { afterEach, describe, expect, it, vi } from "vitest";

import type { QuitGuardOptions } from "./quit-guard.js";
import { createQuitGuard, SHUTDOWN_WINDOW_MS } from "./quit-guard.js";

const setup = (overrides: Partial<QuitGuardOptions> = {}) => {
    const options = {
        ask: vi.fn<QuitGuardOptions["ask"]>(async () => false),
        keepRunning: vi.fn<QuitGuardOptions["keepRunning"]>(),
        log: vi.fn<(message: string) => void>(),
        quit: vi.fn<QuitGuardOptions["quit"]>(),
        running: vi.fn<QuitGuardOptions["running"]>(() => ["agent"]),
        ...overrides,
    };
    const guard = createQuitGuard({ ...options, ...overrides });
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
