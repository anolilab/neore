"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { withoutHistory } from "../stores/history-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent } from "../types";
import { announceRunFinished, requestRunNotificationPermission } from "../utils/run-notification";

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
    const loadContent = useWorkflowStore((state) => state.loadContent);
    const setProjectId = useWorkflowStore((state) => state.setProjectId);
    const resetExecution = useWorkflowStore((state) => state.resetExecution);

    const shouldQuery = isAuthenticated && !authLoading && !!projectId;

    const { data: workflow, isLoading } = useQuery(
        crpc.workflow.functions.getWorkflow.queryOptions(shouldQuery && projectId ? { projectId: projectId as Id<"projects"> } : skipToken),
    );

    const loadedProjectIdRef = useRef<string | undefined>(undefined);

    // Load once per project: later live updates (including the echo of our own
    // save) are merged by useWorkflowSync, which respects the dirty guard.
    useEffect(() => {
        if (!(workflow && projectId) || loadedProjectIdRef.current === projectId) {
            return;
        }

        loadedProjectIdRef.current = projectId;
        setProjectId(projectId);
        // The run shown belongs to the workflow that was open before.
        resetExecution();
        // `workflowContent` is a JSON blob column: codegen types `node.data` as
        // `unknown` and widens the node/edge type unions to `string`. It is only ever
        // written by this editor via `getContent()`, so it really is a `WorkflowContent`.
        withoutHistory(() => loadContent((workflow.workflowContent ?? null) as WorkflowContent | null));
    }, [workflow, projectId, loadContent, resetExecution, setProjectId]);

    return {
        isLoading: authLoading || isLoading,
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

/**
 * Hook to save workflow content with debouncing.
 */
export const useSaveWorkflow = (projectId: string | undefined) => {
    const crpc = useCRPC();
    const getContent = useWorkflowStore((state) => state.getContent);
    const setDirty = useWorkflowStore((state) => state.setDirty);

    const mutation = useMutation(crpc.workflow.functions.updateWorkflowContent.mutationOptions());
    const mutationRef = useRef(mutation);

    // Written in an effect, not during render: React can replay or discard a
    // render, and a ref write from a render that never commits would leak.
    useEffect(() => {
        mutationRef.current = mutation;
    });

    const save = useCallback(async () => {
        if (!projectId) {
            return;
        }

        const content = getContent();

        await mutationRef.current.mutateAsync({
            projectId: projectId as Id<"projects">,
            workflowContent: content,
        });
        setDirty(false);
    }, [projectId, getContent, setDirty]);

    return {
        error: mutation.error,
        isSaving: mutation.isPending,
        save,
    };
};

/**
 * Hook to auto-save workflow content.
 */
export const useAutoSaveWorkflow = (projectId: string | undefined, enabled: boolean = true) => {
    const { isSaving, save } = useSaveWorkflow(projectId);
    const isDirty = useWorkflowStore((state) => state.isDirty);

    // Auto-save on changes (debounced)
    useEffect(() => {
        if (!enabled || !isDirty || isSaving) {
            return undefined;
        }

        const timeout = setTimeout(() => {
            // A failed save leaves the workflow dirty, and the hook's `error` says so; the next change tries again.
            save().catch(() => {});
        }, 2000); // 2 second debounce

        return () => clearTimeout(timeout);
    }, [enabled, isDirty, isSaving, save]);

    return { isSaving };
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
