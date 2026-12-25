import { useLingui } from "@lingui/react/macro";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { AlarmClock, Archive, CircleAlert, MessagesSquare, Users } from "lucide-react";
import type { FC, MouseEvent } from "react";
import { useEffect } from "react";

import { SECTION_BAR_ATTRIBUTE } from "@/features/chat/shared/focus-handoff";
import { useSharedView } from "@/features/chat/shared/use-shared-threads";

import type { SectionKey } from "./lib/section-filter";
import { nextSectionFilter, SECTION_KEYS } from "./lib/section-filter";
import { selectSearchQuery, selectSectionCounts, selectSectionFilter, useThreadListUIStore } from "./stores/thread-list-ui-store";

/** What the bar offers: the sections of the person's own chats, and the chats other people shared with them, which are a list of their own. */
type BarKey = SectionKey | "shared";

const SECTION_ICONS: Record<BarKey, FC<{ "aria-hidden"?: boolean; className?: string }>> = {
    active: MessagesSquare,
    archived: Archive,
    needsYou: CircleAlert,
    shared: Users,
    snoozed: AlarmClock,
};

/** Sections that only show while something is in them (or while the filter still names them). */
const HIDDEN_WHEN_EMPTY: ReadonlySet<SectionKey> = new Set<SectionKey>(["needsYou", "snoozed"]);

/**
 * Which sections of the thread list show. A click shows only that section; a shift-click adds it to, or takes it out of, the
 * shown ones (the bar never ends up with none). The counts are the loaded rows, published by the list. Hidden while a search
 * is typed, as a search looks through every thread.
 *
 * Shared sits beside them once somebody has shared a chat. It is another list, so it is chosen alone, and it stays in reach during a
 * search: the same words then look through that list instead.
 */
const SectionBar: FC = () => {
    const { t } = useLingui();
    const filter = useThreadListUIStore(selectSectionFilter);
    const ownCounts = useThreadListUIStore(selectSectionCounts);
    const searchQuery = useThreadListUIStore(selectSearchQuery);
    const setSectionFilter = useThreadListUIStore((state) => state.setSectionFilter);
    const exitSelectionMode = useThreadListUIStore((state) => state.exitSelectionMode);
    const { count: sharedCount, isOffered: hasShared, isShared, setShared } = useSharedView();
    const isSearching = searchQuery.trim() !== "";

    // The saved choice is read after mount, so the server render and the first client render agree.
    useEffect(() => {
        void useThreadListUIStore.persist.rehydrate();
    }, []);

    if (isSearching && !hasShared) {
        return null;
    }

    const labels: Record<BarKey, string> = {
        active: t`Active`,
        archived: t`Archived`,
        needsYou: t`Needs you`,
        shared: t`Shared`,
        snoozed: t`Snoozed`,
    };

    // The own list publishes its counts while it is on screen. Behind Shared nothing keeps them current, so they are not known.
    const countOf = (key: BarKey): number | undefined => {
        if (key === "shared") {
            // No row yet (the read is out, failed or was cut short) is not "0".
            return sharedCount > 0 ? sharedCount : undefined;
        }

        return isShared ? undefined : ownCounts[key];
    };

    const ownKeys = isSearching
        ? (["active"] as const)
        : SECTION_KEYS.filter((key) => !HIDDEN_WHEN_EMPTY.has(key) || (countOf(key) ?? 0) > 0 || (!isShared && filter.includes(key)));
    // Shared follows Active: the two lists first, then the parts of the person's own.
    const keys: BarKey[] = hasShared ? ["active", "shared", ...ownKeys.filter((key) => key !== "active")] : [...ownKeys];

    const handleClick = (key: BarKey, event: MouseEvent) => {
        if (key === "shared") {
            // A selection made in one list would stay selected, unseen, in the other, and bulk delete acts on all of it.
            exitSelectionMode();
            setShared(true);

            return;
        }

        if (isShared) {
            exitSelectionMode();
            setShared(false);

            // Coming back from the other list there is nothing on screen to add a section to. A search keeps the saved sections.
            if (!isSearching) {
                // Opened even if it is the section shown before Shared: the person asks to see it again.
                setSectionFilter([key], [key]);
            }

            return;
        }

        if (!isSearching) {
            setSectionFilter(nextSectionFilter(filter, key, event.shiftKey));
        }
    };

    const isKeyPressed = (key: BarKey): boolean => {
        if (key === "shared" || isShared) {
            return key === "shared" && isShared;
        }

        return isSearching || filter.includes(key);
    };

    return (
        <TooltipProvider>
            <div
                {...{ [SECTION_BAR_ATTRIBUTE]: "" }}
                aria-label={t`Thread sections (shift-click to show several)`}
                className="surface-well flex gap-0.5 rounded-[11px] p-[3px]"
                role="group"
            >
                {keys.map((key) => {
                    const Icon = SECTION_ICONS[key];
                    const label = labels[key];
                    const count = countOf(key);
                    const isPressed = isKeyPressed(key);

                    return (
                        <Tooltip key={key}>
                            <TooltipTrigger
                                render={
                                    // The button is its own container: the name shows inline only where the longest one fits uncut (two sections fit theirs, three do not).
                                    <button
                                        aria-label={count === undefined ? label : t`${label}, ${count}`}
                                        aria-pressed={isPressed}
                                        className={cn(
                                            "@container/section text-muted-foreground hover:text-foreground focus-visible:ring-ring any-pointer-coarse:min-h-11 flex h-[30px] min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium tabular-nums focus-visible:ring-2 focus-visible:outline-none",
                                            isPressed && "bg-surface-row-active surface-hairline text-foreground",
                                        )}
                                        onClick={(event) => handleClick(key, event)}
                                        type="button"
                                    >
                                        <Icon aria-hidden className="size-3.5 shrink-0" />
                                        <span aria-hidden="true" className="hidden truncate @min-[6rem]/section:inline">
                                            {label}
                                        </span>
                                        {/* A space between the name and the number: axe reads the visible text against the aria-label ("Active, 6"), minus punctuation. */}
                                        {count !== undefined && count > 0 && (
                                            <>
                                                {" "}
                                                <span className={cn(key === "needsYou" && "text-attention")}>{count}</span>
                                            </>
                                        )}
                                    </button>
                                }
                            />
                            <TooltipContent>{label}</TooltipContent>
                        </Tooltip>
                    );
                })}
            </div>
        </TooltipProvider>
    );
};

export default SectionBar;
