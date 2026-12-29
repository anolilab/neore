import type { BaseRequest } from "./fetch";
import type { BaseFetch } from "./note";
import { BASE_WAIT_MS } from "./note";

interface Run {
    /** A start has waited as long as it may: the fetch goes on without one, so the next start finds what it brings. */
    goesOn: boolean;
    result: Promise<BaseFetch | undefined>;
    stop: AbortController;
    waiting: number;
}

/**
 * One fetch for all the starts in a folder that want the same branch at the same time. It is stopped once every start that waited for it was stopped, and goes
 * on, up to its own limit, once one of them waited in vain.
 */
export class BaseFetches {
    private readonly running = new Map<string, Run>();

    public constructor(private readonly fetch: (request: BaseRequest, stop: AbortSignal) => Promise<BaseFetch | undefined>) {}

    public async run(request: BaseRequest, signal: AbortSignal): Promise<BaseFetch | undefined> {
        const key = JSON.stringify([request.folderPath, request.startBranches]);
        const run = this.running.get(key) ?? this.begin(key, request);
        let leave = (): void => {};
        let late: ReturnType<typeof setTimeout> | undefined;
        const left = new Promise<BaseFetch>((resolve) => {
            leave = () => {
                resolve({ reason: "stopped" });
            };
            late = setTimeout(() => {
                run.goesOn = true;
                resolve({ reason: "slow" });
            }, BASE_WAIT_MS);
        });

        run.waiting += 1;
        signal.addEventListener("abort", leave, { once: true });

        if (signal.aborted) {
            leave();
        }

        try {
            return await Promise.race([left, run.result]);
        } finally {
            clearTimeout(late);
            signal.removeEventListener("abort", leave);
            run.waiting -= 1;

            if (run.waiting === 0 && !run.goesOn) {
                this.running.delete(key);
                run.stop.abort();
            }
        }
    }

    private begin(key: string, request: BaseRequest): Run {
        const stop = new AbortController();
        const run: Run = {
            goesOn: false,
            result: this.fetch(request, stop.signal),
            stop,
            waiting: 0,
        };

        this.running.set(key, run);
        void this.forgetEnded(key, run);

        return run;
    }

    private async forgetEnded(key: string, run: Run): Promise<void> {
        await run.result;

        if (this.running.get(key) === run) {
            this.running.delete(key);
        }
    }
}
