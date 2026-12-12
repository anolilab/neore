"use client";

/**
 * The sub-agents a chat started, in one panel above its composer: what is running, what waits for its owner, and how the
 * runs nest. A row opens the run's own thread; Stop ends a live run. Workers are not listed here: their list shows them.
 */

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bot, ChevronDownIcon, ChevronRightIcon, SquareIcon } from "lucide-react";
import type { FC, RefObject } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { useOpenChatClick } from "@/features/chat/split/use-open-chat";
import type { PanelRow, PanelRun, PanelRunState } from "@/features/sub-agents/lib/panel-rows";
import { buildPanelRows, countActiveRuns, isRunActive } from "@/features/sub-agents/lib/panel-rows";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface StopButtonProps {
    lineRef: RefObject<HTMLDivElement | null>;
    name: string;
    onStopped: () => void;
    runId: string;
    toggleRef: RefObject<HTMLButtonElement | null>;
}

/** Stops one run. It goes when the run ends; focus it held then moves to the run's line, whether the stop's answer or the list's update comes first. */
const StopButton: FC<StopButtonProps> = ({ lineRef, name, onStopped, runId, toggleRef }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const buttonRef = useRef<HTMLButtonElement>(null);
    const stop = useMutation(
        crpc.sub_agents.functions.cancelRun.mutationOptions({
            onError: (error: unknown) => showError(error instanceof Error ? error : t`Could not stop the sub-agent.`),
            // The list is live, but a subscription that fell back to a one-shot read would keep showing the run as going.
            onSettled: onStopped,
        }),
    );

    useLayoutEffect(() => {
        const button = buttonRef.current;

        // Runs as the button is removed, while it is still the focused element.
        return () => {
            if (document.activeElement === button) {
                // After the commit: the stopped run may move below the live ones, and moving a row drops the focus inside it.
                queueMicrotask(() => {
                    // eslint-disable-next-line react-hooks/exhaustive-deps -- the line is the parent element and outlives this button; its ref is set after this effect first runs, so only the latest node is the one to focus
                    (lineRef.current ?? toggleRef.current)?.focus();
                });
            }
        };
    }, [lineRef, toggleRef]);

    return (
        <Button
            aria-disabled={stop.isPending}
            aria-label={t`Stop ${name}`}
            className="aria-disabled:opacity-50 any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11"
            onClick={() => {
                // Not `disabled`: a disabled button drops keyboard focus, which a failed Stop would then have lost.
                if (!stop.isPending) {
                    stop.mutate({ runId: runId as Id<"subAgentRuns"> });
                }
            }}
            ref={buttonRef}
            size="icon-sm"
            type="button"
            variant="ghost"
        >
            <SquareIcon aria-hidden="true" />
        </Button>
    );
};

interface RunLineProps {
    onStopped: () => void;
    openChat: ReturnType<typeof useOpenChatClick>;
    rootThreadId: string;
    run: PanelRun;
    statusLabel: string;
    toggleRef: RefObject<HTMLButtonElement | null>;
}

const RunLine: FC<RunLineProps> = ({ onStopped, openChat, rootThreadId, run, statusLabel, toggleRef }) => {
    const { t } = useLingui();
    const lineRef = useRef<HTMLDivElement>(null);
    const { childThreadId } = run;
    // A run whose chat is gone comes with no name, as its task is that chat's content.
    const name = run.name === "" ? t`Deleted chat` : run.name;

    return (
        <div className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm" ref={lineRef} tabIndex={-1}>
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
            {isRunActive(run.state) && <StopButton lineRef={lineRef} name={name} onStopped={onStopped} runId={run.runId} toggleRef={toggleRef} />}
        </div>
    );
};

interface PanelItemProps {
    onStopped: () => void;
    openChat: ReturnType<typeof useOpenChatClick>;
    rootThreadId: string;
    row: PanelRow;
    statusLabels: Record<PanelRunState, string>;
    toggleRef: RefObject<HTMLButtonElement | null>;
}

/**
 * A run and, in a list of its own, the runs its child thread started, so assistive technology hears which run they belong to.
 * A styled list loses its list semantics in some browsers, so both lists say their role out loud.
 */
const PanelItem: FC<PanelItemProps> = ({ onStopped, openChat, rootThreadId, row, statusLabels, toggleRef }) => (
    <li>
        <RunLine
            onStopped={onStopped}
            openChat={openChat}
            rootThreadId={rootThreadId}
            run={row.run}
            statusLabel={statusLabels[row.run.state]}
            toggleRef={toggleRef}
        />
        {row.nested.length > 0 && (
            // eslint-disable-next-line jsx-a11y/no-redundant-roles
            <ul className="mt-1 ml-6 flex flex-col gap-1" role="list">
                {row.nested.map((nested) => (
                    <li key={nested.runId}>
                        <RunLine
                            onStopped={onStopped}
                            openChat={openChat}
                            rootThreadId={rootThreadId}
                            run={nested}
                            statusLabel={statusLabels[nested.state]}
                            toggleRef={toggleRef}
                        />
                    </li>
                ))}
            </ul>
        )}
    </li>
);

const SubAgentsPanel: FC<{ className?: string; threadId: string | undefined }> = ({ className, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const afterFirstPaint = useAfterFirstPaint();
    const openChat = useOpenChatClick();
    const unlockProof = useUnlockProof(threadId ?? "");
    const listId = useId();
    const toggleRef = useRef<HTMLButtonElement>(null);
    const statusId = useId();
    // Left unset until the person toggles it, or a run is seen going: the panel then stays open, so it does not close under a
    // keyboard user when the last run ends.
    const [expanded, setExpanded] = useState<boolean | undefined>(undefined);
    const { data: runs, refetch } = useQuery(
        crpc.sub_agents.functions.listThreadSubAgentRuns.queryOptions(
            threadId && afterFirstPaint ? { threadId: threadId as Id<"threads">, unlockProof } : skipToken,
        ),
    );

    const activeCount = runs ? countActiveRuns(runs) : 0;

    useEffect(() => {
        if (activeCount > 0) {
            setExpanded((current) => current ?? true);
        }
    }, [activeCount]);

    if (!threadId || !runs || runs.length === 0) {
        return null;
    }

    const isOpen = expanded ?? activeCount > 0;
    // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
    // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
    const activeLabel = activeCount > 0 ? t`${plural(activeCount, { one: "# active", other: "# active" })}` : t`None active`;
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
            <Button
                aria-controls={isOpen ? listId : undefined}
                aria-describedby={statusId}
                aria-expanded={isOpen}
                className="mb-1 h-7 gap-1 px-2 text-xs any-pointer-coarse:min-h-11"
                onClick={() => setExpanded(!isOpen)}
                ref={toggleRef}
                size="sm"
                type="button"
                variant="ghost"
            >
                {isOpen ? <ChevronDownIcon aria-hidden="true" className="size-3.5" /> : <ChevronRightIcon aria-hidden="true" className="size-3.5" />}
                {t`Sub-agents`}
                <span aria-hidden="true">{activeLabel}</span>
            </Button>
            {/* Outside the button, whose children assistive technology may flatten: the count is announced from here, once per change. */}
            <span className="sr-only" id={statusId} role="status">
                {activeLabel}
            </span>
            {isOpen && (
                // eslint-disable-next-line jsx-a11y/no-redundant-roles
                <ul className="flex flex-col gap-1" id={listId} role="list">
                    {rows.map((row) => (
                        <PanelItem
                            key={row.run.runId}
                            onStopped={() => {
                                refetch();
                            }}
                            openChat={openChat}
                            rootThreadId={threadId}
                            row={row}
                            statusLabels={statusLabels}
                            toggleRef={toggleRef}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
};

export default SubAgentsPanel;
