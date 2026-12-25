"use client";

import { TooltipProvider } from "@neore/ui/components/tooltip";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import type { FC } from "react";
import { memo } from "react";
import { useMediaMatch } from "rooks";

import NewThreadButton from "./new-thread-button";
import SectionBar from "./section-bar";
import ThreadListTools from "./thread-list-tools";

/**
 * The bottom of the thread sidebar: the section bar over one raised row with "New Thread", the filter menu and "Add project".
 * Passed to `AppSidebar` as its footer. The search field is not here: it lives in the window's top bar, and a phone's sidebar
 * sheet carries it in its header together with its own "New Thread", the filter menu and "Add project", so the dock holds the
 * section bar alone there.
 */
const ThreadListDock: FC = memo(() => {
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);

    return (
        <div className="flex w-full flex-col gap-2">
            <SectionBar />
            {!isMobile && (
                <TooltipProvider>
                    <div className="bg-card border-border flex items-center gap-0.5 rounded-[14px] border p-1">
                        <NewThreadButton labelled />
                        <ThreadListTools placement="dock" />
                    </div>
                </TooltipProvider>
            )}
        </div>
    );
});

export default ThreadListDock;
