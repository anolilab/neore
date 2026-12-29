/** Percentage points around even use that still count as on pace. */
const TOLERANCE = 5;

export type Pace = "ahead" | "on" | "under";

export interface LimitPace {
    pace: Pace;
    /** 0 to 1: how much of the window is still to come, which is also what would be left of the limit if it was used evenly. */
    timeLeft: number;
}

/** Whether a limit is used faster than its window passes. `left` is 0 to 1. `undefined` when it or the window is not known, and for a limit that is reached. */
export const paceOf = (left: number | undefined, now: number, resetsAt: number | undefined, windowMs: number | undefined): LimitPace | undefined => {
    if (left === undefined || left === 0 || resetsAt === undefined || windowMs === undefined) {
        return undefined;
    }

    const timeLeft = Math.max(0, Math.min(1, (resetsAt - now) / windowMs));
    // In whole points: the shares are fractions, and 5 of them must not come out as 5.000000000000004.
    const ahead = Math.round((timeLeft - left) * 100);

    if (ahead > TOLERANCE) {
        return { pace: "ahead", timeLeft };
    }

    return { pace: ahead < -TOLERANCE ? "under" : "on", timeLeft };
};
