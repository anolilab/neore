import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { isNativeShell } from "@/lib/native/bridge";
import { showError } from "@/lib/toast";
import { acquireUnloadGuard } from "@/lib/unload-guard";

import { withoutHistory } from "../stores/history-store";
import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { Arrival, FlushResult } from "../utils/sync-engine";
import { SyncEngine } from "../utils/sync-engine";

/** What `getWorkflow` answers, as far as saving needs it. */
interface WorkflowRead {
    workflowContent?: unknown;
}

/** The graph the canvas was loaded from. */
interface LoadedFrom {
    content: Partial<Arrival> | null;
    projectId: string;
}

const arrivalOf = (content: unknown): Arrival => {
    const graph = (content ?? {}) as Partial<Arrival>;

    return { edges: graph.edges ?? [], nodes: graph.nodes ?? [] };
};

/**
 * Keeps the open workflow and the server in step: saves the canvas after a pause, and takes in what another tab saved while this one has nothing
 * unsaved. Autosave, the Save button, Ctrl+S, Run and leaving the page all go through the returned `flush`.
 * `workflow` is what the query holds now; `loaded` is what the canvas was loaded from (`useWorkflow`). The engine starts from the second, and is
 * then told the first, so a query that went empty and came back changed does not hand the engine a graph the canvas never had.
 */
const useWorkflowSync = (projectId: string | undefined, workflow: WorkflowRead | null | undefined, loaded: LoadedFrom | undefined) => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const whole = useMutation(crpc.workflow.functions.updateWorkflowContent.mutationOptions());
    const wholeRef = useRef(whole.mutateAsync);
    const engineRef = useRef<SyncEngine | undefined>(undefined);
    const workflowRef = useRef(workflow);
    const leftFailedRef = useRef(() => {});
    const status = useSyncStore((state) => state.status.phase);
    const isDirty = useWorkflowStore((state) => state.isDirty);
    const isLoaded = loaded !== undefined && loaded.projectId === projectId;
    const isHolding = isDirty || status !== "saved";

    // Written in an effect, not during render: React can replay or discard a render, and a ref write from one that never commits would leak.
    useEffect(() => {
        wholeRef.current = whole.mutateAsync;
        workflowRef.current = workflow;
        leftFailedRef.current = () => {
            showError(t`A workflow you left could not be saved, and its last changes are lost.`);
        };
    });

    useEffect(() => {
        if (!isLoaded || projectId === undefined) {
            return undefined;
        }

        const id = projectId as Id<"projects">;
        const engine = new SyncEngine({
            onLeftFailed: () => {
                leftFailedRef.current();
            },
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
        engine.start(arrivalOf(loaded?.content));

        if (workflowRef.current) {
            engine.receive(arrivalOf(workflowRef.current.workflowContent));
        }

        return () => {
            // What is unsaved goes from here, for this workflow: the canvas is about to be loaded with another.
            engine.dispose();
            engineRef.current = undefined;
            useSyncStore.getState().reset();
        };
    }, [isLoaded, loaded, projectId]);

    // Everything the server has now, each time it changes: another tab's save, or the answer to this one coming back.
    useEffect(() => {
        if (workflow) {
            engineRef.current?.receive(arrivalOf(workflow.workflowContent));
        }
    }, [workflow]);

    // A tab that is hidden or closed sends what is left (the browser may not wait for it), and one that comes back online does not wait for its next try.
    useEffect(() => {
        const send = (): void => {
            void engineRef.current?.flush();
        };
        const goOnline = (): void => {
            engineRef.current?.setOnline(true);
        };
        const goOffline = (): void => {
            engineRef.current?.setOnline(false);
        };

        globalThis.addEventListener("online", goOnline);
        globalThis.addEventListener("offline", goOffline);
        globalThis.addEventListener("pagehide", send);

        return () => {
            globalThis.removeEventListener("online", goOnline);
            globalThis.removeEventListener("offline", goOffline);
            globalThis.removeEventListener("pagehide", send);
        };
    }, []);

    // The browser asks before the tab closes while something is unsaved. Not in the desktop app: a page that holds its window open with no one
    // to answer would keep the app from quitting.
    useEffect(() => {
        if (!isHolding || isNativeShell()) {
            return undefined;
        }

        return acquireUnloadGuard();
    }, [isHolding]);

    const flush = useCallback(async (): Promise<FlushResult> => (await engineRef.current?.flush()) ?? { ok: false, reason: "stopped" }, []);

    return { flush };
};

export default useWorkflowSync;
