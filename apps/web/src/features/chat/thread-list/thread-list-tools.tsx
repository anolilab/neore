"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { FolderPlusIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useRef, useState } from "react";

import CreateGroupChatButton from "@/features/chat/group/create-group-chat-button";

import { useThreadListUIStore } from "./stores/thread-list-ui-store";
import ThreadListFilterMenu from "./thread-list-filter-menu";

interface ThreadListToolsProperties {
    /** Where the two buttons sit: the dock's 30px icons, or the phone sheet's 44px touch targets beside New Thread. */
    placement: "dock" | "sheet";
}

/**
 * The filter menu and "Add project", with the "New group chat" dialog the menu opens. The dock holds them on a computer and the
 * sheet's header on a phone, so they are one component: the dialog is owned here, outside the menu that unmounts its content on
 * close, and focus returns to the menu's button when it closes.
 */
const ThreadListTools: FC<ThreadListToolsProperties> = ({ placement }) => {
    const { t } = useLingui();
    const [isGroupChatOpen, setIsGroupChatOpen] = useState(false);
    const filterButton = useRef<HTMLButtonElement>(null);
    const openAddProjectDialog = useThreadListUIStore((state) => state.openAddProjectDialog);
    const isSheet = placement === "sheet";
    // On the sheet each button is a bordered 44px square, like the New Thread button it sits beside.
    const buttonClass = cn("text-muted-foreground hover:text-foreground size-[30px] p-0", isSheet && "bg-card border-border size-11 flex-none border");

    return (
        <TooltipProvider>
            <ThreadListFilterMenu
                buttonClassName={buttonClass}
                buttonReference={filterButton}
                onNewGroupChat={() => {
                    setIsGroupChatOpen(true);
                }}
                side={isSheet ? "bottom" : "top"}
            />
            <Tooltip>
                <TooltipTrigger
                    render={
                        <Button aria-label={t`Add project`} className={buttonClass} onClick={openAddProjectDialog} size="sm" variant="ghost">
                            <FolderPlusIcon aria-hidden="true" className="size-4" />
                        </Button>
                    }
                />
                <TooltipContent>{t`Add project`}</TooltipContent>
            </Tooltip>
            <CreateGroupChatButton finalFocus={filterButton} hideTrigger onOpenChange={setIsGroupChatOpen} open={isGroupChatOpen} />
        </TooltipProvider>
    );
};

export default ThreadListTools;
