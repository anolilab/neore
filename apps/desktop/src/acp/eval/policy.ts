/**
 * What the plan decides about the eval, apart from the arithmetic in `stats.ts`: the bar of each slice and the set it is judged
 * on, how far success may fall, and how much reduction the eval can be asked to gate on. They are the numbers decision 11 proposes,
 * fixed before a feature is run; the owner may change them before S0 runs.
 */
import type { SetName } from "./tasks";

/** "No lower" for success: not more than this many points (as a fraction) below the baseline. */
export const NO_LOWER_POINTS = 0.05;

/** The set success is judged on, for every slice: all the tasks. The baseline file repeats it beside each bar. */
export const SUCCESS_JUDGED_ON = "all" as const;

/**
 * The most the eval can be asked to gate on, in the unit of the bar: a 50% reduction of turns or tokens, or 50 points of success difference (S3a).
 * A set that cannot detect this much cannot gate the feature (rule 6): the owner decides with the numbers shown.
 */
export const GATEABLE_LIMIT = 0.5;

/** S0's guarantee for the long-session tasks: the baseline must fail at least this share of their runs, or S3a's bar cannot be judged (decision 11, S0 "Verify"). */
export const LONG_SESSION_MIN_FAIL_RATE = 1 / 3;

/** Whether a baseline's failure rate on the long-session tasks is the third S0 guarantees (with float slack). */
export const failsALongSessionThird = (failRate: number): boolean => failRate >= LONG_SESSION_MIN_FAIL_RATE - 1e-9;

/** A slice's bar, judged on the tasks of its own set: a reduction of turns or tokens, or (S3a) a gain in success, in points. */
export type Bar = { kind: "reduction"; value: number } | { kind: "success-gain"; value: number };

export const BARS: Record<SetName, Bar> = {
    // S2 is judged on the whole set.
    all: { kind: "reduction", value: 0.1 },
    // S3a: success on the long-session tasks, in points.
    s3a: { kind: "success-gain", value: 0.2 },
    s4a: { kind: "reduction", value: 0.1 },
    s4b: { kind: "reduction", value: 0.1 },
    // S6: the reduction of calls used before the stop, on the looping fixtures.
    s6: { kind: "reduction", value: 0.3 },
};

/** What the baseline file records of this policy. */
export const POLICY = {
    bars: BARS,
    gateableLimit: GATEABLE_LIMIT,
    longSessionMinFailRate: LONG_SESSION_MIN_FAIL_RATE,
    noLowerPoints: NO_LOWER_POINTS,
    successJudgedOn: SUCCESS_JUDGED_ON,
} as const;

/** The reduction the simulation holds a set to: its proposed bar; the long-session set (judged on success) only has to exclude 1. */
export const reductionBarOf = (set: SetName): number => {
    const bar = BARS[set];

    return bar.kind === "reduction" ? bar.value : 0;
};

/** A set that cannot detect even `GATEABLE_LIMIT` (a 50% reduction, or 50 points of success difference) cannot be gated by the eval (rule 6). */
export const canGate = (detectable: number | null): boolean => detectable !== null && detectable <= GATEABLE_LIMIT;
