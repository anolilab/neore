import { describe, expect, it } from "vitest";

import { improverForMode } from "./improver-mode";

describe("improverForMode", () => {
    it("improves a text prompt with the person's style and an image prompt with the image style", () => {
        expect(improverForMode("text")).toEqual({ enabled: true, style: undefined });
        expect(improverForMode("image")).toEqual({ enabled: true, style: "image" });
    });

    it("offers no improver for video or audio", () => {
        expect(improverForMode("video").enabled).toBe(false);
        expect(improverForMode("audio").enabled).toBe(false);
    });
});
