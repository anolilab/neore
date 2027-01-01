import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ClockCounterClockwiseIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import type { RecentSearchesControl } from "@/features/chat/thread-list/hooks/use-recent-searches";

/** The past searches as a plain list, on the phone's search screen: a tap runs one again. */
const PastSearches: FC<{ onPick: (query: string) => void; recent: RecentSearchesControl }> = ({ onPick, recent }) => {
    const { t } = useLingui();

    if (recent.searches.length === 0) {
        return null;
    }

    return (
        // Typed by the person, so kept out of analytics.
        <section className="ph-no-capture mt-4">
            <div className="flex items-center justify-between ps-3">
                <h3 className="text-muted-foreground text-sm font-medium">{t`Recent searches`}</h3>
                <Button className="text-muted-foreground h-11 px-3 text-sm" onClick={recent.onClear} size="sm" variant="ghost">
                    {t`Clear all`}
                </Button>
            </div>
            <ul>
                {recent.searches.map((search) => {
                    const { query } = search;

                    return (
                        <li className="flex items-center" key={query}>
                            <button
                                className="focus-visible:ring-ring flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-[10px] px-3 text-start text-base outline-none focus-visible:ring-2"
                                onClick={() => onPick(query)}
                                type="button"
                            >
                                <ClockCounterClockwiseIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                                <span className="truncate">{query}</span>
                            </button>
                            <Button
                                aria-label={t`Remove "${query}" from recent searches`}
                                className="text-muted-foreground size-11 shrink-0"
                                onClick={() => recent.onRemove(search)}
                                size="icon"
                                variant="ghost"
                            >
                                <XIcon aria-hidden="true" className="size-3.5" />
                            </Button>
                        </li>
                    );
                })}
            </ul>
        </section>
    );
};

export default PastSearches;
