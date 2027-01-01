import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEffect, useEffectEvent, useRef } from "react";

/**
 * The keys of a tab that has bare letters of its own. `handle` gets each press, and `onPanel` says whether focus is on the tab's panel itself
 * (coming from the card, focus is on the panel this tab sits in, which is above the tab: its keys are heard there too). Returns true when it
 * used the press. Spread `onKeyDown` on the tab's own element and put `root` on it.
 */
export const useTabKeys = (handle: (event: KeyboardEvent, onPanel: boolean) => boolean) => {
    const root = useRef<HTMLDivElement>(null);
    const hearPanel = useEffectEvent((event: KeyboardEvent): void => {
        if (event.target === event.currentTarget && handle(event, true)) {
            event.preventDefault();
        }
    });

    useEffect(() => {
        const panel = root.current?.closest("[data-view]");

        panel?.addEventListener("keydown", hearPanel as EventListener);

        return () => panel?.removeEventListener("keydown", hearPanel as EventListener);
    }, []);

    const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
        if (handle(event.nativeEvent, false)) {
            event.preventDefault();
        }
    };

    return { onKeyDown, root };
};
