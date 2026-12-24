"use client";

/**
 * A link back to the chat a chat came from, shown above a child's own thread: a
 * sub-agent run, a branch, a side chat, a continuation or a comparison column.
 *
 * The relation is the `threadRelationships` row. That read is owner-only, so a
 * viewer who was merely granted the child never learns the parent's id; the
 * parent's title then comes through `getThread`, which applies the parent's own
 * access rules (and answers a locked chat without a title). A missing title at
 * any step hides the breadcrumb.
 *
 * The row records a position on the parent's path, not a source message, so the
 * link opens the parent chat itself.
 */

import { useLingui } from "@lingui/react/macro";
import { useUnlockProof } from "@neore/client-runtime";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronLeftIcon } from "lucide-react";
import type { FC, MouseEvent } from "react";

import { useOpenChatClick } from "@/features/chat/split/use-open-chat";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";

import { useThreadPaneState } from "./use-thread-pane-state";

interface ParentChatBreadcrumbProps {
    className?: string;
    threadId: string | undefined;
}

const ParentChatBreadcrumb: FC<ParentChatBreadcrumbProps> = ({ className, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const openChat = useOpenChatClick();
    // The breadcrumb is not needed to draw the thread, so its reads wait until first paint has
    // settled and stay out of the first-paint query burst.
    const afterFirstPaint = useAfterFirstPaint();

    // Live reads: a one-shot read keeps a relation that arrived after the child opened hidden,
    // and a renamed parent's old title. The parent read stays a skipToken (no subscription)
    // until the relation names a parent, so only child chats pay for it.
    const { data: paneState } = useThreadPaneState(threadId, { enabled: afterFirstPaint });
    const relationship = paneState?.relationship;
    const parentThreadId = relationship?.parentThreadId;
    // A locked source (a branch inherits the lock) answers without a title until it is unlocked too.
    const unlockProof = useUnlockProof(parentThreadId);
    const { data: parent } = useQuery(crpc.chat.functions.getThread.queryOptions(parentThreadId ? { threadId: parentThreadId, unlockProof } : skipToken));
    const title = parentThreadId ? parent?.title : undefined;

    if (!parentThreadId || !title) {
        return null;
    }

    const labelFor = (): string => {
        switch (relationship?.branchType) {
            case "comparison": {
                return t`From ${title}`;
            }
            case "continuation": {
                return t`Continued from ${title}`;
            }
            case "side": {
                return t`Side chat of ${title}`;
            }
            case "subagent": {
                return title;
            }
            // A row written without a type is a branch.
            default: {
                return t`Branched from ${title}`;
            }
        }
    };
    const label = labelFor();

    const handleClick = (event: MouseEvent) => {
        // Shift and Alt are not placement keys: the browser keeps its own action (a new window, a download).
        if (event.shiftKey || event.altKey) {
            return;
        }

        event.preventDefault();
        openChat(parentThreadId, event, threadId);
    };

    return (
        <nav aria-label={t`Parent chat`} className={className}>
            <Tooltip>
                <TooltipTrigger
                    render={
                        // The link keeps its address for the browser's own menu; the click chooses the place (`useOpenChatClick`).
                        <Link
                            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex max-w-full items-center gap-1 rounded text-xs focus-visible:ring-2 focus-visible:outline-none"
                            onAuxClick={(event) => {
                                // Only the middle button places the chat.
                                if (event.button === 1) {
                                    handleClick(event);
                                }
                            }}
                            onClick={handleClick}
                            params={{ threadId: parentThreadId }}
                            to="/chat/$threadId"
                        />
                    }
                >
                    <ChevronLeftIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="max-w-[40ch] truncate">{label}</span>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
            </Tooltip>
        </nav>
    );
};

export default ParentChatBreadcrumb;
