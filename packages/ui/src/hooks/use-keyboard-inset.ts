import { useEffect, useState } from "react";

/**
 * How many pixels of the window's foot the on-screen keyboard covers, 0 without one. A phone's browser draws the keyboard over the page and
 * leaves the page its size, so something that fills the window has to end above it by itself. The box being typed in is brought back into
 * view once the room has changed. A page zoomed in by pinching shrinks the visible part as well, and is not a keyboard.
 */
const useKeyboardInset = (active: boolean): number => {
    const [inset, setInset] = useState(0);

    useEffect(() => {
        const view = window.visualViewport;

        if (!active || !view) {
            return undefined;
        }

        const measure = () => {
            setInset(view.scale > 1 ? 0 : Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop)));
        };

        measure();
        // eslint-disable-next-line unicorn/prefer-observer-apis -- no observer tells of the visual viewport, whose size and place the keyboard changes
        view.addEventListener("resize", measure);
        // eslint-disable-next-line unicorn/prefer-observer-apis -- no observer tells of the visual viewport, whose size and place the keyboard changes
        view.addEventListener("scroll", measure);

        return () => {
            view.removeEventListener("resize", measure);
            view.removeEventListener("scroll", measure);
            setInset(0);
        };
    }, [active]);

    useEffect(() => {
        if (inset > 0) {
            document.activeElement?.scrollIntoView({ block: "nearest" });
        }
    }, [inset]);

    return inset;
};

export default useKeyboardInset;
