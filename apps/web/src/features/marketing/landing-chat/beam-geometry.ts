/**
 * The brand's beam: seven slats side by side, violet hairline to full red, leaning at the slope of the N in the logo.
 * The same measures as `docs/brand/spectrum.js`, as SVG paths. All numbers are pixels; `d` is the middle of a slat,
 * measured from the beam's violet edge.
 */

/** Horizontal shift per pixel down. */
export const LEAN = 0.65;

const DIAGONAL = Math.hypot(1, LEAN);
/** Longer than any window; the drawing clips it. */
const FAR = 6000;

const WIDTHS = [2, 4, 6, 9, 12, 16, 21] as const;
const GAPS = [7, 6, 5, 4, 3, 2, 0] as const;
const COLOURS = ["violet", "blue", "cyan", "green", "yellow", "orange", "red"] as const;

export interface Slat {
    colour: string;
    d: number;
    name: (typeof COLOURS)[number];
    width: number;
}

export const SLATS: ReadonlyArray<Slat> = WIDTHS.map((width, index) => {
    let edge = 0;

    for (let before = 0; before < index; before += 1) {
        edge += (WIDTHS[before] ?? 0) + (GAPS[before] ?? 0);
    }

    const name = COLOURS[index] ?? "violet";

    return { colour: `var(--spectrum-${name})`, d: edge + width / 2, name, width };
});

/** Where the leaning part of a slat is at height `y`, for a beam whose violet edge would be upright from `turn` on. */
const leanX = (d: number, y: number, turn: number): number => LEAN * (turn - y) + d * DIAGONAL;

/** Comes in from the right at `level`, leans down to the left and runs on upright. The slats stay parallel through both corners. */
export const turnPath = (d: number, { level, turn }: { level: number; turn: number }): string => {
    const upright = turn + (d * (DIAGONAL - 1)) / LEAN;

    return `M${FAR} ${level}H${leanX(d, level, turn)}L${d} ${upright}V${FAR}`;
};

/** Runs down beside the page, then leaves to the right as a level line at `at + drop`. */
export const branchPath = (d: number, at: number, drop: number): string => `M${d} -20V${at}l${LEAN * drop} ${drop}H${FAR}`;

/** Comes down beside the page, leans to the left and leaves as a level line. For a drawing whose bottom edge is y = 0. */
export const leavePath = (d: number, { level, turn }: { level: number; turn: number }): string => {
    const upright = turn + (d * (DIAGONAL - 1)) / LEAN;

    return `M${d} ${-FAR}V${upright}L${leanX(d, level + d, turn)} ${level + d}H${-FAR}`;
};

export const railPath = (d: number): string => `M${d} -20V${FAR}`;

/** One straight fall to the left from above the drawing. The violet slat lies outermost, on the right. */
export const fallPath = (d: number): string => `M${LEAN * 40 - d * DIAGONAL} -40L${LEAN * (40 - FAR) - d * DIAGONAL} ${FAR - 40}`;
