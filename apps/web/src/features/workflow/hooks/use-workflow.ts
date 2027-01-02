"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { withoutRevs } from "@neore/backend/workflow/graph-patch";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { withoutHistory } from "../stores/history-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent } from "../types";
import { announceRunFinished, requestRunNotificationPermission } from "../utils/run-notification";
import type { LoadedFrom } from "./workflow-arrival";

// `projectId`/`executionId` reach these hooks as plain strings from the
// `/workflow/$workflowId` route param and from the workflow store (which only
// ever stores ids returned by the backend), so the brand is re-applied here at
// the query/mutation boundary.

/**
 * Hook to get a single workflow by project ID.
 */
export const useWorkflow = (projectId: string | undefined) => {
    const crpc = useCRPC();
    const { isAuthenticated, isLoading: authLoading } = useLunoraAuth();
    const { data: session } = useAuthSession();
    const userId = session?.user?.id;
    const loadContent = useWorkflowStore((state) => state.loadContent);
    const setProjectId = useWorkflowStore((state) => state.setProjectId);
    const resetExecution = useWorkflowStore((state) => state.resetExecution);

    const shouldQuery = isAuthenticated && !authLoading && !!projectId;

    const { data: workflow, isLoading } = useQuery(
        crpc.workflow.functions.getWorkflow.queryOptions(
            shouldQuery && projectId ? { projectId: projectId as Id<"projects">, withRevisions: true } : skipToken,
        ),
    );

    const loadedProjectIdRef = useRef<string | undefined>(undefined);
    const loadedUserIdRef = useRef<string | undefined>(undefined);
    // The graph the canvas was loaded from: the save engine starts from it, whatever the query holds by the time the engine is made.
    const [loaded, setLoaded] = useState<LoadedFrom | undefined>(undefined);

    // Load once per project: later live updates (including the echo of our own
    // save) are merged by useWorkflowSync, which keeps what is unsaved.
    useEffect(() => {
        if (!(workflow && projectId) || userId === undefined) {
            return;
        }

        // Another account signed in on this page: what the first one loaded is dropped, and the graph is loaded again for the second.
        if (loadedUserIdRef.current !== undefined && loadedUserIdRef.current !== userId) {
            loadedProjectIdRef.current = undefined;
        }

        if (loadedProjectIdRef.current === projectId) {
            return;
        }

        loadedUserIdRef.current = userId;
        loadedProjectIdRef.current = projectId;
        setProjectId(projectId);
        // The run shown belongs to the workflow that was open before.
        resetExecution();
        // `workflowContent` is a JSON blob column: codegen types `node.data` as
        // `unknown` and widens the node/edge type unions to `string`. It is only ever
        // written by this editor via `getContent()`, so it really is a `WorkflowContent`.
        // The canvas holds no `rev`: the save engine keeps them (`utils/graph-sync.ts`), so a copy of a step never carries its original's.
        const content = (workflow.workflowContent ?? null) as WorkflowContent | null;

        setLoaded({ projectId, read: workflow, userId });
        withoutHistory(() => loadContent(content === null ? null : withoutRevs(content as never)));
    }, [workflow, projectId, userId, loadContent, resetExecution, setProjectId]);

    return {
        isLoading: authLoading || isLoading,
        loaded,
        workflow,
    };
};

/**
 * Hook to list all workflows for the current user.
 */
export const useWorkflows = (enabled: boolean = true) => {
    const crpc = useCRPC();
    const { isAuthenticated, isLoading } = useLunoraAuth();

    const shouldQuery = enabled && isAuthenticated && !isLoading;

    const { data: workflows } = useQuery(
        crpc.workflow.functions.listWorkflows.queryOptions(shouldQuery ? { paginationOpts: { cursor: null, numItems: 100 } } : skipToken),
    );

    return workflows?.page ?? [];
};

/**
 * Hook to create a new workflow.
 */
export const useCreateWorkflow = () => {
    const crpc = useCRPC();

    return useMutation(crpc.workflow.functions.createWorkflow.mutationOptions());
};

/** Statuses a run can still leave. */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["cancelling", "pending", "running"]);

/**
 * The run shown on the canvas: started or stopped here, and followed live. It goes on without this page, so opening the workflow
 * again shows a run that is still open.
 */
export const useWorkflowRun = (projectId: string | undefined) => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const { isAuthenticated, isLoading: authLoading } = useLunoraAuth();
    const executionId = useWorkflowStore((state) => state.currentExecutionId);
    const setCurrentExecutionId = useWorkflowStore((state) => state.setCurrentExecutionId);
    const setExecutionStatus = useWorkflowStore((state) => state.setExecutionStatus);
    const setNodeExecutionStatus = useWorkflowStore((state) => state.setNodeExecutionStatus);
    const resetExecution = useWorkflowStore((state) => state.resetExecution);
    const canQuery = isAuthenticated && !authLoading;

    const { mutateAsync: startRun } = useMutation(crpc.workflow.functions.startWorkflow.mutationOptions());
    const { mutate: cancelRun } = useMutation(crpc.workflow.functions.cancelExecution.mutationOptions());

    // A start on its way, and whether Stop was pressed before the run had an id to stop.
    const startRef = useRef({ isStarting: false, isStopped: false });

    const { data: runs } = useQuery(
        crpc.workflow.functions.listExecutions.queryOptions(
            canQuery && projectId ? { paginationOpts: { cursor: null, numItems: 1 }, projectId: projectId as Id<"projects"> } : skipToken,
        ),
    );
    const latest = runs?.page[0];
    const openRunId = latest && ACTIVE_STATUSES.has(latest.status) ? latest._id : undefined;

    // An open run is picked up once: after that, what is shown is what was started or reset here.
    const pickedUpRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (openRunId === undefined || executionId !== null || pickedUpRef.current === openRunId || startRef.current.isStarting) {
            return;
        }

        pickedUpRef.current = openRunId;
        setCurrentExecutionId(openRunId);
    }, [executionId, openRunId, setCurrentExecutionId]);

    const runQuery = canQuery && executionId ? { executionId: executionId as Id<"workflowExecutions"> } : skipToken;
    const { data: execution } = useQuery(crpc.workflow.functions.getExecution.queryOptions(runQuery));
    const { data: steps } = useQuery(crpc.workflow.functions.listNodeExecutions.queryOptions(runQuery));
    const status = execution?._id === executionId ? execution?.status : undefined;

    useEffect(() => {
        if (status) {
            setExecutionStatus(status);
        }
    }, [setExecutionStatus, status]);

    useEffect(() => {
        const rows = steps ?? [];

        for (const step of rows) {
            setNodeExecutionStatus(step.nodeId, step.status, { error: step.error, output: step.output, usage: step.usage });
        }
    }, [setNodeExecutionStatus, steps]);

    // Told once per run, and only for a run this page saw working.
    const watchedRef = useRef<string | null>(null);

    useEffect(() => {
        if (!status || !executionId) {
            return;
        }

        if (ACTIVE_STATUSES.has(status)) {
            watchedRef.current = executionId;
        } else if (watchedRef.current === executionId) {
            watchedRef.current = null;

            if (status !== "cancelled") {
                announceRunFinished({
                    path: `/workflow/${projectId}`,
                    tag: executionId,
                    title: status === "completed" ? t`Workflow run finished` : t`Workflow run failed`,
                });
            }
        }
    }, [executionId, projectId, status, t]);

    const start = async (inputs?: Record<string, unknown>) => {
        if (!projectId || useWorkflowStore.getState().nodes.length === 0) {
            return;
        }

        // Still inside the Run click, before any await: browsers only honour the prompt from a gesture.
        requestRunNotificationPermission();
        startRef.current = { isStarting: true, isStopped: false };
        resetExecution();
        setExecutionStatus("pending");

        try {
            const started = await startRun({ inputs: inputs as Record<string, never> | undefined, projectId: projectId as Id<"projects"> });

            watchedRef.current = started.executionId;
            pickedUpRef.current = started.executionId;
            setCurrentExecutionId(started.executionId);

            if (startRef.current.isStopped) {
                cancelRun({ executionId: started.executionId as Id<"workflowExecutions"> });
            }
        } catch (error) {
            setExecutionStatus("failed");
            showError(error instanceof Error ? error : t`The workflow could not be started`);
        }

        startRef.current.isStarting = false;
    };

    const cancel = () => {
        if (startRef.current.isStarting) {
            startRef.current.isStopped = true;
        } else if (executionId) {
            cancelRun(
                { executionId: executionId as Id<"workflowExecutions"> },
                {
                    onError: (error) => {
                        showError(error);
                    },
                },
            );
        }
    };

    return { cancel, start };
};
