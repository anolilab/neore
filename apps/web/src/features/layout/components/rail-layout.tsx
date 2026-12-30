import { Outlet } from "@tanstack/react-router";
import type { FC } from "react";

import GlobalCommandPalette from "@/components/command-palette";
import { ModelPickerPopup } from "@/components/model-picker";
import { KeyboardShortcutsManager } from "@/features/keyboard/components/keyboard-shortcuts-manager";
import useKeyboardShortcutHandler from "@/features/keyboard/hooks/use-keyboard-shortcut-handler";
import RailFrame from "@/features/layout/components/rail-frame";

/** A signed-in page outside the chat (Home, Tasks, Usage and the like): the rail, and the page on one panel beside it. */
const RailLayout: FC = () => {
    const handleShortcut = useKeyboardShortcutHandler();

    return (
        <>
            <GlobalCommandPalette />
            <ModelPickerPopup />
            <KeyboardShortcutsManager onShortcut={handleShortcut}>
                <RailFrame>
                    <Outlet />
                </RailFrame>
            </KeyboardShortcutsManager>
        </>
    );
};

export default RailLayout;
