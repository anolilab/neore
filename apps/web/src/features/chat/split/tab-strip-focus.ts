import { useCallback, useEffect, useRef } from "react";

import type { SplitLayout } from "./split-layout";

/**
 * Where focus goes after a tab is closed: the tab that took its place (the next, or the previous when it was the last). It lives with
 * the view, not the strip, because closing the active tab changes the pane's key and remounts its strip, which would lose it. The
 * tab is found by its chat id once the layout that dropped the closed one has rendered.
 */
export const useFocusAfterTabClose = (layout: SplitLayout): { cancel: () => void; remember: (from: SplitLayout, paneIndex: number, tab: number) => void } => {
    const pending = useRef<string | undefined>(undefined);

    useEffect(() => {
        const threadId = pending.current;

        pending.current = undefined;

        if (threadId !== undefined) {
            document.querySelector<HTMLElement>(`[data-tab-thread-id="${CSS.escape(threadId)}"]`)?.focus();
        }
    }, [layout]);

    const remember = useCallback((from: SplitLayout, paneIndex: number, tab: number) => {
        const tabs = from.panes[paneIndex]?.tabs ?? [];

        pending.current = tabs[tab + 1] ?? tabs[tab - 1];
    }, []);
    const cancel = useCallback(() => {
        pending.current = undefined;
    }, []);

    return { cancel, remember };
};
