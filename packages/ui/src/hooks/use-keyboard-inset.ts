import { useEffect, useState } from "react";

/** Less than this is no keyboard, in pixels: a browser's own bars come and go by as much. */
const SMALLEST_KEYBOARD = 100;

interface KeyboardInset {
    bottom: number;
    top: number;
}

const measured = (view: VisualViewport): KeyboardInset | undefined => {
    const top = Math.round(view.offsetTop);
    const bottom = Math.max(0, Math.round(document.documentElement.clientHeight - view.height - view.offsetTop));

    // A page zoomed in by pinching shows a part of itself as well, and is not a keyboard.
    return view.scale > 1 || top + bottom < SMALLEST_KEYBOARD ? undefined : { bottom, top };
};

/**
 * Where something that fills the window has to begin and end while the on-screen keyboard is open, as the `top` and `bottom` of a fixed
 * element, and `undefined` without one. A phone's browser leaves the page its size. Either the keyboard lies over its foot, or the browser,
 * as Safari does, pushes the whole page up by as much, so that the head with the button to close it is gone. The box being typed in is
 * brought back into view once the room has changed.
 */
const useKeyboardInset = (active: boolean): KeyboardInset | undefined => {
    const [inset, setInset] = useState<KeyboardInset | undefined>(undefined);

    useEffect(() => {
        const view = window.visualViewport;

        if (!active || !view) {
            return undefined;
        }

        const measure = () => {
            const next = measured(view);

            setInset((last) => (last?.top === next?.top && last?.bottom === next?.bottom ? last : next));
        };

        measure();
        view.addEventListener("resize", measure);
        view.addEventListener("scroll", measure);

        return () => {
            view.removeEventListener("resize", measure);
            view.removeEventListener("scroll", measure);
            setInset(undefined);
        };
    }, [active]);

    useEffect(() => {
        if (inset) {
            document.activeElement?.scrollIntoView({ block: "nearest" });
        }
    }, [inset]);

    return inset;
};

export default useKeyboardInset;
