/**
 * What the draw panel has drawn, as a list of operations: undo drops the last one, and the list is painted again on a
 * transparent layer above the background (white, or the image being drawn on), so the eraser takes drawing away and never
 * the picture under it.
 */

export interface Point {
    x: number;
    y: number;
}

export type DrawOp =
    | { color: string; points: Point[]; type: "eraser" | "pen"; width: number }
    | { color: string; from: Point; to: Point; type: "arrow"; width: number }
    | { at: Point; color: string; size: number; text: string; type: "text" }
    | { type: "clear" };

/** The longest side of an image that is drawn on; a larger one is scaled down, which keeps the PNG under the upload limit. */
export const MAX_ANNOTATED_SIDE = 2048;

/** The image types that can be drawn on. A GIF would lose its animation and an SVG may have no size of its own. */
export const isAnnotatableImage = (file: Pick<File, "type">): boolean => ["image/jpeg", "image/png", "image/webp"].includes(file.type);

export const fitAnnotatedSize = (width: number, height: number): { height: number; width: number } => {
    const scale = Math.min(1, MAX_ANNOTATED_SIDE / Math.max(width, height));

    return { height: Math.max(1, Math.round(height * scale)), width: Math.max(1, Math.round(width * scale)) };
};

const paintStroke = (context: CanvasRenderingContext2D, points: Point[], width: number): void => {
    const [first, ...rest] = points;

    if (!first) {
        return;
    }

    // A click without a move is a dot.
    if (rest.length === 0) {
        context.beginPath();
        context.arc(first.x, first.y, width / 2, 0, Math.PI * 2);
        context.fill();

        return;
    }

    context.beginPath();
    context.moveTo(first.x, first.y);

    for (const point of rest) {
        context.lineTo(point.x, point.y);
    }

    context.stroke();
};

// Two short paths rebuilt for each arrow: a cached `Path2D` would buy nothing.
/* eslint-disable unicorn/prefer-path2d */
const paintArrow = (context: CanvasRenderingContext2D, from: Point, to: Point, width: number): void => {
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const head = width * 4;
    const wing = Math.PI / 7;
    // The shaft stops inside the head, so its round end does not blunt the tip.
    const inset = Math.min(head * Math.cos(wing), Math.hypot(to.x - from.x, to.y - from.y));

    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x - inset * Math.cos(angle), to.y - inset * Math.sin(angle));
    context.stroke();

    context.beginPath();
    context.moveTo(to.x, to.y);
    context.lineTo(to.x - head * Math.cos(angle - wing), to.y - head * Math.sin(angle - wing));
    context.lineTo(to.x - head * Math.cos(angle + wing), to.y - head * Math.sin(angle + wing));
    context.closePath();
    context.fill();
};
/* eslint-enable unicorn/prefer-path2d */

export const paintOps = (context: CanvasRenderingContext2D, ops: ReadonlyArray<DrawOp>, width: number, height: number): void => {
    context.clearRect(0, 0, width, height);

    const afterClear = ops.slice(ops.findLastIndex((candidate) => candidate.type === "clear") + 1);

    for (const op of afterClear) {
        if (op.type === "clear") {
            continue;
        }

        context.save();
        context.globalCompositeOperation = op.type === "eraser" ? "destination-out" : "source-over";
        context.fillStyle = op.color;
        context.strokeStyle = op.color;
        context.lineCap = "round";
        context.lineJoin = "round";

        if (op.type === "text") {
            context.font = `600 ${op.size}px sans-serif`;
            context.textBaseline = "middle";
            // An outline in the opposite tone keeps the words readable on any picture.
            context.lineWidth = op.size / 6;
            context.strokeStyle = op.color.toLowerCase() === "#ffffff" ? "#000000" : "#ffffff";
            context.strokeText(op.text, op.at.x, op.at.y);
            context.fillText(op.text, op.at.x, op.at.y);
        } else {
            context.lineWidth = op.width;

            if (op.type === "arrow") {
                paintArrow(context, op.from, op.to, op.width);
            } else {
                paintStroke(context, op.points, op.width);
            }
        }

        context.restore();
    }
};
