// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { shareReadings } from "./shared-reader";
import type { ProcessUsage } from "./spent";

const HANGS = async (): Promise<ProcessUsage[]> => await new Promise<never>(() => {});

describe(shareReadings, () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: 1_000_000 });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("reads once for all who ask at the same moment, and again a second later", async () => {
        const read = vi.fn(async () => []);
        const share = shareReadings(read);

        await Promise.all([share([1, 2], [], []), share([1], [], []), share([2], [], [])]);

        expect(read).toHaveBeenCalledTimes(1);

        // Another root is another question.
        await share([3], [], []);

        expect(read).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(1000);
        await share([3], [], []);

        expect(read).toHaveBeenCalledTimes(3);
    });

    it("drops a reading over half a second and waits longer each time, for at most five minutes", async () => {
        const read = vi.fn<() => Promise<ProcessUsage[]>>(async () => {
            throw new Error("no list");
        });
        const share = shareReadings(read);

        for (const minutes of [1, 2, 4, 5, 5]) {
            read.mockClear();
            // eslint-disable-next-line no-await-in-loop -- one wait after the other
            await expect(share([1], [], [])).rejects.toThrow("no list");

            vi.advanceTimersByTime(minutes * 60_000 - 1);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(share([1], [], [])).rejects.toThrow("held back");
            expect(read).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(1);
        }

        // One that works ends it.
        read.mockResolvedValue([]);
        await share([1], [], []);
        vi.advanceTimersByTime(2000);

        await expect(share([1], [], [])).resolves.toStrictEqual([]);
    });

    it("does not start a second reading while a dropped one still runs", async () => {
        const read = vi.fn(HANGS);
        const share = shareReadings(read);
        const dropped = expect(share([1], [], [])).rejects.toThrow("took too long");

        await vi.advanceTimersByTimeAsync(500);
        await dropped;
        vi.advanceTimersByTime(60 * 60_000);

        await expect(share([1], [], [])).rejects.toThrow("held back");
        expect(read).toHaveBeenCalledTimes(1);
    });
});
