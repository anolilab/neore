import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCloseHold, createQuitWatch } from "./close-hold.js";

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

const harness = (quitting = () => false) => {
    const ask = vi.fn();
    const close = vi.fn();

    return { ask, close, hold: createCloseHold({ ask, close, quitting, waitMs: 1000 }) };
};

describe("createCloseHold", () => {
    it("holds the first close, asks the page once, and closes when the page answers", () => {
        const { ask, close, hold } = harness();

        expect(hold.onClose()).toBe(true);
        expect(hold.onClose()).toBe(true);
        expect(ask).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
        hold.answered();
        expect(close).toHaveBeenCalledTimes(1);
        // The close that follows is the real one.
        expect(hold.onClose()).toBe(false);
    });

    it("closes by itself when the page does not answer in time", () => {
        const { close, hold } = harness();

        hold.onClose();
        vi.advanceTimersByTime(999);
        expect(close).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it("does not hold a close during a quit", () => {
        const { ask, hold } = harness(() => true);

        expect(hold.onClose()).toBe(false);
        expect(ask).not.toHaveBeenCalled();
    });

    it("drops a waiting close when the window is opened again, and holds the next one", () => {
        const { ask, close, hold } = harness();

        hold.onClose();
        hold.cancel();
        vi.advanceTimersByTime(5000);
        hold.answered();
        expect(close).not.toHaveBeenCalled();
        expect(hold.onClose()).toBe(true);
        expect(ask).toHaveBeenCalledTimes(2);
    });

    it("ignores an answer nobody asked for", () => {
        const { close, hold } = harness();

        hold.answered();
        expect(close).not.toHaveBeenCalled();
    });
});

describe("createQuitWatch", () => {
    it("is quitting after a quit nobody held", () => {
        const watch = createQuitWatch();

        watch.onBeforeQuit({ defaultPrevented: false });
        expect(watch.quitting()).toBe(true);
    });

    it("is not quitting after a quit that another listener held, such as the quit guard answered with Keep running", () => {
        const watch = createQuitWatch();

        watch.onBeforeQuit({ defaultPrevented: true });
        expect(watch.quitting()).toBe(false);
        watch.onBeforeQuit({ defaultPrevented: false });
        expect(watch.quitting()).toBe(true);
    });
});
