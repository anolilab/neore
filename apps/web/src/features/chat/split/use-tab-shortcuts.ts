import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { useEffect } from "react";

import type { SplitAction, SplitLayout } from "./split-layout";
import { useSplitLayoutStore } from "./split-layout-store";
import { isTabShortcutBlocked, tabShortcutFor } from "./tab-shortcuts";
import { isFocusInStrip } from "./tab-strip-focus";

interface TabShortcutHandlers {
    /** Keeps focus where it is going after a close, as the strip's own close does. */
    rememberClose: (from: SplitLayout, paneIndex: number, tab: number) => void;
    /** Keeps focus on the tab that becomes active, as a keyboard activation in the strip does. */
    rememberTab: (threadId: string) => void;
    runTabAction: (action: SplitAction) => void;
}

/**
 * The tab keys of the focused pane (`tab-shortcuts.ts`). A shortcut pressed with focus in the strip keeps focus on a tab: the pane
 * switch would otherwise move it to the composer, which is an editor, and the next chord would then be ignored.
 */
export const useTabShortcuts = ({ rememberClose, rememberTab, runTabAction }: TabShortcutHandlers): void => {
    useEffect(() => {
        const isMac = getPlatformModifierForEvents() === "cmd";
        const onKeyDown = (event: KeyboardEvent) => {
            const shortcut = tabShortcutFor(event, isMac);
            const { layout: current } = useSplitLayoutStore.getState();
            const pane = current.panes[current.focus];

            if (shortcut === undefined || pane === undefined || isTabShortcutBlocked(event)) {
                return;
            }

            event.preventDefault();

            const count = pane.tabs.length;
            let tab = pane.active;

            if (shortcut.type === "step") {
                tab = (pane.active + shortcut.delta + count) % count;
            } else if (shortcut.type === "jump") {
                tab = (shortcut.number === 9 ? count : shortcut.number) - 1;
            }

            if (shortcut.type === "close") {
                rememberClose(current, current.focus, pane.active);
                runTabAction({ pane: current.focus, tab: pane.active, type: "closeTab" });

                return;
            }

            const activated = pane.tabs[tab];

            if (isFocusInStrip() && activated !== undefined) {
                rememberTab(activated);
            }

            runTabAction({ pane: current.focus, tab, type: "activateTab" });
        };

        document.addEventListener("keydown", onKeyDown);

        return () => document.removeEventListener("keydown", onKeyDown);
    }, [rememberClose, rememberTab, runTabAction]);
};
