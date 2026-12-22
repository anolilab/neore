"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import { FolderPlus } from "lucide-react";
import type { FC } from "react";
import { memo, useState } from "react";
import { useMediaMatch } from "rooks";

import CreateGroupChatButton from "@/features/chat/group/create-group-chat-button";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";

import NewThreadButton from "./new-thread-button";
import SectionBar from "./section-bar";
import { useThreadListUIStore } from "./stores/thread-list-ui-store";
import ThreadListFilterMenu from "./thread-list-filter-menu";

/**
 * The bottom of the thread sidebar: the section bar over one raised row with "New Thread", the filter menu and "Add project".
 * Passed to `AppSidebar` as its footer. The search field is not here: it lives in the window's top bar, and a phone's sidebar
 * sheet carries it in its header together with its own "New Thread".
 */
const ThreadListDock: FC = memo(() => {
    const { t } = useLingui();
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const [isGroupChatOpen, setIsGroupChatOpen] = useState(false);
    // The section bar filters the Mine list; the Shared view has no sections.
    const { isShared: isSharedView } = useSharedView();
    const openAddProjectDialog = useThreadListUIStore((state) => state.openAddProjectDialog);

    return (
        <div className="flex w-full flex-col gap-2">
            {!isSharedView && <SectionBar />}
            <TooltipProvider>
                <div className="bg-card border-border flex items-center gap-0.5 rounded-[14px] border p-1">
                    {!isMobile && <NewThreadButton labelled />}
                    <ThreadListFilterMenu
                        onNewGroupChat={() => {
                            setIsGroupChatOpen(true);
                        }}
                    />
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <Button
                                    aria-label={t`Add project`}
                                    className="text-muted-foreground hover:text-foreground size-[30px] p-0"
                                    onClick={openAddProjectDialog}
                                    size="sm"
                                    variant="ghost"
                                >
                                    <FolderPlus aria-hidden="true" className="size-4" />
                                </Button>
                            }
                        />
                        <TooltipContent>{t`Add project`}</TooltipContent>
                    </Tooltip>
                </div>
            </TooltipProvider>
            <CreateGroupChatButton hideTrigger onOpenChange={setIsGroupChatOpen} open={isGroupChatOpen} />
        </div>
    );
});

export default ThreadListDock;
