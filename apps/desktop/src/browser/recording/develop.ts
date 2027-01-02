import { nativeImage } from "electron";

import type { Picture } from "../agent/driver.js";
import { paintOver } from "./paint.js";

const QUALITY = 70;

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
