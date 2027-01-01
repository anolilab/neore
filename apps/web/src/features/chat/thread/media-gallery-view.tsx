"use client";

/**
 * MediaGalleryView - Full gallery view for image/video generation mode
 *
 * Replaces MessageList when in image or video mode.
 * Displays all generated images/videos from the conversation in a gallery grid.
 * Supports a preview dialog that takes an item's prompt and settings over into the composer.
 */

import { useLingui } from "@lingui/react/macro";
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import type { ImageSize } from "@neore/ai/models";
import { secretSpans } from "@neore/ai/utils";
import type { MediaTileRun } from "@neore/backend/chat/media-run-stamp";
import { IMAGE_GENERATING_MARKER, isStoppedMedia, requestedImageCount, VIDEO_GENERATING_MARKER } from "@neore/backend/chat/media-run-stamp";
import { Button } from "@neore/ui/components/button";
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
import { StatusMessage } from "@neore/ui/components/status-message";
import { Textarea } from "@neore/ui/components/textarea";
import cn from "@neore/ui/utils/cn";
import { ImageIcon, SparkleIcon, VideoCameraIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import { useCopyFileAction } from "@/features/chat/copy-file/copy-file-action";
import { useChatError, useChatIsStreaming, useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import useCurrentModel from "@/features/chat/core/hooks/use-current-model";
import { selectAttachedReferences, selectSetAttachedReferences, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { ComposerMode, ImageGenerationSettings, VideoGenerationSettings } from "@/features/chat/core/stores/model-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { markComposerDraft } from "@/features/chat/core/utils/draft-origin";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

import { aspectRatiosFor, clampAspectRatio } from "./image-aspect-ratios";
import MediaRunSettings from "./media-run-settings";
import { leftOutCount } from "./media-tile-run";
import RunFailedNotice from "./run-failed-notice";
import { SECRET_GUARD_FLAG } from "./use-composer-secret-guard";
import { useTileRun } from "./use-tile-run";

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
    const { t } = useLingui();
    const models = useFeatureFlaggedModels();
    const modelsMap = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
    const { messages } = useChatMessages();
    const { isStreaming, mediaRunModel } = useChatIsStreaming();
    // The chat's own error banner (`ChatError`, shown under this view): a failed run it already tells is not told a second time here.
    const { error: chatError, regenerate } = useChatError();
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

    // The composer holds a draft that looks like a secret once (`use-composer-secret-guard.ts`, flag-gated); a run from the dialog is a send
    // too, so it is not an unchecked path: such a prompt is not sent, and the dialog says so. No second press: the person removes the secret.
    const secretGuardOn = useFeatureFlagEnabled(SECRET_GUARD_FLAG) === true;
    const looksLikeSecret = (text: string): boolean => secretGuardOn && text.length <= MAX_PROMPT_CHARS && secretSpans(text).length > 0;
    const [selectedItem, setSelectedItem] = useState<(MediaItem & Pick<GalleryItem, "filename">) | null>(null);
    const renderCopyFile = useCopyFileAction();
    const [dialogOpen, setDialogOpen] = useState(false);
    const [newPrompt, setNewPrompt] = useState("");
    // What the dialog changed, kept here until the person takes it over into the composer: the composer's own settings
    // (and so the next ordinary send) stay as they were while the dialog is open or cancelled.
    const [imageDraft, setImageDraft] = useState<Partial<ImageGenerationSettings>>({});
    const [videoDraft, setVideoDraft] = useState<Partial<VideoGenerationSettings>>({});
    // The tile the dialog is open on, and what its run was asked to do (`mediaRun`, recorded by the server): absent for a tile written
    // before the record, which then runs on the chat's current model and the composer's ticked references.
    const [selectedRun, setSelectedRun] = useState<MediaTileRun | undefined>(undefined);
    // The record's values are the dialog's DEFAULTS, shown and run with, but never written to the composer unless the person edits them: only
    // the draft (what they changed) goes over with "Use in composer", so a tile's seed does not become every later send's.
    const imageDefaults = useMemo(
        (): Partial<ImageGenerationSettings> =>
            selectedRun
                ? {
                      ...(selectedRun.aspectRatio !== undefined && { aspectRatio: selectedRun.aspectRatio as ImageSize }),
                      ...(selectedRun.numImages !== undefined && { numImages: selectedRun.numImages }),
                      ...(selectedRun.seed !== undefined && { seed: selectedRun.seed }),
                  }
                : {},
        [selectedRun],
    );
    const videoDefaults = useMemo(
        (): Partial<VideoGenerationSettings> =>
            selectedRun
                ? {
                      ...(selectedRun.aspectRatio !== undefined && { aspectRatio: selectedRun.aspectRatio }),
                      ...(selectedRun.duration !== undefined && { duration: selectedRun.duration }),
                  }
                : {},
        [selectedRun],
    );
    const dialogImageSettings = { ...imageSettings, ...imageDefaults, ...imageDraft };
    const dialogVideoSettings = { ...videoSettings, ...videoDefaults, ...videoDraft };
    // The composer's aspect ratios, narrowed to what the model on the composer supports (no model list: all of them).
    const currentModelDefinition = models.find((model) => model.id === currentModel);
    const supportedAspectRatios = currentModelDefinition?.aspectRatios as ReadonlyArray<string> | undefined;
    // How many reference images the model on the composer takes (0: none), the same cap the composer's picker uses.
    const maxReferenceImages = currentModelDefinition?.maxReferenceImages ?? 0;
    // Named so the message keeps its catalog entry and translations.
    const MAX_REFERENCE_IMAGES = maxReferenceImages;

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
            const mediaItem: MediaItem & Pick<GalleryItem, "filename"> = {
                alt: item.alt,
                aspectRatio: item.aspectRatio,
                createdAt: item.createdAt,
                duration: item.duration,
                filename: item.filename,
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

    // The dialog's runs (`use-tile-run.ts`): the tile's own model, references and settings, through the composer's guards.
    const tileRun = useTileRun({
        composerActive,
        dialogImageSettings,
        dialogVideoSettings,
        galleryItems,
        isGenerating,
        isImage,
        looksLikeSecret,
        mediaTypes,
        modelsMap,
        onStarted: () => handleDialogClose(false),
        selectedItem,
        selectedRun,
    });
    const { handleRun, runBusy, runModelName, runQueues, runReferences, tilePlan } = tileRun;
    // An object, so the line's placeholder keeps its catalog entry (`{0}`) and translations.
    const leftOut = { count: tilePlan === undefined ? 0 : leftOutCount(tilePlan) };
    const imageAspectRatios = aspectRatiosFor(tileRun.runAspectRatios);

    const editedPromptHasSecret = looksLikeSecret(newPrompt);
    const originalPromptHasSecret = looksLikeSecret(selectedItem?.prompt ?? "");
    // The model the skeleton names: the placeholder row's, and until it arrives the one this send used, so it reads the same before and after.
    const skeletonModel = pendingModel ?? mediaRunModel;
    const pendingModelName = skeletonModel ? (modelsMap.get(skeletonModel)?.name ?? skeletonModel) : undefined;
    // One cell per image the run asked for, one for a video. The run's own count comes from its placeholder; until that row
    // arrives, from the composer's count as the run began, so a later change of the setting never redraws a running run.
    const composerCount = Math.max(1, imageSettings.numImages ?? 1);
    const [countAtRunStart, setCountAtRunStart] = useState({ count: composerCount, runId });

    if (countAtRunStart.runId !== runId) {
        setCountAtRunStart({ count: composerCount, runId });
    }

    const pendingCells = Array.from({ length: isImage ? (pendingRequested ?? countAtRunStart.count) : 1 }, (_, index) => index);
    const Icon = isImage ? ImageIcon : VideoCameraIcon;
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
                        <XIcon className="mr-1 size-3.5" />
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
            <StatusMessage className="text-muted-foreground mb-2 text-center text-xs font-medium tracking-wider uppercase" data-testid="run-stopped">
                {runStopped && !showPending && (isImage ? t`Image generation stopped` : t`Generation stopped`)}
            </StatusMessage>

            {/* The last run failed (or was refused after its prompt was saved) and the chat's own error is not showing it: the reason, and Retry */}
            {runFailed !== undefined && !showPending && !chatError && (
                <RunFailedNotice
                    error={runFailed}
                    isImage={isImage}
                    onRetry={
                        composerActive
                            ? () => {
                                  // A failed run of the dialog is sent again as it was (its model, references and settings); a failed composer run reruns the reply.
                                  if (!tileRun.retryLastRun(pendingPrompt ?? "")) {
                                      void regenerate();
                                  }
                              }
                            : undefined
                    }
                />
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

                            <MediaRunSettings
                                imageAspectRatios={imageAspectRatios}
                                imageSettings={dialogImageSettings}
                                isImage={isImage}
                                onImageChange={(patch) =>
                                    setImageDraft((draft) => {
                                        return { ...draft, ...patch };
                                    })
                                }
                                onVideoChange={(patch) =>
                                    setVideoDraft((draft) => {
                                        return { ...draft, ...patch };
                                    })
                                }
                                videoSettings={dialogVideoSettings}
                            />

                            {composerActive && (
                                <div className="text-muted-foreground space-y-1 text-xs" data-testid="run-summary">
                                    {tileRun.modelFallback && (
                                        <p data-testid="run-summary-fallback">{t`This image's model is no longer available: the chat's model is used.`}</p>
                                    )}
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
                                    {leftOut.count > 0 && (
                                        <p data-testid="run-summary-unavailable">{t`${leftOut.count} reference(s) of this image are not available here and are left out.`}</p>
                                    )}
                                    {/* A live region that is always there, so the text it gains is announced: where the run goes when a reply is still on its way */}
                                    <p aria-live="polite" className="min-h-4" data-testid="run-queued" role="status">
                                        {runQueues ? t`Runs after the current reply.` : ""}
                                    </p>
                                </div>
                            )}
                        </div>
                    </MediaPreviewSettingsPanel>
                </MediaPreviewDialogContent>
                <MediaPreviewDialogFooter>
                    {selectedItem && renderCopyFile?.({ filename: selectedItem.filename, showLabel: true, url: selectedItem.src })}
                    <Button
                        disabled={!selectedItem?.prompt}
                        onClick={() => {
                            if (selectedItem?.prompt) {
                                setNewPrompt(selectedItem.prompt);
                            }
                        }}
                        variant="outline"
                    >
                        <SparkleIcon className="mr-2 size-4" />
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
                                    void handleRun(selectedItem?.prompt ?? "");
                                }}
                                variant="outline"
                            >
                                {t`Run again`}
                            </Button>
                            {/* The prompt as edited above */}
                            <Button
                                disabled={!newPrompt.trim() || newPrompt.length > MAX_PROMPT_CHARS || editedPromptHasSecret || runBusy}
                                onClick={() => {
                                    void handleRun(newPrompt);
                                }}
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
