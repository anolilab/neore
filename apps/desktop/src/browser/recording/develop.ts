import { nativeImage } from "electron";

import type { Box } from "../agent/covers.js";
import type { Picture } from "../agent/driver.js";

const QUALITY = 70;
/** Around a covered field: its border, and what rounding takes. */
const MARGIN = 2;
const BYTES = 4;

/** Paints the boxes grey in a picture of four bytes a dot. `scale` is the dots of one of the page's own pixels. */
export const paintOver = (bitmap: Buffer, size: { height: number; width: number }, boxes: ReadonlyArray<Box>, scale: number): void => {
    for (const { height, width, x, y } of boxes) {
        const left = Math.max(0, Math.floor((x - MARGIN) * scale));
        const top = Math.max(0, Math.floor((y - MARGIN) * scale));
        const right = Math.min(size.width, Math.ceil((x + width + MARGIN) * scale));
        const bottom = Math.min(size.height, Math.ceil((y + height + MARGIN) * scale));

        for (let row = top; row < bottom && left < right; row += 1) {
            bitmap.fill(0x80, (row * size.width + left) * BYTES, (row * size.width + right) * BYTES);
        }
    }
};

/** The picture as it is kept: without what is covered. */
export const develop = ({ covers, png, width }: Picture): Buffer => {
    const image = nativeImage.createFromBuffer(png);
    const size = image.getSize();

    if (size.width === 0 || size.height === 0) {
        throw new Error("an empty picture");
    }

    if (covers.length === 0) {
        return image.toJPEG(QUALITY);
    }

    const bitmap = image.toBitmap();

    paintOver(bitmap, size, covers, size.width / width);

    return nativeImage.createFromBitmap(bitmap, size).toJPEG(QUALITY);
};
