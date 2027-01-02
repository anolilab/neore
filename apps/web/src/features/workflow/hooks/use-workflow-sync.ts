import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";
import { isNativeShell } from "@/lib/native/bridge";
import { showError } from "@/lib/toast";
import { acquireUnloadGuard } from "@/lib/unload-guard";

import { withoutHistory } from "../stores/history-store";
import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import { openDraftSession, readHeldDraft, writeHeldDraft } from "../utils/held-draft-store";
import type { FlushResult } from "../utils/sync-engine";
import { SyncEngine } from "../utils/sync-engine";
import type { LoadedFrom, WorkflowRead } from "./workflow-arrival";
import { arrivalOf } from "./workflow-arrival";

/**
 * Keeps the open workflow and the server in step: saves what is changed after a pause, and takes in what another tab saved, merged into the canvas.
 * Autosave, the Save button, Ctrl+S, Run and leaving the page all go through the returned `flush`.
 * `workflow` is what the query holds now; `loaded` is what the canvas was loaded from (`useWorkflow`). The engine starts from the second, and is
 * then told the first, so a query that went empty and came back changed does not hand the engine a graph the canvas never had.
 */
const useWorkflowSync = (projectId: string | undefined, workflow: WorkflowRead | null | undefined, loaded: LoadedFrom | undefined) => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const userId = session?.user?.id;
    const patch = useMutation(crpc.workflow.functions.saveWorkflowPatch.mutationOptions());
    const patchRef = useRef(patch.mutateAsync);
    const engineRef = useRef<SyncEngine | undefined>(undefined);
    const workflowRef = useRef(workflow);
    const reloadRef = useRef<(id: Id<"projects">) => Promise<WorkflowRead>>(async () => {
        return {};
    });
    const textsRef = useRef({ kept: () => {}, left: () => {} });
    const status = useSyncStore((state) => state.status.phase);
    const isDirty = useWorkflowStore((state) => state.isDirty);
    // What was loaded for another account is not started from: the page may have been signed in to another one meanwhile.
    const isLoaded = loaded?.projectId === projectId && userId !== undefined && loaded?.userId === userId;
    const isHolding = isDirty || status !== "saved";

    // Written in an effect, not during render: React can replay or discard a render, and a ref write from one that never commits would leak.
    useEffect(() => {
        patchRef.current = patch.mutateAsync;
        workflowRef.current = workflow;
        reloadRef.current = async (id) =>
            (await queryClient.fetchQuery({
                ...crpc.workflow.functions.getWorkflow.queryOptions({ projectId: id, withRevisions: true }, { live: false }),
                staleTime: 0,
            })) as WorkflowRead;
        textsRef.current = {
            kept: () => {
                showError(t`Your version of a step could not be kept on this device. Choose before you leave this page.`);
            },
            left: () => {
                showError(t`A workflow you left could not be saved, and its last changes are lost.`);
            },
        };
    });

    useEffect(() => {
        if (!isLoaded || loaded === undefined || projectId === undefined || userId === undefined) {
            return undefined;
        }

        const id = projectId as Id<"projects">;
        const opened = openDraftSession(userId);
        const engine = new SyncEngine({
            onHeld: (heldProject, steps, chosen) => {
                // What waits for a choice is kept on this device, so leaving the page or reloading does not lose it.
                if (!writeHeldDraft(userId, heldProject, steps, chosen, opened)) {
                    textsRef.current.kept();
                }
            },
            onLeftFailed: () => {
                textsRef.current.left();
            },
            onStatus: useSyncStore.getState().set,
            projectId,
            quiet: withoutHistory,
            store: useWorkflowStore,
            userId,
            transport: {
                reload: async () => arrivalOf(await reloadRef.current(id)),
                savePatch: async (baseRevision, changes) => await patchRef.current({ baseRevision, changes, projectId: id }),
            },
        });

        engineRef.current = engine;
        useSyncStore.getState().reset();
        engine.start(arrivalOf(loaded.read));

        if (workflowRef.current) {
            engine.receive(arrivalOf(workflowRef.current));
        }

        engine.restoreHeld(readHeldDraft(userId, projectId));

        return () => {
            // What is unsaved goes from here, for this workflow: the canvas is about to be loaded with another.
            engine.dispose();
            engineRef.current = undefined;
            useSyncStore.getState().reset();
        };
    }, [isLoaded, loaded, projectId, userId]);

    // Everything the server has now, each time it changes: another tab's save, or the answer to this one coming back.
    useEffect(() => {
        if (workflow) {
            engineRef.current?.receive(arrivalOf(workflow));
        }
    }, [workflow]);

    // A tab that is hidden or closed sends what is left (the browser may not wait for it), and the network going or coming back is told to the engine.
    useEffect(() => {
        const send = (): void => {
            engineRef.current?.keepHeld();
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
    const resolve = useCallback((id: string, choice: "mine" | "theirs") => {
        engineRef.current?.resolve(id, choice);
    }, []);

    return { flush, resolve };
};

export default useWorkflowSync;
