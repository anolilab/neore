import type { RefObject } from "react";
import { useEffect } from "react";

import type { DotsSpec } from "../lib/draw-dots";
import { drawDots } from "../lib/draw-dots";

/**
 * Draws `spec` on the canvas, and again when its box changes size, when the page changes theme (the colours are
 * read from the CSS tokens at draw time) and when the screen's pixel ratio changes.
 */
export const useDrawDots = (canvas: RefObject<HTMLCanvasElement | null>, spec: DotsSpec): void => {
    useEffect(() => {
        const element = canvas.current;

        if (!element) {
            return undefined;
        }

        const redraw = (): void => drawDots(element, spec);
        const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(redraw);
        const theme = new MutationObserver(redraw);
        const scheme = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
        const ratio = globalThis.matchMedia?.(`(resolution: ${String(globalThis.devicePixelRatio || 1)}dppx)`);

        redraw();
        resize?.observe(element);
        theme.observe(document.documentElement, { attributeFilter: ["class", "data-theme", "style"], attributes: true });
        scheme?.addEventListener("change", redraw);
        ratio?.addEventListener("change", redraw);

        return () => {
            resize?.disconnect();
            theme.disconnect();
            scheme?.removeEventListener("change", redraw);
            ratio?.removeEventListener("change", redraw);
        };
    }, [canvas, spec]);
};
