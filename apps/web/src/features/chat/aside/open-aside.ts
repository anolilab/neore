"use client";

import { useSidebar } from "@neore/ui/components/sidebar";
import { useCallback } from "react";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

/** The right sidebar's tab that holds the side-question panel. */
export const ASIDE_TAB = "aside";

/** The panel's question field, so the button and the shortcut can move focus into it. */
export const ASIDE_INPUT_ID = "aside-question";

/** Opens the right sidebar on the side-question tab and focuses what `selector` finds there. */
const useOpenAsideOn = (): ((selector: string) => void) => {
    const setTab = useChatUIStore((state) => state.setActiveRightSidebarTab);
    const { setState } = useSidebar("right");

    return useCallback(
        (selector: string) => {
            setTab(ASIDE_TAB);
            setState({ isMobileOpen: true, isOpen: true });
            // The tab is hidden until this render lands; what is in it exists but cannot take focus before it.
            globalThis.setTimeout(() => document.querySelector<HTMLElement>(selector)?.focus(), 50);
        },
        [setState, setTab],
    );
};

/** Opens the side-question panel on its question field. Shared by the composer button and the `askAside` shortcut. */
const useOpenAside = (): (() => void) => {
    const openOn = useOpenAsideOn();

    return useCallback(() => openOn(`#${ASIDE_INPUT_ID}`), [openOn]);
};

export default useOpenAside;

/** Opens the side-question panel on one question that was already asked. */
export const useShowAsideEntry = (): ((entryId: string) => void) => {
    const openOn = useOpenAsideOn();

    return useCallback((entryId: string) => openOn(`[data-aside-entry-id="${CSS.escape(entryId)}"]`), [openOn]);
};
