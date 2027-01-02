import type { FabricObject } from "fabric";

import type TouchCanvas from "./touch-canvas";

/** A place on the screen, or in the design. */
export interface Place {
    x: number;
    y: number;
}

export const ZOOM_LIMITS = { max: 5, min: 0.1 } as const;

export const withinZoomLimits = (zoom: number): number => Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, zoom));

/** The first two fingers: the point between them, and how far apart they are. */
export const betweenFingers = (touches: ArrayLike<{ clientX: number; clientY: number }>): { apart: number; middle: Place } | undefined => {
    const first = touches[0];
    const second = touches[1];

    return first && second
        ? {
              apart: Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY),
              middle: { x: (first.clientX + second.clientX) / 2, y: (first.clientY + second.clientY) / 2 },
          }
        : undefined;
};

/** The zoom once the fingers, `from` apart as they came down, are `to` apart. Fingers that came down on one spot only move the view. */
export const pinchedZoom = (zoom: number, from: number, to: number): number => withinZoomLimits(from > 0 ? zoom * (to / from) : zoom);

/** The point of the design that lies under `place` on the screen, the design's top left corner being at `corner`. */
export const pointUnder = (place: Place, corner: Place, zoom: number): Place => {
    return { x: (place.x - corner.x) / zoom, y: (place.y - corner.y) / zoom };
};

/** How far to scroll so that `point` of the design comes to lie under `place` on the screen. */
export const scrollToKeep = (point: Place, place: Place, corner: Place, zoom: number): Place => {
    return { x: corner.x + point.x * zoom - place.x, y: corner.y + point.y * zoom - place.y };
};

/** What a gesture began with: how far apart the fingers were, the point of the design between them, and the zoom. */
interface Grip {
    apart: number;
    point: Place;
    zoom: number;
}

interface TwoFingerView {
    canvas: TouchCanvas;
    /** Called after the view has moved. */
    onMove: () => void;
    /** Shows the design at this zoom. */
    onZoom: (zoom: number) => void;
    /** The scroll area the canvas lies in. */
    view: HTMLElement;
}

/**
 * Lets two fingers move and pinch the design, while one finger stays with the canvas, for selecting, dragging and drawing. Listens before
 * the canvas does, and keeps the gesture from it and from the browser, which would zoom the whole page. Returns the clean-up.
 */
export const followTwoFingers = ({ canvas, onMove, onZoom, view }: TwoFingerView): (() => void) => {
    let grip: Grip | undefined;
    let fingers: ReturnType<typeof betweenFingers>;
    let frame = 0;
    // From the second finger until the last one is lifted: the one that stays longer does not begin to drag a shape.
    let isHeld = false;
    let selected: FabricObject[] = [];

    const corner = (): Place => {
        const { left, top } = canvas.upperCanvasEl.getBoundingClientRect();

        return { x: left, y: top };
    };

    const touchesIn = (event: TouchEvent): Touch[] => [...event.touches].filter((touch) => view.contains(touch.target as Node));

    const move = () => {
        cancelAnimationFrame(frame);
        frame = 0;

        if (!grip || !fingers) {
            return;
        }

        const zoom = pinchedZoom(grip.zoom, grip.apart, fingers.apart);

        if (zoom !== canvas.getZoom()) {
            onZoom(zoom);
        }

        const { x, y } = scrollToKeep(grip.point, fingers.middle, corner(), zoom);

        view.scrollBy(x, y);
        onMove();
    };

    const take = (touches: Touch[]) => {
        const zoom = canvas.getZoom();

        fingers = betweenFingers(touches);
        grip = fingers && { apart: fingers.apart, point: pointUnder(fingers.middle, corner(), zoom), zoom };
    };

    const keepFromCanvas = (event: TouchEvent) => {
        event.stopPropagation();

        if (event.cancelable) {
            event.preventDefault();
        }
    };

    const handleStart = (event: TouchEvent) => {
        const touches = touchesIn(event);

        if (!isHeld) {
            if (!canvas.isTouched) {
                selected = canvas.getActiveObjects();
            }

            if (touches.length < 2) {
                return;
            }

            isHeld = true;
            canvas.dropTouch(selected);
        }

        keepFromCanvas(event);

        if (frame) {
            move();
        }

        take(touches);
    };

    const handleMove = (event: TouchEvent) => {
        if (!isHeld) {
            return;
        }

        keepFromCanvas(event);
        fingers = betweenFingers(touchesIn(event));
        frame ||= requestAnimationFrame(move);
    };

    const handleEnd = (event: TouchEvent) => {
        if (!isHeld) {
            return;
        }

        const touches = touchesIn(event);

        keepFromCanvas(event);

        if (frame) {
            move();
        }

        take(touches);

        if (touches.length === 0) {
            isHeld = false;
            canvas.endTouch(event);
        }
    };

    // Safari zooms the page by its own gesture, whatever the touches say.
    const handleGesture = (event: Event) => event.preventDefault();
    const options = { capture: true, passive: false };

    view.addEventListener("touchstart", handleStart, options);
    view.addEventListener("touchmove", handleMove, options);
    view.addEventListener("touchend", handleEnd, options);
    view.addEventListener("touchcancel", handleEnd, options);
    view.addEventListener("gesturestart", handleGesture, options);

    return () => {
        cancelAnimationFrame(frame);
        view.removeEventListener("touchstart", handleStart, options);
        view.removeEventListener("touchmove", handleMove, options);
        view.removeEventListener("touchend", handleEnd, options);
        view.removeEventListener("touchcancel", handleEnd, options);
        view.removeEventListener("gesturestart", handleGesture, options);
    };
};
