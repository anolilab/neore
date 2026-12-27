"use client";

import { useLingui } from "@lingui/react/macro";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, CheckIcon, CrosshairIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import type { FC, KeyboardEvent, MouseEvent } from "react";
import { useLayoutEffect, useRef } from "react";

import TooltipIconButton from "@/features/chat/components/tooltip-icon-button";
import ThreadStatusIcon from "@/features/chat/thread-list/thread-status-icon";

import type { SplitPane } from "./split-layout";
import type { TabInfo } from "./tab-info";
import { useChatHasDraft } from "./use-chat-has-draft";

interface TabProps {
    /** False for the only tab of the only pane: closing it would close nothing. */
    canClose: boolean;
    /** How many tabs the pane has, for the close button's name. */
    count: number;
    id: string;
    info: TabInfo;
    isActive: boolean;
    isFocused: boolean;
    onActivate: (viaKeyboard: boolean) => void;
    onClose: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
    panelId: string;
    /** 1-based place of the tab in its pane. */
    position: number;
    threadId: string;
}

/** Scrolls the strip (and nothing else: `scrollIntoView` would move the split container too) until the tab is fully in it. */
const revealTab = (strip: HTMLElement | null | undefined, tab: HTMLElement | null | undefined): void => {
    if (!strip || !tab) {
        return;
    }

    const { left: from, right: to } = strip.getBoundingClientRect();
    const { left, right } = tab.getBoundingClientRect();

    // The strip is the element to move: scrolling is a property of it.
    /* eslint-disable no-param-reassign */
    if (left < from) {
        strip.scrollLeft += left - from;
    } else if (right > to) {
        strip.scrollLeft += right - to;
    }
    /* eslint-enable no-param-reassign */
};

const Tab: FC<TabProps> = ({ canClose, count, id, info, isActive, isFocused, onActivate, onClose, onKeyDown, panelId, position, threadId }) => {
    const { t } = useLingui();
    const hasDraft = useChatHasDraft(threadId);
    const ref = useRef<HTMLDivElement>(null);

    // The strip scrolls sideways: the tab in use is never out of sight. Only the strip scrolls (`scrollIntoView` would also scroll
    // the split container); a title that changes moves the tabs after it, so it runs again then.
    useLayoutEffect(() => {
        if (isActive) {
            revealTab(ref.current?.parentElement, ref.current);
        }
    }, [isActive, info.title, info.suffix]);

    // A middle click closes the tab, as in a browser; the press itself would otherwise start an autoscroll.
    const closeOnMiddle = (event: MouseEvent) => {
        if (event.button !== 1) {
            return;
        }

        event.preventDefault();
        onClose();
    };

    return (
        <div
            className={cn(
                "group/tab relative flex h-7 min-w-24 max-w-[220px] shrink-0 snap-start items-center rounded-lg pointer-coarse:h-10",
                // The active tab is a filled pill, as the single chat's tabs and the rail's current item are: one indicator, no underline.
                isActive ? "bg-card text-foreground" : "text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                isActive && !isFocused && "text-muted-foreground",
            )}
            onAuxClick={closeOnMiddle}
            onMouseDown={(event) => {
                if (event.button === 1) {
                    event.preventDefault();
                }
            }}
            ref={ref}
            role="presentation"
        >
            <button
                aria-controls={panelId}
                aria-describedby={[info.status !== undefined && `${id}-status`, hasDraft && `${id}-draft`].filter(Boolean).join(" ") || undefined}
                aria-label={info.suffix ? `${info.title} ${info.suffix}` : info.title}
                aria-selected={isActive}
                className="focus-visible:ring-ring flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg ps-3 pe-1 text-start text-sm font-medium focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                data-tab-thread-id={threadId}
                id={id}
                // `detail` is 0 for a click made by Enter or Space.
                onClick={(event) => onActivate(event.detail === 0)}
                onKeyDown={onKeyDown}
                role="tab"
                tabIndex={isActive ? 0 : -1}
                type="button"
            >
                {info.status !== undefined && (
                    <span className="flex shrink-0 items-center" id={`${id}-status`}>
                        <ThreadStatusIcon status={info.status} threadId={threadId} />
                        {/* The icon of a chat that needs the person is silent; the sidebar prints the same words beside it. */}
                        {info.status === "approval" && <span className="sr-only">{t`Waiting for your approval`}</span>}
                        {info.status === "question" && <span className="sr-only">{t`Waiting for your answer`}</span>}
                    </span>
                )}
                {hasDraft && <span aria-hidden="true" className="border-muted-foreground size-2 shrink-0 rounded-full border-[1.5px] border-dashed" />}
                <span className="min-w-0 truncate">{info.title}</span>
                {/* Outside the truncated title: the suffix is what tells two tabs apart. */}
                {info.suffix && <span className="shrink-0 font-normal">{info.suffix}</span>}
                {hasDraft && (
                    <span className="sr-only" id={`${id}-draft`}>
                        {t`Unsent draft`}
                    </span>
                )}
            </button>
            {/* Beside the tab button, not inside or over it: a tab may not hold a control. 24px, hidden until hover on a tab that is not active. */}
            {canClose && (
                <button
                    // Tabs may share a title: the place tells their buttons apart.
                    aria-label={t`Close tab ${position} of ${count}: ${info.title}`}
                    className={cn(
                        "hover:bg-accent focus-visible:ring-ring me-1 flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none pointer-coarse:size-8",
                        !isActive && "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
                    )}
                    onClick={onClose}
                    tabIndex={-1}
                    type="button"
                >
                    <XIcon aria-hidden="true" className="size-3.5" />
                </button>
            )}
        </div>
    );
};

interface PaneTabStripProps {
    /** Receives the element the focused pane's chat actions are drawn into, between the "+" and the pane's own buttons. */
    actionsSlotRef?: (element: HTMLDivElement | null) => void;
    canClosePane: boolean;
    info: Record<string, TabInfo>;
    isFocused: boolean;
    onActivateTab: (tab: number, viaKeyboard?: boolean) => void;
    onClosePane: () => void;
    onCloseTab: (tab: number) => void;
    onFocusComposer: () => void;
    onNewChat: () => void;
    pane: SplitPane;
    paneKey: string;
    /** The id of the element the pane shows its active chat in; the active tab controls it. */
    panelId: string;
}

/**
 * The top of a split pane: its tabs, a menu with all of them, a "+" for a new chat, and the pane's own focus and close buttons.
 * A tab is a button that activates it; the close button beside it closes it. Arrow keys move between tabs and Enter or Space
 * activates one (focus on a tab does not mount its chat), Delete closes it.
 */
const PaneTabStrip: FC<PaneTabStripProps> = ({
    actionsSlotRef,
    canClosePane,
    info,
    isFocused,
    onActivateTab,
    onClosePane,
    onCloseTab,
    onFocusComposer,
    onNewChat,
    pane,
    panelId,
    paneKey,
}) => {
    const { t } = useLingui();
    const listRef = useRef<HTMLDivElement>(null);
    const title = info[pane.tabs[pane.active] as string]?.title ?? t`Chat`;

    // The strip scrolls sideways: when the pane is resized the selected tab may no longer fit, so it is brought back into view.
    useLayoutEffect(() => {
        const strip = listRef.current;

        if (!strip || typeof ResizeObserver === "undefined") {
            return undefined;
        }

        const observer = new ResizeObserver(() => {
            // Keyboard focus on another tab keeps that tab in view; otherwise the selected one stays in view.
            const focused = strip.contains(document.activeElement) ? document.activeElement?.closest<HTMLElement>('[role="tab"]') : null;

            revealTab(strip, (focused ?? strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.parentElement);
        });

        observer.observe(strip);

        return () => observer.disconnect();
    }, []);

    // Arrow keys move focus between tabs (activating one would mount its chat), Delete closes the focused one.
    const onTabKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        // A chord (the tab shortcuts, a browser's or the system's) is not this strip's key: leave it to its own handler.
        if (event.ctrlKey || event.altKey || event.metaKey) {
            return;
        }

        const tabs = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
        const at = tabs.indexOf(event.currentTarget);
        const isRtl = getComputedStyle(event.currentTarget).direction === "rtl";
        const next = { ArrowLeft: isRtl ? at + 1 : at - 1, ArrowRight: isRtl ? at - 1 : at + 1, End: tabs.length - 1, Home: 0 }[event.key];

        if (event.key === "Delete") {
            event.preventDefault();
            onCloseTab(at);
        } else if (next !== undefined) {
            event.preventDefault();
            tabs[(next + tabs.length) % tabs.length]?.focus();
        }
    };

    return (
        <div
            className={cn("bg-muted/60 flex h-(--header-height) shrink-0 items-center gap-0.5 py-1 ps-1 pe-2 pointer-coarse:h-11", isFocused && "bg-muted")}
            data-chrome=""
            data-pane-strip=""
        >
            {/* The scrollbar of a strip that overflows would sit on the tabs: the strip scrolls without drawing one. */}
            <div
                className="flex min-w-0 snap-x snap-proximity [scrollbar-width:none] items-center overflow-x-auto overscroll-x-contain [&::-webkit-scrollbar]:hidden"
                data-tab-list=""
                ref={listRef}
            >
                {/* Owns the tabs by id, so the close buttons can sit beside them and still be reachable by name. */}
                <div aria-label={t`Open chats`} aria-owns={pane.tabs.map((threadId) => `${paneKey}-tab-${threadId}`).join(" ")} role="tablist" />
                {pane.tabs.map((threadId, index) => (
                    <Tab
                        canClose={canClosePane || pane.tabs.length > 1}
                        count={pane.tabs.length}
                        id={`${paneKey}-tab-${threadId}`}
                        info={info[threadId] ?? { title: t`Chat` }}
                        isActive={index === pane.active}
                        isFocused={isFocused}
                        key={threadId}
                        onActivate={(viaKeyboard) => onActivateTab(index, viaKeyboard)}
                        onClose={() => onCloseTab(index)}
                        onKeyDown={onTabKeyDown}
                        panelId={panelId}
                        position={index + 1}
                        threadId={threadId}
                    />
                ))}
            </div>
            <div className="flex h-7 shrink-0 items-center pointer-coarse:h-10">
                <TooltipIconButton
                    className="transition-none pointer-coarse:size-11"
                    onClick={onNewChat}
                    tooltip={t`New chat: opens the new-chat view, and the chat becomes a tab once sent`}
                >
                    <PlusIcon aria-hidden="true" className="size-4" />
                </TooltipIconButton>
                <DropdownMenu>
                    <DropdownMenuTrigger
                        render={
                            <TooltipIconButton className="transition-none pointer-coarse:size-11" tooltip={t`All chats in this pane`}>
                                <CaretDownIcon aria-hidden="true" className="size-4" />
                            </TooltipIconButton>
                        }
                    />
                    <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-1rem)]">
                        {pane.tabs.map((threadId, index) => {
                            const tab = info[threadId];

                            return (
                                <DropdownMenuItem key={threadId} onClick={() => onActivateTab(index)}>
                                    <span className="min-w-0 flex-1 truncate">{tab?.suffix ? `${tab.title} ${tab.suffix}` : (tab?.title ?? t`Chat`)}</span>
                                    {index === pane.active && <CheckIcon aria-hidden={false} aria-label={t`Current chat`} role="img" />}
                                </DropdownMenuItem>
                            );
                        })}
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
            <div className="flex-1" />
            {/* The focused pane's chat actions (share, details, more) are drawn here, so the strip is the pane's header. */}
            <div className="flex h-7 shrink-0 items-center pointer-coarse:h-10" ref={actionsSlotRef} />
            <div className="flex h-7 shrink-0 items-center pointer-coarse:h-10">
                <TooltipIconButton
                    aria-pressed={isFocused}
                    className="transition-none pointer-coarse:size-11"
                    data-pane-focus=""
                    onClick={onFocusComposer}
                    tooltip={t`Focus chat: ${title}`}
                >
                    <CrosshairIcon aria-hidden="true" className="size-4" />
                </TooltipIconButton>
                {canClosePane && (
                    <TooltipIconButton className="transition-none pointer-coarse:size-11" onClick={onClosePane} tooltip={t`Close pane: ${title}`}>
                        <XIcon aria-hidden="true" className="size-4" />
                    </TooltipIconButton>
                )}
            </div>
        </div>
    );
};

export default PaneTabStrip;
