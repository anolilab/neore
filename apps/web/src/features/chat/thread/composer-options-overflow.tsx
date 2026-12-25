"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/popover";
import cn from "@neore/ui/utils/cn";
import { Ellipsis } from "lucide-react";
import type { FC, ReactNode } from "react";

/** How full the context window is, from the meter's own thresholds: amber from 70%, red from 90%. */
export type ContextLevel = "critical" | "full" | "high" | "none";

interface ComposerOptionsOverflowProps {
    /** The context warning the button carries, set only where the meter itself sits inside the menu (a phone): elsewhere the meter in the row shows it. */
    contextLevel?: ContextLevel;
    /** The controls the menu holds, each with a key. One that does not apply is `false` or `undefined`, and with none left there is no button: the menu never opens empty. */
    items: ReadonlyArray<ReactNode>;
    /** The response language when this chat answers in another one than the person's default: the menu hides it, so the button says so. */
    languageName?: string;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    /** Whether the chat has a pinned goal: it runs on every message, and its control is in the menu. */
    pinnedGoal?: boolean;
}

/**
 * The composer toolbar's rarely used controls (the pinned goal, a side question, the response language, and on a phone the context
 * meter) behind one button. They are components with their own popovers, so the popup stays mounted while closed, as the header's
 * overflow does (`MobileHeaderActions`): the pinned goal's control keeps the goal chip's data cached while it is closed.
 * A state a person needs to see is marked on the button (a dot) and named in its accessible name.
 */
const ComposerOptionsOverflow: FC<ComposerOptionsOverflowProps> = ({ contextLevel = "none", items, languageName, onOpenChange, open, pinnedGoal = false }) => {
    const { t } = useLingui();
    const controls = items.filter(Boolean);

    if (controls.length === 0) {
        return null;
    }

    const title = t`Composer options`;
    const notes: string[] = [];

    switch (contextLevel) {
        case "critical": {
            notes.push(t`the context is nearly full`);
            break;
        }
        case "full": {
            notes.push(t`the context is full`);
            break;
        }
        case "high": {
            notes.push(t`the context is filling up`);
            break;
        }
        default: {
            break;
        }
    }

    if (pinnedGoal) {
        notes.push(t`a goal is pinned`);
    }

    if (languageName !== undefined) {
        notes.push(t`response language: ${languageName}`);
    }

    const isCritical = contextLevel === "critical" || contextLevel === "full";
    let dotColour = "bg-primary-text";

    if (isCritical) {
        dotColour = "bg-destructive";
    } else if (contextLevel === "high") {
        dotColour = "bg-warning-foreground";
    }

    return (
        <Popover onOpenChange={onOpenChange} open={open}>
            <PopoverTrigger
                aria-label={notes.length > 0 ? `${title}, ${notes.join(", ")}` : title}
                className="text-muted-foreground hover:bg-surface-row-hover dark:hover:bg-surface-row-hover hover:text-foreground focus-visible:ring-ring relative flex size-7 shrink-0 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:outline-hidden max-sm:size-11"
                type="button"
            >
                <Ellipsis aria-hidden="true" className={cn("size-4 max-sm:size-5", isCritical && "text-destructive")} />
                {/* In forced-colors mode the dot is drawn in the system text colour, so the mark stays visible when the amber and red are replaced. */}
                {notes.length > 0 && (
                    <span
                        aria-hidden="true"
                        className={cn(
                            "absolute top-1 right-1 size-1.5 rounded-full forced-colors:bg-[CanvasText] max-sm:top-2 max-sm:right-2 max-sm:size-2",
                            dotColour,
                        )}
                    />
                )}
            </PopoverTrigger>
            <PopoverContent
                align="end"
                aria-label={title}
                className="max-h-(--available-height) w-auto max-w-[calc(100vw-1rem)] flex-row flex-wrap items-center gap-1 overflow-y-auto p-1.5 max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11"
                keepMounted
                side="top"
            >
                {controls}
            </PopoverContent>
        </Popover>
    );
};

export default ComposerOptionsOverflow;
