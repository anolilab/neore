// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isWhollyVisible } from "./is-wholly-visible";

const box = (top: number, height: number): DOMRect => ({ bottom: top + height, height, left: 10, right: 210, top, width: 200 }) as DOMRect;

describe(isWhollyVisible, () => {
    const element = document.createElement("p");
    const overlay = document.createElement("div");

    beforeEach(() => {
        document.body.appendChild(element);
        document.body.appendChild(overlay);
        element.getBoundingClientRect = () => box(100, 50);
        document.elementFromPoint = () => element;
        vi.stubGlobal("visualViewport", { height: 600, offsetLeft: 0, offsetTop: 0, width: 400 });
    });

    afterEach(() => {
        element.remove();
        overlay.remove();
        vi.unstubAllGlobals();
    });

    it("is so for a box in view with nothing over it", () => {
        expect(isWhollyVisible(element)).toBe(true);
    });

    it.each([
        ["above the viewport", -10],
        ["below it, as behind an on-screen keyboard", 580],
    ])("is not for a box %s", (_case, top) => {
        element.getBoundingClientRect = () => box(top, 50);

        expect(isWhollyVisible(element)).toBe(false);
    });

    it("is not when something covers or clips any sampled point", () => {
        document.elementFromPoint = (_x: number, y: number) => (y > 140 ? overlay : element);

        expect(isWhollyVisible(element)).toBe(false);
    });

    it("is not when something as low as one line lies across the middle of a tall box", () => {
        element.getBoundingClientRect = () => box(100, 320);
        document.elementFromPoint = (_x: number, y: number) => (y > 180 && y < 196 ? overlay : element);

        expect(isWhollyVisible(element)).toBe(false);
    });

    it("is not for a box with no size, or no element", () => {
        element.getBoundingClientRect = () => box(100, 0);

        expect(isWhollyVisible(element)).toBe(false);
        expect(isWhollyVisible(null)).toBe(false);
    });
});
