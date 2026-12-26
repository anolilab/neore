import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { watchForUpdates } from "./update-watch";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Answer = (events: EventEmitter) => Promise<{ downloadPromise?: Promise<unknown> } | null>;

const NOTHING_NEW = {};

const start = (answer: Answer = async () => NOTHING_NEW) => {
    // eslint-disable-next-line unicorn/prefer-event-target -- stands in for the updater, which is an EventEmitter
    const events = new EventEmitter();
    const computer = { isOnline: true, wake: (): void => {} };
    const checkForUpdates = vi.fn(async () => await answer(events));
    const failed = vi.fn();

    watchForUpdates({
        failed,
        isOnline: () => computer.isOnline,
        onWake: (listener) => {
            computer.wake = listener;
        },
        updater: { checkForUpdates, on: (event, listener) => events.on(event, listener) },
    });

    return { checkForUpdates, computer, failed };
};

describe("watchForUpdates", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        // No more and no less than the hour.
        vi.spyOn(Math, "random").mockReturnValue(0.5);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("looks at the start and then every hour", async () => {
        const { checkForUpdates } = start();

        expect(checkForUpdates).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(4);
    });

    it("looks soon after a wake, but not at each of many", async () => {
        const { checkForUpdates, computer } = start();

        await vi.advanceTimersByTimeAsync(20 * MINUTE);
        computer.wake();
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(checkForUpdates).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        computer.wake();
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(checkForUpdates).toHaveBeenCalledTimes(2);
    });

    it("never looks twice at once: the next look waits for the download under way", async () => {
        let lose = (_error: Error): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const downloadPromise = new Promise((_resolve, reject) => {
            lose = reject;
        });
        const { checkForUpdates, computer } = start(async () => {
            return { downloadPromise };
        });

        await vi.advanceTimersByTimeAsync(2 * HOUR);
        computer.wake();
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(1);

        lose(new Error("the connection was lost"));
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(2);
    });

    it("stops once an update is downloaded, also when the system then refuses it", async () => {
        const { checkForUpdates, computer } = start(async (events) => {
            events.emit("update-downloaded");

            return { downloadPromise: Promise.reject(new Error("the signature is not valid")) };
        });

        await vi.advanceTimersByTimeAsync(24 * HOUR);
        computer.wake();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it("stops in a build that does not update itself", async () => {
        const { checkForUpdates } = start(async () => null);

        await vi.advanceTimersByTimeAsync(24 * HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it("says and asks nothing while offline, and looks when the computer is back", async () => {
        const { checkForUpdates, computer, failed } = start();

        computer.isOnline = false;
        await vi.advanceTimersByTimeAsync(10 * HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(1);
        expect(failed).not.toHaveBeenCalled();

        computer.isOnline = true;
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(checkForUpdates).toHaveBeenCalledTimes(2);
    });

    it("waits longer after each failure, also over a wake, and an hour again after a good look", async () => {
        const down = new Error("503");
        let isDown = true;
        const { checkForUpdates, computer, failed } = start(async () => {
            if (isDown) {
                throw down;
            }

            return NOTHING_NEW;
        });

        await vi.advanceTimersByTimeAsync(HOUR);
        computer.wake();
        await vi.advanceTimersByTimeAsync(HOUR - 1);
        expect(checkForUpdates).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(checkForUpdates).toHaveBeenCalledTimes(2);
        expect(failed).toHaveBeenLastCalledWith(down);

        isDown = false;
        await vi.advanceTimersByTimeAsync(4 * HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(checkForUpdates).toHaveBeenCalledTimes(4);
    });
});
