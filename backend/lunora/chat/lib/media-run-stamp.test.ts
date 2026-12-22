import { describe, expect, it } from "vitest";

import { isStoppedMedia, MEDIA_RUN_STAMP_MAX_IMAGES, mediaRunBy, mediaRunStamp, requestedImageCount, withStoppedMark } from "./media-run-stamp";

describe("the requested image count a media placeholder carries", () => {
    it("is written under its own namespace and read back", () => {
        expect(requestedImageCount(mediaRunStamp({ numImages: 3 }))).toBe(3);
    });

    it("is one for a row written before the field, or one holding anything else", () => {
        for (const value of [
            undefined,
            null,
            {},
            { neoreMedia: {} },
            { neoreMedia: { numImages: "3" } },
            { neoreMedia: { numImages: 0 } },
            { neoreMedia: { numImages: 1.5 } },
        ]) {
            expect(requestedImageCount(value)).toBe(1);
        }
    });

    it("never draws more cells than a request may ask for", () => {
        expect(requestedImageCount(mediaRunStamp({ numImages: 500 }))).toBe(MEDIA_RUN_STAMP_MAX_IMAGES);
    });

    it("tells who started the run, and whether it was stopped, without losing what else the row carries", () => {
        const stamped = { neoreJob: { jobId: "j1" }, ...mediaRunStamp({ numImages: 2, runBy: "u1" }) };

        expect(mediaRunBy(stamped)).toBe("u1");
        expect(isStoppedMedia(stamped)).toBe(false);

        const stopped = withStoppedMark(stamped);

        expect(isStoppedMedia(stopped)).toBe(true);
        expect(requestedImageCount(stopped)).toBe(2);
        expect(mediaRunBy(stopped)).toBe("u1");
        expect(stopped).toMatchObject({ neoreJob: { jobId: "j1" } });
        expect(isStoppedMedia(withStoppedMark(undefined))).toBe(true);
        expect(isStoppedMedia(undefined)).toBe(false);
    });
});
