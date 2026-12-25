import type { ResizablePanelGroup } from "@neore/ui/components/resizable";
import type { ComponentProps } from "react";
import { useCallback } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

/** The panels' own limits (`assistant.tsx`): the panel takes at least a quarter, and leaves the chat at least 30 percent. */
export const SIDE_PANEL_MIN = 25;
export const CHAT_MIN = 30;

const clamp = (size: number): number => Math.min(100 - CHAT_MIN, Math.max(SIDE_PANEL_MIN, size));

interface SidePanelSize {
    /** The chat's and the panel's sizes for `defaultSize`. */
    chatSize: string;
    /** For the group: keeps what the person dragged, and nothing the library works out by itself. */
    onLayoutChanged: NonNullable<ComponentProps<typeof ResizablePanelGroup>["onLayoutChanged"]>;
    panelSize: string;
}

/** The width of the side panel, kept for every chat in this browser. `fallback` applies until the person drags it. */
export const useSidePanelSize = (fallback: number): SidePanelSize => {
    const stored = useUIStateStore((state) => state.preferences.sidePanelSize);
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);
    const size = clamp(typeof stored === "number" && Number.isFinite(stored) ? stored : fallback);

    const onLayoutChanged = useCallback<SidePanelSize["onLayoutChanged"]>(
        (layout, { isUserInteraction, requestedLayout }) => {
            const next = (requestedLayout ?? layout).canvas;

            if (isUserInteraction && next !== undefined) {
                setUserPreferences({ sidePanelSize: Math.round(clamp(next) * 10) / 10 });
            }
        },
        [setUserPreferences],
    );

    return { chatSize: `${100 - size}%`, onLayoutChanged, panelSize: `${size}%` };
};
