import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { ArrowLeftIcon, CircleNotchIcon, SquareIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button } from "@ui/components/button";
import { ScrollArea } from "@ui/components/scroll-area";
import type { ComponentProps } from "react";
import { useState } from "react";

import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { formatDuration, statusViewOf } from "../../utils/run-status";
import type { RunStepRow } from "./run-step";
import RunStep from "./run-step";
import ValueView from "./value-view";

const ENDED_STATUSES: ReadonlySet<string> = new Set(["cancelled", "completed", "failed"]);

/** The steps as the run took them: started ones by their start, then the ones it has not come to, in the graph's order. */
const inRunOrder = (steps: ReadonlyArray<RunStepRow>, nodes: ReadonlyArray<{ id: string }>): RunStepRow[] => {
    const place = new Map(nodes.map((node, index) => [node.id, index]));

    return steps.toSorted((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || (place.get(a.nodeId) ?? 0) - (place.get(b.nodeId) ?? 0));
};

/** One step. A result that was too large for the list of steps is read once the step is opened. */
const LiveRunStep = ({ executionId, step, ...props }: ComponentProps<typeof RunStep> & { executionId: Id<"workflowExecutions"> }) => {
    const crpc = useCRPC();
    const [isWanted, setIsWanted] = useState(false);
    const { data } = useQuery(
        crpc.workflow.functions.getStepOutput.queryOptions(isWanted && step.outputOmitted ? { executionId, nodeId: step.nodeId } : skipToken),
    );

    return (
        <RunStep
            {...props}
            onOpen={() => {
                setIsWanted(true);
            }}
            step={step.outputOmitted ? { ...step, output: data?.output } : step}
        />
    );
};

/** One run, live: its steps, their results and questions, and the ways to stop it or start again from a step. */
const RunPage = ({ runId, workflowId }: { runId: string; workflowId: string }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const { isAuthenticated, isLoading: isAuthLoading } = useLunoraAuth();
    const executionId = runId as Id<"workflowExecutions">;
    const args = isAuthenticated && !isAuthLoading ? { executionId } : skipToken;

    const { data: run, isError, isLoading, refetch } = useQuery(crpc.workflow.functions.getExecution.queryOptions(args));
    const { data: steps } = useQuery(crpc.workflow.functions.listNodeExecutions.queryOptions(args));
    const answer = useMutation(
        crpc.workflow.functions.answerQuestion.mutationOptions({
            onError: (error) => {
                showError(error);
            },
        }),
    );
    const cancel = useMutation(
        crpc.workflow.functions.cancelExecution.mutationOptions({
            onError: (error) => {
                showError(error);
            },
        }),
    );
    const repeat = useMutation(
        crpc.workflow.functions.repeatFromStep.mutationOptions({
            onError: (error) => {
                showError(error);
            },
        }),
    );

    if (isAuthLoading || isLoading) {
        return (
            <div className="text-muted-foreground flex h-full items-center justify-center gap-2 text-sm" role="status">
                <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                <Trans>Loading run…</Trans>
            </div>
        );
    }

    if (isError && !run) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-3" role="alert">
                <h1 className="text-[15px] font-semibold">
                    <Trans>The run could not be loaded</Trans>
                </h1>
                <Button
                    onClick={async () => {
                        await refetch();
                    }}
                    size="sm"
                    variant="outline"
                >
                    <Trans>Try again</Trans>
                </Button>
            </div>
        );
    }

    if (!run) {
        return (
            <div className="flex h-full items-center justify-center">
                <h1 className="text-[15px] font-semibold">
                    <Trans>Run not found</Trans>
                </h1>
            </div>
        );
    }

    const { nodes } = run;
    const labels = new Map(nodes.map((node) => [node.id, node.label]));
    const view = statusViewOf(run.status);
    const hasEnded = ENDED_STATUSES.has(run.status);
    const isBusy = answer.isPending || repeat.isPending;

    const startAgain = async (nodeId: string, output?: unknown) => {
        const started = await repeat.mutateAsync({ executionId, nodeId, ...(output !== undefined && { output: output as never }) }).catch(() => undefined);

        if (started) {
            await navigate({ params: { runId: started.executionId, workflowId }, to: "/workflow/$workflowId/runs/$runId" });
        }
    };

    return (
        <div className="flex h-full flex-col">
            <header className="border-border/50 flex shrink-0 flex-wrap items-center gap-3 border-b px-4 py-2.5">
                <Button aria-label={t`Back to the workflow`} render={<Link params={{ workflowId }} to="/workflow/$workflowId" />} size="icon" variant="ghost">
                    <ArrowLeftIcon aria-hidden="true" className="size-4" />
                </Button>
                <h1 className="text-[15px] font-semibold">
                    <Trans>Workflow run</Trans>
                </h1>
                <span className="flex items-center gap-1.5 text-sm" role="status">
                    <span className={view.color}>{view.icon}</span>
                    {i18n._(view.label)}
                </span>
                <span className="text-muted-foreground text-xs">
                    {formatDateTime(run.startedAt ?? run._creationTime, i18n.locale, { dateStyle: "medium", timeStyle: "short" })}
                    {hasEnded && ` · ${formatDuration(run.startedAt, run.completedAt)}`}
                </span>
                {(run.status === "running" || run.status === "pending") && (
                    <Button
                        className="ml-auto"
                        disabled={cancel.isPending}
                        onClick={() => {
                            cancel.mutate({ executionId });
                        }}
                        size="sm"
                        variant="destructive"
                    >
                        <SquareIcon aria-hidden="true" className="size-3.5" />
                        <Trans>Stop</Trans>
                    </Button>
                )}
            </header>

            <ScrollArea className="min-h-0 flex-1">
                <div className="mx-auto w-full max-w-3xl space-y-6 p-4">
                    {run.status === "pending" && (
                        <p className="text-muted-foreground text-sm">
                            <Trans>This run starts when one of your open runs ends.</Trans>
                        </p>
                    )}
                    {run.repeatOf !== undefined && (
                        <Link
                            className="text-primary text-sm underline-offset-4 hover:underline"
                            params={{ runId: run.repeatOf.executionId, workflowId }}
                            to="/workflow/$workflowId/runs/$runId"
                        >
                            <Trans>Started from an earlier run</Trans>
                        </Link>
                    )}
                    {run.inputs !== undefined && Object.keys(run.inputs).length > 0 && <ValueView heading="h2" label={t`Inputs`} value={run.inputs} />}
                    {run.status === "completed" && run.result !== undefined && <ValueView heading="h2" label={t`Result of the run`} value={run.result} />}
                    <section aria-label={t`Steps`}>
                        <h2 className="text-sm font-semibold">
                            <Trans>Steps</Trans>
                        </h2>
                        <ol>
                            {inRunOrder((steps ?? []) as RunStepRow[], nodes).map((step) => (
                                <LiveRunStep
                                    canRepeat={hasEnded}
                                    executionId={executionId}
                                    isBusy={isBusy}
                                    key={step.nodeId}
                                    label={labels.get(step.nodeId) || step.nodeType}
                                    onAnswer={(given) => {
                                        answer.mutate({ ...given, executionId, nodeId: step.nodeId });
                                    }}
                                    onRepeat={(output) => startAgain(step.nodeId, output)}
                                    step={step}
                                />
                            ))}
                        </ol>
                    </section>
                </div>
            </ScrollArea>
        </div>
    );
};

export default RunPage;
