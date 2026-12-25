import type { RefObject } from "react";
import { useEffect } from "react";

/**
 * Keeps a page in a frame from pulling the cursor out of this app, where it would read what is typed next. A browser lets a page that was clicked a moment
 * ago focus itself. So the frame is inert whenever something else here has the focus, until the person goes to it: with the pointer, a tap, or Tab. What still
 * gets through, because the browser hears of either a moment late, is taken back.
 *
 * The frame's parent must be an element around it and nothing else, because an inert frame hears no pointer.
 */
const useKeepFocus = (frame: RefObject<HTMLIFrameElement | null>): void => {
    useEffect(() => {
        const element = frame.current;
        const area = element?.parentElement;

        if (!element || !area) {
            return undefined;
        }

        const state: { focused: Element | null } = { focused: document.activeElement };
        const own = new AbortController();
        const { signal } = own;
        const letIn = (): void => {
            element.inert = false;
        };

        // The pointer coming, moving or pressing there. One that only rests there says nothing: the person may be typing elsewhere.
        for (const type of ["pointerenter", "pointermove", "pointerdown"]) {
            area.addEventListener(type, letIn, { signal });
        }

        document.addEventListener(
            "keydown",
            ({ key }) => {
                if (key === "Tab") {
                    letIn();
                }
            },
            { capture: true, signal },
        );
        // A little sooner than the focus itself, which is when a page that keeps trying would catch a letter.
        document.addEventListener(
            "pointerdown",
            ({ target }) => {
                if (!area.contains(target as Node)) {
                    element.inert = true;
                }
            },
            { capture: true, signal },
        );
        document.addEventListener(
            "focusin",
            ({ target }) => {
                if (target === element) {
                    return;
                }

                state.focused = target as Element;
                element.inert = true;
            },
            { capture: true, signal },
        );
        globalThis.addEventListener(
            "blur",
            () => {
                // After the browser is done with the change: focus given back during it is taken again.
                setTimeout(() => {
                    if (signal.aborted || !element.inert || document.activeElement !== element) {
                        return;
                    }

                    element.blur();

                    if (state.focused instanceof HTMLElement && state.focused.isConnected) {
                        state.focused.focus({ preventScroll: true });
                    }
                }, 0);
            },
            { signal },
        );

        return () => own.abort();
    }, [frame]);
};

export default useKeepFocus;
