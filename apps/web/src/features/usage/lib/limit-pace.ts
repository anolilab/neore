/** Percentage points around even use that still count as on pace. */
const TOLERANCE = 5;

export interface LimitPace {
    /** Epoch ms at which nothing is left if the use goes on as it did so far; absent when that is not before the reset. */
    emptyAt?: number;
    /** 0 to 1: how much of the window is still to come, which is also what would be left of the limit if it was used evenly. */
    timeLeft: number;
}

/** How the use of a limit compares with the time its window has left. `undefined` when either is not known, and for a limit that is reached. */
export const paceOf = ({ left, resetsAt, windowMs }: { left?: number; resetsAt?: number; windowMs?: number }, now: number): LimitPace | undefined => {
    if (left === undefined || left === 0 || resetsAt === undefined || windowMs === undefined) {
        return undefined;
    }

    const timeLeft = Math.max(0, Math.min(1, (resetsAt - now) / windowMs));
    // In whole points: the shares are fractions, and 5 of them must not come out as 5.000000000000004.
    const ahead = Math.round((timeLeft - left) * 100);

    // A window that has only just begun, by a clock that is off, has no speed yet.
    if (timeLeft === 1 || ahead <= TOLERANCE) {
        return { timeLeft };
    }

    const elapsed = (1 - timeLeft) * windowMs;

    return { emptyAt: now + (left * elapsed) / (1 - left), timeLeft };
};
