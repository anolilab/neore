const LONGEST_WAIT_MS = 6 * 60 * 60 * 1000;

/** One kind of work, when it is next due, and how often it has failed in a row. By the clock that only goes forward: the computer's may be set back by days. */
export class Due {
    private at = Infinity;

    private failures = 0;

    public constructor(private readonly firstWait: number) {}

    public get wait(): number {
        return Math.max(0, this.at - performance.now());
    }

    public failed(): void {
        this.at = performance.now() + Math.min(this.firstWait * 2 ** this.failures, LONGEST_WAIT_MS);
        this.failures += 1;
    }

    /** Due again in `wait` milliseconds. */
    public worked(wait: number): void {
        this.at = performance.now() + wait;
        this.failures = 0;
    }
}
