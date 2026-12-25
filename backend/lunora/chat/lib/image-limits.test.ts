/**
 * A chat's history can hold images a provider refuses (a tall screenshot, thirty photos); each call leaves those out
 * so the send still goes.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { IMAGE_LEFT_OUT_TEXT, IMAGE_TOO_LARGE_TEXT, imageLimitsFor, readImageSize, withinImageLimits } from "./image-limits";

type Prompt = LanguageModelV3CallOptions["prompt"];

const png = (width: number, height: number, padding = 0): Uint8Array => {
    const bytes = new Uint8Array(33 + padding);
    const view = new DataView(bytes.buffer);

    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    view.setUint32(16, width);
    view.setUint32(20, height);

    return bytes;
};

const jpeg = (width: number, height: number): Uint8Array => {
    // SOI, an APP0 of 16 bytes, then SOF0.
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Uint8Array(14), 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0]);
    const view = new DataView(bytes.buffer);

    view.setUint16(bytes.length - 4, height);
    view.setUint16(bytes.length - 2, width);

    return bytes;
};

const image = (data: Uint8Array | string) => {
    return { data, mediaType: "image/png", type: "file" as const };
};

const userWith = (...parts: ReturnType<typeof image>[]) => {
    return { content: [{ text: "Look.", type: "text" as const }, ...parts], role: "user" as const };
};

const anthropic = imageLimitsFor("openrouter", "anthropic/claude-sonnet-5");

const imagesIn = (prompt: Prompt) =>
    prompt
        .flatMap((message) => (message.role === "user" ? message.content : []))
        .map((part) => (part.type === "file" ? "image" : (part as { text: string }).text));

describe(readImageSize, () => {
    it("reads the sides from the header of a PNG, a JPEG, a GIF and a WebP", () => {
        expect(readImageSize(png(600, 12_000))).toStrictEqual({ height: 12_000, width: 600 });
        expect(readImageSize(jpeg(9000, 100))).toStrictEqual({ height: 100, width: 9000 });
        expect(readImageSize(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x27, 0x20, 0x4e]))).toStrictEqual({ height: 20_000, width: 10_000 });
        expect(readImageSize(new Uint8Array([1, 2, 3]))).toBeUndefined();
    });
});

describe(withinImageLimits, () => {
    it("leaves an image over the provider's side limit out, whatever the rest holds, and says so", () => {
        const prompt = [userWith(image(png(600, 12_000)), image(png(800, 600)))] as Prompt;

        expect(imagesIn(withinImageLimits(prompt, anthropic))).toStrictEqual(["Look.", IMAGE_TOO_LARGE_TEXT, "image"]);
    });

    it("reads the sides of an image given as a data URL or base64, as it is stored in older rows", () => {
        const base64 = Buffer.from(png(600, 12_000)).toString("base64");
        const prompt = [userWith(image(`data:image/png;base64,${base64}`), image(base64))] as Prompt;

        expect(imagesIn(withinImageLimits(prompt, anthropic))).toStrictEqual(["Look.", IMAGE_TOO_LARGE_TEXT, IMAGE_TOO_LARGE_TEXT]);
    });

    it("leaves an image over the per-image weight out", () => {
        const prompt = [userWith(image(png(100, 100, 4 * 1024 * 1024)))] as Prompt;

        expect(imagesIn(withinImageLimits(prompt, anthropic))).toStrictEqual(["Look.", IMAGE_TOO_LARGE_TEXT]);
    });

    it("keeps the newest images when a request holds more than the provider takes", () => {
        const prompt = Array.from({ length: 25 }, (_, index) => userWith(image(png(10 + index, 10)))) as Prompt;
        const bedrock = withinImageLimits(prompt, imageLimitsFor("bedrock", "claude"));
        const marks = imagesIn(bedrock).filter((entry) => entry !== "Look.");

        expect(marks).toHaveLength(25);
        expect(marks.lastIndexOf(IMAGE_LEFT_OUT_TEXT)).toBe(4);
        expect(marks.indexOf("image")).toBe(5);
    });

    it("drops the images over 2000 px, oldest first, once a request holds more than 20", () => {
        const prompt = [
            userWith(image(png(3000, 2000))),
            ...Array.from({ length: 20 }, (_, index) => userWith(image(png(500 + index, 500)))),
            userWith(image(png(2500, 2500))),
        ] as Prompt;
        const marks = imagesIn(withinImageLimits(prompt, anthropic)).filter((entry) => entry !== "Look.");

        // 22 images: the two over 2000 px go, oldest first, and the 20 that are left are within the limit.
        expect(marks[0]).toBe(IMAGE_LEFT_OUT_TEXT);
        expect(marks.at(-1)).toBe(IMAGE_LEFT_OUT_TEXT);
        expect(marks.filter((entry) => entry === "image")).toHaveLength(20);
    });

    it("leaves a prompt within the limits as it is, and an address as it is", () => {
        const prompt = [userWith(image(png(800, 600)), image("https://example.com/a.png"))] as Prompt;

        expect(withinImageLimits(prompt, anthropic)).toBe(prompt);
    });
});
