import { useLingui } from "@lingui/react/macro";
import { useSidebar } from "@neore/ui/components/sidebar";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";

import SearchScreen from "@/features/chat/search/search-screen";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";

import useRecentSearches from "./hooks/use-recent-searches";
import NewThreadButton from "./new-thread-button";
import SearchBar from "./search-bar";
import { useThreadListUIStore } from "./stores/thread-list-ui-store";
import ThreadListTools from "./thread-list-tools";

/**
 * The top of a phone's sidebar sheet: the way into the search, which opens a screen of its own, with New Thread under it and the filter menu and "Add
 * project" beside that (the dock holds them on a computer). In the Shared view it is a field that narrows the shared rows under it. Mounted only while
 * the sheet is open. The field is 16px, and the sheet does not focus it as it opens (`Sidebar` in `@neore/ui`).
 */
const SheetSearch: FC = () => {
    const { t } = useLingui();
    const { isShared } = useSharedView();
    const { setState } = useSidebar("left");
    const recent = useRecentSearches();
    const [isSearching, setIsSearching] = useState(false);
    const { setSharedQuery, sharedQuery } = useThreadListUIStore(
        useShallow((state) => {
            return { setSharedQuery: state.setSharedQuery, sharedQuery: state.sharedQuery };
        }),
    );

    return (
        <div className="flex flex-col gap-1.5 py-1">
            {isShared ? (
                <SearchBar isShared onSearchQueryChange={setSharedQuery} recent={recent} searchQuery={sharedQuery} size="sheet" />
            ) : (
                <button
                    className="border-input bg-card text-muted-foreground focus-visible:ring-ring flex h-11 w-full items-center gap-2 rounded-[10px] border ps-2.5 text-start text-base outline-none focus-visible:ring-2"
                    data-search-opener=""
                    onClick={() => setIsSearching(true)}
                    type="button"
                >
                    <MagnifyingGlassIcon aria-hidden="true" className="size-4 shrink-0" />
                    {t`Search`}
                </button>
            )}
            <div className="flex items-center gap-1.5">
                <NewThreadButton className="bg-card border-border h-11 border" labelled />
                <ThreadListTools placement="sheet" />
            </div>
            <SearchScreen onOpenChange={setIsSearching} onOpened={() => setState({ isMobileOpen: false })} open={isSearching && !isShared} recent={recent} />
        </div>
    );
};

export default SheetSearch;
