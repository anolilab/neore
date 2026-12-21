import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { Search, X } from "lucide-react";
import type { FC } from "react";
import { useRef } from "react";

interface SearchBarProperties {
    /** The keys that focus the field, as printed ("Ctrl Shift F"); shown while the field is empty. Empty or absent: no hint. */
    hint?: string;
    /** The Shared view: the field narrows the shared rows by title and owner, whatever search type the Mine list has. */
    isShared?: boolean;
    onSearchQueryChange: (query: string) => void;
    searchQuery: string;
    searchType: "threads" | "messages";
    /** `bar` is the window's top bar; `sheet` is the phone sidebar's, whose text is 16px so a focus does not zoom the page. */
    size?: "bar" | "sheet";
}

/**
 * The one search field of the chat shell: the top bar's on a computer, the sidebar sheet's on a phone. It writes the thread list's
 * `searchQuery`; the list below shows the results. The input carries `data-search-input` for the Focus Search shortcut.
 */
const SearchBar: FC<SearchBarProperties> = ({ hint = "", isShared = false, onSearchQueryChange, searchQuery, searchType, size = "bar" }) => {
    const { t } = useLingui();
    const inputReference = useRef<HTMLInputElement>(null);
    let searchLabel = searchType === "threads" ? t`Search thread titles and summaries` : t`Search message content`;
    let searchPlaceholder = searchType === "threads" ? t`Search chats` : t`Search message content...`;

    if (isShared) {
        searchLabel = t`Search shared chats by title or owner`;
        searchPlaceholder = t`Search shared chats...`;
    }

    return (
        <div
            className={cn(
                "border-input bg-card text-muted-foreground focus-within:outline-ring flex min-w-0 items-center gap-2 rounded-[10px] border ps-2.5 pe-1.5 focus-within:outline-2 focus-within:outline-offset-1",
                // A bar field takes the width its row leaves; a sheet field is a column item, where `flex-1` would also set its height to nothing.
                size === "bar" ? "h-8 flex-1" : "h-10 w-full shrink-0",
            )}
            data-search-field=""
        >
            <Search aria-hidden="true" className="size-4 shrink-0" />
            <input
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
                }}
                placeholder={searchPlaceholder}
                ref={inputReference}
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
                    <X aria-hidden="true" className="size-3" />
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
};

export default SearchBar;
