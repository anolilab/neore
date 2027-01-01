"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/popover";
import { SlidersHorizontalIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useMemo, useRef } from "react";

import { ComposerMenuContext } from "./composer-menu-context";

interface ComposerOptionsOverflowProps {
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
 * A state a person needs to see is marked on the button (a dot) and named in its accessible name. A context that is filling up
 * is not one of them: its meter then stands beside the button (`ComposerTrailingControls`) and says it there.
 */
const ComposerOptionsOverflow: FC<ComposerOptionsOverflowProps> = ({ items, languageName, note, onOpenChange, open, pinnedGoal = false }) => {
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

    if (pinnedGoal) {
        notes.push(t`a goal is pinned`);
    }

    if (note !== undefined) {
        notes.push(note);
    }

    if (languageName !== undefined) {
        notes.push(t`response language: ${languageName}`);
    }

    return (
        <Popover onOpenChange={onOpenChange} open={open}>
            <PopoverTrigger
                aria-label={notes.length > 0 ? `${title}, ${notes.join(", ")}` : title}
                className="text-muted-foreground hover:bg-surface-row-hover dark:hover:bg-surface-row-hover hover:text-foreground focus-visible:ring-ring relative flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full px-2.5 text-xs font-medium focus-visible:ring-2 focus-visible:outline-hidden max-sm:size-11"
                ref={triggerRef}
                type="button"
            >
                <SlidersHorizontalIcon aria-hidden="true" className="size-3.5 max-sm:size-4" />
                <span className="@max-[40rem]/strip:sr-only">{title}</span>
                {/* In forced-colors mode the dot is drawn in the system text colour, so the mark stays visible when its own colour is replaced. */}
                {notes.length > 0 && (
                    <span
                        aria-hidden="true"
                        className="bg-primary-text absolute top-1 right-1 size-1.5 rounded-full max-sm:top-2 max-sm:right-2 max-sm:size-2 forced-colors:bg-[CanvasText]"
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
