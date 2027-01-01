"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useSidebar } from "@neore/ui/components/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { SidebarSimpleIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import NewThreadButton from "@/features/chat/thread-list/new-thread-button";
import { RAIL_CONTROL, RAIL_ICON } from "@/features/layout/components/rail-nav-item";

/**
 * The top cluster of the chat shell's rail: the toggle that folds the thread list away and brings it back, then New Thread. The
 * toggle stays here in both states, so it is the same control whichever way it is pressed and focus never has to move far:
 * when the list folds away under the focus (the sidebar shortcut, a click on its rail handle), focus comes here.
 */
const ShellRailTop: FC = () => {
    const { t } = useLingui();
    const { isOpen, toggle } = useSidebar("left");
    const toggleReference = useRef<HTMLButtonElement>(null);
    const wasOpen = useRef(isOpen);

    useEffect(() => {
        const isFolding = wasOpen.current && !isOpen;

        wasOpen.current = isOpen;

        // The list slides out of the page but stays mounted, so focus left in it would sit on something that cannot be seen.
        if (isFolding && document.activeElement?.closest('[data-slot="sidebar"][data-side="left"]')) {
            toggleReference.current?.focus();
        }
    }, [isOpen]);

    return (
        <>
            {/* The row is the panel header's height, so the toggle sits on the header's line. */}
            <div className="flex h-(--header-height) items-center">
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <Button
                                aria-expanded={isOpen}
                                aria-label={t`Toggle left sidebar`}
                                className={cn("text-muted-foreground hover:text-foreground p-0", RAIL_CONTROL)}
                                onClick={toggle}
                                ref={toggleReference}
                                size="sm"
                                variant="ghost"
                            >
                                <SidebarSimpleIcon aria-hidden="true" className={RAIL_ICON} />
                            </Button>
                        }
                    />
                    <TooltipContent side="right">{isOpen ? t`Collapse` : t`Expand`}</TooltipContent>
                </Tooltip>
            </div>
            <NewThreadButton tooltipSide="right" />
        </>
    );
};

export default ShellRailTop;
