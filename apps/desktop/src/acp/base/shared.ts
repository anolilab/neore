import type { BaseRequest } from "./fetch";
import type { BaseFetch } from "./note";

interface Run {
    result: Promise<BaseFetch | undefined>;
    stop: AbortController;
    waiting: number;
}

/** One fetch for all the starts in a folder that want the same branch at the same time. It is stopped once none of them waits for it any more. */
export class BaseFetches {
    private readonly running = new Map<string, Run>();

    public constructor(private readonly fetch: (request: BaseRequest, stop: AbortSignal) => Promise<BaseFetch | undefined>) {}

    public async run(request: BaseRequest, signal: AbortSignal): Promise<BaseFetch | undefined> {
        const key = JSON.stringify([request.folderPath, request.startBranches]);
        const run = this.running.get(key) ?? this.begin(key, request);
        let leave = (): void => {};
        const left = new Promise<BaseFetch>((resolve) => {
            leave = () => {
                resolve({ reason: "stopped" });
            };
        });

        run.waiting += 1;
        signal.addEventListener("abort", leave, { once: true });

        if (signal.aborted) {
            leave();
        }

        try {
            return await Promise.race([left, run.result]);
        } finally {
            signal.removeEventListener("abort", leave);
            run.waiting -= 1;

            if (run.waiting === 0) {
                this.running.delete(key);
                run.stop.abort();
            }
        }
    }

    private begin(key: string, request: BaseRequest): Run {
        const stop = new AbortController();
        const run = { result: this.fetch(request, stop.signal), stop, waiting: 0 };

        this.running.set(key, run);

        return run;
    }
}
