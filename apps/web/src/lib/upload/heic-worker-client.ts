import { assertHeicDecodable } from "./heic-decode";
import type { HeicWorkerRequest, HeicWorkerResponse } from "./heic-worker";
import { MAX_DECODE_PIXELS, MAX_IMAGE_EDGE } from "./image-downscale";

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

    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Converting the photo took too long.")), DECODE_TIMEOUT_MS);
            worker.addEventListener("message", (event: MessageEvent<HeicWorkerResponse>) => {
                if ("jpeg" in event.data) {
                    resolve(event.data.jpeg);
                } else {
                    reject(new Error(event.data.error));
                }
            });
            // The chunk did not load, or the decoder ran out of memory.
            worker.addEventListener("error", (event) => reject(new Error(event.message || "The photo converter could not start.")));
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
