import type { FabricObject } from "fabric";
import { ActiveSelection, Canvas, PencilBrush } from "fabric";

/** The canvas of the design editor, which can forget what a first finger began once a second one comes down to move the view. */
class TouchCanvas extends Canvas {
    #select(objects: FabricObject[]): void {
        const active = this.getActiveObjects();
        const [only] = objects;

        if (active.length === objects.length && active.every((object) => objects.includes(object))) {
            return;
        }

        if (!only) {
            this.discardActiveObject();

            return;
        }

        this.setActiveObject(objects.length === 1 ? only : new ActiveSelection(objects, { canvas: this }));
    }

    /** Whether the canvas is following a finger. */
    public get isTouched(): boolean {
        return this.mainTouchId !== undefined;
    }

    /** Takes back the drag, the selection frame or the line the first finger began, and selects what was selected before it. */
    public dropTouch(selected: FabricObject[]): void {
        const transform = this._currentTransform;

        if (transform) {
            const { angle, flipX, flipY, left, scaleX, scaleY, skewX, skewY, top } = transform.original;

            // Put back where it was, so there is no change to report.
            transform.target.set({ angle, flipX, flipY, left, scaleX, scaleY, skewX, skewY, top, width: transform.width });
            transform.actionPerformed = false;
            this.endCurrentTransform();
        }

        this._groupSelector = null;

        if (this._isCurrentlyDrawing && this.freeDrawingBrush) {
            const { color, width } = this.freeDrawingBrush;

            // The brush keeps the end of an unfinished line and would begin the next one there.
            this.freeDrawingBrush = Object.assign(new PencilBrush(this), { color, width });
            this._isCurrentlyDrawing = false;
        }

        this.clearContext(this.contextTop);
        this.#select(selected);
        this.requestRenderAll();
    }

    /** Ends a touch without the click it would be otherwise: no selecting, and no typing in a text. */
    public endTouch(event: TouchEvent): void {
        this.skipTargetFind = true;
        this._onTouchEnd(event);
        this.skipTargetFind = false;
    }
}

export default TouchCanvas;
