import { useLocation } from "@tanstack/react-router";
import { useEffect } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

/**
 * Closes the phone's sheets, the menu and a chat's details, when another page opens, whatever in them was picked, and when the app starts
 * with one saved as open, as it would cover the page. What a wide window shows beside the page stays. It works on the store: the sidebar's
 * own provider takes the saved state over only after this has run.
 */
const useCloseMenuOnNavigate = (): void => {
    const pathname = useLocation({ select: (location) => location.pathname });

    useEffect(() => {
        const { setSidebarStates, sidebars } = useUIStateStore.getState();
        const open = Object.entries(sidebars).filter(([, sidebar]) => sidebar.isMobileOpen);

        if (open.length > 0) {
            setSidebarStates(Object.fromEntries(open.map(([name, sidebar]) => [name, { ...sidebar, isMobileOpen: false }])));
        }
    }, [pathname]);
};

export default useCloseMenuOnNavigate;
