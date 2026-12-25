/** When a recording shows what: each picture for as long as it takes to look at it, then the pointer on its way to the next click. Pure. */
import type { Point } from "../../agent/driver";
import type { RecordedMoment } from "../store";

const MIN_LOOK_MS = 1200;
const MAX_LOOK_MS = 2500;
const LAST_LOOK_MS = 3000;
const MOVE_MS = 700;
const PRESS_MS = 300;

export interface Scene {
    caption: string;
    /** The picture on screen. */
    index: number;
    /** Where the pointer is, in the measure of that picture's page. */
    pointer?: Point;
    /** How far a click has got, from 0 to 1. */
    press?: number;
}

export interface Timeline {
    at: (time: number) => Scene;
    duration: number;
    /** When each picture comes on screen. */
    starts: number[];
}

const between = (from: Point, to: Point, share: number): Point => {
    // Slow at both ends, as a hand is.
    const eased = share * share * (3 - 2 * share);

    return { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased };
};

export const createTimeline = (steps: ReadonlyArray<RecordedMoment>): Timeline => {
    const starts: number[] = [];
    let duration = 0;

    for (const [index, { at }] of steps.entries()) {
        const next = steps[index + 1];

        starts.push(duration);
        duration += next === undefined ? LAST_LOOK_MS : Math.min(MAX_LOOK_MS, Math.max(MIN_LOOK_MS, next.at - at)) + MOVE_MS + PRESS_MS;
    }

    const at = (time: number): Scene => {
        const found = starts.findLastIndex((start) => start <= time);
        const index = Math.max(0, found);
        const own = steps[index];

        if (own === undefined) {
            return { caption: "", index: 0 };
        }

        const next = steps[index + 1];

        // The pointer rests where it clicked last, also on the picture after.
        const rest = steps.slice(0, index + 1).findLast(({ click }) => click !== undefined)?.click;
        const isOver = next === undefined ? undefined : time - ((starts[index + 1] ?? 0) - MOVE_MS - PRESS_MS);

        if (next === undefined || isOver === undefined || isOver < 0) {
            return { caption: own.caption, index, ...rest !== undefined && { pointer: rest } };
        }

        const { caption, click } = next;

        if (click === undefined) {
            return { caption, index, ...rest !== undefined && { pointer: rest } };
        }

        const from = rest ?? { x: own.width / 2, y: own.height / 2 };

        return isOver < MOVE_MS
            ? { caption, index, pointer: between(from, click, isOver / MOVE_MS) }
            : { caption, index, pointer: click, press: Math.min(1, (isOver - MOVE_MS) / PRESS_MS) };
    };

    return { at, duration, starts };
};
