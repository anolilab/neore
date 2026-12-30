import { useLocation } from "@tanstack/react-router";
import { useEffect } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

/**
 * Closes the phone's menu when another page opens, whatever in it was picked, and when the app starts with the menu saved as open. It works on the
 * store: the sidebar's own provider takes the saved state over only after this has run.
 */
const useCloseMenuOnNavigate = (): void => {
    const pathname = useLocation({ select: (location) => location.pathname });

    useEffect(() => {
        const { setSidebarStates, sidebars } = useUIStateStore.getState();

        if (sidebars.left?.isMobileOpen) {
            setSidebarStates({ left: { ...sidebars.left, isMobileOpen: false } });
        }
    }, [pathname]);
};

export default useCloseMenuOnNavigate;
