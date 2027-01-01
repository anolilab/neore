"use client";

import type { ComponentProps, FC, ReactNode } from "react";

import AppSidebarPanel from "@/features/layout/components/app-sidebar-panel";
import SidebarShortcut from "@/features/layout/components/sidebar-shortcut";
import useCloseMenuOnNavigate from "@/features/layout/hooks/use-close-menu-on-navigate";
import NotificationCenter from "@/features/notifications/components/notification-center";

const AppSidebar: FC<
    Omit<ComponentProps<typeof AppSidebarPanel>, "isUnderBar"> & {
        /**
         * Given, the sidebar sits under the chat shell's top bar: its rail starts below the bar with this as its top cluster, and the
         * list and its handle start below it too. Absent, the rail and the list run the full height of the window.
         */
        railTop?: ReactNode;
    }
> = ({ railTop, ...panel }) => {
    useCloseMenuOnNavigate();

    return (
        <>
            <SidebarShortcut top={railTop} />
            <NotificationCenter />
            <AppSidebarPanel {...panel} isUnderBar={railTop !== undefined} />
        </>
    );
};

export default AppSidebar;
