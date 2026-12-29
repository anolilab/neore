import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@neore/ui/components/sheet";
import { CaretLeftIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useRef } from "react";

import { useAuthActiveOrganization } from "@/features/auth/hooks/use-auth-session";
import type { RecentSearchesControl } from "@/features/chat/thread-list/hooks/use-recent-searches";
import SearchBar from "@/features/chat/thread-list/search-bar";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";

import PastSearches from "./past-searches";
import RecentChats from "./recent-chats";
import { focusFirstResult } from "./result-focus";
import SearchResultsLazy from "./search-results-lazy";
import { useAskedQuery } from "./use-chat-search";

interface SearchScreenProperties {
    onOpenChange: (open: boolean) => void;
    /** A chat was opened from here: the sidebar sheet under this screen goes too. */
    onOpened: () => void;
    open: boolean;
    recent: RecentSearchesControl;
}

/**
 * A phone's search: a screen of its own with the field on top. Before anything is typed it offers the past searches and the last chats, then what was
 * found. Going back ends the search.
 */
const SearchScreen: FC<SearchScreenProperties> = ({ onOpenChange, onOpened, open, recent }) => {
    const { t } = useLingui();
    const inputReference = useRef<HTMLInputElement>(null);
    const resultsReference = useRef<HTMLDivElement>(null);
    const query = useThreadListUIStore((state) => state.searchQuery);
    const setSearchQuery = useThreadListUIStore((state) => state.setSearchQuery);
    const { data: activeOrganization } = useAuthActiveOrganization();
    const asked = useAskedQuery(query);

    const handleOpenChange = (next: boolean): void => {
        if (!next) {
            setSearchQuery("");
        }

        onOpenChange(next);
    };

    const handleOpened = (): void => {
        handleOpenChange(false);
        onOpened();
    };

    return (
        <Sheet onOpenChange={handleOpenChange} open={open}>
            <SheetContent
                className="data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:border-0"
                initialFocus={inputReference}
                showCloseButton={false}
                side="right"
            >
                <SheetTitle className="sr-only">{t`Search`}</SheetTitle>
                <div className="flex items-center gap-1 p-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
                    <SheetClose render={<Button aria-label={t`Back`} className="size-11 shrink-0" size="icon" variant="ghost" />}>
                        <CaretLeftIcon aria-hidden="true" className="size-5 rtl:rotate-180" />
                    </SheetClose>
                    <SearchBar
                        inputRef={inputReference}
                        onEnterResults={() => focusFirstResult(resultsReference.current)}
                        onSearchQueryChange={setSearchQuery}
                        recent={recent}
                        searchQuery={query}
                        size="screen"
                    />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]" ref={resultsReference}>
                    {query.trim() === "" ? (
                        <>
                            <RecentChats onOpened={handleOpened} />
                            <PastSearches onPick={setSearchQuery} recent={recent} />
                        </>
                    ) : (
                        <SearchResultsLazy
                            asked={asked}
                            key={activeOrganization?.id ?? ""}
                            onLeaveUp={() => inputReference.current?.focus()}
                            onOpened={handleOpened}
                            query={query}
                        />
                    )}
                </div>
            </SheetContent>
        </Sheet>
    );
};

export default SearchScreen;
