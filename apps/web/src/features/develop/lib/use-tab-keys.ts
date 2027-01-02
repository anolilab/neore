import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEffect, useEffectEvent, useRef } from "react";

import { takeKey } from "@/features/keyboard/lib/review-keys";

/**
 * The bare-letter keys of a tab. `handle` gets each press and returns true when it used it, and no command bound to the same letter runs then; `onPanel` is true when focus is on the tab's panel
 * above it (where focus is after coming from the card). Spread `onKeyDown` on the tab's element and put `root` on it.
 */
export const useTabKeys = (handle: (event: KeyboardEvent, onPanel: boolean) => boolean) => {
    const root = useRef<HTMLDivElement>(null);
    const hearPanel = useEffectEvent((event: KeyboardEvent): void => {
        if (!(event.target === event.currentTarget && handle(event, true))) {
            return;
        }

        event.preventDefault();
        // Before it reaches the document, where a command bound to the same letter listens.
        event.stopPropagation();
    });

    useEffect(() => {
        const panel = root.current?.closest("[data-view]");

        panel?.addEventListener("keydown", hearPanel as EventListener);

        return () => panel?.removeEventListener("keydown", hearPanel as EventListener);
    }, []);

    const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
        if (handle(event.nativeEvent, false)) {
            takeKey(event);
        }
    };

    return { onKeyDown, root };
};
