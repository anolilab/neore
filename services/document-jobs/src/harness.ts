/**
 * Fakes for the runner's tests: R2, the queue, the container and the clock. Not part of the Worker.
 */

import type { ExtractionMessage, JobSpec } from "./messages";
import type { ContainerClient, RunnerDependencies, Store } from "./runner";

export const MIB = 1024 * 1024;

export const spec: JobSpec = {
    fileId: "file-1",
    format: "markdown",
    jobId: "job-1",
    key: "agent-files/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/12345678-1234-1234-1234-123456789abc",
    mime: "application/pdf",
    ocr: false,
};

const encoder = new TextEncoder();

export interface Call {
    method: string;
    path: string;
    query: URLSearchParams;
}

export type Script = (call: Call, init: RequestInit | undefined, calls: Call[]) => Promise<Response> | Response;

/** An NDJSON answer. `end` is how the stream stops: `close` (a server that went away), `hang` (until the caller aborts), or `error`. */
export const ndjson = (events: unknown[], end: "close" | "error" | "hang", signal?: AbortSignal | null): Response => {
    let index = 0;

    return new Response(
        new ReadableStream<Uint8Array>(
            {
                // One event per pull, so a reader sees every event before the stream ends: an errored stream drops what it has queued.
                pull: (controller) => {
                    if (index < events.length) {
                        controller.enqueue(encoder.encode(`${JSON.stringify(events[index])}\n`));
                        index += 1;

                        return undefined;
                    }

                    if (end === "close") {
                        controller.close();
                    } else if (end === "error") {
                        controller.error(new Error("connection reset"));
                    } else {
                        return new Promise<void>((_resolve, reject) => {
                            signal?.addEventListener("abort", () => {
                                controller.error(new DOMException("aborted", "AbortError"));
                                reject(new DOMException("aborted", "AbortError"));
                            });
                        }).catch(() => {});
                    }

                    return undefined;
                },
            },
            { highWaterMark: 0 },
        ),
        { headers: { "content-type": "application/x-ndjson" } },
    );
};

export const slice = (from: number, to: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    content: "",
    from,
    mimeType: "application/pdf",
    pages: Array.from({ length: to - from + 1 }, (_, index) => ({ content: `page ${from + index}`, pageNumber: from + index })),
    tables: [],
    to,
    // The server's order: the type and the page range come first.
    type: "slice",
    ...extra,
});

export interface Harness {
    calls: Call[];
    clock: { now: number };
    deps: RunnerDependencies;
    destroyed: number;
    messages: ExtractionMessage[];
    objects: Map<string, number>;
    ranges: { length: number; offset: number }[];
    stopped: number;
    stored: Map<string, unknown>;
    written: Map<string, string>;
}

export const makeHarness = (options: {
    /** Added to the clock on every R2 write: the time a slice takes. */
    onPut?: (harness: Harness) => void;
    queueFails?: () => boolean;
    script: Script;
    stored?: Map<string, unknown>;
    written?: Map<string, string>;
}): Harness => {
    const calls: Call[] = [];
    const harness: Harness = {
        calls,
        clock: { now: 1_700_000_000_000 },
        deps: undefined as never,
        destroyed: 0,
        messages: [],
        objects: new Map([[spec.key, 10]]),
        ranges: [],
        stopped: 0,
        stored: options.stored ?? new Map(),
        written: options.written ?? new Map(),
    };
    const store: Store = {
        get: <T>(key: string) => Promise.resolve(harness.stored.get(key) as T | undefined),
        put: (key, value) => {
            harness.stored.set(key, structuredClone(value));

            return Promise.resolve();
        },
    };
    const container: ContainerClient = {
        destroy: () => {
            harness.destroyed += 1;

            return Promise.resolve();
        },
        fetch: async (path, init) => {
            const url = new URL(path, "http://container");
            const call: Call = { method: init?.method ?? "GET", path: url.pathname, query: url.searchParams };

            calls.push(call);
            // A part's body is read by the server; the fake drains it so the R2 stream is used up.
            await (init?.body as ReadableStream | undefined)?.cancel?.();

            return options.script(call, init, calls);
        },
        stop: () => {
            harness.stopped += 1;

            return Promise.resolve();
        },
    };
    const files = {
        get: (key: string, getOptions?: { range?: { length: number; offset: number } }) => {
            if (!harness.objects.has(key)) {
                return Promise.resolve(null);
            }

            harness.ranges.push(getOptions?.range ?? { length: -1, offset: 0 });

            return Promise.resolve({ body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }) });
        },
        head: (key: string) => Promise.resolve(harness.objects.has(key) ? { size: harness.objects.get(key) } : null),
        put: (key: string, value: unknown) => {
            harness.written.set(key, value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value));
            options.onPut?.(harness);

            return Promise.resolve({});
        },
    };

    harness.deps = {
        arm: () => Promise.resolve(),
        container,
        disarm: () => Promise.resolve(),
        files: files as never,
        now: () => harness.clock.now,
        queue: {
            send: (message) => {
                if (options.queueFails?.() === true) {
                    return Promise.reject(new Error("queue down"));
                }

                harness.messages.push(message);

                return Promise.resolve();
            },
        },
        sleep: (ms) => {
            harness.clock.now += ms;

            return Promise.resolve();
        },
        spawn: () => {},
        store,
    };

    return harness;
};

/** The usual good run of a six-page PDF in three slices. */
export const sixPages = (init: RequestInit | undefined): Response =>
    ndjson([{ pages: 6, slices: 3, type: "meta" }, slice(1, 2), slice(3, 4), slice(5, 6), { pages: 6, readPages: 6, type: "done" }], "close", init?.signal);

/** The container that accepts every part and answers extract with `onExtract`. */
export const container =
    (onExtract: (call: Call, init: RequestInit | undefined, calls: Call[]) => Response): Script =>
    (call, init, calls) => {
        if (call.method === "PUT") {
            return Response.json({ bytes: 1, part: 0 });
        }

        if (call.method === "DELETE") {
            return new Response(null, { status: 204 });
        }

        return onExtract(call, init, calls);
    };
