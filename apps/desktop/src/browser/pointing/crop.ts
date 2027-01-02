/**
 * The picture that goes with a note: the part of the page around the place, with what must not be seen painted over first, and an outline
 * around the place. Never beyond the visible page.
 */
import type { Box, Size } from "../layout.js";
import { paintOver } from "../recording/paint.js";

/** What is shown of the page around the place. */
const AROUND = 96;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;
const MAX_BYTES = 1024 * 1024;
/** A second try for one that is too large. */
const QUALITIES = [75, 40];
const OUTLINE = 2;
const BYTES = 4;
/** Blue, green, red, alpha, as a bitmap of Electron's counts them: a magenta that is on few pages. */
const INK = [0xd0, 0x20, 0xff, 0xff];

/** One side of the region: around the place, at least `least`, moved (never shrunk) to stay on the page. */
const side = (start: number, length: number, least: number, page: number): { length: number; start: number } => {
    const wanted = Math.min(page, Math.max(least, length + 2 * AROUND));
    const middle = start + length / 2;

    return { length: wanted, start: Math.max(0, Math.min(page - wanted, middle - wanted / 2)) };
};

/** The part of the page a picture shows, in the page's own measure. */
export const cropRegion = (place: Box, page: Size): Box => {
    const across = side(place.x, place.width, MIN_WIDTH, page.width);
    const down = side(place.y, place.height, MIN_HEIGHT, page.height);

    return { height: Math.round(down.length), width: Math.round(across.length), x: Math.round(across.start), y: Math.round(down.start) };
};

/** An outline around the place, just outside it, in a picture of four bytes a dot. */
export const paintOutline = (bitmap: Buffer, size: Size, box: Box, scale: number): void => {
    const left = Math.floor(box.x * scale) - OUTLINE;
    const top = Math.floor(box.y * scale) - OUTLINE;
    const right = Math.ceil((box.x + box.width) * scale) + OUTLINE;
    const bottom = Math.ceil((box.y + box.height) * scale) + OUTLINE;

    for (let row = Math.max(0, top); row < Math.min(size.height, bottom); row += 1) {
        const isEdgeRow = row < top + OUTLINE || row >= bottom - OUTLINE;

        for (let column = Math.max(0, left); column < Math.min(size.width, right); column += 1) {
            if (isEdgeRow || column < left + OUTLINE || column >= right - OUTLINE) {
                bitmap.set(INK, (row * size.width + column) * BYTES);
            }
        }
    }
};

/** The parts of Electron's images that are used. */
export interface Images {
    createFromBitmap: (bitmap: Buffer, size: Size) => Image;
    createFromBuffer: (data: Buffer) => Image;
}

interface Image {
    crop: (box: Box) => Image;
    getSize: () => Size;
    toBitmap: () => Buffer;
    toJPEG: (quality: number) => Buffer;
}

export interface Shot {
    data: Buffer;
    height: number;
    width: number;
}

/** The picture of a note. Undefined when the page's picture is empty or stays larger than a note may carry. */
export const pictureOf = (images: Images, page: { covers: Box[]; height: number; png: Buffer; width: number }, place: Box): Shot | undefined => {
    const image = images.createFromBuffer(page.png);
    const size = image.getSize();

    if (size.width === 0 || size.height === 0) {
        return undefined;
    }

    const scale = size.width / page.width;
    const bitmap = image.toBitmap();

    // Covered first, then the outline, then cut: nothing covered is ever in a picture that leaves this function.
    paintOver(bitmap, size, page.covers, scale);
    paintOutline(bitmap, size, place, scale);

    const region = cropRegion(place, page);
    const x = Math.round(region.x * scale);
    const y = Math.round(region.y * scale);
    const cut = images.createFromBitmap(bitmap, size).crop({
        height: Math.min(size.height - y, Math.round(region.height * scale)),
        width: Math.min(size.width - x, Math.round(region.width * scale)),
        x,
        y,
    });

    for (const quality of QUALITIES) {
        const data = cut.toJPEG(quality);

        if (data.length <= MAX_BYTES) {
            return { data, ...cut.getSize() };
        }
    }

    return undefined;
};
