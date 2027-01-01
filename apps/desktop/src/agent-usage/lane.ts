interface LaneOptions {
    /** After each run, whatever became of it. */
    onEnd: () => void;
    /** In how many milliseconds something is due; `Infinity` for nothing. */
    wait: () => number;
    work: () => Promise<void>;
}

/** Work that comes due again and again, one run at a time. What comes due while a run goes on is seen as it ends. */
export class Lane {
    private isStopped = false;

    private running: Promise<void> | undefined;

    private timer: ReturnType<typeof setTimeout> | undefined;

    public constructor(private readonly options: LaneOptions) {}

    public get isRunning(): boolean {
        return this.running !== undefined;
    }

    /** Sets the timer anew, after something changed what is due. */
    public plan(): void {
        clearTimeout(this.timer);

        const wait = this.isStopped || this.isRunning ? Infinity : this.options.wait();

        if (wait === Infinity) {
            return;
        }

        this.timer = setTimeout(() => {
            void this.run();
        }, Math.ceil(wait));
        this.timer.unref();
    }

    public async run(): Promise<void> {
        if (this.running !== undefined) {
            await this.running;

            return;
        }

        clearTimeout(this.timer);
        this.running = this.options.work();

        try {
            await this.running;
        } finally {
            this.running = undefined;
            this.options.onEnd();
        }
    }

    public stop(): void {
        this.isStopped = true;
        clearTimeout(this.timer);
    }
}
