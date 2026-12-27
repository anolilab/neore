"use client";

/**
 * The settings the media preview dialog edits before a run: for an image its ratio, quality, style and camera, for a video its ratio,
 * duration and camera. Controlled: what the person changed goes to the gallery's draft through `onImageChange` / `onVideoChange`, and
 * nothing is written to the composer from here.
 */
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ImageSize } from "@neore/ai/models";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Slider } from "@neore/ui/components/slider";
import { VideoCameraIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { CinemaStudioControls } from "@/features/chat/components/cinema-studio";
import type { ImageGenerationSettings, VideoGenerationSettings } from "@/features/chat/core/stores/model-store";

import type { aspectRatiosFor } from "./image-aspect-ratios";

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

interface MediaRunSettingsProps {
    imageAspectRatios: ReturnType<typeof aspectRatiosFor>;
    imageSettings: ImageGenerationSettings;
    isImage: boolean;
    onImageChange: (patch: Partial<ImageGenerationSettings>) => void;
    onVideoChange: (patch: Partial<VideoGenerationSettings>) => void;
    videoSettings: VideoGenerationSettings;
}

const MediaRunSettings: FC<MediaRunSettingsProps> = ({ imageAspectRatios, imageSettings, isImage, onImageChange, onVideoChange, videoSettings }) => {
    const { i18n, t } = useLingui();
    const qualityItems = QUALITY_OPTIONS.map((option) => {
        return { label: typeof option.label === "string" ? option.label : i18n._(option.label), value: option.value };
    });
    const styleItems = STYLE_OPTIONS.map((option) => {
        return { label: i18n._(option.label), value: option.value || "auto" };
    });

    const formatDuration = (seconds: number): string => {
        if (seconds < 60) {
            return t`${seconds}s`;
        }

        const mins = Math.floor(seconds / 60);
        const secs = seconds % 60;

        return secs > 0 ? t`${mins}m ${secs}s` : t`${mins}m`;
    };

    return (
        <>
            {/* Settings based on mode */}
            {isImage ? (
                <>
                    {/* Aspect Ratio */}
                    <div className="space-y-2">
                        <Label className="text-sm font-medium">{t`Aspect Ratio`}</Label>
                        <Select onValueChange={(value) => onImageChange({ aspectRatio: value as ImageSize })} value={imageSettings.aspectRatio}>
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
                            onValueChange={(value) => onImageChange({ quality: value as "standard" | "hd" })}
                            value={imageSettings.quality || "standard"}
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
                            onValueChange={(value) => onImageChange({ style: value === "auto" ? undefined : value || undefined })}
                            value={imageSettings.style || "auto"}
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
                            <VideoCameraIcon className="mr-2 h-4 w-4" />
                            {t`Professional Camera Controls`}
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-4">
                            <CinemaStudioControls onChange={(cinema) => onImageChange({ cinema })} value={imageSettings.cinema || { enabled: false }} />
                        </CollapsibleContent>
                    </Collapsible>
                </>
            ) : (
                <>
                    {/* Video Aspect Ratio */}
                    <div className="space-y-2">
                        <Label className="text-sm font-medium">{t`Aspect Ratio`}</Label>
                        <Select onValueChange={(value) => onVideoChange({ aspectRatio: value as string })} value={videoSettings.aspectRatio}>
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
                            <span className="text-muted-foreground text-sm">{formatDuration(videoSettings.duration)}</span>
                        </div>
                        <Slider
                            max={60}
                            min={3}
                            onValueChange={(values) => {
                                const v = Array.isArray(values) ? (values[0] ?? 0) : values;

                                onVideoChange({ duration: v });
                            }}
                            step={1}
                            value={[videoSettings.duration]}
                        />
                        {/* Quick presets */}
                        <div className="flex flex-wrap gap-1">
                            {DURATION_MARKS.map((duration) => (
                                <Button
                                    className="h-7 px-2 text-xs"
                                    key={duration}
                                    onClick={() => onVideoChange({ duration })}
                                    size="sm"
                                    type="button"
                                    variant={videoSettings.duration === duration ? "default" : "outline"}
                                >
                                    {formatDuration(duration)}
                                </Button>
                            ))}
                        </div>
                    </div>

                    {/* Cinema Studio Controls */}
                    <Collapsible defaultOpen={false}>
                        <CollapsibleTrigger render={<Button className="w-full justify-start" type="button" variant="ghost" />}>
                            <VideoCameraIcon className="mr-2 h-4 w-4" />
                            {t`Professional Camera Controls`}
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-4">
                            <CinemaStudioControls onChange={(cinema) => onVideoChange({ cinema })} value={videoSettings.cinema || { enabled: false }} />
                        </CollapsibleContent>
                    </Collapsible>
                </>
            )}
        </>
    );
};

MediaRunSettings.displayName = "MediaRunSettings";

export default MediaRunSettings;
