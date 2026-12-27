import { Trans } from "@lingui/react/macro";
import { Sidebar, SidebarContent, SidebarFooter, SidebarInset, SidebarProvider } from "@neore/ui/components/sidebar";
import { Skeleton } from "@neore/ui/components/skeleton";
import type { FC } from "react";
import { useEffect, useState } from "react";

import SiteHeader from "@/features/layout/components/site-header";

import { chatDefaultOpen, chatSidebarNames, chatSidebarStyle, shellPanelClass } from "../shell-layout";

/** Auth can take this long before the page is worth explaining. */
const STALLED_AFTER_MS = 8000;

/**
 * Shown while auth is loading. It mounts the same sidebar primitives as the signed-in shell, with the
 * same geometry, so the page does not move when it fills in. The fade starts after 200ms, so a fast
 * auth never shows it at all.
 */
const ChatLoadingSkeleton: FC = () => {
    const [isStalled, setIsStalled] = useState(false);

    useEffect(() => {
        const timer = setTimeout(setIsStalled, STALLED_AFTER_MS, true);

        return () => {
            clearTimeout(timer);
        };
    }, []);

    return (
        <SidebarProvider defaultOpen={chatDefaultOpen} sidebarNames={chatSidebarNames} style={chatSidebarStyle}>
            <div className="animate-in fade-in flex h-dvh w-full flex-col duration-150 [--tw-animation-delay:200ms] [--tw-animation-fill-mode:both] motion-reduce:animate-none">
                {/* The window's top bar (`ShellTopBar`): its height is held so the page does not move when it fills in. */}
                <div className="h-(--shell-bar-height) shrink-0 max-md:hidden" />
                <div className="flex min-h-0 flex-1">
                    {/* Mirrors SidebarShortcut's geometry; the real one reads session and settings data, so it is not mounted here. */}
                    <div className="z-20 hidden h-full w-(--rail-width) shrink-0 pb-(--shell-gap) md:block">
                        <div className="bg-surface-rail dark:bg-surface-panel rail-names:px-1 flex h-full flex-col items-center gap-1 rounded-e-(--shell-panel-radius) px-2 pt-px pb-2">
                            {/* The toggle on the header's line, New chat, then the pages. */}
                            <div className="flex h-(--header-height) shrink-0 items-center">
                                <Skeleton className="size-8 rounded-lg" />
                            </div>
                            <Skeleton className="mb-4 size-8 shrink-0 rounded-lg" />
                            {Array.from({ length: 5 }, (_, index) => (
                                <Skeleton className="size-10 shrink-0 rounded-[10px]" key={index} />
                            ))}
                        </div>
                    </div>
                    <Sidebar
                        className="start-(--rail-width) top-(--shell-top) h-[calc(100svh-var(--shell-top))] [--sidebar-offset:var(--rail-width)] [&>div]:flex-row"
                        collapsible="offcanvas"
                        name="left"
                        variant="inset"
                    >
                        <div className="bg-sidebar relative z-10 flex w-(--sidebar-width) flex-col rounded-s-xl">
                            <SidebarContent>
                                {/* Two-line cards, as the thread list draws them. */}
                                <div className="flex flex-col items-stretch gap-1.5 px-3 pt-3">
                                    {Array.from({ length: 6 }, (_, index) => (
                                        <div className="bg-surface-row space-y-2 rounded-xl px-3 py-2" key={index}>
                                            <div className="flex items-center gap-2">
                                                <Skeleton className="h-4 flex-1" />
                                                <Skeleton className="h-3 w-6" />
                                            </div>
                                            <Skeleton className="h-3 w-3/4" />
                                        </div>
                                    ))}
                                </div>
                            </SidebarContent>
                            <SidebarFooter className="items-stretch gap-2 p-3">
                                {/* The section bar, the dock row and the user row. */}
                                <Skeleton className="h-9 w-full rounded-[11px]" />
                                <Skeleton className="h-11 w-full rounded-[14px]" />
                                <Skeleton className="h-9 w-full rounded-lg" />
                            </SidebarFooter>
                        </div>
                    </Sidebar>
                    <SidebarInset className={shellPanelClass}>
                        <SiteHeader>
                            <Skeleton className="h-7 w-48" />
                        </SiteHeader>
                        <div className="h-full pb-2">
                            <div className="thread-viewport h-full">
                                <div className="flex h-full flex-col items-center overflow-x-auto overflow-y-scroll bg-inherit px-4 pt-8">
                                    {/* Mounted from the start, so the live region exists before its text changes; visually hidden until the stall. */}
                                    <p className={isStalled ? "text-muted-foreground pb-4 text-sm" : "sr-only"} role="status">
                                        {isStalled && <Trans>Still connecting to the server...</Trans>}
                                    </p>
                                    <div aria-hidden="true" className="message-list flex w-full max-w-(--thread-max-width) flex-col">
                                        <div className="message-item pb-6" data-message-role="user">
                                            <div className="relative grid w-full max-w-(--thread-max-width) auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] gap-y-2 [&:where(>*)]:col-start-2">
                                                <div className="col-start-2 row-start-2 rounded-3xl px-5 py-2.5 wrap-break-word">
                                                    <Skeleton className="h-5 w-64" />
                                                </div>
                                            </div>
                                        </div>
                                        <div className="message-item pb-6" data-message-role="assistant">
                                            <div className="relative grid w-full max-w-(--thread-max-width) grid-cols-[auto_auto_1fr] grid-rows-[auto_1fr] gap-y-2">
                                                <div className="col-span-2 col-start-2 row-start-1 space-y-2 leading-7 wrap-break-word">
                                                    <Skeleton className="h-4 w-full" />
                                                    <Skeleton className="h-4 w-[95%]" />
                                                    <Skeleton className="h-4 w-[90%]" />
                                                </div>
                                            </div>
                                        </div>
                                        <div className="message-item pb-6" data-message-role="user">
                                            <div className="relative grid w-full max-w-(--thread-max-width) auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] gap-y-2 [&:where(>*)]:col-start-2">
                                                <div className="col-start-2 row-start-2 rounded-3xl px-5 py-2.5 wrap-break-word">
                                                    <Skeleton className="h-5 w-48" />
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="sticky bottom-0 flex w-full max-w-(--thread-max-width) flex-col items-center justify-end rounded-t-lg bg-inherit">
                                        <Skeleton className="h-32 w-full rounded-lg" />
                                    </div>
                                </div>
                            </div>
                        </div>
                    </SidebarInset>
                </div>
            </div>
        </SidebarProvider>
    );
};

export default ChatLoadingSkeleton;
