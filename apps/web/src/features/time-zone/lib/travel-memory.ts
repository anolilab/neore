import type { TravelMemory } from "@neore/client-runtime";
import { parseTravelMemory } from "@neore/client-runtime";

/** Apart from the prompt, so the sign-out paths that drop it, which every page loads, do not bring the prompt's code with them. */
const KEY_PREFIX = "neore-travel-zone:";

export const readTravelMemory = (userId: string): TravelMemory => {
    try {
        return parseTravelMemory(globalThis.localStorage.getItem(`${KEY_PREFIX}${userId}`));
    } catch {
        return parseTravelMemory(null);
    }
};

export const writeTravelMemory = (userId: string, memory: TravelMemory): void => {
    try {
        globalThis.localStorage.setItem(`${KEY_PREFIX}${userId}`, JSON.stringify(memory));
    } catch {
        // Blocked or full: the person is asked again next time.
    }
};

/** Removes what this device remembers of `userId`'s time zones; every account's when it is undefined. */
export const dropTravelMemory = (userId?: string): void => {
    try {
        for (const key of Object.keys(globalThis.localStorage)) {
            if (key.startsWith(KEY_PREFIX) && (userId === undefined || key === `${KEY_PREFIX}${userId}`)) {
                globalThis.localStorage.removeItem(key);
            }
        }
    } catch {
        // Blocked storage holds nothing to remove.
    }
};
