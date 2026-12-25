/**
 * Whether the device is somewhere else than the person's saved time zone says, and what to do about it. The zone is never changed
 * without the person's word: they accept an offer, or they have switched on the automatic update.
 */

/** What this device remembers for one account. */
export interface TravelMemory {
    /** Zones the person chose not to switch to. */
    dismissed: ReadonlyArray<string>;
    /** The zone this device was last seen in. */
    lastZone?: string;
}

export const EMPTY_TRAVEL_MEMORY: TravelMemory = { dismissed: [] };

const MAX_DISMISSED = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

const wallClock = (zone: string): Intl.DateTimeFormat | undefined => {
    try {
        return new Intl.DateTimeFormat("en-US", { dateStyle: "short", timeStyle: "short", timeZone: zone });
    } catch {
        return undefined;
    }
};

/** Whether two zones show the same time all year, as two names of one zone do, or Berlin and Vienna. An unknown zone matches only itself. */
export const showsSameTime = (left: string, right: string, now: number): boolean => {
    if (left === right) {
        return true;
    }

    const [first, second] = [wallClock(left), wallClock(right)];

    if (!first || !second) {
        return false;
    }

    // One look a week over the coming year sees every difference in offset, however short the weeks between two clock changes.
    return Array.from({ length: 53 }, (_, week) => now + week * 7 * DAY_MS).every((at) => first.format(at) === second.format(at));
};

/**
 * `offer`: ask whether to switch. `update`: switch and say so, which needs the setting AND that this device itself moved, away from the
 * zone the account is in: a laptop left at home, or opened again after a trip, must not take the zone back from the phone that travels.
 */
export const travelAction = ({
    automatic,
    deviceZone,
    memory,
    now,
    savedZone,
}: {
    automatic: boolean;
    deviceZone: string;
    memory: TravelMemory;
    now: number;
    savedZone: string | null | undefined;
}): "none" | "offer" | "update" => {
    if (!savedZone || showsSameTime(savedZone, deviceZone, now)) {
        return "none";
    }

    const { lastZone } = memory;

    if (automatic && lastZone !== undefined && lastZone !== deviceZone && showsSameTime(lastZone, savedZone, now)) {
        return "update";
    }

    return memory.dismissed.includes(deviceZone) ? "none" : "offer";
};

export const withDismissedZone = (memory: TravelMemory, zone: string): TravelMemory => {
    return { ...memory, dismissed: [zone, ...memory.dismissed.filter((other) => other !== zone)].slice(0, MAX_DISMISSED) };
};

/** The stored memory. Anything unreadable reads as empty, so the person is asked again. */
export const parseTravelMemory = (stored: string | null | undefined): TravelMemory => {
    if (!stored) {
        return EMPTY_TRAVEL_MEMORY;
    }

    try {
        const { dismissed, lastZone } = JSON.parse(stored) as { dismissed?: unknown; lastZone?: unknown };

        return {
            dismissed: Array.isArray(dismissed) ? dismissed.filter((zone): zone is string => typeof zone === "string").slice(0, MAX_DISMISSED) : [],
            ...(typeof lastZone === "string" && { lastZone }),
        };
    } catch {
        return EMPTY_TRAVEL_MEMORY;
    }
};
