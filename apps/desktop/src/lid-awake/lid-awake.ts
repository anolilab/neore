/**
 * Keeps a laptop working with its lid closed while a run is in progress on it (reasoning: `docs/agents/desktop-keep-awake.md`).
 *
 * It holds only while the person's switch is on, a run is busy, the laptop is on mains power and the switch is younger than
 * {@link LID_LIMIT_MS}. The switch is never stored: it is off after a restart, and after the limit.
 */

/** The longest the switch stays on. Counted from the moment it was switched on, so no run can stretch it, nor a clock set back. */
export const LID_LIMIT_MS = 4 * 60 * 60 * 1000;

/**
 * How long the hold stays after the last run ends. Letting go of a shut laptop suspends it at once, and the run's end is still on
 * its way to the account then; unplugging and the limit cut this short like the run itself.
 */
export const LID_LINGER_MS = 30_000;

/** How often the power source and the limit are looked at while the switch is on. */
const TICK_MS = 5000;

/** What one system needs to keep a closed laptop awake. Every failure carries words for the person. */
export interface LidPlatform {
    /** Gets ready when the person switches on; may show the system's own admin prompt. Throws when it cannot work here. */
    arm: (until: number) => Promise<void>;
    /** Lets go of everything, at once: it also runs at quit, where nothing can be awaited. */
    disarm: () => void;
    /** Holds the lid or lets it go. Called on every change and every tick, so a repeat costs nothing. Answers why a hold did not take. */
    hold: (wanted: boolean, until: number) => string | undefined;
    /** Finishes what an earlier run of the app could not. Called once at the start. */
    restoreLeftover?: () => Promise<void>;
}

export interface LidAwakeView {
    /** Why the last hold did not take. */
    error?: string;
    /** A run is in progress, the laptop is on mains and the system was asked to hold. */
    isHolding: boolean;
    isOn: boolean;
    /** False on a system this is not offered on. */
    isSupported: boolean;
    /** When the switch turns itself off. */
    until?: number;
}

export class LidAwake {
    private running = false;

    private lingerUntil = 0;

    private until: number | undefined;

    /** The same limit on the clock nobody can set. It stands still during a suspend, which the wall clock counts. */
    private deadline = 0;

    private timer: ReturnType<typeof setInterval> | undefined;

    /** The switch-on that is waiting for the system, so a switch-off or a quit meanwhile drops it. */
    private arming: Promise<void> | undefined;

    private isHolding = false;

    private error: string | undefined;

    private isStopped = false;

    public constructor(
        private readonly platform: LidPlatform | undefined,
        private readonly isOnMains: () => boolean,
        private readonly log: (message: string) => void,
        private readonly onChange: () => void = () => {},
    ) {}

    public view(): LidAwakeView {
        return {
            ...this.error !== undefined && { error: this.error },
            isHolding: this.isHolding,
            isOn: this.until !== undefined,
            isSupported: this.platform !== undefined,
            ...this.until !== undefined && { until: this.until },
        };
    }

    public async set(isOn: boolean): Promise<void> {
        if (!isOn) {
            this.off();

            return;
        }

        const { platform } = this;

        if (platform === undefined) {
            throw new Error("Neore cannot keep this computer working with the lid closed.");
        }

        if (this.isStopped || this.until !== undefined || this.arming !== undefined) {
            return;
        }

        const until = Date.now() + LID_LIMIT_MS;
        const deadline = performance.now() + LID_LIMIT_MS;
        const arming = platform.arm(until);

        this.arming = arming;

        try {
            await arming;
        } catch (error) {
            if (this.arming === arming) {
                this.arming = undefined;
            }

            throw error;
        }

        if (this.arming !== arming) {
            platform.disarm();

            return;
        }

        this.arming = undefined;
        this.until = until;
        this.deadline = deadline;
        this.timer = setInterval(() => {
            this.update();
        }, TICK_MS);
        this.timer.unref();
        this.update();
        this.onChange();
    }

    /** Records whether any run is in progress. Every streamed update repeats it, so a repeat does nothing. */
    public report(running: boolean): void {
        if (running === this.running) {
            return;
        }

        this.running = running;
        this.lingerUntil = running ? 0 : Date.now() + LID_LINGER_MS;
        this.update();
    }

    /** Switches off for good. Called at quit. */
    public stop(): void {
        this.isStopped = true;
        this.off();
    }

    private off(): void {
        const wasArmed = this.until !== undefined || this.arming !== undefined;

        clearInterval(this.timer);
        this.timer = undefined;
        this.until = undefined;
        this.arming = undefined;
        this.isHolding = false;
        this.error = undefined;

        if (!wasArmed) {
            return;
        }

        try {
            this.platform?.disarm();
        } catch (error) {
            this.log(`[lid-awake] could not let go: ${(error as Error).message}`);
        }

        this.onChange();
    }

    /** Never throws: a run must not fail over this. */
    private update(): void {
        const { platform, until } = this;

        if (platform === undefined || until === undefined) {
            return;
        }

        if (Date.now() >= until || performance.now() >= this.deadline) {
            this.off();

            return;
        }

        const wanted = (this.running || Date.now() < this.lingerUntil) && this.onMains();
        let error: string | undefined;

        try {
            error = platform.hold(wanted, until);
        } catch (error_) {
            error = (error_ as Error).message;
        }

        const isHolding = wanted && error === undefined;

        if (isHolding === this.isHolding && error === this.error) {
            return;
        }

        if (error !== undefined && error !== this.error) {
            this.log(`[lid-awake] ${error}`);
        }

        this.isHolding = isHolding;
        this.error = error;
        this.onChange();
    }

    /** A power source that cannot be read counts as the battery. */
    private onMains(): boolean {
        try {
            return this.isOnMains();
        } catch {
            return false;
        }
    }
}
