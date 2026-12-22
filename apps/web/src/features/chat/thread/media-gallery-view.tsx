"use client";

/**
 * MediaGalleryView - Full gallery view for image/video generation mode
 *
 * Replaces MessageList when in image or video mode.
 * Displays all generated images/videos from the conversation in a gallery grid.
 * Supports a preview dialog that takes an item's prompt and settings over into the composer.
 */

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import type { ImageSize } from "@neore/ai/models";
import { secretSpans } from "@neore/ai/utils";
import type { MediaTileRun } from "@neore/backend/chat/media-run-stamp";
import { IMAGE_GENERATING_MARKER, isStoppedMedia, requestedImageCount, VIDEO_GENERATING_MARKER } from "@neore/backend/chat/media-run-stamp";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import type { GalleryItem } from "@neore/ui/components/image-gallery";
import { ImageGallery, ImageGalleryKreaGrid } from "@neore/ui/components/image-gallery";
import { Label } from "@neore/ui/components/label";
import type { MediaItem } from "@neore/ui/components/media-preview-dialog";
import {
    MediaPreviewDialog,
    MediaPreviewDialogContent,
    MediaPreviewDialogFooter,
    MediaPreviewPanel,
    MediaPreviewSettingsPanel,
} from "@neore/ui/components/media-preview-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Slider } from "@neore/ui/components/slider";
import { Textarea } from "@neore/ui/components/textarea";
import cn from "@neore/ui/utils/cn";
import { ImageIcon, Sparkles, VideoIcon, X } from "lucide-react";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CinemaStudioControls } from "@/features/chat/components/cinema-studio";
import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import { useChatActions, useChatError, useChatIsStreaming, useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import type { MediaRunOverrides } from "@/features/chat/core/context/send-message";
import useCurrentModel from "@/features/chat/core/hooks/use-current-model";
import { selectAttachedReferences, selectSetAttachedReferences, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { ComposerMode, ImageGenerationSettings, VideoGenerationSettings } from "@/features/chat/core/stores/model-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { markComposerDraft } from "@/features/chat/core/utils/draft-origin";
import { draftRefusal, sendRoute } from "@/features/chat/core/utils/send-guard";
import { isSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useConnectionView } from "@/features/connection/hooks/use-connection";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { showError, showInfo } from "@/lib/toast";

import { aspectRatiosFor, clampAspectRatio } from "./image-aspect-ratios";
import { planTileRun } from "./media-tile-run";
import { SECRET_GUARD_FLAG } from "./use-composer-secret-guard";

/**
 * The composer's references once the gallery reports `ids` as its selection: the ones still ticked keep their place, a newly ticked
 * image goes last, and the list never passes `cap`.
 */
const referencesAfterTick = (
    current: ReadonlyArray<ReferenceSelection>,
    ids: ReadonlyArray<string>,
    items: ReadonlyArray<GalleryItem>,
    mediaTypes: ReadonlyMap<string, string>,
    cap: number,
): ReferenceSelection[] => {
    const wanted = new Set(ids);
    const kept = current.filter((reference) => wanted.has(reference.id));
    const keptIds = new Set(kept.map((reference) => reference.id));
    const added: ReferenceSelection[] = [];

    for (const item of items) {
        if (wanted.has(item.id) && !keptIds.has(item.id)) {
            added.push({ id: item.id, mimeType: mediaTypes.get(item.id) ?? "image/png", url: item.src });
        }
    }

    return [...kept, ...added].slice(0, cap);
};

/** The text of a user message: its text parts, joined by a space. */
const userMessageText = (parts: ReadonlyArray<{ text?: string; type: string }>): string => {
    let text = "";

    for (const part of parts) {
        if (part.type === "text" && part.text) {
            text += (text ? " " : "") + part.text;
        }
    }

    return text;
};

const QUALITY_OPTIONS: { label: MessageDescriptor | string; value: "standard" | "hd" }[] = [
    { label: msg`Standard`, value: "standard" },
    { label: "HD", value: "hd" },
];

const STYLE_OPTIONS: { label: MessageDescriptor; value: string }[] = [
    { label: msg`Auto`, value: "" },
    { label: msg`Vivid`, value: "vivid" },
    { label: msg`Natural`, value: "natural" },
    { label: msg`Anime`, value: "anime" },
    { label: msg`Photographic`, value: "photographic" },
    { label: msg`Digital Art`, value: "digital-art" },
    { label: msg`Cinematic`, value: "cinematic" },
];

// Video aspect ratio options (model-specific - see FAL_VIDEO_MODELS config)
const VIDEO_ASPECT_RATIOS: { description: MessageDescriptor; label: string; value: string }[] = [
    { description: msg`Landscape (wide)`, label: "16:9", value: "16:9" },
    { description: msg`Portrait (tall)`, label: "9:16", value: "9:16" },
    { description: msg`Square`, label: "1:1", value: "1:1" },
    { description: msg`Landscape (standard)`, label: "4:3", value: "4:3" },
    { description: msg`Portrait (standard)`, label: "3:4", value: "3:4" },
];

const DURATION_MARKS = [3, 5, 10, 15, 30, 60];

/** Visual preview of aspect ratio, rendered inside each SelectItem. */
const AspectRatioPreview: FC<{ ratio: string }> = ({ ratio }) => {
    const parts = ratio.replace("-hd", "").split(":");
    const w = Number(parts[0]) || 1;
    const h = Number(parts[1]) || 1;
    const baseSize = 12;

    let width = baseSize;
    let height = baseSize;

    if (w > h) {
        height = Math.round((baseSize * h) / w);
    } else if (h > w) {
        width = Math.round((baseSize * w) / h);
    }

    return <div className="border-muted-foreground/50 rounded-sm border" style={{ height, width }} />;
};

interface MediaGalleryViewProps {
    className?: string;

    /**
     * Whether this chat owns the composer. In a split view only the focused pane's chat does: the composer's references, model and
     * settings in the stores are that chat's, so a pane that does not own them neither ticks, shows the references strip nor takes
     * a prompt into the composer (the person focuses the pane's composer first, which shows the button).
     */
    composerActive?: boolean;
    maxWidth?: string;
}

/**
 * Full gallery view component for image/video mode.
 */
const MediaGalleryView: FC<MediaGalleryViewProps> = ({ className, composerActive = true, maxWidth = "65ch" }) => {
    const { i18n, t } = useLingui();
    const qualityItems = QUALITY_OPTIONS.map((option) => {
        return { label: typeof option.label === "string" ? option.label : i18n._(option.label), value: option.value };
    });
    const styleItems = STYLE_OPTIONS.map((option) => {
        return { label: i18n._(option.label), value: option.value || "auto" };
    });
    const models = useFeatureFlaggedModels();
    const modelsMap = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
    const { messages } = useChatMessages();
    const { isStreaming } = useChatIsStreaming();
    const { sendMessage } = useChatActions();
    // The chat's own error banner (`ChatError`, shown under this view): a failed run it already tells is not told a second time here.
    const { error: chatError, regenerate } = useChatError();
    const isOffline = useConnectionView() === "offline";
    const { isNewThread, thread, threadId } = useChatThread();
    const setComposerText = useChatUIStore((state) => state.setComposerText);
    const currentModel = useCurrentModel();
    // The one list of reference images: the composer's picker, the strip and a send read it too.
    const attachedReferences = useChatUIStore(selectAttachedReferences);
    const setAttachedReferences = useChatUIStore(selectSetAttachedReferences);

    // Get mode from thread data (source of truth) or store (for new threads or user changes)
    const storeNewThreadMode = useModelStore((state) => state.newThreadMode);
    const storeUserChangedMode = useModelStore((state) => state.userChangedMode && state.currentModeThreadId === threadId);
    const storeThreadMode = useModelStore((state) => state.threadModes.get(threadId || ""));

    const composerMode = useMemo((): ComposerMode => {
        if (isNewThread || !threadId) {
            return storeNewThreadMode;
        }

        // If user explicitly changed mode for this thread, use store value
        if (storeUserChangedMode) {
            return storeThreadMode || "text";
        }

        // Otherwise use thread's persisted mode
        return (thread?.mode as ComposerMode) || "text";
    }, [isNewThread, threadId, storeNewThreadMode, storeUserChangedMode, storeThreadMode, thread?.mode]);
    const isImage = composerMode === "image";
    const imageSettings = useModelStore((state) => state.imageSettings);
    const videoSettings = useModelStore((state) => state.videoSettings);
    const setImageSettings = useModelStore((state) => state.setImageSettings);
    const setVideoSettings = useModelStore((state) => state.setVideoSettings);

    // A run started from the dialog is on its way: its buttons wait, so a double press never sends twice.
    const [runStarting, setRunStarting] = useState(false);
    // The composer holds a draft that looks like a secret once (`use-composer-secret-guard.ts`, flag-gated); a run from the dialog is a send
    // too, so it is not an unchecked path: such a prompt is not sent, and the dialog says so. No second press: the person removes the secret.
    const secretGuardOn = useFeatureFlagEnabled(SECRET_GUARD_FLAG) === true;
    const looksLikeSecret = (text: string): boolean => secretGuardOn && text.length <= MAX_PROMPT_CHARS && secretSpans(text).length > 0;
    const [selectedItem, setSelectedItem] = useState<MediaItem | null>(null);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [newPrompt, setNewPrompt] = useState("");
    // What the dialog changed, kept here until the person takes it over into the composer: the composer's own settings
    // (and so the next ordinary send) stay as they were while the dialog is open or cancelled.
    const [imageDraft, setImageDraft] = useState<Partial<ImageGenerationSettings>>({});
    const [videoDraft, setVideoDraft] = useState<Partial<VideoGenerationSettings>>({});
    const dialogImageSettings = { ...imageSettings, ...imageDraft };
    const dialogVideoSettings = { ...videoSettings, ...videoDraft };
    // The composer's aspect ratios, narrowed to what the model on the composer supports (no model list: all of them).
    const currentModelDefinition = models.find((model) => model.id === currentModel);
    const supportedAspectRatios = currentModelDefinition?.aspectRatios as ReadonlyArray<string> | undefined;
    // How many reference images the model on the composer takes (0: none), the same cap the composer's picker uses.
    const maxReferenceImages = currentModelDefinition?.maxReferenceImages ?? 0;
    // Named so the message keeps its catalog entry and translations.
    const MAX_REFERENCE_IMAGES = maxReferenceImages;
    // The tile the dialog is open on, and what its run was asked to do (`mediaRun`, recorded by the server): absent for a tile written
    // before the record, which then runs on the chat's current model and the composer's ticked references.
    const [selectedRun, setSelectedRun] = useState<MediaTileRun | undefined>(undefined);
    // What a run from the dialog generates with: the tile's own model when its record has one, else the chat's current model.
    const runModelDefinition = selectedRun ? models.find((model) => model.id === selectedRun.model) : currentModelDefinition;
    const runAspectRatios = runModelDefinition?.aspectRatios as ReadonlyArray<string> | undefined;
    const imageAspectRatios = aspectRatiosFor(runAspectRatios);

    // The running generation, if any: the backend saves a pending message that holds a marker text. It carries the model;
    // the prompt is the user message before it. A run that is only streaming (no marker yet) shows the last prompt.
    const { isGenerating, pendingModel, pendingPrompt, pendingRequested, runFailed, runId, runStopped } = useMemo(() => {
        let lastUserPrompt: string | undefined;
        let lastUserId = "";
        let pending: { model?: string; prompt?: string; requested: number } | undefined;
        let stopped = false;
        // The reply of the last prompt failed (a job that ended in an error, or a run the server refused after saving the prompt): its reason.
        let failed: string | undefined;

        for (const message of messages) {
            if (message.role === "user") {
                lastUserPrompt = userMessageText(message.parts as { text?: string; type: string }[]) || lastUserPrompt;
                lastUserId = message.id;
                stopped = false;
                failed = undefined;

                continue;
            }

            if (message.role !== "assistant") {
                continue;
            }

            if (message.status === "failed") {
                failed = (message as { error?: string }).error ?? "";
            }

            for (const part of message.parts) {
                if (part.type !== "text") {
                    continue;
                }

                const { providerMetadata, text } = part as { providerMetadata?: unknown; text: string; type: "text" };

                // The person stopped the run this prompt started (`backend/lunora/chat/media-stop.ts`): its reply is a finished "Stopped" one.
                if (isStoppedMedia(providerMetadata)) {
                    stopped = true;
                }

                if (text === IMAGE_GENERATING_MARKER || text === VIDEO_GENERATING_MARKER) {
                    // The run's own request, stamped on the placeholder by the job: one image for a row that does not say.
                    pending = { model: message.model, prompt: lastUserPrompt, requested: requestedImageCount(providerMetadata) };
                }
            }
        }

        return {
            isGenerating: pending !== undefined,
            pendingModel: pending?.model,
            pendingPrompt: pending?.prompt ?? lastUserPrompt,
            pendingRequested: pending?.requested,
            runFailed: failed,
            runId: lastUserId,
            runStopped: stopped,
        };
    }, [messages]);

    // Brings the pending cells into view once per run: the gallery lists the newest batch first while the thread opens at its end, so
    // they would stay off screen. A run is the prompt it answers (the last user message), so the pending state flipping off and on inside
    // one run (the stream ends before the placeholder row arrives) never scrolls twice, and a person who scrolled away keeps their place.
    const pendingRef = useRef<HTMLDivElement>(null);
    const lastScrolledRun = useRef<string | null>(null);
    const showPending = isGenerating || isStreaming;

    useEffect(() => {
        if (!showPending || lastScrolledRun.current === runId) {
            return;
        }

        lastScrolledRun.current = runId;
        pendingRef.current?.scrollIntoView({ block: "start" });
    }, [runId, showPending]);

    // Extract generated images/videos from messages
    const { galleryItems, mediaTypes, tileRuns } = useMemo(() => {
        const items: GalleryItem[] = [];
        const types = new Map<string, string>();
        // What each reply's run was asked to do, by the reply (a tile's `batchId`).
        const runs = new Map<string, MediaTileRun>();
        let lastUserPrompt: string | undefined;

        for (const message of messages) {
            // Track the last user message text so we can use it as the prompt
            // for subsequent image/video generation (metadata.prompt may not be set
            // if the pending message's metadata wins in the group aggregation)
            if (message.role === "user") {
                const textContent = userMessageText(message.parts as { text?: string; type: string }[]);

                if (textContent) {
                    lastUserPrompt = textContent;
                }

                continue;
            }

            if (message.role !== "assistant") {
                continue;
            }

            const prompt = (message.metadata as { prompt?: string } | undefined)?.prompt || lastUserPrompt;
            const { mediaRun } = message as { mediaRun?: MediaTileRun };

            if (mediaRun) {
                runs.set(message.id, mediaRun);
            }

            const rawModel = message.model;
            // O(1) lookup via pre-built Map instead of O(n) .find() per message
            const modelDefinition = rawModel ? modelsMap.get(rawModel) : undefined;
            const modelName = modelDefinition?.name ?? rawModel;
            // `UIMessage` has no `createdAt`; the timestamp these messages actually
            // carry is `_creationTime` (see the cache seeding in chat-context and
            // streaming-placeholder). Reading `createdAt` made this permanently
            // `undefined`, which turned the "newest first" sort below into a no-op
            // and left the lightbox with no date.
            const rawCreatedAt: unknown = (message as unknown as { _creationTime?: unknown })._creationTime;
            const createdAt = typeof rawCreatedAt === "number" || typeof rawCreatedAt === "string" ? new Date(rawCreatedAt) : undefined;

            for (const part of message.parts) {
                if (part.type !== "file") {
                    continue;
                }

                // `referenceId` is the server's own name for the image in a media request (`msg:<row>:<n>`), stamped only on an image it would
                // take: the thread query walks the stored rows, which this merged message no longer shows.
                const filePart = part as {
                    data?: string;
                    filename?: string;
                    mediaType?: string;
                    nsfwStatus?: string;
                    referenceId?: string;
                    type: "file";
                    url?: string;
                };
                const itemId = filePart.referenceId ?? `${message.id}:${items.length}`;

                if (filePart.mediaType?.startsWith("image/") && (filePart.url || filePart.data)) {
                    items.push({
                        alt: filePart.filename || t`Generated image`,
                        batchId: message.id,
                        createdAt,
                        filename: filePart.filename,
                        id: itemId,
                        modelName,
                        nsfwStatus: filePart.nsfwStatus,
                        prompt,
                        // A tile with no id from the server offers no tick.
                        selectable: filePart.referenceId !== undefined,
                        src: filePart.url || filePart.data || "",
                        type: "image",
                    });
                    types.set(itemId, filePart.mediaType);
                } else if (filePart.mediaType?.startsWith("video/") && (filePart.url || filePart.data)) {
                    items.push({
                        alt: filePart.filename || t`Generated video`,
                        batchId: message.id,
                        createdAt,
                        filename: filePart.filename,
                        id: itemId,
                        modelName,
                        prompt,
                        src: filePart.url || filePart.data || "",
                        type: "video",
                    });
                }
            }
        }

        // Sort by creation date, newest first (stable: batches stay together because same batchId)
        const sorted = items.toSorted((a, b) => {
            if (!a.createdAt || !b.createdAt) {
                return 0;
            }

            return b.createdAt.getTime() - a.createdAt.getTime();
        });

        return { galleryItems: sorted, mediaTypes: types, tileRuns: runs };
    }, [messages, modelsMap, t]);

    // Filter items by mode
    const filteredItems = useMemo(
        () => galleryItems.filter((item) => (composerMode === "image" ? item.type === "image" : item.type === "video")),
        [galleryItems, composerMode],
    );

    const handleItemClick = useCallback(
        (item: GalleryItem) => {
            const mediaItem: MediaItem = {
                alt: item.alt,
                aspectRatio: item.aspectRatio,
                createdAt: item.createdAt,
                duration: item.duration,
                id: item.id,
                prompt: item.prompt,
                src: item.src,
                thumbnail: item.thumbnail,
                type: item.type,
            };
            const run = item.batchId === undefined ? undefined : tileRuns.get(item.batchId);

            setSelectedItem(mediaItem);
            setSelectedRun(run);
            setNewPrompt(item.prompt || "");
            // The dialog starts from what the tile's run was given, where the record knows it; the rest stays the composer's.
            setImageDraft(
                run
                    ? {
                          ...(run.aspectRatio !== undefined && { aspectRatio: run.aspectRatio as ImageSize }),
                          ...(run.numImages !== undefined && { numImages: run.numImages }),
                          ...(run.seed !== undefined && { seed: run.seed }),
                      }
                    : {},
            );
            setVideoDraft(
                run
                    ? { ...(run.aspectRatio !== undefined && { aspectRatio: run.aspectRatio }), ...(run.duration !== undefined && { duration: run.duration }) }
                    : {},
            );
            setDialogOpen(true);
        },
        [tileRuns],
    );

    // A tick adds the image to the composer's references, a second tick takes it off: the list keeps the order of the ticks, and the
    // pictures the picker attached stay in it, counting against the same cap.
    const handleSelectionChange = (ids: string[]): void => {
        setAttachedReferences(referencesAfterTick(attachedReferences, ids, filteredItems, mediaTypes, maxReferenceImages));
    };

    const handleClearSelection = useCallback(() => {
        setAttachedReferences([]);
    }, [setAttachedReferences]);

    const handleDialogClose = useCallback((open: boolean) => {
        setDialogOpen(open);

        if (!open) {
            setSelectedItem(null);
            setSelectedRun(undefined);
            setNewPrompt("");
            setImageDraft({});
            setVideoDraft({});
        }
    }, []);

    // Takes the dialog's prompt and settings over into the composer. The person presses send there: sending from here would
    // skip what the composer guards (a reply still streaming, offline, a draft already written there). The drafted ratio is kept only
    // while the model on the composer still supports it, as the composer keeps its own when the model changes.
    const handleUseInComposer = (): void => {
        if (!newPrompt.trim()) {
            return;
        }

        setComposerText(newPrompt.trim());
        setImageSettings(
            imageDraft.aspectRatio === undefined ? imageDraft : { ...imageDraft, aspectRatio: clampAspectRatio(supportedAspectRatios, imageDraft.aspectRatio) },
        );
        setVideoSettings(videoDraft);

        // It starts as the item's stored prompt, which a model or another chat may have written: even edited, it is
        // not all the person's own words (`draft-origin.ts`).
        if (selectedItem?.prompt) {
            markComposerDraft("galleryPrompt");
        }

        handleDialogClose(false);
    };

    // The dialog's run goes through the composer's own send, with what the dialog holds in place of the composer's settings: the composer's
    // draft, settings and ticked references stay as they are. It keeps the send's guards (a signed-out person is asked to sign in, a refusal
    // such as the daily limit reaches the chat) and passes the composer's own (`core/utils/send-guard.ts`, one policy for both): nothing
    // empty, too long, secret or while another send is being made, nothing offline, and while a reply or an earlier run is on its way it
    // joins the composer's queue (`QueuedPrompt.media`), which sends it when that ends, as configured here.
    // What a run from the dialog sends with, besides the prompt and the dialog's settings: the tile's own model and references, from the
    // record of its run, which the line above the buttons says; a tile with no record (an older one) takes the chat's current model and the
    // references ticked in the composer.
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
    const runModelName = runModelDefinition?.name ?? selectedRun?.model ?? currentModelDefinition?.name ?? currentModel;
    const runRoute = sendRoute({ canQueue: Boolean(threadId), isOffline, isStreaming: isStreaming || isSendStarting(threadId) });
    const isSubmittingNow = useChatUIStore((state) => state.isSubmitting);
    const handleRun = async (promptText: string): Promise<void> => {
        const prompt = promptText.trim();

        if (
            draftRefusal({
                isBusy: runStarting || useChatUIStore.getState().isSubmitting,
                looksLikeSecret: () => looksLikeSecret(prompt),
                text: prompt,
            }) !== undefined
        ) {
            return;
        }

        const route = sendRoute({ canQueue: Boolean(threadId), isOffline, isStreaming: isStreaming || isSendStarting(threadId) });

        if (route === "offline") {
            showInfo(t`You are offline. Try again once you are back online.`, { id: "media-run-offline" });

            return;
        }

        if (route === "wait") {
            return;
        }

        const overrides: MediaRunOverrides = {
            // The ratio the tile's model (the chat's, for a tile with no record) still supports, as the composer keeps its own when the model changes.
            imageSettings: isImage ? { ...dialogImageSettings, aspectRatio: clampAspectRatio(runAspectRatios, dialogImageSettings.aspectRatio) } : undefined,
            ...(selectedRun && { model: selectedRun.model }),
            references: runReferences,
            videoSettings: isImage ? undefined : dialogVideoSettings,
        };
        // The prompt started as the item's stored one, which a model or another chat may have written: even edited, it is not all
        // the person's own words (`draft-origin.ts`), as when it is taken over into the composer.
        const draftFrom = selectedItem?.prompt ? ("galleryPrompt" as const) : undefined;

        // A reply or an earlier run is on its way: the run joins the composer's queue with what it was configured with, and its chip shows there.
        if (route === "queue" && threadId) {
            usePromptQueueStore.getState().enqueue(threadId, { attachments: [], ...(draftFrom && { draftFrom }), media: overrides, text: prompt });
            handleDialogClose(false);

            return;
        }

        setRunStarting(true);

        try {
            const outcome = await sendMessage(prompt, undefined, { ...(draftFrom && { draftFrom }), media: overrides });

            if (outcome.started) {
                handleDialogClose(false);
            } else if (outcome.failure) {
                showError(outcome.failure);
            }
        } finally {
            setRunStarting(false);
        }
    };

    const formatDuration = (seconds: number): string => {
        if (seconds < 60) {
            return t`${seconds}s`;
        }

        const mins = Math.floor(seconds / 60);
        const secs = seconds % 60;

        return secs > 0 ? t`${mins}m ${secs}s` : t`${mins}m`;
    };

    // The buttons wait only while a send of this dialog is being made (or the composer is submitting); a reply or run on its way queues the run.
    const runBusy = runStarting || isSubmittingNow || runRoute === "wait";
    const runQueues = runRoute === "queue";
    const editedPromptHasSecret = looksLikeSecret(newPrompt);
    const originalPromptHasSecret = looksLikeSecret(selectedItem?.prompt ?? "");
    const pendingModelName = pendingModel ? (modelsMap.get(pendingModel)?.name ?? pendingModel) : undefined;
    // One cell per image the run asked for, one for a video. The run's own count comes from its placeholder; until that row
    // arrives, from the composer's count as the run began, so a later change of the setting never redraws a running run.
    const composerCount = Math.max(1, imageSettings.numImages ?? 1);
    const [countAtRunStart, setCountAtRunStart] = useState({ count: composerCount, runId });

    if (countAtRunStart.runId !== runId) {
        setCountAtRunStart({ count: composerCount, runId });
    }

    const pendingCells = Array.from({ length: isImage ? (pendingRequested ?? countAtRunStart.count) : 1 }, (_, index) => index);
    const Icon = isImage ? ImageIcon : VideoIcon;
    const title = isImage ? t`Image Generation` : t`Video Generation`;
    const emptyTitle = isImage ? t`No images yet` : t`No videos yet`;
    const emptyDescription = isImage
        ? t`Generated images will appear here. Start by describing what you want to create in the composer below.`
        : t`Generated videos will appear here. Start by describing what you want to create in the composer below.`;

    return (
        <div className={cn("media-gallery-view flex flex-col", className)} style={{ "--thread-max-width": maxWidth } as React.CSSProperties}>
            {/* The composer's references, as a send reads them – sticky so the count stays visible while scrolling */}
            {composerActive && isImage && maxReferenceImages > 0 && attachedReferences.length > 0 && (
                <div className="bg-background sticky top-0 z-10 mb-2 flex items-center justify-between rounded-lg border px-4 py-2.5">
                    <div className="flex items-center gap-3">
                        <div className="flex -space-x-1.5">
                            {attachedReferences.slice(0, 4).map((reference) => (
                                <div className="border-background size-7 overflow-hidden rounded-full border-2" key={reference.id}>
                                    <img alt={t`Selected reference`} className="size-full object-cover" src={reference.url} />
                                </div>
                            ))}
                        </div>
                        <span aria-live="polite" className="text-muted-foreground text-sm">
                            {t`${attachedReferences.length} of ${MAX_REFERENCE_IMAGES} references selected`}
                        </span>
                    </div>
                    <Button onClick={handleClearSelection} size="sm" variant="ghost">
                        <X className="mr-1 size-3.5" />
                        {t`Clear`}
                    </Button>
                </div>
            )}

            {/* Generation Loading State – Krea-style skeleton: the prompt and model it runs on, one cell per requested image */}
            {showPending && (
                <div className="space-y-1" ref={pendingRef}>
                    <div className="grid gap-1" style={{ gridTemplateColumns: "240px 1fr" }}>
                        <div className="flex min-h-[260px] flex-col gap-2 rounded-lg border border-black/[0.08] bg-zinc-100 p-4 dark:border-white/[0.05] dark:bg-[#161616]">
                            {pendingPrompt && <p className="line-clamp-6 text-sm break-words">{pendingPrompt}</p>}
                            {pendingModelName && <p className="text-muted-foreground mt-auto truncate text-xs">{pendingModelName}</p>}
                        </div>
                        <div className="grid grid-cols-2 gap-1">
                            {pendingCells.map((i) => (
                                <div
                                    className="aspect-[4/3] animate-pulse rounded-lg bg-zinc-200 dark:bg-white/[0.04]"
                                    data-testid="pending-cell"
                                    key={i}
                                    style={{ animationDelay: `${i * 80}ms` }}
                                />
                            ))}
                        </div>
                    </div>
                    <p className="text-muted-foreground mt-3 text-center text-xs font-medium tracking-wider uppercase">
                        {isImage ? t`Generating image...` : t`Generating video...`}
                    </p>
                </div>
            )}

            {/* The last run was stopped by its person: a finished state, not an error */}
            {runStopped && !showPending && (
                <p className="text-muted-foreground mb-2 text-center text-xs font-medium tracking-wider uppercase" data-testid="run-stopped" role="status">
                    {isImage ? t`Image generation stopped` : t`Generation stopped`}
                </p>
            )}

            {/* The last run failed (or was refused after its prompt was saved) and the chat's own error is not showing it: the reason, and Retry */}
            {runFailed !== undefined && !showPending && !chatError && (
                <div
                    className="border-destructive/30 bg-destructive/5 mb-2 flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5"
                    data-testid="run-failed"
                    role="alert"
                >
                    <div className="min-w-0 text-sm">
                        <p className="font-medium">{isImage ? t`Image generation failed` : t`Generation failed`}</p>
                        {runFailed && <p className="text-muted-foreground break-words">{runFailed}</p>}
                    </div>
                    {composerActive && (
                        <Button
                            onClick={() => {
                                void regenerate();
                            }}
                            size="sm"
                            variant="outline"
                        >
                            {t`Retry`}
                        </Button>
                    )}
                </div>
            )}

            {/* Gallery Content */}
            {filteredItems.length > 0 && (
                // A tick adds the image to the composer's references (`msg:<message>:<n>`, which the server resolves itself:
                // `backend/lunora/chat/reference-message.ts`), so it is offered only where the model takes references.
                <ImageGallery
                    items={filteredItems}
                    maxSelections={maxReferenceImages}
                    onItemClick={handleItemClick}
                    onSelectionChange={handleSelectionChange}
                    selectedIds={attachedReferences.map((reference) => reference.id)}
                    selectionEnabled={composerActive && isImage && maxReferenceImages > 0}
                >
                    <ImageGalleryKreaGrid />
                </ImageGallery>
            )}
            {filteredItems.length === 0 && !isGenerating && !isStreaming && (
                // Empty state - only show when not generating
                <div className="flex flex-1 flex-col items-center justify-center">
                    <div className="relative flex flex-col items-center py-24">
                        <div className="absolute -inset-16 rounded-full bg-zinc-100 blur-3xl dark:bg-white/[0.02]" />
                        <Icon className="relative size-14 text-zinc-300 dark:text-white/10" />
                        <p className="relative mt-6 text-base font-light text-zinc-400 dark:text-white/25">{emptyTitle}</p>
                        <p className="relative mt-2 max-w-xs text-center text-sm text-zinc-300 dark:text-white/15">{emptyDescription}</p>
                    </div>
                </div>
            )}

            {/* Media Preview Dialog */}
            <MediaPreviewDialog media={selectedItem} onOpenChange={handleDialogClose} open={dialogOpen}>
                <MediaPreviewDialogContent>
                    <MediaPreviewPanel defaultSize={55} minSize={35} />
                    <MediaPreviewSettingsPanel
                        defaultSize={45}
                        description={t`Change the prompt and settings, then run it or use it in the composer`}
                        minSize={30}
                        title={title}
                    >
                        <div className="space-y-6">
                            {/* Prompt Input */}
                            <div className="space-y-2">
                                <Label className="text-sm font-medium">{t`Prompt`}</Label>
                                <Textarea
                                    className="min-h-[100px] resize-none"
                                    onChange={(e) => setNewPrompt(e.target.value)}
                                    placeholder={isImage ? t`Describe the image you want to create...` : t`Describe the video you want to create...`}
                                    value={newPrompt}
                                />
                                {editedPromptHasSecret && (
                                    <p className="text-destructive text-sm" role="alert">
                                        {t`This prompt looks like it contains a secret. Remove it to run.`}
                                    </p>
                                )}
                            </div>

                            {/* Settings based on mode */}
                            {isImage ? (
                                <>
                                    {/* Aspect Ratio */}
                                    <div className="space-y-2">
                                        <Label className="text-sm font-medium">{t`Aspect Ratio`}</Label>
                                        <Select
                                            onValueChange={(value) =>
                                                setImageDraft((draft) => {
                                                    return { ...draft, aspectRatio: value as ImageSize };
                                                })
                                            }
                                            value={dialogImageSettings.aspectRatio}
                                        >
                                            <SelectTrigger aria-label={t`Aspect Ratio`}>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {imageAspectRatios.map((ratio) => (
                                                    <SelectItem key={ratio.value} value={ratio.value}>
                                                        <div className="flex items-center gap-2">
                                                            <AspectRatioPreview ratio={ratio.value} />
                                                            <span>{typeof ratio.label === "string" ? ratio.label : i18n._(ratio.label)}</span>
                                                            <span className="text-muted-foreground text-xs">({i18n._(ratio.description)})</span>
                                                        </div>
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    </div>

                                    {/* Quality */}
                                    <div className="space-y-2">
                                        <Label className="text-sm font-medium">{t`Quality`}</Label>
                                        <Select
                                            items={qualityItems}
                                            onValueChange={(value) =>
                                                setImageDraft((draft) => {
                                                    return { ...draft, quality: value as "standard" | "hd" };
                                                })
                                            }
                                            value={dialogImageSettings.quality || "standard"}
                                        >
                                            <SelectTrigger aria-label={t`Quality`}>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {QUALITY_OPTIONS.map((option) => (
                                                    <SelectItem key={option.value} value={option.value}>
                                                        {typeof option.label === "string" ? option.label : i18n._(option.label)}
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    </div>

                                    {/* Style */}
                                    <div className="space-y-2">
                                        <Label className="text-sm font-medium">{t`Style`}</Label>
                                        <Select
                                            items={styleItems}
                                            onValueChange={(value) =>
                                                setImageDraft((draft) => {
                                                    return { ...draft, style: value === "auto" ? undefined : value || undefined };
                                                })
                                            }
                                            value={dialogImageSettings.style || "auto"}
                                        >
                                            <SelectTrigger aria-label={t`Style`}>
                                                <SelectValue placeholder={t`Auto`} />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {STYLE_OPTIONS.map((option) => (
                                                    <SelectItem key={option.value || "auto"} value={option.value || "auto"}>
                                                        {i18n._(option.label)}
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    </div>

                                    {/* Cinema Studio Controls */}
                                    <Collapsible defaultOpen={false}>
                                        <CollapsibleTrigger render={<Button className="w-full justify-start" type="button" variant="ghost" />}>
                                            <VideoIcon className="mr-2 h-4 w-4" />
                                            {t`Professional Camera Controls`}
                                        </CollapsibleTrigger>
                                        <CollapsibleContent className="pt-4">
                                            <CinemaStudioControls
                                                onChange={(cinema) =>
                                                    setImageDraft((draft) => {
                                                        return { ...draft, cinema };
                                                    })
                                                }
                                                value={dialogImageSettings.cinema || { enabled: false }}
                                            />
                                        </CollapsibleContent>
                                    </Collapsible>
                                </>
                            ) : (
                                <>
                                    {/* Video Aspect Ratio */}
                                    <div className="space-y-2">
                                        <Label className="text-sm font-medium">{t`Aspect Ratio`}</Label>
                                        <Select
                                            onValueChange={(value) =>
                                                setVideoDraft((draft) => {
                                                    return { ...draft, aspectRatio: value as string };
                                                })
                                            }
                                            value={dialogVideoSettings.aspectRatio}
                                        >
                                            <SelectTrigger aria-label={t`Aspect Ratio`}>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {VIDEO_ASPECT_RATIOS.map((ratio) => (
                                                    <SelectItem key={ratio.value} value={ratio.value}>
                                                        <div className="flex items-center gap-2">
                                                            <AspectRatioPreview ratio={ratio.value} />
                                                            <span>{ratio.label}</span>
                                                            <span className="text-muted-foreground text-xs">({i18n._(ratio.description)})</span>
                                                        </div>
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    </div>

                                    {/* Duration */}
                                    <div className="space-y-3">
                                        <div className="flex items-center justify-between">
                                            <Label className="text-sm font-medium">{t`Duration`}</Label>
                                            <span className="text-muted-foreground text-sm">{formatDuration(dialogVideoSettings.duration)}</span>
                                        </div>
                                        <Slider
                                            max={60}
                                            min={3}
                                            onValueChange={(values) => {
                                                const v = Array.isArray(values) ? (values[0] ?? 0) : values;

                                                setVideoDraft((draft) => {
                                                    return { ...draft, duration: v };
                                                });
                                            }}
                                            step={1}
                                            value={[dialogVideoSettings.duration]}
                                        />
                                        {/* Quick presets */}
                                        <div className="flex flex-wrap gap-1">
                                            {DURATION_MARKS.map((duration) => (
                                                <Button
                                                    className="h-7 px-2 text-xs"
                                                    key={duration}
                                                    onClick={() =>
                                                        setVideoDraft((draft) => {
                                                            return { ...draft, duration };
                                                        })
                                                    }
                                                    size="sm"
                                                    type="button"
                                                    variant={dialogVideoSettings.duration === duration ? "default" : "outline"}
                                                >
                                                    {formatDuration(duration)}
                                                </Button>
                                            ))}
                                        </div>
                                    </div>

                                    {/* Cinema Studio Controls */}
                                    <Collapsible defaultOpen={false}>
                                        <CollapsibleTrigger render={<Button className="w-full justify-start" type="button" variant="ghost" />}>
                                            <VideoIcon className="mr-2 h-4 w-4" />
                                            {t`Professional Camera Controls`}
                                        </CollapsibleTrigger>
                                        <CollapsibleContent className="pt-4">
                                            <CinemaStudioControls
                                                onChange={(cinema) =>
                                                    setVideoDraft((draft) => {
                                                        return { ...draft, cinema };
                                                    })
                                                }
                                                value={dialogVideoSettings.cinema || { enabled: false }}
                                            />
                                        </CollapsibleContent>
                                    </Collapsible>
                                </>
                            )}

                            {composerActive && (
                                <div className="text-muted-foreground space-y-1 text-xs" data-testid="run-summary">
                                    {selectedRun ? (
                                        <p>
                                            {runReferences.length > 0
                                                ? t`Runs with ${runModelName} and ${runReferences.length} reference(s) from this image.`
                                                : t`Runs with ${runModelName}.`}
                                        </p>
                                    ) : (
                                        <p>
                                            {runReferences.length > 0
                                                ? t`Runs with ${runModelName} and ${runReferences.length} reference(s) from the composer.`
                                                : t`Runs with ${runModelName}.`}
                                        </p>
                                    )}
                                    {tilePlan !== undefined && tilePlan.unavailable > 0 && (
                                        <p data-testid="run-summary-unavailable">{t`${tilePlan.unavailable} reference(s) of this image are not available here and are left out.`}</p>
                                    )}
                                </div>
                            )}
                        </div>
                    </MediaPreviewSettingsPanel>
                </MediaPreviewDialogContent>
                <MediaPreviewDialogFooter>
                    <Button
                        disabled={!selectedItem?.prompt}
                        onClick={() => {
                            if (selectedItem?.prompt) {
                                setNewPrompt(selectedItem.prompt);
                            }
                        }}
                        variant="outline"
                    >
                        <Sparkles className="mr-2 size-4" />
                        {t`Use Original Prompt`}
                    </Button>
                    {composerActive && (
                        <Button onClick={handleUseInComposer} variant="outline">
                            {t`Use in composer`}
                        </Button>
                    )}
                    {/* Only the chat that owns the composer: the settings the dialog starts from are that chat's */}
                    {composerActive && (
                        <>
                            {/* The original prompt, with the settings as the dialog shows them */}
                            <Button
                                disabled={!selectedItem?.prompt || originalPromptHasSecret || runBusy}
                                onClick={() => {
                                    handleRun(selectedItem?.prompt ?? "");
                                }}
                                title={runQueues ? t`This runs after the current generation finishes.` : undefined}
                                variant="outline"
                            >
                                {t`Run again`}
                            </Button>
                            {/* The prompt as edited above */}
                            <Button
                                disabled={!newPrompt.trim() || newPrompt.length > MAX_PROMPT_CHARS || editedPromptHasSecret || runBusy}
                                onClick={() => {
                                    handleRun(newPrompt);
                                }}
                                title={runQueues ? t`This runs after the current generation finishes.` : undefined}
                            >
                                {t`Edit and run`}
                            </Button>
                        </>
                    )}
                </MediaPreviewDialogFooter>
            </MediaPreviewDialog>
        </div>
    );
};

MediaGalleryView.displayName = "MediaGalleryView";

export default MediaGalleryView;
