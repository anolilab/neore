"use client";

import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import ThreadStatusIcon from "@/features/chat/thread-list/thread-status-icon";

import type { SplitLayout } from "./split-layout";
import { activeThreadIdOf, DEFAULT_PANE_PX } from "./split-layout";
import type { TabInfo } from "./tab-info";

interface PaneOverviewProps {
    info: Readonly<Record<string, TabInfo>>;
    layout: SplitLayout;
    onPick: (index: number) => void;
}

/**
 * Every pane of the scrolling strip at a glance, in order and in proportion to its width, also those scrolled out of view. Picking one
 * focuses it, which scrolls it into view.
 */
const PaneOverview: FC<PaneOverviewProps> = ({ info, layout, onPick }) => {
    const { t } = useLingui();

    return (
        <nav
            aria-label={t`Overview of the open panes`}
            className="border-border/50 flex h-9 shrink-0 items-center overflow-x-auto border-b px-2 pointer-coarse:h-12"
        >
            <ul className="flex w-full gap-1">
                {layout.panes.map((pane, index) => {
                    const threadId = activeThreadIdOf(pane);
                    const tab = info[threadId];
                    const isFocused = index === layout.focus;

                    return (
                        <li className="min-w-24" key={threadId} style={{ flexBasis: 0, flexGrow: pane.width ?? DEFAULT_PANE_PX }}>
                            <button
                                aria-current={isFocused ? "true" : undefined}
                                className={cn(
                                    "focus-visible:ring-ring flex h-6 w-full items-center gap-1.5 rounded-md border px-2 text-start text-xs focus-visible:ring-2 focus-visible:outline-none pointer-coarse:h-11",
                                    isFocused
                                        ? "bg-muted text-foreground border-foreground/40 font-medium"
                                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                                )}
                                onClick={() => onPick(index)}
                                type="button"
                            >
                                {tab?.status !== undefined && <ThreadStatusIcon status={tab.status} threadId={threadId} />}
                                <span className="min-w-0 truncate">{tab?.title ?? t`Chat`}</span>
                                {tab?.suffix !== undefined && <span className="shrink-0">{tab.suffix}</span>}
                                {tab?.status === "approval" && <span className="sr-only">{t`Waiting for your approval`}</span>}
                                {tab?.status === "question" && <span className="sr-only">{t`Waiting for your answer`}</span>}
                            </button>
                        </li>
                    );
                })}
            </ul>
        </nav>
    );
};

export default PaneOverview;
