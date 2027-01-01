/**
 * Execution History Panel
 *
 * Slide-out panel displaying past workflow execution runs with per-node
 * details. Uses the existing cRPC hooks to fetch data.
 *
 * U6: Uses right-4 positioning with flex layout instead of hardcoded offset.
 * U7: Proper typed interfaces instead of Record&lt;string, any>.
 * U8: ARIA attributes for expand/collapse and status regions.
 */
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { CaretDownIcon, CaretRightIcon, CircleNotchIcon, ClockCounterClockwiseIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Badge } from "@ui/components/badge";
import { Button } from "@ui/components/button";
import { ScrollArea } from "@ui/components/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip";
import { useState } from "react";

import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

import { useWorkflowStore } from "../../stores/workflow-store";
import { formatDuration, statusViewOf } from "../../utils/run-status";

interface ExecutionHistoryPanelProps {
    onClose: () => void;
}

/** Execution record shape from the cRPC query */
interface ExecutionRecord {
    _creationTime?: number;
    _id: Id<"workflowExecutions">;
    completedAt?: number | null;
    error?: string | null;
    startedAt?: number | null;
    status: string;
}

/** Node execution record shape */
interface NodeExecutionRecord {
    _id: string;
    completedAt?: number | null;
    error?: string | null;
    nodeId: string;
    nodeType?: string;
    startedAt?: number | null;
    status: string;
}

const STATUS_BADGE_VARIANTS: Record<string, "default" | "destructive"> = {
    completed: "default",
    failed: "destructive",
};

const formatExecutionTime = (timestamp: number | undefined | null, locale: string) => {
    if (!timestamp) return "\u{2014}";

    return formatDateTime(timestamp, locale, {
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        month: "short",
        second: "2-digit",
    });
};

/** Single execution row with expandable node details. */
const ExecutionRow = ({ execution, projectId }: { execution: ExecutionRecord; projectId: string }) => {
    const { i18n } = useLingui();
    const [expanded, setExpanded] = useState(false);
    const crpc = useCRPC();
    const { isAuthenticated } = useLunoraAuth();

    const { data: nodeExecutions } = useQuery(
        crpc.workflow.functions.listNodeExecutions.queryOptions(expanded && isAuthenticated && execution._id ? { executionId: execution._id } : skipToken),
    );

    const config = statusViewOf(execution.status);

    return (
        <div className="border-border/50 border-b last:border-b-0">
            <button
                aria-expanded={expanded}
                className="hover:bg-surface-row-hover flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors"
                onClick={() => setExpanded((v) => !v)}
                type="button"
            >
                {expanded ? (
                    <CaretDownIcon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
                ) : (
                    <CaretRightIcon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
                )}
                <span className={`shrink-0 ${config.color}`}>{config.icon}</span>
                <span className="min-w-0 flex-1 truncate text-xs">{formatExecutionTime(execution.startedAt ?? execution._creationTime, i18n.locale)}</span>
                <Badge variant={STATUS_BADGE_VARIANTS[execution.status] ?? "secondary"}>{i18n._(config.label)}</Badge>
                <span className="text-muted-foreground shrink-0 text-xs">{formatDuration(execution.startedAt, execution.completedAt)}</span>
            </button>

            {expanded && (
                <div className="border-border/50 border-t px-3 py-2">
                    {execution.error && (
                        <div className="text-destructive bg-destructive/10 mb-2 rounded-lg p-2 text-xs" role="alert">
                            {execution.error}
                        </div>
                    )}
                    <Link
                        className="text-primary mb-2 inline-block text-xs underline-offset-4 hover:underline"
                        params={{ runId: execution._id, workflowId: projectId }}
                        to="/workflow/$workflowId/runs/$runId"
                    >
                        <Trans>Open this run</Trans>
                    </Link>
                    {Array.isArray(nodeExecutions) && nodeExecutions.length > 0 && (
                        <div className="space-y-1">
                            <p className="text-muted-foreground mb-1.5 font-mono text-xs">
                                <Trans>Node Results</Trans>
                            </p>
                            {(nodeExecutions as NodeExecutionRecord[]).map((ne) => {
                                const nodeConfig = statusViewOf(ne.status);

                                return (
                                    <div className="flex items-center gap-2 rounded-lg px-2 py-1 text-xs" key={ne._id}>
                                        <span className={nodeConfig.color}>{nodeConfig.icon}</span>
                                        <span className="min-w-0 flex-1 truncate font-medium">{ne.nodeId}</span>
                                        <span className="text-muted-foreground">{ne.nodeType}</span>
                                        <span className="text-muted-foreground">{formatDuration(ne.startedAt, ne.completedAt)}</span>
                                        {ne.error && (
                                            <Tooltip>
                                                <TooltipTrigger
                                                    render={<WarningCircleIcon aria-hidden="true" className="text-destructive size-3 shrink-0" />}
                                                />
                                                <TooltipContent>
                                                    <p className="max-w-[200px] text-xs">{ne.error}</p>
                                                </TooltipContent>
                                            </Tooltip>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                    {!nodeExecutions && expanded && (
                        <div className="text-muted-foreground flex items-center gap-1.5 py-2 text-xs" role="status">
                            <CircleNotchIcon aria-hidden="true" className="size-3 animate-spin" />
                            <Trans>Loading node details...</Trans>
                        </div>
                    )}
                    {!(Array.isArray(nodeExecutions) && nodeExecutions.length > 0) && !(!nodeExecutions && expanded) && (
                        <p className="text-muted-foreground py-1 text-xs">
                            <Trans>No node execution data available.</Trans>
                        </p>
                    )}
                </div>
            )}
        </div>
    );
};

const ExecutionHistoryPanel = ({ onClose }: ExecutionHistoryPanelProps) => {
    const projectId = useWorkflowStore((state) => state.projectId);
    const crpc = useCRPC();
    const { t } = useLingui();
    const { isAuthenticated, isLoading: authLoading } = useLunoraAuth();

    const shouldQuery = isAuthenticated && !authLoading && !!projectId;

    const { data, isLoading } = useQuery(
        crpc.workflow.functions.listExecutions.queryOptions(
            // `projectId` is held as a plain string in the workflow store but is only
            // ever set from a project id returned by the backend.
            shouldQuery && projectId ? { paginationOpts: { cursor: null, numItems: 50 }, projectId: projectId as Id<"projects"> } : skipToken,
        ),
    );

    const executions = (data?.page ?? []) as ExecutionRecord[];

    return (
        <div
            aria-label={t`Execution history`}
            className="surface-raised absolute top-4 right-4 z-10 flex h-[calc(100%-32px)] w-[320px] translate-x-[calc(-100%-8px)] flex-col overflow-hidden rounded-xl max-md:inset-2 max-md:h-auto max-md:w-auto max-md:translate-x-0"
            role="region"
        >
            {/* Header */}
            <div className="border-border/50 flex items-center gap-2 border-b px-3 py-2.5">
                <ClockCounterClockwiseIcon aria-hidden="true" className="text-muted-foreground size-4" />
                <h2 className="flex-1 text-sm font-medium">
                    <Trans>Run History</Trans>
                </h2>
                <span className="text-muted-foreground text-xs">
                    <Plural one="# run" other="# runs" value={executions.length} />
                </span>
                <Button aria-label={t`Close execution history`} className="size-6 max-md:pointer-coarse:size-11" onClick={onClose} size="icon" variant="ghost">
                    <XIcon className="size-3.5" />
                </Button>
            </div>

            {/* Content */}
            <ScrollArea className="flex-1">
                {isLoading && (
                    <div className="text-muted-foreground flex items-center justify-center gap-2 py-8 text-sm" role="status">
                        <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                        <Trans>Loading...</Trans>
                    </div>
                )}
                {!isLoading && executions.length === 0 && (
                    <div className="text-muted-foreground flex flex-col items-center gap-2 px-6 py-10 text-center text-sm">
                        <div aria-hidden="true" className="surface-well mb-1 flex size-10 items-center justify-center rounded-xl">
                            <ClockCounterClockwiseIcon className="size-5" />
                        </div>
                        <p>
                            <Trans>No executions yet</Trans>
                        </p>
                        <p className="text-xs">
                            <Trans>Run your workflow to see execution history here.</Trans>
                        </p>
                    </div>
                )}
                {!isLoading && executions.length > 0 && (
                    <div>
                        {executions.map((exec) => (
                            <ExecutionRow execution={exec} key={exec._id} projectId={projectId ?? ""} />
                        ))}
                    </div>
                )}
            </ScrollArea>
        </div>
    );
};

export default ExecutionHistoryPanel;
