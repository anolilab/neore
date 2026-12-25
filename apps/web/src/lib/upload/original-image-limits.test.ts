import { afterEach, describe, expect, it, vi } from "vitest";

import { ORIGINAL_IMAGE_MAX_BYTES, ORIGINAL_IMAGE_MAX_EDGE, originalImageMegabytes, originalImageRefusal } from "./original-image-limits";

/** The signature and header of a PNG of the given pixel size, padded with filler to `bytes`. */
const pngOf = (width: number, height: number, bytes = 64): File => {
    const data = new Uint8Array(Math.max(bytes, 33));
    const view = new DataView(data.buffer);

    data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    view.setUint32(16, width);
    view.setUint32(20, height);

    return new File([data], "photo.png", { type: "image/png" });
};

/** An opaque PNG whose chunks reach the image data, so the resizer would re-encode it once it is heavy enough. */
const opaquePngOf = (width: number, height: number, bytes: number): File => {
    const data = new Uint8Array(bytes);
    const view = new DataView(data.buffer);

    data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    view.setUint32(8, 13);
    data.set([...new TextEncoder().encode("IHDR")], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);
    data[24] = 8;
    data[25] = 2;
    view.setUint32(33, bytes - 45);
    data.set([...new TextEncoder().encode("IDAT")], 37);

    return new File([data], "photo.png", { type: "image/png" });
};

/** A GIF header: the signature and its logical screen size. */
const gifOf = (width: number, height: number): File => {
    const data = new Uint8Array(32);
    const view = new DataView(data.buffer);

    data.set([...new TextEncoder().encode("GIF89a")], 0);
    view.setUint16(6, width, true);
    view.setUint16(8, height, true);

    return new File([data], "loop.gif", { type: "image/gif" });
};

describe(originalImageRefusal, () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("lets an image within both limits through", async () => {
        await expect(originalImageRefusal(pngOf(ORIGINAL_IMAGE_MAX_EDGE, 1200, ORIGINAL_IMAGE_MAX_BYTES))).resolves.toBeUndefined();
    });

    it("refuses an image one byte over the weight limit, naming the limit", async () => {
        await expect(originalImageRefusal(pngOf(100, 100, ORIGINAL_IMAGE_MAX_BYTES + 1))).resolves.toStrictEqual({
            limit: "bytes",
            maxBytes: ORIGINAL_IMAGE_MAX_BYTES,
            resizable: false,
        });
    });

    it("refuses an image one pixel over the side limit, naming the limit", async () => {
        await expect(originalImageRefusal(pngOf(900, ORIGINAL_IMAGE_MAX_EDGE + 1))).resolves.toStrictEqual({
            limit: "edge",
            maxEdge: ORIGINAL_IMAGE_MAX_EDGE,
            resizable: false,
        });
    });

    it("lets a 4032 px photo through: the limit is the provider's 8000 px, not a phone photo's size", async () => {
        await expect(originalImageRefusal(pngOf(4032, 3024))).resolves.toBeUndefined();
        await expect(originalImageRefusal(pngOf(ORIGINAL_IMAGE_MAX_EDGE, 600))).resolves.toBeUndefined();
    });

    it("says resizing would fix a heavy photo it re-encodes, and not one it never touches", async () => {
        vi.stubGlobal("createImageBitmap", vi.fn());

        const heavy = ORIGINAL_IMAGE_MAX_BYTES + 1;

        await expect(originalImageRefusal(opaquePngOf(1000, 1000, heavy))).resolves.toMatchObject({ limit: "bytes", resizable: true });
        // A GIF is never re-encoded, so resizing cannot make it fit.
        const gif = new File([new Uint8Array(heavy)], "loop.gif", { type: "image/gif" });

        await expect(originalImageRefusal(gif)).resolves.toMatchObject({ limit: "bytes", resizable: false });
        // A heavy image with too many pixels to decode is left as it is too.
        await expect(originalImageRefusal(opaquePngOf(9000, 9000, heavy))).resolves.toMatchObject({ resizable: false });
    });

    it("says resizing fixes a wide image however little it weighs, and cannot fix a GIF", async () => {
        vi.stubGlobal("createImageBitmap", vi.fn());

        await expect(originalImageRefusal(opaquePngOf(ORIGINAL_IMAGE_MAX_EDGE + 1, 200, 1024))).resolves.toMatchObject({ limit: "edge", resizable: true });
        await expect(originalImageRefusal(gifOf(ORIGINAL_IMAGE_MAX_EDGE + 1, 10))).resolves.toMatchObject({ limit: "edge", resizable: false });
        await expect(originalImageRefusal(opaquePngOf(ORIGINAL_IMAGE_MAX_EDGE + 1, 2000, ORIGINAL_IMAGE_MAX_BYTES))).resolves.toMatchObject({
            limit: "edge",
            resizable: true,
        });
    });

    it("judges a GIF by its screen size too", async () => {
        await expect(originalImageRefusal(gifOf(ORIGINAL_IMAGE_MAX_EDGE + 1, 10))).resolves.toMatchObject({ limit: "edge" });
        await expect(originalImageRefusal(gifOf(ORIGINAL_IMAGE_MAX_EDGE, 10))).resolves.toBeUndefined();
    });

    it("does not refuse an image whose header cannot be read for its sides", async () => {
        await expect(originalImageRefusal(new File(["???"], "odd.png", { type: "image/png" }))).resolves.toBeUndefined();
    });
});

describe(originalImageMegabytes, () => {
    it("keeps the fraction the floor would drop", () => {
        expect(originalImageMegabytes(ORIGINAL_IMAGE_MAX_BYTES)).toBe("3.75");
        expect(originalImageMegabytes(20 * 1024 * 1024)).toBe("20");
    });
});
