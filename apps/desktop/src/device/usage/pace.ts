/**
 * How often what the agents use is measured. While nobody looks and nothing is wrong there is no timer: a measurement rides on the
 * heartbeat the page sends anyway (30 seconds).
 */

export interface PaceState {
    /** Whether a coding agent runs. */
    hasAgents: boolean;
    /** Whether a page that shows the figures is open and can be seen. */
    isWatched: boolean;
    locked: boolean;
    lowPower: boolean;
    onBattery: boolean;
    /** For how long a memory or processor warning has been raised; `undefined` without one. */
    warnedForMs?: number;
}

export interface Pace {
    /** The time between two measurements; `undefined`: none at all. */
    everyMs: number | undefined;
    /** Whether a timer of its own keeps that pace, instead of the heartbeat. */
    hasTimer: boolean;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** The pace while an agent runs and nobody looks. */
export const QUIET_MS = MINUTE;
/** A warning is looked at closely for this long. After it, more would only cost more. */
const WARNING_LOOK_MS = 10 * MINUTE;

const onTimer = (everyMs: number): Pace => {
    return { everyMs, hasTimer: true };
};

const onHeartbeat = (everyMs: number | undefined): Pace => {
    return { everyMs, hasTimer: false };
};

export const paceOf = ({ hasAgents, isWatched, locked, lowPower, onBattery, warnedForMs }: PaceState): Pace => {
    if (isWatched && !locked) {
        if (lowPower) {
            return onTimer(10 * SECOND);
        }

        return onTimer((onBattery ? 5 : 2) * SECOND);
    }

    if (!hasAgents) {
        return onHeartbeat(undefined);
    }

    if (lowPower) {
        return onHeartbeat(5 * MINUTE);
    }

    return warnedForMs !== undefined && warnedForMs < WARNING_LOOK_MS ? onTimer(10 * SECOND) : onHeartbeat(QUIET_MS);
};
