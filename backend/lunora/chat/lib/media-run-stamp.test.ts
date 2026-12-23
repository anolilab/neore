import { describe, expect, it } from "vitest";

import {
    isStoppedMedia,
    MEDIA_RUN_STAMP_MAX_IMAGES,
    mediaRunBy,
    mediaTileRunOf,
    requestedImageCount,
    runStampFor,
    stoppedMediaReply,
    withoutRunBy,
    withoutRunPrivate,
    withRunRecord,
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

describe("what a media run was asked to do (the tile's record)", () => {
    const run = { aspectRatio: "16:9", model: "fal-ai/nano-banana", referenceIds: ["msg:abc:0", "file:f1"], seed: 7 };

    it("is written at the run's start and read back, validated", () => {
        const stamp = runStampFor({ neoreJob: { jobId: "j1" } }, { numImages: 2, requestedAt: 1, run, userId: "u1" });

        // The run's own images are recorded by id; the library file it used is only counted.
        expect(mediaTileRunOf(stamp)).toEqual({
            aspectRatio: "16:9",
            libraryReferences: 1,
            model: "fal-ai/nano-banana",
            numImages: 2,
            referenceIds: ["msg:abc:0"],
            seed: 7,
        });
        expect(JSON.stringify(stamp)).not.toContain("file:f1");
    });

    it("survives the final save, which replaces the row's metadata with the provider's, and carries no author", () => {
        const stamp = runStampFor(undefined, { numImages: 1, requestedAt: 1, run, userId: "u1" });
        const settled = withRunRecord({ fal: { endpoint: "x" } }, stamp);

        expect(settled).toMatchObject({ fal: { endpoint: "x" } });
        expect(mediaTileRunOf(settled)).toMatchObject({ libraryReferences: 1, model: run.model, referenceIds: ["msg:abc:0"] });
        expect(mediaRunBy(settled)).toBeUndefined();
        expect(withRunRecord(undefined, runStampFor(undefined, { requestedAt: undefined, userId: "u1" }))).toBeUndefined();
    });

    it("is absent for a row written before it, and reads nothing from a malformed one", () => {
        for (const value of [
            undefined,
            null,
            {},
            { neoreMedia: {} },
            { neoreMedia: { numImages: 2 } },
            { neoreMedia: { model: 5 } },
            { neoreMedia: { model: "" } },
        ]) {
            expect(mediaTileRunOf(value)).toBeUndefined();
        }

        expect(
            mediaTileRunOf({ neoreMedia: { aspectRatio: 3, duration: -1, model: "m", referenceIds: ["msg:a:0", 4, "not an id", "x".repeat(300)], seed: "7" } }),
        ).toEqual({ model: "m", referenceIds: ["msg:a:0"] });
    });

    it("does not read more references than a request may carry", () => {
        const many = Array.from({ length: 40 }, (_, index) => `msg:a:${String(index)}`);

        expect(mediaTileRunOf({ neoreMedia: { model: "m", referenceIds: many } })?.referenceIds?.length).toBeLessThanOrEqual(16);
    });

    it("drops the author and the reference ids for a reader who is not the owner, and keeps the rest", () => {
        const stamp = runStampFor({ neoreJob: { jobId: "j1" } }, { numImages: 2, requestedAt: 1, run, userId: "u1" });
        const shown = withoutRunPrivate(stamp);

        expect(JSON.stringify(shown)).not.toContain("u1");
        expect(JSON.stringify(shown)).not.toContain("msg:abc:0");
        expect(shown).toMatchObject({ neoreJob: { jobId: "j1" }, neoreMedia: { aspectRatio: "16:9", model: "fal-ai/nano-banana", numImages: 2, seed: 7 } });
        expect(withoutRunPrivate({ fal: {} })).toEqual({ fal: {} });
    });
});
