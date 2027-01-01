import { describe, expect, it } from "vitest";

import { isScrolledToEnd } from "./minimap-active";

describe("isScrolledToEnd", () => {
    it("is true within a pixel of the end, and false above it", () => {
        expect(isScrolledToEnd({ clientHeight: 500, scrollHeight: 1000, scrollTop: 500 })).toBe(true);
        expect(isScrolledToEnd({ clientHeight: 500, scrollHeight: 1000, scrollTop: 499.5 })).toBe(true);
        expect(isScrolledToEnd({ clientHeight: 500, scrollHeight: 1000, scrollTop: 300 })).toBe(false);
    });
});
