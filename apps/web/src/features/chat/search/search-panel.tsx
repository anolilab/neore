import { useLingui } from "@lingui/react/macro";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import { useRouter } from "@tanstack/react-router";
import type { ComponentProps, FC, ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useMediaMatch } from "rooks";

import { useAuthActiveOrganization } from "@/features/auth/hooks/use-auth-session";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import { focusThreadSearch } from "@/features/keyboard/lib/thread-search-target";

import SearchResultsLazy from "./search-results-lazy";
import { useAskedQuery } from "./use-chat-search";

/** What was found, over the chat: it ends when the person opens a chat, goes elsewhere or clears the field. */
const FoundOverChat: FC<{ asked: string; chat: RefObject<HTMLElement | null>; onClose: () => void; query: string }> = ({ asked, chat, onClose, query }) => {
    const { t } = useLingui();
    const router = useRouter();
    const { data: activeOrganization } = useAuthActiveOrganization();

    // The chat underneath cannot be reached meanwhile. Before the paint, and undone before the focus goes back into it (`SearchBar`, Escape).
    useLayoutEffect(() => {
        const covered = chat.current;

        covered?.toggleAttribute("inert", true);

        return () => {
            covered?.toggleAttribute("inert", false);
        };
    }, [chat]);

    useEffect(() => router.subscribe("onBeforeNavigate", onClose), [onClose, router]);

    return (
        <section
            aria-label={t`Search results`}
            className="bg-surface-main dark:bg-surface-panel absolute inset-0 z-30 overflow-y-auto overscroll-contain"
            data-focus-area="search-results"
        >
            {/* As wide as the messages under it. */}
            <div
                className="mx-auto w-full max-w-3xl px-1 pt-5 pb-10"
                onKeyDown={(event) => {
                    if (event.key !== "Escape") {
                        return;
                    }

                    event.preventDefault();
                    // Back in the field, where a second Escape clears the search.
                    focusThreadSearch();
                }}
                role="presentation"
            >
                <h2 className="ph-no-capture mb-3 truncate px-3 text-base font-semibold">{t`Results for “${query.trim()}”`}</h2>
                <SearchResultsLazy asked={asked} key={activeOrganization?.id ?? ""} onLeaveUp={focusThreadSearch} onOpened={onClose} query={query} />
            </div>
        </section>
    );
};

/** The Shared list filters itself, so there is nothing to lay over the chat. Asked only while somebody searches. */
const FoundUnlessShared: FC<ComponentProps<typeof FoundOverChat>> = (props) => {
    const { isShared } = useSharedView();

    return isShared ? null : <FoundOverChat {...props} />;
};

/**
 * The chat panel's content, with the search results over it while the top bar's field holds a search. The chat stays mounted underneath, so it is
 * as it was when the search ends: the same place in it, the same draft, a reply still running. A phone has a screen of its own (`search-screen.tsx`).
 */
const SearchPanel: FC<{ children: ReactNode }> = ({ children }) => {
    const chatReference = useRef<HTMLDivElement>(null);
    const query = useThreadListUIStore((state) => state.searchQuery);
    const isSearchOpen = useThreadListUIStore((state) => state.isSearchOpen);
    const setSearchOpen = useThreadListUIStore((state) => state.setSearchOpen);
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const asked = useAskedQuery(query);

    return (
        <>
            <div className="contents" ref={chatReference}>
                {children}
            </div>
            {isSearchOpen && !isMobile && <FoundUnlessShared asked={asked} chat={chatReference} onClose={() => setSearchOpen(false)} query={query} />}
        </>
    );
};

export default SearchPanel;
