import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { useEffect } from "react";

import { shortcutIdentity } from "@/features/keyboard/lib/shortcut-identity";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { SplitAction } from "./split-layout";
import { findTab } from "./split-layout";
import { useSplitLayoutStore } from "./split-layout-store";
import type { TabShortcut } from "./tab-shortcuts";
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

/** The chord a tab shortcut stands for, spelled as a binding is. */
const chordOf = (shortcut: TabShortcut): string => {
    if (shortcut.type === "close") {
        return "ctrl+alt+w";
    }

    if (shortcut.type === "step") {
        return shortcut.delta > 0 ? "ctrl+alt+pagedown" : "ctrl+alt+pageup";
    }

    return `ctrl+alt+${shortcut.number}`;
};

/**
 * Whether the chord is one of the person's own bindings (Settings > Keyboard). The shortcut manager listens on the same document, so
 * which of the two runs first depends on who registered first: a saved binding is looked up here instead, and always wins. The chord
 * is compared as the chord (what `tabShortcutFor` made of the keystroke), not as the event's `key`, which Option rewrites on a Mac and
 * which names PageDown in capitals; bindings are compared by their identity, as the settings compare them.
 */
const isSavedBinding = (shortcut: TabShortcut): boolean => {
    const chord = shortcutIdentity(chordOf(shortcut));

    return Object.values(useUIStateStore.getState().keyboardShortcuts).some(
        (binding) => typeof binding === "string" && binding !== "" && shortcutIdentity(binding) === chord,
    );
};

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
            const { dispatch, layout: current } = useSplitLayoutStore.getState();
            // A key pressed in a pane's tab strip acts on that pane, even when the person tabbed into it and the layout's focus is elsewhere.
            const stripOf = event.target instanceof Element ? event.target.closest("[data-pane-strip]") : null;
            const stripThreadId = stripOf?.closest<HTMLElement>("[data-pane-thread-id]")?.dataset.paneThreadId;
            const paneIndex = (stripThreadId ? findTab(current, stripThreadId)?.pane : undefined) ?? current.focus;
            const pane = current.panes[paneIndex];

            if (shortcut === undefined || pane === undefined || isTabShortcutBlocked(event) || isSavedBinding(shortcut)) {
                return;
            }

            const count = pane.tabs.length;
            let tab = pane.active;

            if (shortcut.type === "step") {
                tab = (pane.active + shortcut.delta + count) % count;
            } else if (shortcut.type === "jump") {
                tab = (shortcut.number === 9 ? count : shortcut.number) - 1;
            }

            // A digit for a tab the pane does not have is no shortcut here: nothing is prevented, remembered or dispatched, so the route
            // is never moved for a tab that is not there.
            if (shortcut.type === "jump" && tab >= count) {
                return;
            }

            event.preventDefault();

            // The pane the keys went to is the focused one from here on: the layout and the person's attention agree.
            if (paneIndex !== current.focus) {
                dispatch({ index: paneIndex, type: "focus" });
            }

            if (shortcut.type === "close") {
                closeTab(paneIndex, pane.active);

                return;
            }

            const activated = pane.tabs[tab];

            if (isFocusInStrip() && activated !== undefined) {
                rememberTab(activated);
            }

            const afterFocus = useSplitLayoutStore.getState().layout;

            runTabAction({ pane: paneIndex, tab, type: "activateTab" });

            // Jumping to the tab that is already active, or stepping in a one-tab pane, changes nothing: the focus remembered above would
            // otherwise stay pending and move onto the tab at some later, unrelated layout change.
            if (useSplitLayoutStore.getState().layout === afterFocus) {
                cancel();

                // The target is the tab that is already active, and focus may be on another tab of the strip: it goes to the active one.
                if (isFocusInStrip() && activated !== undefined) {
                    document.querySelector<HTMLElement>(`[data-tab-thread-id="${CSS.escape(activated)}"]`)?.focus();
                }
            }
        };

        document.addEventListener("keydown", onKeyDown);

        return () => document.removeEventListener("keydown", onKeyDown);
    }, [cancel, closeTab, rememberTab, runTabAction]);
};
