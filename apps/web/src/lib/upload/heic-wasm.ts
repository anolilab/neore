import createLibheif from "libheif-js/libheif-wasm/libheif-bundle.mjs";

/**
 * HEIC decoding for the browsers that have none of their own (Chromium and Firefox on a computer or on Android), with libheif
 * compiled to WebAssembly. Only `heic-worker.ts` imports this: the library is about 2 MB, so it is a chunk of its own, loaded with
 * the first HEIC photo and never with the app. It is used unmodified under the LGPL (`public/licenses/libheif.txt`).
 */
interface HeifPixels {
    data: Uint8ClampedArray;
    height: number;
    width: number;
}

interface HeifImage {
    /** Fills the pixels it is given, turned upright as the photo says, and hands them back; `null` when the photo cannot be decoded. */
    display: (into: HeifPixels, done: (pixels: HeifPixels | null) => void) => void;
    free: () => void;
    get_height: () => number;
    get_width: () => number;
    is_primary: () => boolean;
}

interface Libheif {
    HeifDecoder: new () => { decode: (bytes: Uint8Array) => HeifImage[] };
}

const RGBA_CHANNELS = 4;

/** The photo's pixels, upright. Throws for a file libheif cannot read, and for one with more pixels than `maxPixels`. */
export const decodeHeicPixels = async (bytes: Uint8Array, maxPixels: number): Promise<HeifPixels> => {
    const { HeifDecoder } = createLibheif() as Libheif;
    const images = new HeifDecoder().decode(bytes);

    try {
        // A photo can carry more pictures (a depth map, a burst): the primary one is the photo.
        const photo = images.find((image) => image.is_primary()) ?? images[0];

        if (photo === undefined) {
            throw new Error("The photo could not be read.");
        }

        const width = photo.get_width();
        const height = photo.get_height();

        // The header was checked before this ran; the decoder's own answer is what the memory below is sized by.
        if (width * height > maxPixels) {
            throw new Error("The photo is too large to convert.");
        }

        return await new Promise((resolve, reject) => {
            photo.display({ data: new Uint8ClampedArray(width * height * RGBA_CHANNELS), height, width }, (pixels) => {
                if (pixels === null) {
                    reject(new Error("The photo could not be decoded."));
                } else {
                    resolve(pixels);
                }
            });
        });
    } finally {
        for (const image of images) {
            image.free();
        }
    }
};
