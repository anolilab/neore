import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import { useSharedView } from "@/features/chat/shared/use-shared-threads";

import { selectSearchType, useThreadListUIStore } from "./stores/thread-list-ui-store";

const ITEM =
    "focus-visible:ring-ring h-7 rounded-lg any-pointer-coarse:min-h-11 border border-transparent px-2.5 text-[13px] font-medium whitespace-nowrap focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Threads | Messages: what the search field looks in. It sets the thread list's `searchType`. The Shared view searches titles and
 * owners only, so Messages is off there and Threads shows as the pressed one, whatever Mine was left on.
 */
const SearchTypeSwitch: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    const { isShared } = useSharedView();
    const storedType = useThreadListUIStore(selectSearchType);
    const setSearchType = useThreadListUIStore((state) => state.setSearchType);
    const searchType = isShared ? "threads" : storedType;
    const items = [
        { label: t`Threads`, value: "threads" as const },
        { label: t`Messages`, value: "messages" as const },
    ];

    return (
        <div
            aria-label={t`Search in`}
            className={cn("bg-surface-well text-muted-foreground flex shrink-0 items-center gap-0.5 rounded-[10px] p-0.5", className)}
            role="group"
        >
            {items.map(({ label, value }) => {
                const isPressed = searchType === value;

                return (
                    <button
                        aria-pressed={isPressed}
                        className={cn(
                            ITEM,
                            className && "flex-1",
                            isPressed ? "bg-surface-row-active border-surface-edge text-foreground" : "hover:text-foreground",
                        )}
                        disabled={isShared && value === "messages"}
                        key={value}
                        onClick={() => {
                            // The Shared view shows Threads whatever Mine holds: a press must not overwrite what Mine searches.
                            if (isShared) {
                                return;
                            }

                            setSearchType(value);
                        }}
                        type="button"
                    >
                        {label}
                    </button>
                );
            })}
        </div>
    );
};

export default SearchTypeSwitch;
