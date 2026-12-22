import { describe, expect, it } from "vitest";

import {
    isStoppedMedia,
    MEDIA_RUN_STAMP_MAX_IMAGES,
    mediaRunBy,
    requestedImageCount,
    runStampFor,
    stoppedMediaReply,
    withoutRunBy,
    withStoppedMark,
} from "./media-run-stamp";

describe("the requested image count a media placeholder carries", () => {
    it("is written under its own namespace and read back", () => {
        expect(requestedImageCount(runStampFor(undefined, { numImages: 3, requestedAt: 1, userId: "u1" }))).toBe(3);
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
        expect(requestedImageCount(runStampFor(undefined, { numImages: 500, requestedAt: 1, userId: "u1" }))).toBe(MEDIA_RUN_STAMP_MAX_IMAGES);
    });

    it("tells who started a run Stop can end, and whether it was stopped, without losing what else the row carries", () => {
        const stamped = runStampFor({ neoreJob: { jobId: "j1" } }, { numImages: 2, requestedAt: 1, userId: "u1" });

        expect(mediaRunBy(stamped)).toBe("u1");
        expect(isStoppedMedia(stamped)).toBe(false);

        const stopped = withStoppedMark(stamped);

        expect(isStoppedMedia(stopped)).toBe(true);
        expect(requestedImageCount(stopped)).toBe(2);
        expect(stopped).toMatchObject({ neoreJob: { jobId: "j1" } });
        expect(isStoppedMedia(withStoppedMark(undefined))).toBe(true);
        expect(isStoppedMedia(undefined)).toBe(false);
    });

    it("names nobody on a run Stop cannot end (a tool's or a workflow's, which carries no request time), so Stop never matches it", () => {
        const stamp = runStampFor({ neoreJob: { jobId: "j1" } }, { numImages: 2, requestedAt: undefined, userId: "u1" });

        expect(mediaRunBy(stamp)).toBeUndefined();
        expect(requestedImageCount(stamp)).toBe(2);
    });

    it("drops the author once the run settles, and keeps the rest", () => {
        const stamped = runStampFor({ neoreJob: { jobId: "j1" } }, { numImages: 2, requestedAt: 1, userId: "u1" });

        expect(mediaRunBy(withoutRunBy(stamped))).toBeUndefined();
        expect(withoutRunBy(stamped)).toMatchObject({ neoreJob: { jobId: "j1" }, neoreMedia: { numImages: 2 } });
        expect(mediaRunBy(withStoppedMark(stamped))).toBeUndefined();
        expect(JSON.stringify(withoutRunBy({ neoreJob: { jobId: "j1" } }))).toBe('{"neoreJob":{"jobId":"j1"}}');
    });

    it("builds the one Stopped reply: its text, its message and a settled stamp", () => {
        const reply = stoppedMediaReply(runStampFor(undefined, { numImages: 1, requestedAt: 1, userId: "u1" }));

        expect(reply.text).toBe("Stopped");
        expect(reply.message).toEqual({ content: [{ text: "Stopped", type: "text" }], role: "assistant" });
        expect(isStoppedMedia(reply.providerMetadata)).toBe(true);
        expect(mediaRunBy(reply.providerMetadata)).toBeUndefined();
    });
});
