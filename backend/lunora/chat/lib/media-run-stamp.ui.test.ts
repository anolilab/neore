/**
 * The gallery reads a placeholder's run from the text part's `providerMetadata`, so the stamp must survive the row's trip through
 * `toUIMessages` (the thread query's conversion): the requested image count of a pending row, and the mark of a stopped one.
 */
import { describe, expect, it } from "vitest";

import { toUIMessages } from "../../agent/ui-messages";
import { isStoppedMedia, requestedImageCount, runStampFor, STOPPED_MEDIA_TEXT, withStoppedMark } from "./media-run-stamp";

const row = (text: string, status: "pending" | "success", providerMetadata: unknown) =>
    ({
        _creationTime: 1,
        _id: "m1",
        message: { content: [{ text, type: "text" }], role: "assistant" },
        model: "fal-ai/nano-banana",
        order: 1,
        providerMetadata,
        status,
        stepOrder: 1,
        text,
        threadId: "t1",
        tool: false,
    }) as never;

const textPartOf = (message: ReturnType<typeof toUIMessages>[number] | undefined) =>
    message?.parts.find((part) => part.type === "text") as { providerMetadata?: unknown; text: string } | undefined;

describe("a media placeholder as the thread query shows it", () => {
    it("carries the requested image count on its text part", () => {
        const stamp = { neoreJob: { jobId: "j1" }, ...runStampFor(undefined, { numImages: 3, requestedAt: 1, userId: "u1" }) };
        const [message] = toUIMessages([row("__IMAGE_GENERATING__", "pending", stamp)]);

        expect(textPartOf(message)?.text).toBe("__IMAGE_GENERATING__");
        expect(requestedImageCount(textPartOf(message)?.providerMetadata)).toBe(3);
    });

    it("carries the Stopped mark of a stopped run", () => {
        const [message] = toUIMessages([
            row(STOPPED_MEDIA_TEXT, "success", withStoppedMark(runStampFor(undefined, { numImages: 2, requestedAt: 1, userId: "u1" }))),
        ]);

        expect(isStoppedMedia(textPartOf(message)?.providerMetadata)).toBe(true);
        expect(message?.status).toBe("success");
    });

    it("reads one image from a row written before the count was recorded", () => {
        const [message] = toUIMessages([row("__IMAGE_GENERATING__", "pending", { neoreJob: { jobId: "j1" } })]);

        expect(requestedImageCount(textPartOf(message)?.providerMetadata)).toBe(1);
    });
});
