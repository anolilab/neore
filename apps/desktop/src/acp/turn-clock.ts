/**
 * How long a coding agent had a turn, as this computer times it: from when the agent got its prompt to its end, waiting for the person included.
 * A helper of the agent's own is timed the same way, from the call that started it to that call's end (`children.ts`).
 *
 * Timed with the monotonic clock (`performance.now()`, libuv's `uv_hrtime`). Over a sleep of the computer that clock stands still on Linux
 * (`CLOCK_MONOTONIC`) and goes on on macOS (`mach_continuous_time`) and Windows (`QueryPerformanceCounter`), so no reading of it would mean the
 * same on all three: a turn the computer slept in has no length. A sleep is told by the system ({@link noteSleep}); one nobody told of, or a
 * change of the wall clock, shows as the two clocks coming apart.
 */

/** Further apart than this, the computer slept or its wall clock was set: adjusting a clock moves it by far less within a turn. */
const CLOCKS_APART_MS = 2000;

interface Reading {
    monotonic: number;
    sleeps: number;
    wall: number;
}

/** How often the system told of a sleep, since the app started. */
const slept = { count: 0 };

const read = (): Reading => {
    return { monotonic: performance.now(), sleeps: slept.count, wall: Date.now() };
};

/** The computer is going to sleep, or woke: no turn that spans it has a length. */
export const noteSleep = (): void => {
    slept.count += 1;
};

export class TurnClock {
    private readonly began = read();

    private lastHeard = this.began;

    private ended: Reading | undefined;

    /** The agent said or did something. */
    public heard(): void {
        this.lastHeard = read();
    }

    /** The turn is over now. The first stop stands. */
    public stop(): void {
        this.ended ??= read();
    }

    /** A turn the agent began itself is over with its last word or act, not when the quiet after it has been waited out. */
    public stopAtLastHeard(): void {
        this.ended ??= this.lastHeard;
    }

    /** Whole milliseconds, or undefined where the clocks cannot say. */
    public lengthMs(): number | undefined {
        const end = this.ended ?? read();
        const ran = end.monotonic - this.began.monotonic;
        const isApart = end.sleeps !== this.began.sleeps || Math.abs(end.wall - this.began.wall - ran) > CLOCKS_APART_MS;

        return isApart ? undefined : Math.round(ran);
    }
}
