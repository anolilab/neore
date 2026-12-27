import { useLingui } from "@lingui/react/macro";
import type { RecentSearch } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import type { FC, FocusEvent, KeyboardEvent } from "react";
import { useEffect, useId, useRef, useState } from "react";

import isImeKey from "@/lib/is-ime-key";

import type { RecentSearchesControl } from "./hooks/use-recent-searches";
import RecentSearchesList from "./recent-searches-list";

interface SearchBarProperties {
    /** The keys that focus the field, as printed ("Ctrl Shift F"); shown while the field is empty. Empty or absent: no hint. */
    hint?: string;
    /** The Shared view: the field narrows the shared rows by title and owner, whatever search type the Mine list has. */
    isShared?: boolean;
    onSearchQueryChange: (query: string) => void;
    /** The past searches the empty field offers. */
    recent: RecentSearchesControl;
    searchQuery: string;
    searchType: "threads" | "messages";
    /** `bar` is the window's top bar; `sheet` is the phone sidebar's, whose text is 16px so a focus does not zoom the page. */
    size?: "bar" | "sheet";
}

/**
 * The one search field of the chat shell: the top bar's on a computer, the sidebar sheet's on a phone. It writes the thread list's
 * `searchQuery`; the list below shows the results. The input carries `data-search-input` for the Focus Search shortcut.
 *
 * While it is empty the field is a combobox over the past searches: arrows pick one, Enter runs it, Delete removes it, Escape
 * closes the list. The top bar's opens as it takes the focus; the sheet's waits for a tap or an arrow key, since the sheet can
 * focus its first control by itself as it opens and the list would then cover the threads. A press elsewhere closes it, and in
 * the sheet a second tap on the field does.
 */
const SearchBar: FC<SearchBarProperties> = ({ hint = "", isShared = false, onSearchQueryChange, recent, searchQuery, searchType, size = "bar" }) => {
    const { t } = useLingui();
    const inputReference = useRef<HTMLInputElement>(null);
    const rootReference = useRef<HTMLDivElement>(null);
    const baseId = useId();
    const [isRecentOpen, setIsRecentOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState(-1);
    const [announcement, setAnnouncement] = useState("");
    const { searches } = recent;
    const isExpanded = isRecentOpen && searchQuery === "" && searches.length > 0;
    // Another tab can shorten the list under the selection.
    const active = Math.min(activeIndex, searches.length - 1);
    const activeSearch = isExpanded ? searches[active] : undefined;
    let searchLabel = searchType === "threads" ? t`Search chat titles and summaries` : t`Search message content`;
    let searchPlaceholder = searchType === "threads" ? t`Search chats` : t`Search message content...`;

    if (isShared) {
        searchLabel = t`Search shared chats by title or owner`;
        searchPlaceholder = t`Search shared chats...`;
    }

    // A tap on something that takes no focus leaves it in the field on a touch screen, so the blur below does not close the list.
    useEffect(() => {
        if (!isExpanded) {
            return undefined;
        }

        const closeOnPressElsewhere = (event: PointerEvent) => {
            if (!rootReference.current?.contains(event.target as Node)) {
                setIsRecentOpen(false);
            }
        };

        document.addEventListener("pointerdown", closeOnPressElsewhere);

        return () => {
            document.removeEventListener("pointerdown", closeOnPressElsewhere);
        };
    }, [isExpanded]);

    const openRecent = () => {
        setIsRecentOpen(true);
        setActiveIndex(-1);
        setAnnouncement("");
    };

    const closeRecent = () => {
        setIsRecentOpen(false);
        setActiveIndex(-1);
    };

    const runSearch = (search: RecentSearch) => {
        recent.onPick(search);
        onSearchQueryChange(search.query);
        closeRecent();
    };

    const removeSearch = (search: RecentSearch) => {
        const { query } = search;

        // A row gone from above the selected one moves it up; with the selected row itself gone, the next one takes its place.
        if (searches.indexOf(search) < active) {
            setActiveIndex(active - 1);
        }

        recent.onRemove(search);
        setAnnouncement(t`Removed "${query}"`);
    };

    const moveActive = (step: 1 | -1) => {
        // From the field itself, down goes to the first search and up to the last.
        const from = active === -1 && step === -1 ? 0 : active;

        setActiveIndex((from + step + searches.length) % searches.length);
    };

    /** The keys of the offered list; the field is empty, so none of them has any text to act on. */
    const handleListKey = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();

            if (!isExpanded) {
                openRecent();
            }

            moveActive(event.key === "ArrowDown" ? 1 : -1);
        } else if (isExpanded && event.key === "Escape") {
            // Only the list closes, not the sheet around it.
            event.preventDefault();
            event.stopPropagation();
            closeRecent();
        } else if (activeSearch && (event.key === "Delete" || event.key === "Backspace")) {
            // A Mac's Delete key reports Backspace.
            event.preventDefault();

            // A held key would take the next ones too.
            if (!event.repeat) {
                removeSearch(activeSearch);
            }
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        // An input method's keys are its own: the arrows pick a candidate and Enter confirms the text.
        if (isImeKey(event.nativeEvent)) {
            return;
        }

        if (event.key !== "Enter") {
            if (searchQuery === "" && searches.length > 0) {
                handleListKey(event);
            }
        } else if (activeSearch) {
            event.preventDefault();
            runSearch(activeSearch);
        } else {
            recent.onSubmit();
        }
    };

    const field = (
        <div
            className={cn(
                "border-input bg-card text-muted-foreground focus-within:outline-ring flex w-full min-w-0 items-center gap-2 rounded-[10px] border ps-2.5 pe-1.5 focus-within:outline-2 focus-within:outline-offset-1",
                size === "bar" ? "h-8" : "h-10",
            )}
            data-search-field=""
        >
            <MagnifyingGlassIcon aria-hidden="true" className="size-4 shrink-0" />
            <input
                aria-activedescendant={activeSearch ? `${baseId}-option-${active}` : undefined}
                aria-controls={isExpanded ? `${baseId}-list` : undefined}
                aria-describedby={isExpanded ? `${baseId}-hint` : undefined}
                aria-expanded={isExpanded}
                aria-haspopup="listbox"
                aria-label={searchLabel}
                autoComplete="off"
                className={cn(
                    "text-foreground placeholder:text-muted-foreground h-full min-w-0 flex-1 bg-transparent outline-none",
                    size === "bar" ? "text-sm" : "text-base",
                )}
                data-search-input=""
                enterKeyHint="search"
                onChange={(e) => {
                    onSearchQueryChange(e.target.value);
                    // Emptied by hand, the field offers them again.
                    openRecent();
                }}
                onClick={() => {
                    if (size === "sheet" && isExpanded) {
                        closeRecent();
                    } else {
                        setIsRecentOpen(true);
                    }
                }}
                onFocus={() => {
                    if (size === "bar") {
                        openRecent();
                    }
                }}
                onKeyDown={handleKeyDown}
                placeholder={searchPlaceholder}
                ref={inputReference}
                role="combobox"
                spellCheck={false}
                value={searchQuery}
            />
            {searchQuery ? (
                <Button
                    aria-label={t`Clear search`}
                    className="size-6 shrink-0 p-0"
                    onClick={() => {
                        onSearchQueryChange("");
                        // The button leaves with the query; the field it cleared takes the focus.
                        inputReference.current?.focus();
                    }}
                    size="icon"
                    variant="ghost"
                >
                    <XIcon aria-hidden="true" className="size-3" />
                </Button>
            ) : (
                hint && (
                    <kbd
                        aria-hidden="true"
                        className="border-border text-muted-foreground pointer-events-none shrink-0 rounded-sm border px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium whitespace-nowrap"
                    >
                        {hint}
                    </kbd>
                )
            )}
        </div>
    );

    return (
        // A bar field takes the width its row leaves; a sheet field is a column item, where `flex-1` would also set its height to nothing.
        <div
            className={cn("relative min-w-0", size === "bar" ? "flex-1" : "w-full shrink-0")}
            onBlur={(event: FocusEvent) => {
                // "Clear all" is part of the widget: the list closes once the focus leaves all of it.
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    closeRecent();
                }
            }}
            ref={rootReference}
        >
            {field}
            {isExpanded && (
                <RecentSearchesList
                    activeIndex={active}
                    baseId={baseId}
                    onClear={() => {
                        recent.onClear();
                        // The button leaves with the list; the field takes the focus, which starts from a silent list.
                        inputReference.current?.focus();
                        setAnnouncement(t`Recent searches cleared`);
                    }}
                    onEscape={() => {
                        inputReference.current?.focus();
                        closeRecent();
                    }}
                    onPick={runSearch}
                    onRemove={removeSearch}
                    searches={searches}
                    size={size}
                />
            )}
            <span aria-live="polite" className="ph-no-capture sr-only" role="status">
                {announcement}
            </span>
        </div>
    );
};

export default SearchBar;
