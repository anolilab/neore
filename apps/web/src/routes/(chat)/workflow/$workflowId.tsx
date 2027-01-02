import { Trans, useLingui } from "@lingui/react/macro";
import type { ObjectSchema } from "@neore/backend/workflow/value-schema";
import { parseObjectSchema } from "@neore/backend/workflow/value-schema";
import { isLunoraId } from "@neore/client-runtime";
import { CircleNotchIcon, FlowArrowIcon } from "@phosphor-icons/react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import { CollaboratorFacepile, PublishDialog, useWorkflow, useWorkflowPresence, useWorkflowRun, useWorkflowSync, WorkflowCanvas } from "@/features/workflow";
import WorkflowConflictNotice from "@/features/workflow/components/collab/workflow-conflict-notice";
import RunInputsDialog from "@/features/workflow/components/run-inputs-dialog";
import { useResolveWorkflowImages } from "@/features/workflow/hooks/use-resolve-workflow-images";
import { useWorkflowConflicts } from "@/features/workflow/hooks/use-workflow-conflicts";
import { startHistoryRecording } from "@/features/workflow/stores/history-store";
import { useWorkflowStore } from "@/features/workflow/stores/workflow-store";
import { requestShowStep } from "@/features/workflow/utils/show-step";
import type { FlushFailure } from "@/features/workflow/utils/sync-engine";
import { showError } from "@/lib/toast";

const WorkflowPage = () => {
    const workflowId = Route.useParams({ select: ({ workflowId: selected }) => selected });
    const { t } = useLingui();

    useEffect(startHistoryRecording, []);

    // Load workflow data into store
    const { isLoading, loaded, workflow } = useWorkflow(workflowId);

    // The one way the workflow is saved and the one way a change made elsewhere is taken in: autosave, Save, Ctrl+S and Run all use `flush`.
    const { flush, resolve } = useWorkflowSync(workflowId, workflow, loaded);
    const conflicts = useWorkflowConflicts();

    // Display URLs for images kept by reference (they expire, so they are fetched on load)
    useResolveWorkflowImages();

    // Real-time presence (cursors, selection, node locks)
    const { otherUsers, updateCursor, updateSelectedNode, startEditingNode, stopEditingNode } = useWorkflowPresence(workflowId ?? null);

    const { cancel, start } = useWorkflowRun(workflowId);
    // The inputs being asked for before a run, while the dialog is open.
    const [askedInputs, setAskedInputs] = useState<ObjectSchema>();

    if (isLoading) {
        return (
            <div className="flex h-full items-center justify-center p-6">
                <div className="text-muted-foreground flex items-center gap-2 text-sm" role="status">
                    <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                    <Trans>Loading workflow...</Trans>
                </div>
            </div>
        );
    }

    if (!workflow) {
        return (
            <div className="flex h-full items-center justify-center p-6">
                <div className="surface-raised flex flex-col items-center rounded-xl px-8 py-10 text-center">
                    <div aria-hidden="true" className="surface-well text-muted-foreground mb-3 flex size-12 items-center justify-center rounded-xl">
                        <FlowArrowIcon className="size-6" />
                    </div>
                    <h1 className="text-sm font-semibold">
                        <Trans>Workflow not found</Trans>
                    </h1>
                </div>
            </div>
        );
    }

    const route = "/(chat)/workflow/$workflowId";

    // "Show step" selects the step and brings it into view; once the last choice is made the focus goes to the step.
    const showStep = (id: string): void => {
        useWorkflowStore.getState().selectNode(id);
        requestShowStep(id);
    };
    const focusStep = (id: string): void => {
        document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)?.focus();
    };

    const handleSave = () => {
        // A save that fails is tried again, and the save button says so.
        void flush();
    };

    // Each reason says what happens next, and only a save that is tried again says so.
    const notStartedBecause = (reason: FlushFailure): string => {
        switch (reason) {
            case "conflict": {
                return t`Choose which version to keep of the steps changed in two places, then run.`;
            }
            case "failed": {
                return t`The workflow could not be saved, so it was not started. It is tried again.`;
            }
            case "limited": {
                return t`Too many saves in a short time, so the workflow was not started. What you changed is kept and saved shortly; run it again then.`;
            }
            case "offline": {
                return t`You are offline, so the workflow could not be saved and was not started. It is saved when you are back online.`;
            }
            case "refused": {
                return t`The workflow could not be saved and was not started. Your changes are still on this page.`;
            }
            default: {
                return t`The workflow was not started.`;
            }
        }
    };

    // A run reads the saved workflow, so what is on the canvas is saved first, and it does not start on what is not.
    const handleRun = async () => {
        const saved = await flush();

        if (!saved.ok) {
            showError(notStartedBecause(saved.reason));

            return;
        }

        const { nodes } = useWorkflowStore.getState();
        const inputs = parseObjectSchema(nodes.find((node) => node.type === "input")?.data["schema"]);

        if (inputs.ok && Object.keys(inputs.value.properties).length > 0) {
            setAskedInputs(inputs.value);

            return;
        }

        await start();
    };

    return (
        <RouteErrorBoundary routeName={route}>
            <>
                {/* Header */}
                <header className="border-border/50 flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2.5">
                    <div className="min-w-0">
                        <h1 className="truncate text-sm font-semibold">{workflow.title}</h1>
                        {workflow.description && <p className="text-muted-foreground truncate text-xs">{workflow.description}</p>}
                    </div>
                    <div className="flex items-center gap-3">
                        {/* Collaborator facepile */}
                        <CollaboratorFacepile users={otherUsers} />
                        {/* Publish to gallery */}
                        <PublishDialog
                            currentCategory={workflow.galleryCategory}
                            currentDescription={workflow.description}
                            currentTags={workflow.galleryTags}
                            isPublished={workflow.isPublic ?? false}
                            projectId={workflowId}
                        />
                    </div>
                </header>

                <WorkflowConflictNotice conflicts={conflicts} onChoose={resolve} onSettled={focusStep} onShow={showStep} />

                {/* Canvas */}
                <div className="min-h-0 flex-1">
                    <WorkflowCanvas
                        collaborators={otherUsers}
                        onCursorMove={updateCursor}
                        onNodeSelect={updateSelectedNode}
                        onRun={handleRun}
                        onSave={handleSave}
                        onStartEditingNode={startEditingNode}
                        onStop={cancel}
                        onStopEditingNode={stopEditingNode}
                    />
                </div>

                {askedInputs && (
                    <RunInputsDialog
                        onClose={() => {
                            setAskedInputs(undefined);
                        }}
                        onStart={(inputs) => {
                            setAskedInputs(undefined);
                            void start(inputs);
                        }}
                        schema={askedInputs}
                    />
                )}
            </>
        </RouteErrorBoundary>
    );
};

export const Route = createFileRoute("/(chat)/workflow/$workflowId")({
    component: WorkflowPage,
    staleTime: 5 * 60 * 1000,
    preloadStaleTime: 30_000,
    gcTime: 10 * 60 * 1000,
    ssr: false,
    beforeLoad: ({ params }) => {
        const isValidLunoraId = isLunoraId(params.workflowId);

        if (!isValidLunoraId) {
            throw redirect({
                to: "/chat",
                search: {
                    redirectReason: "invalid-workflow-id",
                },
                replace: true,
            });
        }
    },
});
