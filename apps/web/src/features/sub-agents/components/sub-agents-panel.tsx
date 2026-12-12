"use client";

/**
 * The sub-agents a chat started, in one panel above its composer: what is running, what waits for its owner, and how the
 * runs nest. A row opens the run's own thread; Stop ends a live run. Workers are not listed here: their list shows them.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bot, ChevronDownIcon, ChevronRightIcon, SquareIcon } from "lucide-react";
import type { FC } from "react";
import { useState } from "react";

import { useOpenChatClick } from "@/features/chat/split/use-open-chat";
import type { PanelRun, PanelRunState } from "@/features/sub-agents/lib/panel-rows";
import { buildPanelRows, countActiveRuns, isRunActive } from "@/features/sub-agents/lib/panel-rows";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface PanelRowProps {
    indent: 0 | 1;
    openChat: ReturnType<typeof useOpenChatClick>;
    rootThreadId: string;
    run: PanelRun;
    statusLabel: string;
}

const PanelRowItem: FC<PanelRowProps> = ({ indent, openChat, rootThreadId, run, statusLabel }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const stop = useMutation(
        crpc.sub_agents.functions.cancelRun.mutationOptions({
            onError: (error: unknown) => showError(error instanceof Error ? error : t`Could not stop the sub-agent.`),
        }),
    );
    const { childThreadId, name } = run;

    return (
        <li className={`flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${indent === 1 ? "ml-6" : ""}`}>
            <Bot aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
            {childThreadId === null ? (
                <span className="min-w-0 flex-1 truncate">{name}</span>
            ) : (
                // The link keeps its address for the browser's own menu; the click chooses the place (`useOpenChatClick`).
                <Link
                    className="min-w-0 flex-1 truncate underline-offset-4 hover:underline"
                    onAuxClick={(event) => {
                        // Only the middle button places the chat; with Shift or Alt held the browser keeps its own action.
                        if (event.button !== 1 || event.shiftKey || event.altKey) {
                            return;
                        }

                        event.preventDefault();
                        openChat(childThreadId, event, rootThreadId);
                    }}
                    onClick={(event) => {
                        // Shift and Alt are not placement keys: the browser keeps its own action (a new window, a download).
                        if (event.shiftKey || event.altKey) {
                            return;
                        }

                        event.preventDefault();
                        openChat(childThreadId, event, rootThreadId);
                    }}
                    params={{ threadId: childThreadId }}
                    to="/chat/$threadId"
                >
                    {name}
                </Link>
            )}
            <Badge variant={run.state === "failed" ? "destructive" : "secondary"}>{statusLabel}</Badge>
            {isRunActive(run.state) && (
                <Button
                    aria-label={t`Stop ${name}`}
                    disabled={stop.isPending}
                    onClick={() => stop.mutate({ runId: run.runId as Id<"subAgentRuns"> })}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                >
                    <SquareIcon aria-hidden="true" />
                </Button>
            )}
        </li>
    );
};

const SubAgentsPanel: FC<{ className?: string; threadId: string | undefined }> = ({ className, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const afterFirstPaint = useAfterFirstPaint();
    const openChat = useOpenChatClick();
    const unlockProof = useUnlockProof(threadId ?? "");
    // Left unset until the person toggles it: the panel is open while something runs, and closed once everything has ended.
    const [expanded, setExpanded] = useState<boolean | undefined>(undefined);
    const { data: runs } = useQuery(
        crpc.sub_agents.functions.listThreadSubAgentRuns.queryOptions(
            threadId && afterFirstPaint ? { threadId: threadId as Id<"threads">, unlockProof } : skipToken,
        ),
    );

    if (!threadId || !runs || runs.length === 0) {
        return null;
    }

    const activeCount = countActiveRuns(runs);
    const isOpen = expanded ?? activeCount > 0;
    const runningLabel = activeCount > 0 ? t`${activeCount} running` : t`None running`;
    const rows = buildPanelRows(runs, threadId);
    const statusLabels: Record<PanelRunState, string> = {
        // Waiting on an approval its owner answers in the sub-agent's own thread: the owner has to act.
        awaiting: t`Waiting for your approval`,
        cancelled: t`Stopped`,
        failed: t`Failed`,
        queued: t`Queued`,
        running: t`Working`,
        succeeded: t`Done`,
    };

    return (
        <section aria-label={t`Sub-agents`} className={className}>
            <Button aria-expanded={isOpen} className="mb-1 h-7 gap-1 px-2 text-xs" onClick={() => setExpanded(!isOpen)} size="sm" type="button" variant="ghost">
                {isOpen ? <ChevronDownIcon aria-hidden="true" className="size-3.5" /> : <ChevronRightIcon aria-hidden="true" className="size-3.5" />}
                {t`Sub-agents`}
                <span aria-hidden="true">{runningLabel}</span>
            </Button>
            {/* Outside the button, whose children assistive technology may flatten: the count is announced from here, once per change. */}
            <span className="sr-only" role="status">
                {runningLabel}
            </span>
            {isOpen && (
                <ul className="flex flex-col gap-1">
                    {rows.map((row) => (
                        <PanelRowItem
                            indent={row.indent}
                            key={row.run.runId}
                            openChat={openChat}
                            rootThreadId={threadId}
                            run={row.run}
                            statusLabel={statusLabels[row.run.state]}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
};

export default SubAgentsPanel;
