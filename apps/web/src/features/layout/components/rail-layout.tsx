import { SidebarInset } from "@neore/ui/components/sidebar";
import { Outlet } from "@tanstack/react-router";
import type { FC } from "react";

import GlobalCommandPalette from "@/components/command-palette";
import { ModelPickerPopup } from "@/components/model-picker";
import { KeyboardShortcutsManager } from "@/features/keyboard/components/keyboard-shortcuts-manager";
import useKeyboardShortcutHandler from "@/features/keyboard/hooks/use-keyboard-shortcut-handler";
import SidebarShortcut from "@/features/layout/components/sidebar-shortcut";

/** A signed-in page outside the chat (Home, Tasks, Usage and the like): the rail, and the page on one panel beside it. */
const RailLayout: FC = () => {
    const handleShortcut = useKeyboardShortcutHandler();

    return (
        <>
            <GlobalCommandPalette />
            <ModelPickerPopup />
            <KeyboardShortcutsManager onShortcut={handleShortcut}>
                <div className="flex h-dvh w-full">
                    <SidebarShortcut userDropdown />
                    <SidebarInset className="bg-surface-main surface-edge overflow-hidden md:m-2 md:rounded-2xl">
                        <Outlet />
                    </SidebarInset>
                </div>
            </KeyboardShortcutsManager>
        </>
    );
};

export default RailLayout;
