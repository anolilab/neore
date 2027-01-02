import type { Id } from "@neore/backend/dataModel";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { withoutHistory } from "../stores/history-store";
import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { Arrival, FlushResult } from "../utils/sync-engine";
import { SyncEngine } from "../utils/sync-engine";

const NOT_RUNNING: FlushResult = { ok: false, reason: "stopped" };

/** What `getWorkflow` answers, as far as saving needs it. */
interface WorkflowRead {
    workflowContent?: unknown;
}

const arrivalOf = (workflow: WorkflowRead): Arrival => {
    const content = (workflow.workflowContent ?? {}) as Partial<Arrival>;

    return { edges: content.edges ?? [], nodes: content.nodes ?? [] };
};

/**
 * Keeps the open workflow and the server in step: saves the canvas after a pause, and takes in what another tab saved while this one has nothing
 * unsaved. Autosave, the Save button, Ctrl+S, Run and leaving the page all go through the returned `flush`.
 * `workflow` is what the page read (`useWorkflow`); the canvas is already loaded from it.
 */
const useWorkflowSync = (projectId: string | undefined, workflow: WorkflowRead | null | undefined) => {
    const crpc = useCRPC();
    const loadedFor = useWorkflowStore((state) => state.projectId);
    const whole = useMutation(crpc.workflow.functions.updateWorkflowContent.mutationOptions());
    const wholeRef = useRef(whole.mutateAsync);
    const engineRef = useRef<SyncEngine | undefined>(undefined);
    const workflowRef = useRef(workflow);
    const isLoaded = workflow != null && projectId !== undefined && loadedFor === projectId;

    // Written in an effect, not during render: React can replay or discard a render, and a ref write from one that never commits would leak.
    useEffect(() => {
        wholeRef.current = whole.mutateAsync;
        workflowRef.current = workflow;
    });

    useEffect(() => {
        const opened = workflowRef.current;

        if (!isLoaded || opened == null || projectId === undefined) {
            return undefined;
        }

        const id = projectId as Id<"projects">;
        const engine = new SyncEngine({
            onStatus: useSyncStore.getState().set,
            projectId,
            quiet: withoutHistory,
            store: useWorkflowStore,
            transport: {
                saveWhole: async (content) => {
                    await wholeRef.current({ projectId: id, workflowContent: content as never });
                },
            },
        });

        engineRef.current = engine;
        useSyncStore.getState().reset();
        engine.start(arrivalOf(opened));

        return () => {
            // What is unsaved goes from here, for this workflow: the canvas is about to be loaded with another.
            engine.dispose();
            engineRef.current = undefined;
            useSyncStore.getState().reset();
        };
    }, [isLoaded, projectId]);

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

    const flush = useCallback(async (): Promise<FlushResult> => (await engineRef.current?.flush()) ?? NOT_RUNNING, []);

    return { flush };
};

export default useWorkflowSync;
