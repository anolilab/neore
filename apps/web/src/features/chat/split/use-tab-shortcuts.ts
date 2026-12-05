import { getPlatformModifierForEvents, matchesShortcut } from "@neore/ui/utils/keyboard-shortcuts";
import { useEffect } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { SplitAction } from "./split-layout";
import { useSplitLayoutStore } from "./split-layout-store";
import { isTabShortcutBlocked, primeKeyboardLayout, tabShortcutFor } from "./tab-shortcuts";
import { isFocusInStrip } from "./tab-strip-focus";

interface TabShortcutHandlers {
    /** Drops the focus that was remembered: the shortcut changed nothing, so nothing will take focus. */
    cancel: () => void;
    /** Closes a tab the way the strip's own close does, focus included. */
    closeTab: (paneIndex: number, tab: number) => void;
    /** Keeps focus on the tab that becomes active, as a keyboard activation in the strip does. */
    rememberTab: (threadId: string) => void;
    runTabAction: (action: SplitAction) => void;
}

/**
 * Whether the keystroke is one of the person's own bindings (Settings > Keyboard). The shortcut manager listens on the same document, so
 * which of the two runs first depends on who registered first: a saved binding is looked up here instead, and always wins.
 */
const matchesSavedBinding = (event: KeyboardEvent): boolean =>
    Object.values(useUIStateStore.getState().keyboardShortcuts).some(
        (binding) => typeof binding === "string" && binding !== "" && matchesShortcut(event, binding),
    );

/**
 * The tab keys of the focused pane (`tab-shortcuts.ts`). A shortcut pressed with focus in the strip keeps focus on a tab: the pane
 * switch would otherwise move it to the composer, which is an editor, and the next chord would then be ignored.
 */
export const useTabShortcuts = ({ cancel, closeTab, rememberTab, runTabAction }: TabShortcutHandlers): void => {
    useEffect(() => {
        primeKeyboardLayout();

        const isMac = getPlatformModifierForEvents() === "cmd";
        const onKeyDown = (event: KeyboardEvent) => {
            const shortcut = tabShortcutFor(event, isMac);
            const { layout: current } = useSplitLayoutStore.getState();
            const pane = current.panes[current.focus];

            if (shortcut === undefined || pane === undefined || isTabShortcutBlocked(event) || matchesSavedBinding(event)) {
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
                closeTab(current.focus, pane.active);

                return;
            }

            const activated = pane.tabs[tab];

            if (isFocusInStrip() && activated !== undefined) {
                rememberTab(activated);
            }

            runTabAction({ pane: current.focus, tab, type: "activateTab" });

            // Jumping to the tab that is already active, or stepping in a one-tab pane, changes nothing: the focus remembered above would
            // otherwise stay pending and move onto the tab at some later, unrelated layout change.
            if (useSplitLayoutStore.getState().layout === current) {
                cancel();
            }
        };

        document.addEventListener("keydown", onKeyDown);

        return () => document.removeEventListener("keydown", onKeyDown);
    }, [cancel, closeTab, rememberTab, runTabAction]);
};
