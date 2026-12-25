import { describe, expect, it } from "vitest";

import { MAX_PHOTO_BYTES, photoFormatOf, photoSizeOf } from "./photo-plan";

describe(photoFormatOf, () => {
    it.each([
        ["IMG_1.HEIC", "image/heic", 10, "jpeg"],
        ["IMG_1.HEIC", "application/octet-stream", 10, "jpeg"],
        ["a.jpg", "image/jpeg", MAX_PHOTO_BYTES, undefined],
        ["a.jpg", "image/jpeg", MAX_PHOTO_BYTES + 1, "jpeg"],
        ["a.png", "image/png", MAX_PHOTO_BYTES + 1, "png"],
        ["a.gif", "image/gif", MAX_PHOTO_BYTES + 1, undefined],
        ["a.pdf", "application/pdf", MAX_PHOTO_BYTES + 1, undefined],
    ])("saves %s (%s, %d bytes) as %s", (name, type, size, expected) => {
        expect(photoFormatOf({ name, size, type })).toBe(expected);
    });
});

describe(photoSizeOf, () => {
    it.each([
        [{ height: 3000, width: 4000 }, { width: 2048 }],
        [{ height: 4000, width: 3000 }, { height: 2048 }],
        [{ height: 2048, width: 100 }, undefined],
    ])("makes %o fit the limit", (photo, expected) => {
        expect(photoSizeOf(photo)).toStrictEqual(expected);
    });
});
