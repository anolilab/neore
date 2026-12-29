/** Percentage points around even use that still count as on pace. */
const TOLERANCE = 5;

export type Pace = "ahead" | "on" | "under";

export interface LimitPace {
    pace: Pace;
    /** 0 to 1: how much of the window is still to come, which is also what would be left of the limit if it was used evenly. */
    timeLeft: number;
}

/** Whether a limit is used faster than its window passes, or `undefined` when the window is not known. `left` is 0 to 1. */
export const paceOf = (left: number, now: number, resetsAt: number | undefined, windowMs: number | undefined): LimitPace | undefined => {
    if (resetsAt === undefined || windowMs === undefined) {
        return undefined;
    }

    const timeLeft = Math.max(0, Math.min(1, (resetsAt - now) / windowMs));
    const ahead = (timeLeft - left) * 100;

    if (ahead > TOLERANCE) {
        return { pace: "ahead", timeLeft };
    }

    return { pace: ahead < -TOLERANCE ? "under" : "on", timeLeft };
};
