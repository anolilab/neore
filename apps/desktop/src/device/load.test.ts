import { afterEach, describe, expect, it, vi } from "vitest";

import type { LoadReading } from "./load";
import { availableMemoryKb, createDiskReader, createLoadMonitor, DISK_DEADLINE_MS, LOAD_STALE_MS } from "./load";

const GIB = 1024 ** 3;
const STEP_MS = 30_000;

/** A computer whose readings the test sets; each `beat` is one heartbeat later. */
const fakeComputer = () => {
    const state = { at: 0, busy: 0, busyShare: 0.1, diskFreeBytes: 100 * GIB, free: 0.5, total: 0 };
    const monitor = createLoadMonitor({
        now: () => state.at,
        read: async (): Promise<LoadReading> => {
            return { cpu: { busy: state.busy, total: state.total }, diskFreeBytes: state.diskFreeBytes, memory: { availableKb: state.free * 1000, totalKb: 1000 } };
        },
    });
    const beat = async (afterMs = STEP_MS) => {
        state.at += afterMs;
        state.total += 1000;
        state.busy += 1000 * state.busyShare;

        return await monitor.sample();
    };

    return { beat, monitor, state };
};

afterEach(() => {
    vi.useRealTimers();
});

describe("load warnings", () => {
    it("raises the processor warning only when it stays busy, and clears it only well below that", async () => {
        const { beat, state } = fakeComputer();

        await beat();
        state.busyShare = 0.95;

        await expect(beat()).resolves.toMatchObject({ highCpu: false });
        await beat();
        await expect(beat()).resolves.toMatchObject({ highCpu: false });
        await expect(beat()).resolves.toMatchObject({ highCpu: true });

        state.busyShare = 0.8;
        await beat();
        await expect(beat()).resolves.toMatchObject({ highCpu: true });

        state.busyShare = 0.2;
        await expect(beat()).resolves.toMatchObject({ highCpu: true });
        await expect(beat()).resolves.toMatchObject({ highCpu: false });
    });

    it("judges memory and disk with two lines each", async () => {
        const { beat, state } = fakeComputer();

        state.free = 0.05;
        state.diskFreeBytes = 4 * GIB;

        await expect(beat()).resolves.toStrictEqual({ highCpu: false, lowDisk: true, lowMemory: false });
        await expect(beat()).resolves.toStrictEqual({ highCpu: false, lowDisk: true, lowMemory: true });

        state.free = 0.1;
        state.diskFreeBytes = 6 * GIB;
        await beat();
        await expect(beat()).resolves.toStrictEqual({ highCpu: false, lowDisk: true, lowMemory: true });

        state.free = 0.3;
        state.diskFreeBytes = 20 * GIB;
        await beat();
        await expect(beat()).resolves.toStrictEqual({ highCpu: false, lowDisk: false, lowMemory: false });
    });

    it("shows nothing from a stale sample and starts over after a gap", async () => {
        const { beat, monitor, state } = fakeComputer();

        state.diskFreeBytes = GIB;
        state.free = 0.01;
        await beat();
        await beat();

        expect(monitor.current()).toStrictEqual({ highCpu: false, lowDisk: true, lowMemory: true });

        state.at += LOAD_STALE_MS + 1;

        expect(monitor.current()).toStrictEqual({ highCpu: false, lowDisk: false, lowMemory: false });
        await expect(beat()).resolves.toStrictEqual({ highCpu: false, lowDisk: true, lowMemory: false });
    });

    it("drops a sample the clock has been set back behind", async () => {
        const { beat, monitor, state } = fakeComputer();

        state.diskFreeBytes = GIB;
        await beat();
        state.at -= 60 * 60_000;

        expect(monitor.current()).toStrictEqual({ highCpu: false, lowDisk: false, lowMemory: false });

        state.diskFreeBytes = 100 * GIB;

        await expect(monitor.sample()).resolves.toMatchObject({ lowDisk: false });
    });

    it("starts over after a clock set back, even when the clock passes the old sample during the read", async () => {
        let at = 1_000_000;
        let readTakesMs = 0;
        let diskFreeBytes = GIB;
        const monitor = createLoadMonitor({
            now: () => at,
            read: async (): Promise<LoadReading> => {
                at += readTakesMs;

                return { cpu: { busy: 0, total: 0 }, diskFreeBytes, memory: undefined };
            },
        });

        await expect(monitor.sample()).resolves.toMatchObject({ lowDisk: true });

        at -= 10_000;
        readTakesMs = 20_000;
        // Between the two disk lines: only a warning still latched from before would stay on.
        diskFreeBytes = 6 * GIB;

        await expect(monitor.sample()).resolves.toMatchObject({ lowDisk: false });
    });

    it("answers without the disk while its read hangs, and starts no second one", async () => {
        vi.useFakeTimers();

        const free = vi.fn(async () => await new Promise<number>(() => {}));
        const read = createDiskReader(free);

        const first = read();

        await vi.advanceTimersByTimeAsync(DISK_DEADLINE_MS);

        const second = read();

        await vi.advanceTimersByTimeAsync(DISK_DEADLINE_MS);

        await expect(Promise.all([first, second])).resolves.toStrictEqual([undefined, undefined]);

        expect(free).toHaveBeenCalledTimes(1);
    });

    it("counts a second question just after a sample as the same sample", async () => {
        const { beat, state } = fakeComputer();

        state.free = 0.01;
        await beat();

        await expect(beat(1000)).resolves.toMatchObject({ lowMemory: false });
    });

    it("counts reclaimable memory as available", () => {
        expect(availableMemoryKb({ available: 800, free: 10, total: 1000 }, "linux")).toBe(800);
        expect(availableMemoryKb({ fileBacked: 300, free: 10, purgeable: 100, total: 1000 }, "darwin")).toBe(410);
        expect(availableMemoryKb({ free: 500, total: 1000 }, "win32")).toBe(500);
    });
});
