import { useLingui } from "@lingui/react/macro";
import type { RecentSearch } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { XIcon } from "@phosphor-icons/react";
import type { FC, KeyboardEvent, MouseEvent } from "react";
import { useEffect, useRef } from "react";

interface RecentSearchesListProperties {
    /** The option the arrow keys selected, which Delete removes; -1 for none. The pointer only shades a row. */
    activeIndex: number;
    /** Prefix of the ids the field names: `<baseId>-list`, `-hint` and `-option-<index>`. */
    baseId: string;
    onClear: () => void;
    /** Escape on the one control here that takes focus. */
    onEscape: () => void;
    onPick: (search: RecentSearch) => void;
    onRemove: (search: RecentSearch) => void;
    searches: ReadonlyArray<RecentSearch>;
    size: "bar" | "sheet";
}

/** A press on the list must not take the focus from the field: losing it would close the list before the click lands. */
const keepFieldFocus = (event: MouseEvent): void => {
    event.preventDefault();
};

/**
 * The past searches under an empty search field: the listbox its combobox drives. An option may hold no button of its own, so the
 * remove buttons are a column beside the listbox, one per row; keys reach them as Delete in the field, so they are no tab stops.
 */
const RecentSearchesList: FC<RecentSearchesListProperties> = ({ activeIndex, baseId, onClear, onEscape, onPick, onRemove, searches, size }) => {
    const { t } = useLingui();
    const listReference = useRef<HTMLDivElement>(null);

    useEffect(() => {
        listReference.current?.children[activeIndex]?.scrollIntoView({ block: "nearest" });
    }, [activeIndex]);

    const rowHeight = size === "bar" ? "h-8 any-pointer-coarse:h-11" : "h-11";

    return (
        <div
            // Typed by the person, so kept out of analytics.
            className="bg-popover text-popover-foreground surface-edge ph-no-capture absolute inset-x-0 top-full z-50 mt-2 flex max-h-[min(26rem,70dvh)] flex-col rounded-xl p-1"
            onMouseDown={keepFieldFocus}
            role="presentation"
        >
            <div className="flex shrink-0 items-center justify-between gap-2 ps-2">
                <span className="text-muted-foreground truncate text-xs font-medium" id={`${baseId}-label`}>
                    {t`Recent searches`}
                </span>
                <Button
                    className="text-muted-foreground hover:text-foreground h-7 shrink-0 px-2 text-xs any-pointer-coarse:h-11 any-pointer-coarse:px-4"
                    onClick={onClear}
                    onKeyDown={(event: KeyboardEvent) => {
                        if (event.key !== "Escape") {
                            return;
                        }

                        event.preventDefault();
                        event.stopPropagation();
                        onEscape();
                    }}
                    size="sm"
                    variant="ghost"
                >
                    {t`Clear all`}
                </Button>
            </div>
            <div className="relative min-h-0 overflow-y-auto overscroll-contain">
                <div aria-labelledby={`${baseId}-label`} className="flex flex-col" id={`${baseId}-list`} ref={listReference} role="listbox">
                    {searches.map((search, index) => (
                        <button
                            aria-selected={index === activeIndex}
                            className={cn(
                                "flex w-full shrink-0 items-center gap-2 rounded-lg ps-2 pe-10 text-start any-pointer-coarse:pe-12",
                                rowHeight,
                                size === "bar" ? "text-sm" : "text-base",
                                index === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                            )}
                            id={`${baseId}-option-${index}`}
                            key={`${search.type}:${search.query}`}
                            onClick={() => {
                                onPick(search);
                            }}
                            role="option"
                            tabIndex={-1}
                            type="button"
                        >
                            <span className="min-w-0 flex-1 truncate">{search.query}</span>
                            {search.type === "messages" && <span className="text-muted-foreground shrink-0 text-xs">{t`Messages`}</span>}
                        </button>
                    ))}
                </div>
                <div className="absolute end-0 top-0 flex flex-col">
                    {searches.map((search) => {
                        const { query } = search;

                        return (
                            <div className={cn("flex items-center pe-0.5 any-pointer-coarse:pe-0", rowHeight)} key={`${search.type}:${query}`}>
                                <Button
                                    aria-label={
                                        search.type === "messages"
                                            ? t`Remove "${query}" in messages from recent searches`
                                            : t`Remove "${query}" from recent searches`
                                    }
                                    className="text-muted-foreground hover:text-foreground size-6 p-0 any-pointer-coarse:size-11"
                                    onClick={() => {
                                        onRemove(search);
                                    }}
                                    size="icon"
                                    tabIndex={-1}
                                    variant="ghost"
                                >
                                    <XIcon aria-hidden="true" className="size-3" />
                                </Button>
                            </div>
                        );
                    })}
                </div>
            </div>
            <p className="text-muted-foreground shrink-0 px-2 pt-1 pb-1.5 text-xs pointer-coarse:sr-only" id={`${baseId}-hint`}>
                {t`Press Delete to remove a search`}
            </p>
        </div>
    );
};

export default RecentSearchesList;
