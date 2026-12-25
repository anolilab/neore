import { describe, expect, it } from "vitest";

import { isSavedAgain, MAX_PHOTO_BYTES, photoFormatOf, photoSizeOf } from "./photo-plan";

describe(photoFormatOf, () => {
    it.each([
        ["IMG_1.HEIC", "image/heic", "jpeg"],
        ["IMG_1.HEIC", "application/octet-stream", "jpeg"],
        ["a.jpg", "image/jpeg", "jpeg"],
        ["a.png", "image/png", "png"],
        ["a.gif", "image/gif", undefined],
        ["a.pdf", "application/pdf", undefined],
    ])("would save %s (%s) as %s", (name, type, expected) => {
        expect(photoFormatOf({ name, type })).toBe(expected);
    });
});

describe(isSavedAgain, () => {
    const photo = { height: 3024, width: 4032 };

    it.each([
        ["an iPhone's own format", { name: "IMG_1.HEIC", size: 10, type: "image/heic" }, photo, true],
        ["a light photo", { name: "a.jpg", size: MAX_PHOTO_BYTES, type: "image/jpeg" }, photo, false],
        ["a heavy photo", { name: "a.jpg", size: MAX_PHOTO_BYTES + 1, type: "image/jpeg" }, photo, true],
        ["a light screenshot of a long page", { name: "a.png", size: 10, type: "image/png" }, { height: 12_000, width: 1179 }, true],
    ])("decides on %s", (_case, file, size, expected) => {
        expect(isSavedAgain(file, size)).toBe(expected);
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
