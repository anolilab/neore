"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { formatShortcutForDisplay, getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { useNavigate } from "@tanstack/react-router";
import { FolderPlus, Search, SquarePen } from "lucide-react";
import type { FC } from "react";
import { memo, useRef, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";

import CreateGroupChatButton from "@/features/chat/group/create-group-chat-button";
import { NEW_THREAD_ATTRIBUTE } from "@/features/chat/shared/focus-handoff";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";
import { shortcutToKeys } from "@/features/keyboard/lib/shortcut-sheet";
import { useKeyboardShortcuts } from "@/features/layout/hooks/use-ui-state";

import SearchBar from "./search-bar";
import SectionBar from "./section-bar";
import { useThreadListUIStore } from "./stores/thread-list-ui-store";
import ThreadListFilterMenu from "./thread-list-filter-menu";

// The platform never changes while the page is open. Read through `useSyncExternalStore` so hydration renders the server's
// markup (the server knows no platform, so no Mac hint) and the Mac hint follows right after.
const noSubscription = (): (() => void) => () => {};
const isMacPlatform = (): boolean => getPlatformModifierForEvents() === "cmd";
const notMacOnServer = (): boolean => false;

interface ThreadListDockProperties {
    isSearchLoading?: boolean;
}

/**
 * The bottom of the thread sidebar: the section bar over one raised row with the search field, the filter menu, "Add project" and
 * "New Thread". Passed to `AppSidebar` as its footer.
 */
const ThreadListDock: FC<ThreadListDockProperties> = memo(({ isSearchLoading = false }) => {
    const { t } = useLingui();
    const navigate = useNavigate();
    const searchRowRef = useRef<HTMLDivElement>(null);
    const { keyboardShortcuts } = useKeyboardShortcuts();
    const focusSearchShortcut = formatShortcutForDisplay(keyboardShortcuts.focusSearch);
    // The hint beside the label prints the keys as the platform does, like the shortcuts sheet: "⌘⇧F" on a Mac, "Ctrl+Shift+F"
    // elsewhere. It shows only while it fits; a longer chord stays in the tooltip.
    const isMac = useSyncExternalStore(noSubscription, isMacPlatform, notMacOnServer);
    const shortcutKeys = shortcutToKeys(keyboardShortcuts.focusSearch, isMac);
    const compactShortcut = shortcutKeys.join(isMac ? "" : "+");
    const shownShortcut = compactShortcut.length <= 6 ? compactShortcut : "";
    // An unbound shortcut is "": the tooltip then names the action alone.
    const newThreadShortcut = shortcutToKeys(keyboardShortcuts.newChat, isMac).join(isMac ? "" : "+");
    const [isGroupChatOpen, setIsGroupChatOpen] = useState(false);
    // The section bar filters the Mine list; the Shared view has no sections.
    const { isShared: isSharedView } = useSharedView();

    const { openAddProjectDialog, searchQuery, searchType, setSearchQuery, showSearch, toggleShowSearch } = useThreadListUIStore(
        useShallow((state) => {
            return {
                openAddProjectDialog: state.openAddProjectDialog,
                searchQuery: state.searchQuery,
                searchType: state.searchType,
                setSearchQuery: state.setSearchQuery,
                showSearch: state.showSearch,
                toggleShowSearch: state.toggleShowSearch,
            };
        }),
    );

    // The Shared view searches its own rows (titles and owners), whatever search type the Mine list was left on.
    const isMessageSearch = searchType === "messages" && !isSharedView;
    let closedSearchLabel = isMessageSearch ? t`Search messages` : t`Search threads`;

    if (isSharedView) {
        closedSearchLabel = t`Search shared chats`;
    }

    let closedSearchTooltip = closedSearchLabel;

    if (focusSearchShortcut) {
        if (isSharedView) {
            closedSearchTooltip = t`Search shared chats (${focusSearchShortcut})`;
        } else {
            closedSearchTooltip = isMessageSearch ? t`Search messages (${focusSearchShortcut})` : t`Search threads (${focusSearchShortcut})`;
        }
    }

    const handleNewThread = () => {
        navigate({ search: {}, to: "/chat" });
    };

    return (
        <div className="flex w-full flex-col gap-2">
            {!isSharedView && <SectionBar />}
            <TooltipProvider>
                <div className="surface-raised flex items-center gap-0.5 rounded-[14px] p-1" ref={searchRowRef}>
                    {showSearch ? (
                        <SearchBar
                            isSearchLoading={isSearchLoading}
                            isShared={isSharedView}
                            onClose={() => {
                                // A closed search filters nothing: the query goes too, or the section bar stays hidden behind it.
                                setSearchQuery("");
                                toggleShowSearch();
                                // The close button leaves with the bar: the search toggle that takes its place gets the focus.
                                requestAnimationFrame(() => searchRowRef.current?.querySelector<HTMLElement>("[data-search-toggle]")?.focus());
                            }}
                            onSearchQueryChange={setSearchQuery}
                            searchQuery={searchQuery}
                            searchType={searchType}
                        />
                    ) : (
                        // The shortcut is drawn over the button, not inside it: it is a hint, not part of the button's name.
                        <div className="relative flex min-w-0 flex-1">
                            <Tooltip>
                                <TooltipTrigger
                                    render={
                                        <button
                                            aria-expanded={false}
                                            aria-label={closedSearchLabel}
                                            className={cn(
                                                "text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-[34px] min-w-0 flex-1 items-center gap-2 rounded-[10px] px-2.5 text-[13.5px] focus-visible:ring-2 focus-visible:outline-none",
                                                // Room for the hint drawn over the end, so the label truncates before it, at any width or text size.
                                                shownShortcut && "pe-14",
                                            )}
                                            data-search-toggle=""
                                            onClick={toggleShowSearch}
                                            type="button"
                                        >
                                            <Search aria-hidden="true" className="size-4 shrink-0" />
                                            <span aria-hidden="true" className="truncate">
                                                {t`Search`}
                                            </span>
                                        </button>
                                    }
                                />
                                <TooltipContent>{closedSearchTooltip}</TooltipContent>
                            </Tooltip>
                            {shownShortcut && (
                                <kbd
                                    aria-hidden="true"
                                    className="surface-edge pointer-events-none absolute end-2.5 top-1/2 -translate-y-1/2 rounded px-1.5 py-px font-mono text-[10px] font-medium whitespace-nowrap"
                                >
                                    {shownShortcut}
                                </kbd>
                            )}
                        </div>
                    )}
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
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <Button
                                    {...{ [NEW_THREAD_ATTRIBUTE]: "" }}
                                    aria-label={t`New Thread`}
                                    className="text-foreground size-[30px] p-0"
                                    onClick={handleNewThread}
                                    size="sm"
                                    variant="ghost"
                                >
                                    <SquarePen aria-hidden="true" className="size-4" />
                                </Button>
                            }
                        />
                        <TooltipContent className="flex items-center gap-2">
                            {t`New Thread`}
                            {newThreadShortcut && <Kbd>{newThreadShortcut}</Kbd>}
                        </TooltipContent>
                    </Tooltip>
                </div>
            </TooltipProvider>
            <CreateGroupChatButton hideTrigger onOpenChange={setIsGroupChatOpen} open={isGroupChatOpen} />
        </div>
    );
});

export default ThreadListDock;
