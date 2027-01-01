"use client";

import { SidebarInset, useSidebar } from "@neore/ui/components/sidebar";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import type { FC, ReactNode } from "react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useMediaMatch } from "rooks";

import ProgrammableSidebarProvider from "@/components/programmable-sidebar-provider";
import { chatDefaultOpen, chatSidebarNames, chatSidebarStyle } from "@/features/chat/shell-layout";
import PageBar from "@/features/layout/components/page-bar";
import SidebarShortcut from "@/features/layout/components/sidebar-shortcut";
import useCloseMenuOnNavigate from "@/features/layout/hooks/use-close-menu-on-navigate";
import useRememberPage from "@/features/layout/hooks/use-remember-page";
import NotificationCenter from "@/features/notifications/components/notification-center";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useLunoraAuth } from "@/lib/lunora/crpc";

const loadPhoneMenu = () => import("@/features/layout/components/phone-menu");
const PhoneMenu = lazy(loadPhoneMenu);

/** None: these pages show no sidebar on a computer, so the provider's default key would fold the chat's, unseen. */
const NO_SHORTCUTS = {};

interface RailFrameProperties {
    children: ReactNode;
    hasTabs?: boolean;
}

const Frame: FC<RailFrameProperties> = ({ children, hasTabs }) => {
    const isPhone = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const { isAuthenticated, isLoading } = useLunoraAuth();
    // A shared workflow opens signed out as well, and the menu's chats need a session.
    const hasMenu = isAuthenticated || isLoading;
    const { isMobileOpen } = useSidebar("left");
    const isAfterFirstPaint = useAfterFirstPaint();
    // The menu is mounted when it is first opened, and stays from then on, so it can slide out.
    const [hasOpened, setHasOpened] = useState(false);

    useCloseMenuOnNavigate();
    useRememberPage();

    if (isMobileOpen && !hasOpened) {
        setHasOpened(true);
    }

    // A phone has the menu's code before the first tap, so the tap opens it at once.
    useEffect(() => {
        if (isPhone && isAfterFirstPaint) {
            loadPhoneMenu().catch(() => {
                // The tap loads it again.
            });
        }
    }, [isPhone, isAfterFirstPaint]);

    return (
        <div className="flex h-dvh w-full">
            <SidebarShortcut />
            <NotificationCenter />
            <SidebarInset className="bg-surface-main surface-edge overflow-hidden md:m-2 md:rounded-2xl">
                <PageBar hasMenu={hasMenu} hasTabs={hasTabs} />
                {/* A flex column, as the panel is: some pages fill it with `h-full`, others with `flex-1`. */}
                <div className="flex min-h-0 flex-1 flex-col">{children}</div>
            </SidebarInset>
            {isPhone && hasMenu && hasOpened && (
                <Suspense fallback={null}>
                    <PhoneMenu />
                </Suspense>
            )}
        </div>
    );
};

/** The rail and one page beside it on a panel. On a phone, where the rail is hidden, the page's bar opens the chat's menu instead. */
const RailFrame: FC<RailFrameProperties> = (properties) => (
    <ProgrammableSidebarProvider defaultOpen={chatDefaultOpen} keyboardShortcuts={NO_SHORTCUTS} sidebarNames={chatSidebarNames} style={chatSidebarStyle}>
        <Frame {...properties} />
    </ProgrammableSidebarProvider>
);

export default RailFrame;
