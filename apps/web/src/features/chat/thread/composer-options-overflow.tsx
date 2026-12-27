"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/popover";
import cn from "@neore/ui/utils/cn";
import { SlidersHorizontalIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useMemo, useRef } from "react";

import { ComposerMenuContext } from "./composer-menu-context";

/** How full the context window is, from the meter's own thresholds: amber from 70%, red from 90%. */
export type ContextLevel = "critical" | "full" | "high" | "none";

interface ComposerOptionsOverflowProps {
    /** How full the context is: the meter sits inside the menu, so the button carries its warning. */
    contextLevel?: ContextLevel;
    /** The controls the menu holds, each with a key. One that does not apply is `false` or `undefined`, and with none left there is no button: the menu never opens empty. */
    items: ReadonlyArray<ReactNode>;
    /** The response language when this chat answers in another one than the person's default: the menu hides it, so the button says so. */
    languageName?: string;
    /** Settings in the menu that are not at their default: the menu hides them, so the button says so. */
    note?: string;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    /** Whether the chat has a pinned goal: it runs on every message, and its control is in the menu. */
    pinnedGoal?: boolean;
}

/**
 * The composer's rarely used controls (Auto, the pinned goal, a side question, the response language, the context meter, where a
 * new chat runs, the finer media settings) behind one button, one under the other. They are components with their own popovers, so the popup stays mounted while closed, as the header's
 * overflow does (`MobileHeaderActions`): the pinned goal's control keeps the goal chip's data cached while it is closed.
 * A state a person needs to see is marked on the button (a dot) and named in its accessible name.
 */
const ComposerOptionsOverflow: FC<ComposerOptionsOverflowProps> = ({
    contextLevel = "none",
    items,
    languageName,
    note,
    onOpenChange,
    open,
    pinnedGoal = false,
}) => {
    const { t } = useLingui();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const menu = useMemo(() => {
        return { close: () => onOpenChange(false), trigger: triggerRef };
    }, [onOpenChange]);
    const controls = items.filter(Boolean);

    if (controls.length === 0) {
        return null;
    }

    const title = t`More options`;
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

    if (note !== undefined) {
        notes.push(note);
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
                className="text-muted-foreground hover:bg-surface-row-hover dark:hover:bg-surface-row-hover hover:text-foreground focus-visible:ring-ring relative flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full px-2.5 text-xs font-medium focus-visible:ring-2 focus-visible:outline-hidden max-sm:size-11"
                ref={triggerRef}
                type="button"
            >
                <SlidersHorizontalIcon aria-hidden="true" className={cn("size-3.5 max-sm:size-4", isCritical && "text-destructive")} />
                <span className="@max-[40rem]/strip:sr-only">{title}</span>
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
                className="max-h-(--available-height) w-72 max-w-[calc(100vw-1rem)] flex-col items-stretch gap-0.5 overflow-y-auto p-1.5"
                keepMounted
                side="top"
            >
                <ComposerMenuContext value={menu}>{controls}</ComposerMenuContext>
            </PopoverContent>
        </Popover>
    );
};

export default ComposerOptionsOverflow;
