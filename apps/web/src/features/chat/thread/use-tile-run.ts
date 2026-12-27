/**
 * The preview dialog's runs of a gallery tile: "Run again" and "Edit and run". One place builds what a run generates with (the tile's own model,
 * references and settings, from the record the server keeps of its run), one place decides where it goes (the composer's guards, shared
 * through `core/utils/send-guard.ts`: sent now, queued behind a reply or an earlier run, or refused), and the last run is remembered so a Retry of
 * its failure sends it again as it was, not as the chat's model and the server's defaults would.
 */
import { useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import type { MediaTileRun } from "@neore/backend/chat/media-run-stamp";
import type { GalleryItem } from "@neore/ui/components/image-gallery";
import type { MediaItem } from "@neore/ui/components/media-preview-dialog";
import { useRef, useState } from "react";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import { useChatActions, useChatIsStreaming, useChatThread } from "@/features/chat/core/context/chat-context";
import type { MediaRunOverrides } from "@/features/chat/core/context/send-message";
import useCurrentModel from "@/features/chat/core/hooks/use-current-model";
import { selectAttachedReferences, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { ImageGenerationSettings, VideoGenerationSettings } from "@/features/chat/core/stores/model-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { unmarkThisVisitIn } from "@/features/chat/core/stores/this-visit-queue";
import type { DraftOrigin } from "@/features/chat/core/utils/draft-origin";
import { draftRefusal, sendRoute } from "@/features/chat/core/utils/send-guard";
import { isSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useConnectionView } from "@/features/connection/hooks/use-connection";
import { showError, showInfo } from "@/lib/toast";

import { usePermissionModeSaving } from "./composer-permission-mode";
import { clampAspectRatio } from "./image-aspect-ratios";
import type { TileRunPlan } from "./media-tile-run";
import { planTileRun } from "./media-tile-run";

interface TileRunInput {
    composerActive: boolean;
    dialogImageSettings: ImageGenerationSettings;
    dialogVideoSettings: VideoGenerationSettings;
    galleryItems: ReadonlyArray<GalleryItem>;
    /** A media run of the chat is generating now (its placeholder row is pending): an earlier run is on its way. */
    isGenerating: boolean;
    isImage: boolean;
    looksLikeSecret: (text: string) => boolean;
    mediaTypes: ReadonlyMap<string, string>;
    modelsMap: ReadonlyMap<string, GatewayModel>;
    /** The run started or was queued: the dialog may close. */
    onStarted: () => void;
    selectedItem: MediaItem | null;
    selectedRun: MediaTileRun | undefined;
}

export interface TileRun {
    handleRun: (promptText: string) => Promise<void>;
    /** The tile's own model is no longer offered: the run uses the chat's. */
    modelFallback: boolean;
    /** Sends the last dialog run again as it was, when `failedPrompt` is its prompt; `false` when it is not (a failed composer run). */
    retryLastRun: (failedPrompt: string) => boolean;
    runAspectRatios: ReadonlyArray<string> | undefined;
    runBusy: boolean;
    runModelName: string;
    runQueues: boolean;
    runReferences: ReferenceSelection[];
    tilePlan: TileRunPlan | undefined;
}

interface LastRun {
    draftFrom: DraftOrigin | undefined;
    media: MediaRunOverrides;
    text: string;
    threadId: string | undefined;
}

export const useTileRun = ({
    composerActive,
    dialogImageSettings,
    dialogVideoSettings,
    galleryItems,
    isGenerating,
    isImage,
    looksLikeSecret,
    mediaTypes,
    modelsMap,
    onStarted,
    selectedItem,
    selectedRun,
}: TileRunInput): TileRun => {
    const { t } = useLingui();
    const { sendMessage } = useChatActions();
    const { isStreaming } = useChatIsStreaming();
    const { threadId } = useChatThread();
    const isOffline = useConnectionView() === "offline";
    const currentModel = useCurrentModel();
    const attachedReferences = useChatUIStore(selectAttachedReferences);
    const isSubmitting = useChatUIStore((state) => state.isSubmitting);
    // The composer is locked while the chat's permission mode is being saved: a run waits for it as a send does.
    const modeSaving = usePermissionModeSaving(threadId);
    const [runStarting, setRunStarting] = useState(false);
    const lastRun = useRef<LastRun | undefined>(undefined);

    const currentModelDefinition = modelsMap.get(currentModel);
    // The tile's own model when it is still offered; else the chat's, and the dialog says so.
    const tileModelDefinition = selectedRun ? modelsMap.get(selectedRun.model) : undefined;
    const modelFallback = selectedRun !== undefined && tileModelDefinition === undefined;
    const runModelDefinition = selectedRun && !modelFallback ? tileModelDefinition : currentModelDefinition;
    const runAspectRatios = runModelDefinition?.aspectRatios as ReadonlyArray<string> | undefined;
    const maxReferenceImages = currentModelDefinition?.maxReferenceImages ?? 0;
    const runModelName = runModelDefinition?.name ?? currentModelDefinition?.name ?? currentModel;

    const tilePlan =
        selectedRun && selectedItem && isImage
            ? planTileRun({
                  cap: runModelDefinition ? (runModelDefinition.maxReferenceImages ?? 0) : undefined,
                  composerReferences: attachedReferences,
                  items: galleryItems,
                  mediaTypes,
                  record: selectedRun,
                  tileSrc: selectedItem.src,
              })
            : undefined;
    const composerRunReferences = composerActive && isImage && maxReferenceImages > 0 ? attachedReferences : [];
    const runReferences = selectedRun ? (tilePlan?.references ?? []) : composerRunReferences;
    // A reply or an earlier run on its way queues the run (the composer's own policy), unless the chat has no queue to join.
    const routeNow = (): ReturnType<typeof sendRoute> =>
        sendRoute({ canQueue: Boolean(threadId), isOffline, isStreaming: isStreaming || isGenerating || isSendStarting(threadId) });
    const runRoute = routeNow();

    // What a run sends with, built in ONE place for the run sent now and the run queued: the mode, the settings of that mode, the tile's model
    // (the chat's for a tile with no record or whose model is gone), and its references.
    const buildOverrides = (): MediaRunOverrides => {
        return {
            // The ratio the run's model still supports, as the composer keeps its own when the model changes.
            imageSettings: isImage ? { ...dialogImageSettings, aspectRatio: clampAspectRatio(runAspectRatios, dialogImageSettings.aspectRatio) } : undefined,
            mode: isImage ? "image" : "video",
            ...(selectedRun && !modelFallback && { model: selectedRun.model }),
            references: runReferences,
            videoSettings: isImage ? undefined : dialogVideoSettings,
        };
    };

    /** Sends or queues a run; `true` when it started or was queued. */
    const dispatch = async (prompt: string, media: MediaRunOverrides, draftFrom: DraftOrigin | undefined): Promise<boolean> => {
        const route = routeNow();

        if (route === "offline") {
            showInfo(t`You are offline. Try again once you are back online.`, { id: "media-run-offline" });

            return false;
        }

        if (route === "wait") {
            return false;
        }

        lastRun.current = { draftFrom, media, text: prompt, threadId };

        // A reply or an earlier run is on its way: the run joins the composer's queue with what it was configured with, and its chip shows there.
        if (route === "queue" && threadId) {
            usePromptQueueStore.getState().enqueue(threadId, { attachments: [], ...(draftFrom && { draftFrom }), media, text: prompt });

            return true;
        }

        // A media run has no stream for the tab-wide sender to see end: what is queued in the chat waits for the person from here.
        if (threadId) {
            unmarkThisVisitIn(threadId);
        }

        setRunStarting(true);

        try {
            const outcome = await sendMessage(prompt, undefined, { ...(draftFrom && { draftFrom }), media });

            if (!outcome.started && outcome.failure) {
                showError(outcome.failure);
            }

            return outcome.started;
        } finally {
            setRunStarting(false);
        }
    };

    const handleRun = async (promptText: string): Promise<void> => {
        const prompt = promptText.trim();

        if (
            draftRefusal({
                isBusy: runStarting || modeSaving || useChatUIStore.getState().isSubmitting,
                looksLikeSecret: () => looksLikeSecret(prompt),
                text: prompt,
            }) !== undefined
        ) {
            return;
        }

        // The prompt started as the item's stored one, which a model or another chat may have written: even edited, it is not all
        // the person's own words (`draft-origin.ts`), as when it is taken over into the composer.
        if (await dispatch(prompt, buildOverrides(), selectedItem?.prompt ? "galleryPrompt" : undefined)) {
            onStarted();
        }
    };

    const retryLastRun = (failedPrompt: string): boolean => {
        const last = lastRun.current;

        if (!last || last.threadId !== threadId || last.text !== failedPrompt.trim()) {
            return false;
        }

        void dispatch(last.text, last.media, last.draftFrom);

        return true;
    };

    return {
        handleRun,
        modelFallback,
        retryLastRun,
        runAspectRatios,
        runBusy: runStarting || modeSaving || isSubmitting || runRoute === "wait",
        runModelName,
        runQueues: runRoute === "queue",
        runReferences,
        tilePlan,
    };
};
