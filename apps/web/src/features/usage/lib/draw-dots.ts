/**
 * The dotted fill of the usage charts, drawn by hand on a canvas.
 *
 * A fill is ink that runs out: solid at the edge of a shape, thinner towards its foot. The thinning is an
 * ordered pattern, not noise, so the same data always draws the same dots. Cells are 2 CSS pixels and are
 * snapped to whole device pixels, so the dots stay sharp at any pixel ratio.
 */

import { filled } from "./filled";

/** One cell of the pattern, in CSS pixels. */
export const CELL = 2;

type Rgb = readonly [number, number, number];

/** A coloured stretch of the chart, as heights from 0 (foot) to 1 (top) at each data point. */
export interface Band {
    lower: ArrayLike<number>;
    /** The CSS custom property that holds the colour, e.g. `--chart-1`. */
    token: string;
    upper: ArrayLike<number>;
}

export interface DotsSpec {
    bands: ReadonlyArray<Band>;
    /** `area` runs smoothly from point to point; `bars` draws one column group per point with a gap between. */
    mode: "area" | "bars";
}

/** The cells of a drawing: which band owns each one (-1 for none) and how opaque it is. */
export interface CellGrid {
    alpha: Uint8Array;
    band: Int8Array;
    cols: number;
    rows: number;
}

/** The 8 by 8 ordered-dither matrix (Bayer), built by doubling, values 0 to 63. */
const bayer = (): number[] => {
    let matrix = [0];
    let size = 1;

    while (size < 8) {
        const next: number[] = filled(size * size * 4, 0);
        const width = size * 2;

        for (let y = 0; y < size; y += 1) {
            for (let x = 0; x < size; x += 1) {
                const value = (matrix[y * size + x] ?? 0) * 4;

                next[y * width + x] = value;
                next[y * width + x + size] = value + 2;
                next[(y + size) * width + x] = value + 3;
                next[(y + size) * width + x + size] = value + 1;
            }
        }

        matrix = next;
        size = width;
    }

    return matrix;
};

export const BAYER_8: ReadonlyArray<number> = bayer();

/** Whether the cell at (x, y) is a dot when the fill is `level` strong (0 to 1). */
export const dotOn = (x: number, y: number, level: number): boolean => ((BAYER_8[(y % 8) * 8 + (x % 8)] ?? 0) + 0.5) / 64 < level;

/** The rows at the top edge of a shape that are solid, so its outline reads. */
const EDGE_ROWS = 2;

/** Opacity of a lit dot and of the faint cell around it. */
const LIT = 0.72;
const FAINT = 0.16;

/** How strong the cell at (x, y) is, `fromTop` rows under the shape's edge and `depth` of the way to its foot. */
const cellOpacity = (x: number, y: number, fromTop: number, depth: number): number => {
    if (fromTop < EDGE_ROWS) {
        return 1;
    }

    return dotOn(x, y, 1 - depth * 0.8) ? LIT : FAINT;
};

/** A value between data points: eased in `area` mode, held in `bars` mode. */
const smooth = (values: ArrayLike<number>, position: number): number => {
    const last = values.length - 1;
    const index = Math.max(0, Math.min(last - 1, Math.floor(position)));
    const fraction = Math.max(0, Math.min(1, position - index));
    const eased = fraction * fraction * (3 - 2 * fraction);
    const from = values[index] ?? 0;

    return last <= 0 ? from : from + ((values[index + 1] ?? from) - from) * eased;
};

/** Decides every cell of a `cols` by `rows` drawing. Pure: no canvas is involved, so it can be tested on its own. */
export const layoutCells = (cols: number, rows: number, spec: DotsSpec): CellGrid => {
    const alpha = new Uint8Array(cols * rows);
    const band = new Int8Array(cols * rows).fill(-1);
    const count = spec.bands[0]?.upper.length ?? 0;

    if (count === 0 || cols < 1 || rows < 1) {
        return { alpha, band, cols, rows };
    }

    const perBar = cols / count;

    for (let x = 0; x < cols; x += 1) {
        // Where this column sits among the data points, or -1 in the gap between two bars.
        let position: number;

        if (spec.mode === "area") {
            // The points sit at the middle of their day's share of the width, as the bars do, so a pointer maps to both alike.
            position = Math.max(0, Math.min(count - 1, ((x + 0.5) / cols) * count - 0.5));
        } else {
            const bar = Math.min(count - 1, Math.floor(x / perBar));
            const barEnd = Math.round((bar + 1) * perBar) - 1;

            position = x < Math.round(bar * perBar) || x >= barEnd ? -1 : bar;
        }

        if (position < 0) {
            continue;
        }

        for (const [bandIndex, current] of spec.bands.entries()) {
            const lower = spec.mode === "area" ? smooth(current.lower, position) : (current.lower[position] ?? 0);
            const upper = spec.mode === "area" ? smooth(current.upper, position) : (current.upper[position] ?? 0);
            const top = Math.round((1 - upper) * (rows - 1));
            // A band leaves its lowest row to the one beneath it, so the bands of a stack stay apart.
            const bottom = Math.round((1 - lower) * (rows - 1)) - (bandIndex > 0 ? 1 : 0);

            for (let y = top; y < bottom && y < rows; y += 1) {
                const depth = (y - top) / Math.max(18, bottom - top);
                const cell = y * cols + x;

                band[cell] = bandIndex;
                alpha[cell] = Math.round(cellOpacity(x, y, y - top, depth) * 255);
            }
        }
    }

    return { alpha, band, cols, rows };
};

/** Turns cells into RGBA pixels, `cellPx` device pixels per cell. Pure. */
export const paintPixels = (grid: CellGrid, colors: ReadonlyArray<Rgb>, cellPx: number, width: number, height: number): Uint8ClampedArray<ArrayBuffer> => {
    const pixels = new Uint8ClampedArray(width * height * 4);

    for (let y = 0; y < height; y += 1) {
        const row = Math.floor(y / cellPx);

        for (let x = 0; x < width; x += 1) {
            const cell = row * grid.cols + Math.floor(x / cellPx);
            const owner = grid.band[cell] ?? -1;

            if (owner < 0) {
                continue;
            }

            const color = colors[owner] ?? [128, 128, 128];
            const at = (y * width + x) * 4;

            const [red, green, blue] = color;

            pixels[at] = red;
            pixels[at + 1] = green;
            pixels[at + 2] = blue;
            pixels[at + 3] = grid.alpha[cell] ?? 0;
        }
    }

    return pixels;
};

/**
 * The colour a CSS custom property holds, as RGB. Drawn onto one pixel and read back, so any CSS colour syntax
 * the browser understands (hex, `oklch`, `color-mix`) works.
 */
export const readColor = (element: Element, token: string): Rgb => {
    const value = getComputedStyle(element).getPropertyValue(token).trim();
    const probe = document.createElement("canvas");

    probe.width = 1;
    probe.height = 1;

    const context = probe.getContext("2d", { willReadFrequently: true });

    if (!context || value === "") {
        return [128, 128, 128];
    }

    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);

    const [red = 128, green = 128, blue = 128] = context.getImageData(0, 0, 1, 1).data;

    return [red, green, blue];
};

/** Draws `spec` over the whole canvas, sized to its CSS box in device pixels. A canvas that cannot draw is left empty. */
export const drawDots = (canvas: HTMLCanvasElement, spec: DotsSpec): void => {
    const ratio = globalThis.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    const context = width < 1 || height < 1 ? null : canvas.getContext("2d");

    if (!context) {
        return;
    }

    Object.assign(canvas, { height, width });

    const cellPx = Math.max(1, Math.round(CELL * ratio));
    const grid = layoutCells(Math.ceil(width / cellPx), Math.ceil(height / cellPx), spec);
    const colors = spec.bands.map((band) => readColor(canvas, band.token));

    context.putImageData(new ImageData(paintPixels(grid, colors, cellPx, width, height), width, height), 0, 0);
};
