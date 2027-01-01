"use client";

import { useLingui } from "@lingui/react/macro";
import { DotsThreeIcon, DownloadSimpleIcon, ImageIcon, PauseIcon, PlayIcon, VideoCameraIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { Dialog, DialogClose, DialogPopup } from "@ui/components/dialog";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@ui/components/resizable";
import { ScrollArea } from "@ui/components/scroll-area";
import { ZoomableImage } from "@ui/components/zoomable-image";
import useKeyboardInset from "@ui/hooks/use-keyboard-inset";
import MOBILE_BREAKPOINT_QUERY from "@ui/utils/breakpoints";
import cn from "@ui/utils/cn";
import { saveFromUrl } from "@ui/utils/save-from-url";
import * as React from "react";
import { useCallback, useId, useMemo, useState } from "react";
import { useMediaMatch } from "rooks";

import { MediaPreviewDialogContext } from "./media-preview-dialog-context";
import { useMediaPreviewDialog } from "./use-media-preview-dialog";

// Types
export interface MediaItem {
    alt?: string;
    aspectRatio?: string;
    createdAt?: Date;
    duration?: number;
    id: string;
    prompt?: string;
    src: string;
    thumbnail?: string;
    type: "image" | "video";
}

// Root component
interface MediaPreviewDialogProps {
    children?: React.ReactNode;
    media: MediaItem | null;
    onOpenChange: (open: boolean) => void;
    open: boolean;
}

const MediaPreviewDialog = ({ children, media, onOpenChange, open }: MediaPreviewDialogProps) => {
    const { t } = useLingui();
    const isPhone = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const keyboardInset = useKeyboardInset(isPhone && open);
    const [isPlaying, setIsPlaying] = useState(false);
    const [wasOpen, setWasOpen] = useState(open);

    // Reset playing state when dialog closes. Adjusting during render rather
    // than in an effect avoids the extra commit a cascading setState causes.
    if (wasOpen !== open) {
        setWasOpen(open);

        if (!open) {
            setIsPlaying(false);
        }
    }

    const contextValue = useMemo(() => {
        return { isPhone, isPlaying, media, setIsPlaying };
    }, [isPhone, isPlaying, media]);

    return (
        <MediaPreviewDialogContext value={contextValue}>
            <Dialog onOpenChange={onOpenChange} open={open}>
                <DialogPopup
                    aria-label={t`Preview`}
                    bottomStickOnMobile={false}
                    className="max-h-[90vh] w-[95vw] max-w-5xl overflow-hidden p-0 max-md:fixed max-md:inset-0 max-md:max-h-none max-md:w-auto max-md:max-w-none max-md:rounded-none max-md:pointer-coarse:[&>button]:top-1.5 max-md:pointer-coarse:[&>button]:size-11"
                    data-keyboard={keyboardInset > 0 ? "open" : undefined}
                    showCloseButton
                    style={{ paddingBottom: keyboardInset }}
                >
                    {/* A phone's window is filled: the row with the button to close it stays put over what scrolls. */}
                    {isPhone && <p className="font-heading flex h-14 shrink-0 items-center border-b px-4 text-lg font-semibold">{t`Preview`}</p>}
                    {children}
                </DialogPopup>
            </Dialog>
        </MediaPreviewDialogContext>
    );
};

// Content wrapper with split layout
interface MediaPreviewDialogContentProps {
    children?: React.ReactNode;
    className?: string;
}

const MediaPreviewDialogContent = ({ children, className }: MediaPreviewDialogContentProps) => {
    const { isPhone } = useMediaPreviewDialog();

    return (
        <div
            className={cn("flex h-[80vh] max-md:h-auto max-md:min-h-0 max-md:flex-1 max-md:flex-col max-md:overflow-y-auto", className)}
            data-slot="media-preview-dialog-content"
        >
            {isPhone ? children : <ResizablePanelGroup orientation="horizontal">{children}</ResizablePanelGroup>}
        </div>
    );
};

/** One of the two halves: a column that can be resized, or on a phone a part of the page that scrolls. */
const PreviewPane = ({
    children,
    className,
    defaultSize,
    minSize,
}: {
    children: React.ReactNode;
    className?: string;
    defaultSize: number;
    minSize: number;
}) => {
    const { isPhone } = useMediaPreviewDialog();

    return isPhone ? (
        <div className={cn("shrink-0 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11", className)}>{children}</div>
    ) : (
        <ResizablePanel defaultSize={defaultSize} minSize={minSize}>
            {children}
        </ResizablePanel>
    );
};

// Preview panel (left side)
interface MediaPreviewPanelProps {
    children?: React.ReactNode;
    className?: string;
    defaultSize?: number;
    minSize?: number;
}

const MediaPreviewPanel = ({ children, className, defaultSize = 60, minSize = 30 }: MediaPreviewPanelProps) => {
    const { t } = useLingui();
    const { isPlaying, media, setIsPlaying } = useMediaPreviewDialog();
    const videoRef = React.useRef<HTMLVideoElement>(null);
    const [imageError, setImageError] = useState(false);

    const handlePlayPause = useCallback(() => {
        if (!videoRef.current) {
            return;
        }

        if (isPlaying) {
            videoRef.current.pause();
        } else {
            videoRef.current.play();
        }

        setIsPlaying(!isPlaying);
    }, [isPlaying, setIsPlaying]);

    const handleDownload = useCallback(() => {
        if (!media?.src) {
            return;
        }

        // Fetched first: a cross-origin `download` link would open the image in a tab under a random name.
        saveFromUrl(media.src, undefined, `${media.type}-${media.id}`).catch(() => undefined);
    }, [media]);

    if (!media) {
        return (
            <PreviewPane className="h-[45dvh]" defaultSize={defaultSize} minSize={minSize}>
                <div className={cn("bg-muted flex h-full items-center justify-center", className)}>
                    <ImageIcon className="text-muted-foreground size-16" />
                </div>
            </PreviewPane>
        );
    }

    const imageContent = imageError ? (
        <div className="flex flex-col items-center text-white/50">
            <ImageIcon className="mb-2 size-16" />
            <span>{t`Failed to load image`}</span>
        </div>
    ) : (
        <ZoomableImage alt={media.alt || t`Preview`} key={media.id} onError={() => setImageError(true)} src={media.src} />
    );

    return (
        <PreviewPane className="h-[45dvh]" defaultSize={defaultSize} minSize={minSize}>
            <div className={cn("dark relative flex h-full flex-col bg-black/95", className)}>
                {/* Media display */}
                <div className="relative flex flex-1 items-center justify-center p-4">
                    {media.type === "image" ? (
                        imageContent
                    ) : (
                        <video
                            className="max-h-full max-w-full object-contain"
                            controls={false}
                            onEnded={() => setIsPlaying(false)}
                            onPause={() => setIsPlaying(false)}
                            onPlay={() => setIsPlaying(true)}
                            ref={videoRef}
                            src={media.src}
                        />
                    )}
                </div>

                {/* Controls */}
                <div className="absolute right-0 bottom-0 left-0 bg-gradient-to-t from-black/80 to-transparent p-4">
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            {media.type === "video" && (
                                <Button
                                    aria-label={isPlaying ? t`Pause` : t`Play`}
                                    className="text-white hover:bg-white/20"
                                    onClick={handlePlayPause}
                                    size="icon-sm"
                                    variant="ghost"
                                >
                                    {isPlaying ? <PauseIcon aria-hidden="true" className="size-4" /> : <PlayIcon aria-hidden="true" className="size-4" />}
                                </Button>
                            )}
                            <span className="flex items-center gap-1.5 text-sm text-white/70">
                                {media.type === "image" ? <ImageIcon className="size-4" /> : <VideoCameraIcon className="size-4" />}
                                {media.aspectRatio}
                            </span>
                        </div>
                        <div className="flex items-center gap-2">
                            <Button aria-label={t`Download`} className="text-white hover:bg-white/20" onClick={handleDownload} size="icon-sm" variant="ghost">
                                <DownloadSimpleIcon aria-hidden="true" className="size-4" />
                            </Button>
                        </div>
                    </div>
                </div>

                {children}
            </div>
        </PreviewPane>
    );
};

// Settings panel (right side)
interface MediaPreviewSettingsPanelProps {
    children?: React.ReactNode;
    className?: string;
    defaultSize?: number;
    description?: string;
    minSize?: number;
    title?: string;
}

const MediaPreviewSettingsPanel = ({ children, className, defaultSize = 40, description, minSize = 25, title }: MediaPreviewSettingsPanelProps) => {
    const { t } = useLingui();
    const { isPhone, media } = useMediaPreviewDialog();

    return (
        <>
            {!isPhone && <ResizableHandle withHandle />}
            <PreviewPane defaultSize={defaultSize} minSize={minSize}>
                <div className={cn("bg-background flex h-full flex-col", className)}>
                    {/* Header */}
                    {(title || description) && (
                        <div className="border-b p-4">
                            {title && <h3 className="font-heading text-lg font-semibold">{title}</h3>}
                            {description && <p className="text-muted-foreground mt-1 text-sm">{description}</p>}
                        </div>
                    )}

                    {/* Settings content */}
                    <ScrollArea className="flex-1">
                        <div className="p-4">{children}</div>
                    </ScrollArea>

                    {/* Prompt display if available */}
                    {media?.prompt && (
                        <div className="border-t p-4">
                            <h4 className="text-muted-foreground mb-2 text-xs font-medium uppercase">{t`Original Prompt`}</h4>
                            <p className="text-foreground text-sm">{media.prompt}</p>
                        </div>
                    )}
                </div>
            </PreviewPane>
        </>
    );
};

/** Actions of the footer that a phone keeps behind one button, so those that run the image stay in view. */
const MediaPreviewDialogMoreActions = ({ children }: { children: React.ReactNode }) => {
    const { t } = useLingui();
    const [isShown, setIsShown] = useState(false);
    const id = useId();

    return (
        <>
            <Button
                aria-controls={id}
                aria-expanded={isShown}
                aria-label={t`More actions`}
                className="me-auto md:hidden"
                onClick={() => setIsShown((wasShown) => !wasShown)}
                size="icon"
                variant="ghost"
            >
                <DotsThreeIcon aria-hidden="true" className="size-5" />
            </Button>
            <div className={cn("flex-wrap gap-2 max-md:order-last max-md:w-full md:contents", isShown ? "flex" : "hidden")} id={id}>
                {children}
            </div>
        </>
    );
};

// Footer for action buttons
interface MediaPreviewDialogFooterProps {
    cancelLabel?: string;
    children?: React.ReactNode;
    className?: string;
    isSubmitting?: boolean;
    onSubmit?: () => void;
    submitLabel?: string;
}

const MediaPreviewDialogFooter = ({ cancelLabel, children, className, isSubmitting, onSubmit, submitLabel }: MediaPreviewDialogFooterProps) => {
    const { t } = useLingui();

    return (
        <div
            className={cn(
                "bg-muted/50 flex items-center justify-end gap-2 border-t px-4 py-3 max-md:shrink-0 max-md:flex-wrap max-md:in-data-[keyboard=open]:hidden max-md:pointer-coarse:[&_button]:min-h-11 max-md:pointer-coarse:[&_button]:min-w-11",
                className,
            )}
            data-slot="media-preview-dialog-footer"
        >
            {children}
            {/* A phone has the button over the image, always in view, and needs the room here. */}
            <DialogClose
                render={
                    <Button className="max-md:hidden" variant="outline">
                        {cancelLabel ?? t`Cancel`}
                    </Button>
                }
            />
            {onSubmit && (
                <Button disabled={isSubmitting} onClick={onSubmit}>
                    {isSubmitting ? t`Generating...` : (submitLabel ?? t`Generate`)}
                </Button>
            )}
        </div>
    );
};

export { MediaPreviewDialog, MediaPreviewDialogContent, MediaPreviewDialogFooter, MediaPreviewDialogMoreActions, MediaPreviewPanel, MediaPreviewSettingsPanel };
