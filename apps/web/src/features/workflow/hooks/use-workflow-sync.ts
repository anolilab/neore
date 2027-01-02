import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

import { withoutHistory } from "../stores/history-store";
import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { FlushResult } from "../utils/sync-engine";
import { SyncEngine } from "../utils/sync-engine";
import type { WorkflowRead } from "./workflow-arrival";
import { arrivalOf } from "./workflow-arrival";

/** Saves what changed instead of the whole graph. Off: every tab saves whole graphs, as before. */
export const WORKFLOW_PATCH_SAVE_FLAG = "workflowPatchSave";

/** How long a tab waits for the flag before it saves whole graphs: a tab that never hears from the flag service still saves. */
const FLAG_WAIT_MS = 2000;

/**
 * Keeps the open workflow and the server in step: saves what is changed after a pause, and takes in what another tab saved, merged into the canvas.
 * Autosave, the Save button, Ctrl+S, Run and leaving the page all go through the returned `flush`.
 * `workflow` is what the page read (`useWorkflow`); the canvas is already loaded from it.
 */
const useWorkflowSync = (projectId: string | undefined, workflow: WorkflowRead | null | undefined) => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const flag = useFeatureFlagEnabled(WORKFLOW_PATCH_SAVE_FLAG);
    const loadedFor = useWorkflowStore((state) => state.projectId);
    const [waitedFor, setWaitedFor] = useState<string | undefined>(undefined);
    const [latched, setLatched] = useState<{ id: string; mode: "patch" | "whole" } | undefined>(undefined);
    const waitingRef = useRef<((result: FlushResult) => void)[]>([]);
    const patch = useMutation(crpc.workflow.functions.saveWorkflowPatch.mutationOptions());
    const whole = useMutation(crpc.workflow.functions.updateWorkflowContent.mutationOptions());
    const patchRef = useRef(patch.mutateAsync);
    const wholeRef = useRef(whole.mutateAsync);
    const engineRef = useRef<SyncEngine | undefined>(undefined);
    const workflowRef = useRef(workflow);
    const reloadRef = useRef<(id: Id<"projects">) => Promise<WorkflowRead>>(async () => {
        return {};
    });
    const isLoaded = workflow != null && projectId !== undefined && loadedFor === projectId;
    const undecided = flag === undefined && waitedFor !== projectId;
    // Decided once for the workflow that is open: a flag that arrives later does not change how this tab saves halfway.
    const mode = latched !== undefined && latched.id === projectId ? latched.mode : undefined;

    // Written in an effect, not during render: React can replay or discard a render, and a ref write from one that never commits would leak.
    useEffect(() => {
        patchRef.current = patch.mutateAsync;
        wholeRef.current = whole.mutateAsync;
        workflowRef.current = workflow;
        reloadRef.current = async (id) =>
            (await queryClient.fetchQuery({
                ...crpc.workflow.functions.getWorkflow.queryOptions({ projectId: id, withRevisions: true }, { live: false }),
                staleTime: 0,
            })) as WorkflowRead;
    });

    useEffect(() => {
        if (projectId !== undefined && !undecided && latched?.id !== projectId) {
            setLatched({ id: projectId, mode: flag === true ? "patch" : "whole" });
        }
    }, [flag, latched?.id, projectId, undecided]);

    useEffect(() => {
        const timer = setTimeout(() => {
            setWaitedFor(projectId);
        }, FLAG_WAIT_MS);

        return () => {
            clearTimeout(timer);
        };
    }, [projectId]);

    useEffect(() => {
        const opened = workflowRef.current;

        if (!isLoaded || mode === undefined || opened == null || projectId === undefined) {
            return undefined;
        }

        const id = projectId as Id<"projects">;
        const engine = new SyncEngine({
            mode,
            onStatus: useSyncStore.getState().set,
            projectId,
            quiet: withoutHistory,
            store: useWorkflowStore,
            transport: {
                reload: async () => arrivalOf(await reloadRef.current(id)),
                savePatch: async (baseRevision, changes) => await patchRef.current({ baseRevision, changes, projectId: id }),
                saveWhole: async (content) => {
                    await wholeRef.current({ projectId: id, workflowContent: content as never });
                },
            },
        });

        engineRef.current = engine;

        // A save asked for before the engine was there (the switch was still unknown) goes now.
        for (let done = waitingRef.current.shift(); done !== undefined; done = waitingRef.current.shift()) {
            void engine.flush().then(done);
        }

        useSyncStore.getState().reset();
        engine.start(arrivalOf(opened));

        return () => {
            // What is unsaved goes from here, for this workflow: the canvas is about to be loaded with another.
            engine.dispose();
            engineRef.current = undefined;
            useSyncStore.getState().reset();
        };
    }, [isLoaded, mode, projectId]);

    // Everything the server has now, each time it changes: another tab's save, or the answer to this one coming back.
    useEffect(() => {
        if (workflow) {
            engineRef.current?.receive(arrivalOf(workflow));
        }
    }, [workflow]);

    // A tab that is closed or hidden sends what is left, and one that comes back online does not wait for its next try.
    useEffect(() => {
        const send = (): void => {
            void engineRef.current?.flush();
        };

        globalThis.addEventListener("online", send);
        window.addEventListener("pagehide", send);

        return () => {
            globalThis.removeEventListener("online", send);
            window.removeEventListener("pagehide", send);
        };
    }, []);

    const flush = useCallback(async (): Promise<FlushResult> => {
        const engine = engineRef.current;

        if (engine) {
            return await engine.flush();
        }

        // No engine yet: nothing is sent until it is there, so a workflow with nothing unsaved is saved, and another waits for it.
        if (!useWorkflowStore.getState().isDirty) {
            return { ok: true };
        }

        return await new Promise<FlushResult>((resolve) => {
            waitingRef.current.push(resolve);
        });
    }, []);
    const resolve = useCallback((id: string, choice: "mine" | "theirs") => {
        engineRef.current?.resolve(id, choice);
    }, []);

    return { flush, resolve };
};

export default useWorkflowSync;
