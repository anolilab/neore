import { assertHeicDecodable } from "./heic-decode";
import type { HeicWorkerRequest, HeicWorkerResponse } from "./heic-worker";
import { MAX_DECODE_PIXELS, MAX_IMAGE_EDGE } from "./image-downscale";

/** The decoder could not be fetched or started: nothing is wrong with the photo, and another try may work. */
export class HeicConverterUnavailableError extends Error {
    public override readonly name = "HeicConverterUnavailableError";
}

/** The decoder is about 2 MB: long enough to fetch it on a slow connection. */
const LOAD_TIMEOUT_MS = 120_000;

/** A decode that has not answered by then never will: a 48 megapixel photo takes a few seconds on a slow phone. */
const DECODE_TIMEOUT_MS = 60_000;

/** Whether this browser can run the HEIC decoder in a worker and draw its answer there. */
export const canRunHeicWorker = (): boolean => typeof Worker === "function" && typeof OffscreenCanvas === "function";

/**
 * Photos are converted one after another: each decode takes a few hundred megabytes for a moment, and a dozen photos picked at once
 * would take them together.
 */
const line: { last: Promise<unknown> } = { last: Promise.resolve() };

const runWorker = async (request: HeicWorkerRequest): Promise<Blob> => {
    // The decoder is a chunk of its own, fetched here for the first time.
    const worker = new Worker(new URL("heic-worker.ts", import.meta.url), { type: "module" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isReady = false;

    try {
        return await new Promise((resolve, reject) => {
            const unavailable = (): void => reject(new HeicConverterUnavailableError("The photo converter could not be loaded."));

            timer = setTimeout(unavailable, LOAD_TIMEOUT_MS);
            worker.addEventListener("message", ({ data }: MessageEvent<HeicWorkerResponse>) => {
                if ("ready" in data) {
                    // Loaded: from here on the time is the photo's own.
                    isReady = true;
                    clearTimeout(timer);
                    timer = setTimeout(() => reject(new Error("Converting the photo took too long.")), DECODE_TIMEOUT_MS);
                } else if ("jpeg" in data) {
                    resolve(data.jpeg);
                } else {
                    reject(new Error(data.error));
                }
            });
            // Before it is ready, the chunk did not load; after, the decoder failed on this photo (it ran out of memory).
            worker.addEventListener("error", (event) => {
                if (isReady) {
                    reject(new Error(event.message || "The photo could not be converted."));
                } else {
                    unavailable();
                }
            });
            worker.postMessage(request);
        });
    } finally {
        clearTimeout(timer);
        worker.terminate();
    }
};

/** The photo as a JPEG blob from the bundled decoder, for a browser without one. The header's size is checked before anything is loaded. */
export const heicToJpegInWorker = async (file: File, quality: number): Promise<Blob> => {
    await assertHeicDecodable(file);

    const turn = line.last.then(async () => await runWorker({ file, maxEdge: MAX_IMAGE_EDGE, maxPixels: MAX_DECODE_PIXELS, quality }));

    // The next photo waits for this one to end, not for it to work.
    line.last = turn.catch(() => undefined);

    return await turn;
};
