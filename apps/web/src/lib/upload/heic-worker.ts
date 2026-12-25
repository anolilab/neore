/**
 * Decodes one HEIC photo and answers with a JPEG, off the main thread: a 12 megapixel photo takes a second or more. The page ends
 * the worker after its answer, which gives the decoder's memory back.
 */
import { decodeHeicPixels } from "./heic-wasm";

export interface HeicWorkerRequest {
    file: Blob;
    /** The longest edge of the JPEG; a larger photo is drawn smaller. */
    maxEdge: number;
    maxPixels: number;
    quality: number;
}

/** `ready` once the decoder is loaded; then one answer. */
export type HeicWorkerResponse = { error: string } | { jpeg: Blob } | { ready: true };

const drawingOf = (canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D => {
    const context = canvas.getContext("2d");

    if (!context) {
        throw new Error("A canvas is not available to draw the photo on.");
    }

    return context;
};

const toJpeg = async ({ file, maxEdge, maxPixels, quality }: HeicWorkerRequest): Promise<Blob> => {
    const { data, height, width } = await decodeHeicPixels(new Uint8Array(await file.arrayBuffer()), maxPixels);
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const photo = new OffscreenCanvas(width, height);

    drawingOf(photo).putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);

    const target = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    const context = drawingOf(target);

    // JPEG has no alpha: a transparent pixel would come out black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, target.width, target.height);
    context.imageSmoothingQuality = "high";
    context.drawImage(photo, 0, 0, target.width, target.height);

    return await target.convertToBlob({ quality, type: "image/jpeg" });
};

const post = (message: HeicWorkerResponse): void => {
    (globalThis as unknown as { postMessage: (message: HeicWorkerResponse) => void }).postMessage(message);
};

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : "The photo could not be converted.");

// The library decodes in a timer of its own, so a crash there rejects a promise nobody holds: said here, or the page would wait for its limit.
globalThis.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    event.preventDefault();
    post({ error: reasonOf(event.reason) });
});

globalThis.addEventListener("message", (event: MessageEvent<HeicWorkerRequest>) => {
    const answer = async (): Promise<void> => {
        let response: HeicWorkerResponse;

        try {
            response = { jpeg: await toJpeg(event.data) };
        } catch (error) {
            response = { error: reasonOf(error) };
        }

        post(response);
    };

    void answer();
});

post({ ready: true });
