import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";

import { shortcutToKeys } from "@/features/keyboard/lib/shortcut-sheet";
import { useKeyboardShortcuts } from "@/features/layout/hooks/use-ui-state";

// The platform never changes while the page is open. Hydration renders the server's markup (the server knows no platform, so no
// Mac hint) and the Mac hint follows right after.
const isMacPlatform = (): boolean => getPlatformModifierForEvents() === "cmd";

/** The keys of a shortcut as the platform prints them ("⌘⇧F" on a Mac, "Ctrl Shift F" elsewhere); "" when it is unbound. */
const useShortcutHint = (action: "focusSearch" | "newChat", separator = " "): string => {
    const { keyboardShortcuts } = useKeyboardShortcuts();
    const isMac = useIsHydrated() && isMacPlatform();

    return shortcutToKeys(keyboardShortcuts[action], isMac).join(isMac ? "" : separator);
};

export default useShortcutHint;
