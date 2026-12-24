import type { FC } from "react";

import grain from "@/features/marketing/assets/grain.png?url";
import { SLATS } from "@/features/marketing/landing-chat/beam-geometry";

const PRINTED = { maskImage: `url(${grain})`, maskSize: "96px" } as const;

type Point = readonly [x: number, y: number];

const MIDDLE = 48.5;
const SECOND = 892;

/** The diagonal and the bar of a 4, as one turn of the beam, then its post. */
const TURN: ReadonlyArray<Point> = [
    [238, -30],
    [30, 350],
    [390, 350],
];
const POST: ReadonlyArray<Point> = [
    [288, 160],
    [288, 560],
];
/** Closed: it ends on the side it began on. */
const ZERO: ReadonlyArray<Point> = [
    [627, 48],
    [717, 48],
    [777, 140],
    [777, 420],
    [717, 512],
    [537, 512],
    [477, 420],
    [477, 140],
    [537, 48],
    [628, 48],
];

/** A line beside `points`, `distance` to the left of its direction. Corners stay sharp, so all seven lines turn together. */
const beside = (points: ReadonlyArray<Point>, distance: number): string => {
    const sides = points.slice(1).flatMap(([x1, y1], index) => {
        const [x0, y0] = points[index] ?? [x1, y1];
        const length = Math.hypot(x1 - x0, y1 - y0);
        const [dx, dy] = [(x1 - x0) / length, (y1 - y0) / length];

        return [{ dx, dy, end: [x1 + dy * distance, y1 - dx * distance] as const, x: x0 + dy * distance, y: y0 - dx * distance }];
    });
    const corners = sides.map((side, index): Point => {
        const before = sides[index - 1];

        if (!before) {
            return [side.x, side.y];
        }

        const along = ((side.x - before.x) * side.dy - (side.y - before.y) * side.dx) / (before.dx * side.dy - before.dy * side.dx);

        return [before.x + before.dx * along, before.y + before.dy * along];
    });
    const last = sides.at(-1);

    return [...corners, ...(last ? [last.end] : [])].map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
};

const Lines: FC<{ points: ReadonlyArray<Point> }> = ({ points }) =>
    SLATS.map(({ colour, d, name, width }) => (
        <polyline key={name} points={beside(points, MIDDLE - d)} stroke={colour} strokeMiterlimit={10} strokeWidth={width} />
    ));

const Four: FC = () => (
    <>
        <Lines points={TURN} />
        {/* The post passes in front of the bar, with a gap on both sides. */}
        <path className="fill-background" d="M232 155h113v410H232z" />
        <Lines points={POST} />
    </>
);

/** 404, drawn by one beam of light: seven lines from a violet hairline to red. */
const NotFoundNumber: FC<{ className?: string }> = ({ className }) => (
    <svg aria-label="404" className={className} fill="none" role="img" style={PRINTED} viewBox="-58 -66 1364 632">
        <Four />
        <Lines points={ZERO} />
        <g transform={`translate(${String(SECOND)})`}>
            <Four />
        </g>
    </svg>
);

export default NotFoundNumber;
