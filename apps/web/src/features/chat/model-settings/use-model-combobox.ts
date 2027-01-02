"use client";

import { useLingui } from "@lingui/react/macro";
import { resolveRetiredModelId } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation as useReactQueryMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import type { ThreadRow } from "@/features/chat/core/context/chat-context-types";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { switchRefusalText } from "@/features/chat/host/switch-refusal";
import { trackEvent } from "@/lib/analytics";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { PendingAgentSwitch } from "./agent-switch-confirm-dialog";
import { canSwitchAgent } from "./can-switch-agent";
import { createLatestPickQueue } from "./latest-pick-queue";

interface UseModelComboboxProps {
    threadId?: string;
}

interface ThreadUpdateData {
    autoModel?: boolean;
    customSystemPrompt?: string;
    enabledFeatures?: string[];
    language?: string;
    model?: string;
    reasoningEffort?: number;
    statelessMode?: boolean;
}

const useModelCombobox = ({ threadId }: UseModelComboboxProps) => {
    const { i18n, t } = useLingui();
    const { getPendingSettings, loadThreadData, selectedModel, setPendingSettings, setSelectedModel } = useModelStore();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const router = useRouter();
    // A switch on a long conversation waits here for the user to see what it costs.
    // It belongs to the thread it was asked on: shown on another one it is gone, and confirming it there switches nothing.
    const [asked, setPendingSwitch] = useState<{ pending: PendingAgentSwitch; threadId: string } | null>(null);
    // The Auto choice being written to this thread, shown at once and until the write settles.
    const [autoWrite, setAutoWrite] = useState<{ enabled: boolean; threadId: string } | null>(null);
    const pendingSwitch = asked && asked.threadId === threadId ? asked.pending : null;

    useEffect(() => {
        setPendingSwitch((current) => (current?.threadId === threadId ? current : null));
    }, [threadId]);

    // Get thread data if we have a threadId
    const { data: thread } = useQuery(crpc.chat.functions.getThread.queryOptions(threadId ? { threadId: threadId as Id<"threads"> } : skipToken));

    // updateThread is an Action, wrapped with TanStack Query for state management
    // A write that is not made now must fail now: queued for a reconnect it would land on a choice the user has since changed.
    const { mutateAsync: updateThreadAction } = useReactQueryMutation({
        ...useLunoraActionOptions(api.chat.functions.updateThread),
        networkMode: "always",
        retry: 0,
    });

    const { mutateAsync: switchAgent } = useReactQueryMutation(useLunoraActionOptions(api.chat.agent_switch.switchThreadAgent));

    // Picks go to the server one at a time, in the order made, and only the newest may touch the store: a slow
    // answer to an earlier pick must not put its model back over the one the user ended on.
    const pickQueueRef = useRef(createLatestPickQueue());

    // A failed pick restores what the thread runs on NOW: the row captured when the pick was made can predate an
    // earlier pick that already switched it, and the live row may have landed before the failure did.
    const liveThreadRef = useRef(thread);

    useEffect(() => {
        liveThreadRef.current = thread;
    }, [thread]);

    // Get effective model (the agent of a switched thread, then the thread's model, then the pick)
    const effectiveModel = resolveRetiredModelId(thread?.activeAgent?.model ?? thread?.model ?? selectedModel);

    // A thread that runs on its own model chooses Auto; a switched thread's path decides its agent, so Auto is off there.
    // An existing thread that has not loaded yet has no Auto state to show, and the new-thread draft is not its own.
    const pendingAuto = useModelStore((state) => state.pendingSettings?.autoModel === true);
    const autoModel = threadId ? thread?.autoModel === true && !thread.activeAgent : pendingAuto;

    // Update thread settings
    const updateThread = async (data: ThreadUpdateData) => {
        if (threadId && thread) {
            // Update existing thread
            await updateThreadAction({
                model: thread.model,
                // `threadId` is the `/chat/$threadId` route param, which only names real threads.
                threadId: threadId as Id<"threads">,
                ...data,
            });
        } else {
            // Update pending settings for new thread
            const currentSettings = getPendingSettings() || {};

            setPendingSettings({
                ...currentSettings,
                ...data,
            });
        }
    };

    const revertSwitch = (id: string, row: ThreadRow) => {
        const live = liveThreadRef.current?._id === id ? liveThreadRef.current : row;

        loadThreadData({ mode: live.mode, model: live.activeAgent?.model ?? live.model }, id);
    };

    // Resolves true when the thread took the switch or the user was told why not; false when the server has no
    // transcript to switch in yet (no messages) and the pick is an edit of the thread's model instead.
    const runSwitch = async (newModel: string, id: string, row: ThreadRow, mode?: "full" | "portable") => {
        const { isLatest: isLatestPick, result: request } = pickQueueRef.current.run(
            async () =>
                await switchAgent({
                    clientId: crypto.randomUUID(),
                    ...(mode && { mode }),
                    target: { kind: "model", model: newModel },
                    threadId: id as Id<"threads">,
                }),
        );

        // The answer can land after the user opened another thread: the store belongs to that one by now.
        const isOnThread = () => useModelStore.getState().selectedModelThreadId === id;

        try {
            const result = await request;

            // Counted once the thread took the switch, not when it was picked: a cancelled confirm is no switch.
            if (result.switched) {
                trackEvent("model_switched", { from_model: row.activeAgent?.model ?? row.model ?? "", to_model: newModel });
            }

            if (!isLatestPick() || !isOnThread()) {
                return true;
            }

            // A pick that crosses the runner (a coding agent's thread to a model) makes a new thread and leaves this one as it
            // was: the next send belongs there.
            if (result.forkedThreadId) {
                await router.navigate({ params: { threadId: result.forkedThreadId }, search: {}, to: "/chat/$threadId" });

                return true;
            }

            // The thread decides the agent from here on, so a branch switch can move it: no local pick to keep.
            loadThreadData({ mode: row.mode, model: result.agent.kind === "model" ? result.agent.model : newModel }, id);

            return true;
        } catch (error) {
            if (!isLatestPick() || !isOnThread()) {
                return true;
            }

            if ((error as { data?: { code?: string } }).data?.code === "AGENT_SWITCH_UNSUPPORTED") {
                return false;
            }

            revertSwitch(id, row);
            showError(switchRefusalText(error, i18n) ?? (error instanceof Error ? error : t`Could not switch the model. Please try again.`));

            return true;
        }
    };

    // Past the cold-start threshold the user sees the cost first; the divider is written only after they agree.
    const startSwitch = async (newModel: string, id: string, row: ThreadRow) => {
        // The user picked again, or opened another thread, while the preview was in flight.
        const isStale = () => {
            const picked = useModelStore.getState();

            return picked.selectedModel !== newModel || picked.selectedModelThreadId !== id;
        };

        try {
            // Read fresh: the conversation grows between picks.
            const preview = await queryClient.fetchQuery({
                ...crpc.chat.agent_switch.previewAgentSwitch.queryOptions({ model: newModel, threadId: id as Id<"threads"> }, { live: false }),
                staleTime: 0,
            });

            // The user picked again while this was in flight: that pick owns the thread now.
            if (isStale()) {
                return true;
            }

            if (preview.coldStartCostly) {
                setPendingSwitch({ pending: { model: newModel, preview }, threadId: id });

                return true;
            }
        } catch {
            if (isStale()) {
                return true;
            }

            // No estimate is no reason to refuse, but the server must not pick a summary (and charge for it)
            // unasked: keep the whole history, which costs nothing extra.
            return await runSwitch(newModel, id, row, "full");
        }

        return await runSwitch(newModel, id, row);
    };

    const confirmSwitch = async (mode: "full" | "portable") => {
        const pending = pendingSwitch;

        setPendingSwitch(null);

        if (pending && threadId && thread) {
            await runSwitch(pending.model, threadId, thread, mode);
        }
    };

    const cancelSwitch = () => {
        setPendingSwitch(null);

        if (threadId && thread) {
            revertSwitch(threadId, thread);
        }
    };

    // Thread writes issued from this picker run one after another, in the order the user made them, so an older
    // toggle cannot commit after a newer pick. Each write names only the fields it changes.
    const threadWrites = useRef<Promise<unknown>>(Promise.resolve());
    const writeThread = (args: Parameters<typeof updateThreadAction>[0]) => {
        const write = threadWrites.current.catch(() => undefined).then(async () => await updateThreadAction(args));

        threadWrites.current = write;

        return write;
    };

    // Auto routes each send to a model the gateway picks. The thread's own model stays the fallback.
    const setAutoModel = async (enabled: boolean) => {
        if (threadId && thread) {
            const token = { enabled, threadId };

            setAutoWrite(token);

            try {
                await writeThread({ autoModel: enabled, threadId: threadId as Id<"threads"> });
            } finally {
                setAutoWrite((current) => (current === token ? null : current));
            }

            return;
        }

        if (threadId) {
            return;
        }

        setPendingSettings((previous) => {
            return { ...previous, autoModel: enabled };
        });
    };

    // Change model
    const changeModel = async (newModel: string) => {
        const previousModel = useModelStore.getState().selectedModel;

        // Always update local store for immediate UI feedback
        setSelectedModel(newModel, threadId);

        // Naming a model is choosing it, so Auto ends with the pick. A new thread holds it in the composer; an existing one
        // ends it in the same write that stores the model, or with the switch itself, so a pick that is cancelled or fails
        // leaves Auto as it was.
        if (autoModel && !threadId) {
            setPendingSettings((previous) => {
                return { ...previous, autoModel: false };
            });
        }

        // A text thread records the change as a switch in its transcript; the thread's own model stays
        // what it was created with, which is what a branch from before the switch runs on.
        // Naming the model the thread already runs is not a switch: it only ends Auto, with no divider.
        if (threadId && thread && autoModel && thread.model !== undefined && resolveRetiredModelId(thread.model) === newModel) {
            try {
                await writeThread({ autoModel: false, threadId: threadId as Id<"threads"> });
            } catch (error) {
                showError(error instanceof Error ? error : t`Could not change the model. Please try again.`);
            }

            return;
        }

        if (threadId && thread && canSwitchAgent(thread, newModel) && (await startSwitch(newModel, threadId, thread))) {
            return;
        }

        // If existing thread, also persist to Lunora. A switched thread keeps its model: it is the agent of every
        // branch from before the first switch, and a pick the server cannot switch to lives in the composer only.
        if (threadId && thread && !thread.activeAgent) {
            try {
                await writeThread({
                    ...(autoModel && { autoModel: false }),
                    model: newModel,
                    threadId: threadId as Id<"threads">,
                });
            } catch (error) {
                if (previousModel) {
                    setSelectedModel(previousModel, threadId);
                }

                showError(error instanceof Error ? error : t`Could not change the model. Please try again.`);

                return;
            }
        }

        // Switches on a thread are counted by `runSwitch`; this pick changed the model without one.
        if (previousModel && previousModel !== newModel) {
            trackEvent("model_switched", { from_model: previousModel, to_model: newModel });
        }
    };

    const pendingAutoWrite = autoWrite?.threadId === threadId ? autoWrite : null;

    return {
        autoModel: pendingAutoWrite ? pendingAutoWrite.enabled : autoModel,
        autoModelPending: pendingAutoWrite !== null,
        cancelSwitch,
        changeModel,
        confirmSwitch,
        pendingSwitch,
        model: effectiveModel,
        setAutoModel,
        thread,
        updateThread,
    };
};

export default useModelCombobox;
