"use client";

import { useSidebar } from "@neore/ui/components/sidebar";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import type { FC } from "react";
import { Suspense } from "react";
import { useMediaMatch } from "rooks";
import { useShallow } from "zustand/react/shallow";

import Neore from "@/assets/logo/neore.svg?react";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";
import useRecentSearches from "@/features/chat/thread-list/hooks/use-recent-searches";
import useShortcutHint from "@/features/chat/thread-list/hooks/use-shortcut-hint";
import SearchBar from "@/features/chat/thread-list/search-bar";
import SearchTypeSwitch from "@/features/chat/thread-list/search-type-switch";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import WorkspaceSwitch from "@/features/layout/components/workspace-switch";
import { isNativeShell } from "@/lib/native/bridge";
import { lazyShellChunk } from "@/lib/native/shell-chunk";

// Back and Forward exist only in the desktop shell, which has no browser chrome: its chunk is never loaded on the web.
const NativeNav = lazyShellChunk(async () => await import("./native-nav"));

/**
 * The chat shell's one bar, across the whole window above the rail, the thread list and the panel: the logo, Chat | Code, and the
 * one search field of the shell with its Threads | Messages switch. The field writes the thread list's `searchQuery` and
 * `searchType`; the results show in the list, so typing opens the list when it is folded away. In the desktop shell the bar is the
 * window's title bar (`native-shell.css`: drag region, room for the traffic lights). A phone has no bar: its sidebar
 * sheet carries the search (`ThreadListHeader`), so the two fields are never mounted together.
 */
const DesktopShellTopBar: FC = () => {
    const { isOpen, setState } = useSidebar("left");
    const { isShared } = useSharedView();
    const hint = useShortcutHint("focusSearch");
    const recent = useRecentSearches(isShared);
    // The server render and the hydrating render are the web's; the shell's follows right after.
    const isNative = useIsHydrated() && isNativeShell();
    const { searchQuery, searchType, setSearchQuery } = useThreadListUIStore(
        useShallow((state) => {
            return { searchQuery: state.searchQuery, searchType: state.searchType, setSearchQuery: state.setSearchQuery };
        }),
    );

    return (
        // `max-md:hidden` keeps a phone's first paint free of the bar until the query above has settled.
        <header
            className="text-foreground grid h-(--shell-bar-height) shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,46rem)_minmax(0,1fr)] items-center gap-3 ps-[calc(var(--rail-width)/2-1.25rem)] pe-2 max-md:hidden"
            data-chrome=""
            data-shell-bar=""
        >
            <div className="flex min-w-0 items-center gap-2">
                {/* The desktop shell's window controls sit where the logo is, and its Back and Forward take their place. */}
                {isNative ? (
                    <Suspense fallback={<div className="h-7 w-14 shrink-0" />}>
                        <NativeNav />
                    </Suspense>
                ) : (
                    <div className="flex h-8 w-10 shrink-0 items-center justify-center">
                        <Neore aria-hidden="true" className="fill-foreground size-7 opacity-90" />
                    </div>
                )}
                <WorkspaceSwitch />
            </div>
            <div className="flex min-w-0 items-center gap-2">
                <div className="flex max-w-xl min-w-0 flex-1">
                    <SearchBar
                        hint={hint}
                        isShared={isShared}
                        onSearchQueryChange={(query) => {
                            setSearchQuery(query);

                            // The results show in the list: a list folded away opens to show them.
                            if (query !== "" && !isOpen) {
                                setState({ isOpen: true });
                            }
                        }}
                        recent={recent}
                        searchQuery={searchQuery}
                        searchType={isShared ? "threads" : searchType}
                    />
                </div>
                <SearchTypeSwitch />
            </div>
            <div />
        </header>
    );
};

// The Shared view's read (`useSharedView`) lives in the desktop bar only, so a phone's closed sheet starts no shared-chat fetch.
const ShellTopBar: FC = () => {
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);

    return isMobile ? null : <DesktopShellTopBar />;
};

export default ShellTopBar;
