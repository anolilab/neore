import { useCallback, useEffect, useRef } from "react";

import type { SplitLayout } from "./split-layout";
import { tabRoute } from "./split-layout-store";

/**
 * Where focus goes after a tab is closed: the tab that took its place (the next, or the previous when it was the last). It lives with
 * the view, not the strip, because closing the active tab changes the pane's key and remounts its strip, which would lose it. The
 * tab is found by its chat id once the layout that dropped the closed one has rendered. Only a close made from inside the strip moves
 * focus (Delete on a tab, a close button): a pointer close with focus in the composer or elsewhere leaves it there.
 */
/** Whether focus is inside a pane's tab strip. */
export const isFocusInStrip = (): boolean => document.activeElement?.closest("[data-pane-strip]") != null;

/**
 * Where focus goes once a pane has closed and another survives: the surviving pane's active tab when the close came from the strip,
 * else its focus button (the pane's own close).
 */
export const focusSurvivingPane = (pane: HTMLElement | undefined, preferTab: boolean): void => {
    const tab = preferTab ? pane?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') : undefined;

    (tab ?? pane?.querySelector<HTMLElement>("[data-pane-focus]"))?.focus();
};

export const useFocusAfterTabClose = (
    layout: SplitLayout,
): { cancel: () => void; remember: (from: SplitLayout, paneIndex: number, tab: number) => void; rememberTab: (threadId: string) => void } => {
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

        pending.current = isFocusInStrip() ? (tabs[tab + 1] ?? tabs[tab - 1]) : undefined;
    }, []);
    // A tab activated from the keyboard keeps focus: the pane switch would otherwise move it to the composer.
    const rememberTab = useCallback((threadId: string) => {
        pending.current = threadId;
    }, []);
    const cancel = useCallback(() => {
        pending.current = undefined;
    }, []);

    return { cancel, remember, rememberTab };
};

/**
 * Lets the closed-tab toast move the address to a chat (`tabRoute`). Not undone on unmount: the router outlives the view, and a toast
 * that is still up after the person left the split view must still land on the chat it brings back.
 */
export const useRegisterTabRoute = (navigate: (threadId: string) => void): void => {
    useEffect(() => {
        tabRoute.navigate = navigate;
    }, [navigate]);
};
