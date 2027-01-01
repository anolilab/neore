import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createNetworkChangeFilter, createReturnSignal, MIN_GAP_MS, SETTLE_MS } from "./return-signal";

const setup = (over: { isSignedIn?: boolean; shouldRead?: boolean } = {}) => {
    const phone = { isSignedIn: over.isSignedIn ?? true, listeners: new Set<() => void>(), shouldRead: over.shouldRead ?? true, state: "active" };
    const raise = vi.fn();
    const wake = vi.fn();
    const signal = createReturnSignal({
        appState: {
            current: () => phone.state,
            subscribe: (listener) => {
                phone.listeners.add(listener);

                return () => phone.listeners.delete(listener);
            },
        },
        isSignedIn: () => phone.isSignedIn,
        raise,
        shouldRead: () => phone.shouldRead,
        wake,
    });
    /** The phone reports a new app state. */
    const go = (state: string) => {
        phone.state = state;

        for (const listener of phone.listeners) {
            listener();
        }
    };

    return { go, phone, raise, signal, wake };
};

describe(createReturnSignal, () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("checks the connection at once and reads once after a return from the background", () => {
        const { go, raise, wake } = setup();

        go("background");
        go("inactive");
        go("active");

        expect(wake).toHaveBeenCalledOnce();
        expect(raise).not.toHaveBeenCalled();

        vi.advanceTimersByTime(SETTLE_MS);

        expect(raise).toHaveBeenCalledOnce();
    });

    it("does nothing for a system sheet or a glance that never reached the background", () => {
        const { go, raise, wake } = setup();

        go("inactive");
        go("active");
        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(wake).not.toHaveBeenCalled();
        expect(raise).not.toHaveBeenCalled();
    });

    it("reads once for several quick returns", () => {
        const { go, raise } = setup();

        for (let index = 0; index < 5; index += 1) {
            go("background");
            go("active");
            vi.advanceTimersByTime(SETTLE_MS / 5);
        }

        vi.advanceTimersByTime(SETTLE_MS);

        expect(raise).toHaveBeenCalledOnce();
    });

    it("reads a later glance away once the gap since the last read has passed, not sooner", () => {
        const { go, raise } = setup();

        go("background");
        go("active");
        vi.advanceTimersByTime(SETTLE_MS);

        expect(raise).toHaveBeenCalledOnce();

        go("background");
        go("active");
        vi.advanceTimersByTime(SETTLE_MS);

        expect(raise).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(raise).toHaveBeenCalledTimes(2);
    });

    it("runs nothing while the app is in the background", () => {
        const { go, raise, signal, wake } = setup();

        go("background");
        go("active");
        go("background");

        expect(vi.getTimerCount()).toBe(0);

        signal.networkChanged();
        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(wake).toHaveBeenCalledOnce();
        expect(raise).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("checks the connection and reads once when the network changes, however often it reports", () => {
        const { raise, signal, wake } = setup();

        signal.networkChanged();
        signal.networkChanged();
        signal.networkChanged();

        expect(wake).toHaveBeenCalledTimes(3);

        vi.advanceTimersByTime(SETTLE_MS);

        expect(raise).toHaveBeenCalledOnce();
    });

    it("does nothing for nobody signed in", () => {
        const { go, phone, raise, signal, wake } = setup({ isSignedIn: false });

        go("background");
        go("active");
        signal.networkChanged();
        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(wake).not.toHaveBeenCalled();
        expect(raise).not.toHaveBeenCalled();

        // A sign-out while the read waits cancels it.
        phone.isSignedIn = true;
        signal.networkChanged();
        phone.isSignedIn = false;
        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(raise).not.toHaveBeenCalled();
    });

    it("leaves the read to the reconnect while the app is offline, and still checks the connection", () => {
        const { go, raise, wake } = setup({ shouldRead: false });

        go("background");
        go("active");
        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(wake).toHaveBeenCalledOnce();
        expect(raise).not.toHaveBeenCalled();
    });

    it("schedules no read of its own when the app was offline at the return, though it is back online when the timer would fire", () => {
        const { go, phone, raise, wake } = setup({ shouldRead: false });

        go("background");
        go("active");
        phone.shouldRead = true;

        expect(vi.getTimerCount()).toBe(0);

        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(wake).toHaveBeenCalledOnce();
        expect(raise).not.toHaveBeenCalled();
    });

    it("leaves no listener and no timer after it is stopped", () => {
        const { go, phone, raise, signal, wake } = setup();

        go("background");
        go("active");
        signal.stop();

        expect(phone.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);

        signal.networkChanged();
        vi.advanceTimersByTime(MIN_GAP_MS);

        expect(wake).toHaveBeenCalledOnce();
        expect(raise).not.toHaveBeenCalled();
    });
});

describe(createNetworkChangeFilter, () => {
    it("takes the first report as what later ones are compared with, and a repeat of it as no change", () => {
        const filter = createNetworkChangeFilter();

        expect(filter.changed({ isConnected: true, type: "WIFI" })).toBe(false);
        expect(filter.changed({ isConnected: true, type: "WIFI" })).toBe(false);
    });

    it("sees a change of type or of connection", () => {
        const filter = createNetworkChangeFilter();

        filter.seed({ isConnected: true, type: "WIFI" });
        filter.seed({ isConnected: false, type: "NONE" });

        expect(filter.changed({ isConnected: true, type: "CELLULAR" })).toBe(true);
        expect(filter.changed({ isConnected: true, type: "CELLULAR" })).toBe(false);
        expect(filter.changed({ isConnected: false, type: "NONE" })).toBe(true);
    });
});
