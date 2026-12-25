/** The pictures of a screen: checked before anything draws them, and made small for a model. */
import type { Picture, ScreenSize } from "./devices.js";
import { SimulatorError } from "./simulator-error.js";

export const MAX_PICTURE_BYTES = 32 * 1024 * 1024;
const MAX_SIDE = 8192;
const MAX_PIXELS = 24_000_000;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Newer Androids may print a warning about several screens before the picture. */
const MAX_NOISE = 4096;

/**
 * The picture in what a tool printed. Its size is read from the header and bounded here: a small file can claim a picture of any size, and
 * only what was judged is decoded.
 */
export const readPicture = (output: Buffer): Picture => {
    const start = output.subarray(0, MAX_NOISE + PNG.length).indexOf(PNG);
    const png = start === -1 ? Buffer.alloc(0) : output.subarray(start);

    if (png.length < 33 || png.length > MAX_PICTURE_BYTES || png.toString("latin1", 12, 16) !== "IHDR") {
        throw new SimulatorError("The device gave no picture of its screen.");
    }

    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);

    if (width === 0 || height === 0 || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
        throw new SimulatorError("The picture of the screen is too large.");
    }

    return { png, size: { height, width } };
};

export interface SmallPicture extends ScreenSize {
    /** Base64 of a JPEG. */
    data: string;
}

/** Decodes a picture, and gives what draws it in a size as a JPEG of a quality. `nativeImage` in the app. */
export type OpenPicture = (png: Buffer) => (size: ScreenSize, quality: number) => Buffer;

/** The whole answer to a call is at most 64 KiB, and a picture cut short is none. */
export const MAX_SMALL_CHARS = 58_000;
/** From sharp to coarse: a busy screen in a size that fits, not one that is cut. */
const TRIES = [
    { long: 1000, quality: 70 },
    { long: 900, quality: 60 },
    { long: 800, quality: 50 },
    { long: 700, quality: 40 },
    { long: 600, quality: 30 },
    { long: 480, quality: 20 },
];

export const makeSmall = ({ png, size }: Picture, open: OpenPicture): SmallPicture => {
    const draw = open(png);

    for (const { long, quality } of TRIES) {
        const scale = Math.min(1, long / Math.max(size.width, size.height));
        const small = { height: Math.max(1, Math.round(size.height * scale)), width: Math.max(1, Math.round(size.width * scale)) };
        const data = draw(small, quality).toString("base64");

        if (data !== "" && data.length <= MAX_SMALL_CHARS) {
            return { ...small, data };
        }
    }

    throw new SimulatorError("The picture of the screen could not be made small enough to send.");
};
