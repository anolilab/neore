import { isSnoozedWithoutEnd } from "@neore/client-runtime";
import { useEffect, useState } from "react";

import type { ThreadRow } from "@/offline/types";

import { useIsAppActive } from "./use-app-active";

/** The longest a timer can wait; a snooze that ends later is looked at again then. */
const MAX_TIMER_MS = 2_147_483_647;

const nextWakeOf = (rows: ReadonlyArray<ThreadRow>, now: number): number | undefined => {
    let next: number | undefined;

    for (const { snoozedUntil } of rows) {
        if (snoozedUntil !== undefined && snoozedUntil > now && !isSnoozedWithoutEnd(snoozedUntil) && (next === undefined || snoozedUntil < next)) {
            next = snoozedUntil;
        }
    }

    return next;
};

/**
 * The time the list tells its snoozes by. It moves when the next snooze ends and when the app comes back to the front, so a chat whose time
 * has come leaves the fold by itself; the setter is for a read of the list.
 */
export const useSnoozeClock = (rows: ReadonlyArray<ThreadRow>): [now: number, setNow: (now: number) => void] => {
    const [now, setNow] = useState(() => Date.now());
    const isAppActive = useIsAppActive();
    const nextWake = nextWakeOf(rows, now);

    useEffect(() => {
        if (nextWake === undefined || !isAppActive) {
            return undefined;
        }

        const wait = Math.max(nextWake - Date.now(), 0);
        const timer = setTimeout(() => setNow(Date.now()), Math.min(wait, MAX_TIMER_MS));

        return () => clearTimeout(timer);
        // `now` too: a timer cut to the longest wait is set again.
    }, [isAppActive, nextWake, now]);

    return [now, setNow];
};
