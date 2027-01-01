/**
 * Whether this computer is low on memory or disk, or has had a busy processor for a while. Only the three answers
 * leave this module: the numbers they were judged from are kept here and never sent, shown or logged. What a coding
 * agent uses is measured apart (`load-agents.ts`).
 *
 * There is no timer: a sample is taken when the page asks for its report, which it does before each heartbeat.
 */
import { statfs } from "node:fs/promises";
import { cpus, homedir } from "node:os";

export interface LoadWarnings {
    highCpu: boolean;
    lowDisk: boolean;
    lowMemory: boolean;
}

export interface LoadReading {
    /** Processor time since boot, summed over all cores. The busy share is judged from the difference of two readings. */
    cpu: { busy: number; total: number };
    /** Free bytes on the disk that holds the home folder; `undefined` when it could not be read. */
    diskFreeBytes: number | undefined;
    memory: { availableKb: number; totalKb: number } | undefined;
}

export interface LoadSystem {
    now: () => number;
    read: () => Promise<LoadReading>;
}

const GIB = 1024 ** 3;

/**
 * Each warning is raised past one line and cleared only past another, after a number of samples in a row, so a value
 * that sits on a line does not switch it on and off.
 */
export const LOAD_LIMITS = {
    cpu: { clear: 0.75, clearSamples: 2, raise: 0.9, raiseSamples: 4 },
    disk: { clear: 7 * GIB, clearSamples: 1, raise: 5 * GIB, raiseSamples: 1 },
    memory: { clear: 0.12, clearSamples: 2, raise: 0.08, raiseSamples: 2 },
} as const;

/** A call sooner than this after the last sample (a window gaining focus) answers from it. */
export const LOAD_MIN_INTERVAL_MS = 20_000;
/** After a gap this long (sleep, no page asking) nothing seen before counts, and nothing older is shown. */
export const LOAD_STALE_MS = 90_000;

const NONE: LoadWarnings = { highCpu: false, lowDisk: false, lowMemory: false };

/** One warning: `tooMuch` and `fine` say on which side of its two lines a sample is, `undefined` when it has no sample. */
const createLatch = (limits: { clearSamples: number; raiseSamples: number }) => {
    let on = false;
    let streak = 0;

    return {
        next: (sample: { fine: boolean; tooMuch: boolean } | undefined): boolean => {
            if (sample === undefined) {
                on = false;
                streak = 0;
            } else if (on ? sample.fine : sample.tooMuch) {
                streak += 1;

                if (streak >= (on ? limits.clearSamples : limits.raiseSamples)) {
                    on = !on;
                    streak = 0;
                }
            } else {
                streak = 0;
            }

            return on;
        },
    };
};

export const createLoadMonitor = (system: LoadSystem) => {
    /** A clock set back makes the age negative: that sample is not recent either. */
    const isWithin = (at: number, ms: number): boolean => {
        const age = system.now() - at;

        return age >= 0 && age <= ms;
    };
    let latches = { cpu: createLatch(LOAD_LIMITS.cpu), disk: createLatch(LOAD_LIMITS.disk), memory: createLatch(LOAD_LIMITS.memory) };
    let warnings = NONE;
    let previous: { at: number; cpu: LoadReading["cpu"] } | undefined;
    let sampling: Promise<LoadWarnings> | undefined;

    /** Nothing seen before counts any more. */
    const startOver = (): void => {
        latches = { cpu: createLatch(LOAD_LIMITS.cpu), disk: createLatch(LOAD_LIMITS.disk), memory: createLatch(LOAD_LIMITS.memory) };
        previous = undefined;
    };

    const take = async (): Promise<LoadWarnings> => {
        const { cpu, diskFreeBytes, memory } = await system.read();
        const at = system.now();

        if (previous !== undefined && (at < previous.at || at - previous.at > LOAD_STALE_MS)) {
            startOver();
        }

        const total = previous === undefined ? 0 : cpu.total - previous.cpu.total;
        const busy = previous === undefined || total <= 0 ? undefined : (cpu.busy - previous.cpu.busy) / total;
        const available = memory === undefined || memory.totalKb <= 0 ? undefined : memory.availableKb / memory.totalKb;

        previous = { at, cpu };
        warnings = {
            highCpu: latches.cpu.next(busy === undefined ? undefined : { fine: busy < LOAD_LIMITS.cpu.clear, tooMuch: busy >= LOAD_LIMITS.cpu.raise }),
            lowDisk: latches.disk.next(
                diskFreeBytes === undefined ? undefined : { fine: diskFreeBytes > LOAD_LIMITS.disk.clear, tooMuch: diskFreeBytes < LOAD_LIMITS.disk.raise },
            ),
            lowMemory: latches.memory.next(
                available === undefined ? undefined : { fine: available > LOAD_LIMITS.memory.clear, tooMuch: available < LOAD_LIMITS.memory.raise },
            ),
        };

        return warnings;
    };

    const takeAndForget = async (): Promise<LoadWarnings> => {
        try {
            return await take();
        } finally {
            sampling = undefined;
        }
    };

    return {
        /** The warnings of the last sample, none once it is stale. Takes no sample. */
        current: (): LoadWarnings => (previous !== undefined && isWithin(previous.at, LOAD_STALE_MS) ? warnings : NONE),
        /** Takes a sample, unless one was just taken. Callers at the same moment share it. */
        sample: async (): Promise<LoadWarnings> => {
            if (previous !== undefined && isWithin(previous.at, LOAD_MIN_INTERVAL_MS - 1)) {
                return warnings;
            }

            // Noticed before the read: the clock may have passed the old sample again by the time it returns.
            if (previous !== undefined && system.now() < previous.at) {
                startOver();
            }

            sampling ??= takeAndForget();

            return await sampling;
        },
    };
};

/** Electron's `process.getSystemMemoryInfo()`, in kilobytes; which fields exist depends on the platform. */
export interface SystemMemory {
    available?: number;
    fileBacked?: number;
    free: number;
    purgeable?: number;
    total: number;
}

/**
 * The memory a program could get without swapping. Linux reports it as `available` (`free` leaves out the page
 * cache); macOS only counts idle pages as free, so what it can reclaim is added.
 */
export const availableMemoryKb = (memory: SystemMemory, platform: NodeJS.Platform): number => {
    if (platform === "linux") {
        return memory.available ?? memory.free;
    }

    return platform === "darwin" ? memory.free + (memory.fileBacked ?? 0) + (memory.purgeable ?? 0) : memory.free;
};

/** How long a sample waits for the disk: a hung network home folder must not hold up the processor and memory answers. */
export const DISK_DEADLINE_MS = 1000;

/** Reads the disk's free bytes. A read that is still out is waited on again, never doubled, and counts as not measured. */
export const createDiskReader = (free: () => Promise<number>): (() => Promise<number | undefined>) => {
    let pending: Promise<number | undefined> | undefined;

    const readAndForget = async (): Promise<number | undefined> => {
        try {
            return await free();
        } catch {
            return undefined;
        } finally {
            pending = undefined;
        }
    };

    return async () => {
        pending ??= readAndForget();

        return await Promise.race([
            pending,
            new Promise<undefined>((resolve) => {
                setTimeout(resolve, DISK_DEADLINE_MS);
            }),
        ]);
    };
};

/** The counters of the computer that cost next to nothing to read. */
export const readComputer = (): Pick<LoadReading, "cpu" | "memory"> => {
    let busy = 0;
    let total = 0;

    for (const { times } of cpus()) {
        const active = times.user + times.nice + times.sys + times.irq;

        busy += active;
        total += active + times.idle;
    }

    // Electron's own call; plain Node (the unit tests) has none, which reads as "not measured".
    const memory: SystemMemory | undefined = typeof process.getSystemMemoryInfo === "function" ? process.getSystemMemoryInfo() : undefined;

    return {
        cpu: { busy, total },
        memory: memory === undefined ? undefined : { availableKb: availableMemoryKb(memory, process.platform), totalKb: memory.total },
    };
};

export const systemLoad = (): LoadSystem => {
    const diskFreeBytes = createDiskReader(async () => {
        const disk = await statfs(homedir());

        return disk.bavail * disk.bsize;
    });

    return {
        now: () => Date.now(),
        read: async () => {
            const computer = readComputer();

            return { ...computer, diskFreeBytes: await diskFreeBytes() };
        },
    };
};
