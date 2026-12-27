"use client";

import { useLingui } from "@lingui/react/macro";
import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarRail } from "@neore/ui/components/sidebar";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import cn from "@neore/ui/utils/cn";
import { SignInIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { ComponentProps, FC, ReactNode } from "react";
import { lazy, Suspense, useState } from "react";
import { useMediaMatch } from "rooks";

import AnonymousConvertCard from "@/features/auth/components/anonymous/anonymous-convert-card";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import MobileSectionNav from "@/features/layout/components/mobile-section-nav";
import NavUser from "@/features/layout/components/nav-user";
import SidebarShortcut from "@/features/layout/components/sidebar-shortcut";

const LoginModal = lazy(() => import("@/features/auth/components/auth/login-modal"));

const AppSidebar: FC<
    Omit<ComponentProps<typeof Sidebar>, "content" | "header"> & {
        content: ReactNode;
        footer?: ReactNode;
        header?: ReactNode;

        /**
         * Given, the sidebar sits under the chat shell's top bar: its rail starts below the bar with this as its top cluster, and the
         * list and its handle start below it too. Absent, the rail and the list run the full height of the window.
         */
        railTop?: ReactNode;
    }
> = ({ className, content, footer, header, railTop }) => {
    const { t } = useLingui();
    const { isAnonymous } = useIsAnonymous();
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const [isLoginModalOpen, setIsLoginModalOpen] = useState(false);

    return (
        <>
            <SidebarShortcut top={railTop} />
            <Sidebar
                className={cn(
                    "start-(--rail-width) [--sidebar-offset:var(--rail-width)] [&>div]:flex-row",
                    railTop && "top-(--shell-top) h-[calc(100svh-var(--shell-top))]",
                    className,
                )}
                collapsible="offcanvas"
                data-focus-area="sidebar"
                name="left"
                rail={
                    <SidebarRail
                        className={cn(
                            "in-data-[side=left]:start-[calc(var(--sidebar-width)+var(--rail-width)+0.1rem)]",
                            // Centred in the room under the bar.
                            railTop && "top-[calc((100%+var(--shell-top))/2)]",
                        )}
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
                        {isMobile && <MobileSectionNav />}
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
        </>
    );
};

export default AppSidebar;
