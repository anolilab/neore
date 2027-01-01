"use client";

import { useLingui } from "@lingui/react/macro";
import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarRail } from "@neore/ui/components/sidebar";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import cn from "@neore/ui/utils/cn";
import { SignInIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";
import { lazy, Suspense, useState } from "react";
import { useMediaMatch } from "rooks";

import AnonymousConvertCard from "@/features/auth/components/anonymous/anonymous-convert-card";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import MobilePlaces from "@/features/layout/components/mobile-places";
import NavUser from "@/features/layout/components/nav-user";

const LoginModal = lazy(() => import("@/features/auth/components/auth/login-modal"));

/**
 * The list beside the rail, with the account under it. On a phone it is the sheet the menu button opens, with the app's places on top.
 */
const AppSidebarPanel: FC<{
    content: ReactNode;
    footer?: ReactNode;
    header?: ReactNode;
    /** It sits under the chat shell's top bar: the list and its handle start below the bar. */
    isUnderBar?: boolean;
    /** The name of the handle that opens and closes this list. Without it, the chat list's. */
    railLabel?: string;
}> = ({ content, footer, header, isUnderBar = false, railLabel }) => {
    const { t } = useLingui();
    const { isAnonymous } = useIsAnonymous();
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const [isLoginModalOpen, setIsLoginModalOpen] = useState(false);

    return (
        <Sidebar
            className={cn(
                "start-(--rail-width) [--sidebar-offset:var(--rail-width)] [&>div]:flex-row",
                isUnderBar && "top-(--shell-top) h-[calc(100svh-var(--shell-top))]",
            )}
            collapsible="offcanvas"
            data-focus-area="sidebar"
            name="left"
            rail={
                <SidebarRail
                    className={cn(
                        "in-data-[side=left]:start-[calc(var(--sidebar-width)+var(--rail-width)+0.1rem)]",
                        // Centred in the room under the bar.
                        isUnderBar && "top-[calc((100%+var(--shell-top))/2)]",
                    )}
                    label={railLabel ?? t`Toggle chat list`}
                    name="left"
                    side="left"
                />
            }
            variant="inset"
        >
            <div className="bg-sidebar relative z-10 flex w-(--sidebar-width) flex-col rounded-s-xl max-md:min-h-0 max-md:flex-1">
                {header && <SidebarHeader className="px-3 pt-3 pb-0 empty:hidden">{header}</SidebarHeader>}
                {/* Room above the first group when there is no switcher above it. */}
                <SidebarContent className="pt-2">
                    {isMobile && <MobilePlaces />}
                    {content}
                </SidebarContent>
                <SidebarFooter className="items-stretch gap-2 p-3">
                    {footer}
                    {isAnonymous ? (
                        <>
                            <AnonymousConvertCard />
                            {isMobile ? (
                                <Link
                                    className="bg-primary text-primary-foreground hover:bg-primary/90 flex w-full items-center gap-2 rounded-lg px-3 py-2 transition-colors"
                                    to="/auth/sign-in"
                                >
                                    <SignInIcon className="size-4" />
                                    <span className="w-full text-center">{t`Login`}</span>
                                </Link>
                            ) : (
                                <>
                                    <button
                                        className="bg-primary text-primary-foreground hover:bg-primary/90 flex w-full items-center gap-2 rounded-lg px-3 py-2 transition-colors"
                                        onClick={(e) => {
                                            e.currentTarget.blur();
                                            setIsLoginModalOpen(true);
                                        }}
                                        type="button"
                                    >
                                        <SignInIcon className="size-4" />
                                        <span className="w-full text-center">{t`Login`}</span>
                                    </button>
                                    <Suspense>
                                        <LoginModal onOpenChange={setIsLoginModalOpen} open={isLoginModalOpen} />
                                    </Suspense>
                                </>
                            )}
                        </>
                    ) : (
                        <NavUser />
                    )}
                </SidebarFooter>
            </div>
        </Sidebar>
    );
};

export default AppSidebarPanel;
