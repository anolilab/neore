/**
 * Which of a computer's load warnings (low memory, low disk, busy processor) are shown, and which the person has hidden.
 * The hidden ones are this viewer's choice in this browser, per computer and per warning.
 */
import { isDeviceOnline } from "@neore/client-runtime";
import { useSyncExternalStore } from "react";

export type LoadWarning = "highCpu" | "lowDisk" | "lowMemory";

export const LOAD_WARNINGS: ReadonlyArray<LoadWarning> = ["lowMemory", "lowDisk", "highCpu"];

/** The coding agent that used the most when a warning was raised: its name, its chat and MiB, or percent of the processor. */
export interface LoadAgent {
    agentName: string;
    amount: number;
    /** A locked chat comes without its title. */
    isLocked?: true;
    /** The reply that ran when the computer reported, while it still runs: the one a Stop may end. */
    streamId?: string;
    threadId: string;
    title?: string;
}

/** An older computer, or one with no agent that holds enough to name, names none. */
export type DeviceLoad = Record<LoadWarning, boolean> & { highCpuAgent?: LoadAgent; lowMemoryAgent?: LoadAgent; reportedAt: number };

/** The warnings to believe: none from a computer that is offline, or whose report is as old as an offline one. */
export const currentLoadWarnings = (device: { lastSeenAt?: number; load?: DeviceLoad }, now: number): LoadWarning[] => {
    const { load } = device;

    if (load === undefined || !isDeviceOnline(device.lastSeenAt, now) || !isDeviceOnline(load.reportedAt, now)) {
        return [];
    }

    return LOAD_WARNINGS.filter((warning) => load[warning]);
};

export const hiddenLoadKey = (deviceId: string, warning: LoadWarning): string => `${deviceId}:${warning}`;

const STORAGE_KEY = "neore.hidden-load-warnings";
const NONE: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
/** What storage held when first asked, then the latest choice. */
const cache: { hidden?: ReadonlySet<string> } = {};

const read = (): ReadonlySet<string> => {
    if (cache.hidden === undefined) {
        try {
            const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");

            cache.hidden = new Set(Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : []);
        } catch {
            cache.hidden = NONE;
        }
    }

    return cache.hidden;
};

const write = (next: ReadonlySet<string>): void => {
    cache.hidden = next;

    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    } catch {
        // Storage is off: the choice lasts until the page is closed.
    }

    for (const listener of listeners) {
        listener();
    }
};

export const hideLoadWarning = (deviceId: string, warning: LoadWarning): void => {
    write(new Set([...read(), hiddenLoadKey(deviceId, warning)]));
};

export const showHiddenLoadWarnings = (deviceId: string): void => {
    write(new Set([...read()].filter((key) => !key.startsWith(`${deviceId}:`))));
};

// Another window of this browser changed the choice: read it again, so the next write builds on it.
const onStorage = (event: StorageEvent): void => {
    if (event.key !== STORAGE_KEY) {
        return;
    }

    cache.hidden = undefined;

    for (const listener of listeners) {
        listener();
    }
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    // Kept once added, so a change made while no warning is on screen is not missed. Adding it again does nothing.
    globalThis.addEventListener("storage", onStorage);

    return () => {
        listeners.delete(listener);
    };
};

export const useHiddenLoadWarnings = (): ReadonlySet<string> => useSyncExternalStore(subscribe, read, () => NONE);
