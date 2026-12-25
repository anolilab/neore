/**
 * Images on their way to a local model: read in the browser, handed over as `data:` URLs. A local server cannot fetch our
 * signed file links (they need this browser's network and expire), and the picture never needs to leave this computer again.
 */

/** What every local engine decodes. llama.cpp, which most of them are built on, reads neither WebP nor AVIF. */
const PASSED_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png"]);

export class LocalImageError extends Error {
    public constructor() {
        super("An attached image could not be read");
        this.name = "LocalImageError";
    }
}

const readAsDataUrl = async (blob: Blob): Promise<string> =>
    await new Promise((resolve, reject) => {
        const reader = new FileReader();

        reader.addEventListener("load", () => {
            resolve(String(reader.result));
        });
        reader.addEventListener("error", () => {
            reject(new LocalImageError());
        });
        reader.readAsDataURL(blob);
    });

const toPng = async (blob: Blob): Promise<Blob> => {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");

    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();

    return await new Promise((resolve, reject) => {
        canvas.toBlob((png) => {
            if (png) {
                resolve(png);
            } else {
                reject(new LocalImageError());
            }
        }, "image/png");
    });
};

/** An image as the `data:` URL a local server takes, converted to PNG when it is a type some of them cannot decode. */
export const imageToDataUrl = async (source: Blob | string, signal?: AbortSignal): Promise<string> => {
    try {
        let blob = source;

        if (typeof blob === "string") {
            const response = await fetch(blob, { signal });

            if (!response.ok) {
                await response.body?.cancel();

                throw new LocalImageError();
            }

            blob = await response.blob();
        }

        return await readAsDataUrl(PASSED_TYPES.has(blob.type) ? blob : await toPng(blob));
    } catch (error) {
        if (signal?.aborted) {
            throw error;
        }

        throw new LocalImageError();
    }
};
