"use client";

import { useSidebar } from "@neore/ui/components/sidebar";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import cn from "@neore/ui/utils/cn";
import type { CSSProperties, FC } from "react";
import { Suspense } from "react";
import { useMediaMatch } from "rooks";
import { useShallow } from "zustand/react/shallow";

import Neore from "@/assets/logo/neore.svg?react";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";
import useRecentSearches from "@/features/chat/thread-list/hooks/use-recent-searches";
import useShortcutHint from "@/features/chat/thread-list/hooks/use-shortcut-hint";
import SearchBar from "@/features/chat/thread-list/search-bar";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import WorkspaceSwitch from "@/features/layout/components/workspace-switch";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { isNativeShell } from "@/lib/native/bridge";
import { lazyShellChunk } from "@/lib/native/shell-chunk";

// Back and Forward exist only in the desktop shell, which has no browser chrome: its chunk is never loaded on the web.
const NativeNav = lazyShellChunk(async () => await import("./native-nav"));

/**
 * The search stands in the middle of the chat panel, not of the window: the first column is as wide as what is left of the panel (`--bar-start`) plus
 * half of what the search leaves free above it, and never narrower than the logo and Chat | Code. The last one keeps clear of the details panel (`--bar-end`).
 */
const COLUMNS =
    "grid-cols-[minmax(max-content,calc(var(--bar-start)+max(0px,(100%-var(--bar-start)-var(--bar-end)-36rem)/2)))_minmax(0,36rem)_minmax(var(--bar-end),1fr)]";

/**
 * The chat shell's one bar, across the whole window above the rail, the thread list and the panel: the logo, Chat | Code, and the
 * one search field of the shell. The field writes the thread list's `searchQuery`; the results show over the chat
 * (`search/search-panel.tsx`), and the Shared list filters itself. In the desktop shell the bar is the window's title bar
 * (`native-shell.css`: drag region, room for the traffic lights). A phone has no bar: its sidebar sheet carries the way into the
 * search (`ThreadListHeader`), so the two fields are never mounted together.
 */
const DesktopShellTopBar: FC = () => {
    const { isOpen, setState } = useSidebar("left");
    const { isOpen: isDetailsOpen } = useSidebar("right");
    const detailsWidth = useUIStateStore((state) => state.rightSidebarWidth);
    const { isShared } = useSharedView();
    const hint = useShortcutHint("focusSearch");
    const recent = useRecentSearches();
    // The server render and the hydrating render are the web's; the shell's follows right after.
    const isNative = useIsHydrated() && isNativeShell();
    const { reopenResults, searchQuery, setEnteringResults, setSearchQuery, setSharedQuery, sharedQuery } = useThreadListUIStore(
        useShallow((state) => {
            return {
                reopenResults: state.reopenResults,
                searchQuery: state.searchQuery,
                setEnteringResults: state.setEnteringResults,
                setSearchQuery: state.setSearchQuery,
                setSharedQuery: state.setSharedQuery,
                sharedQuery: state.sharedQuery,
            };
        }),
    );

    const filterShared = (query: string): void => {
        setSharedQuery(query);

        // The Shared list is searched in place: folded away, it opens to show what is left of it.
        if (query !== "" && !isOpen) {
            setState({ isOpen: true });
        }
    };

    return (
        // `max-md:hidden` keeps a phone's first paint free of the bar until the query above has settled.
        <header
            className={cn("text-foreground grid h-(--shell-bar-height) shrink-0 items-center max-md:hidden", COLUMNS)}
            data-chrome=""
            data-shell-bar=""
            style={
                {
                    "--bar-end": isDetailsOpen ? `${String(detailsWidth)}px` : "0px",
                    "--bar-start": isOpen ? "calc(var(--rail-width) + var(--sidebar-width))" : "var(--rail-width)",
                } as CSSProperties
            }
        >
            {/* The desktop shell keeps room for the window's buttons (`--shell-bar-inset` in `native-shell.css`). */}
            <div className="flex min-w-0 items-center gap-2 ps-[var(--shell-bar-inset,calc(var(--rail-width)/2-1.25rem))] pe-3">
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
            {/* The panel's own margin on both sides, so in a narrow window the search ends where the panel does. */}
            <div className="flex min-w-0 items-center justify-center gap-2 px-(--shell-gap)">
                <div className="flex min-w-0 flex-1">
                    <SearchBar
                        hint={hint}
                        isShared={isShared}
                        onEnterResults={isShared ? undefined : () => setEnteringResults(true)}
                        onReopen={isShared ? undefined : reopenResults}
                        onSearchQueryChange={isShared ? filterShared : setSearchQuery}
                        recent={recent}
                        searchQuery={isShared ? sharedQuery : searchQuery}
                    />
                </div>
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
