import type { FC } from "react";
import { useShallow } from "zustand/react/shallow";

import { useSharedView } from "@/features/chat/shared/use-shared-threads";

import useRecentSearches from "./hooks/use-recent-searches";
import NewThreadButton from "./new-thread-button";
import SearchBar from "./search-bar";
import SearchTypeSwitch from "./search-type-switch";
import { useThreadListUIStore } from "./stores/thread-list-ui-store";
import ThreadListTools from "./thread-list-tools";

/**
 * A phone's search: the same field as the top bar's on a computer (a phone has no bar), writing the same `searchQuery` and
 * `searchType`, with New Thread under it and the filter menu and "Add project" beside that (the dock holds them on a computer). It
 * sits at the top of the sidebar sheet and is mounted only while the sheet is open, so the shell never holds two fields. The field is 16px, and the sheet does not focus it as it opens (`Sidebar` in `@neore/ui`).
 */
const SheetSearch: FC = () => {
    const { isShared } = useSharedView();
    const recent = useRecentSearches(isShared);
    const { searchQuery, searchType, setSearchQuery } = useThreadListUIStore(
        useShallow((state) => {
            return { searchQuery: state.searchQuery, searchType: state.searchType, setSearchQuery: state.setSearchQuery };
        }),
    );

    return (
        <div className="flex flex-col gap-1.5 py-1">
            <SearchBar
                isShared={isShared}
                onSearchQueryChange={setSearchQuery}
                recent={recent}
                searchQuery={searchQuery}
                searchType={isShared ? "threads" : searchType}
                size="sheet"
            />
            <div className="flex items-center gap-1.5">
                <NewThreadButton className="bg-card border-border h-11 border" labelled />
                <ThreadListTools placement="sheet" />
            </div>
            <SearchTypeSwitch className="w-full" />
        </div>
    );
};

export default SheetSearch;
