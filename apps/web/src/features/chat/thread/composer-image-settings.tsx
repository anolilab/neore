"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import type { ImageSize } from "@neore/ai/models";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Separator } from "@neore/ui/components/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { HashIcon, ImagesIcon, LightningIcon, MagicWandIcon, ProhibitIcon, ShuffleIcon } from "@phosphor-icons/react";
import { clsx } from "clsx";
import type { FC, ReactNode } from "react";
import { useMemo } from "react";

import { CinemaToggleButton } from "@/features/chat/components/cinema-studio";
import type { ImageGenerationSettings } from "@/features/chat/core/stores/model-store";

import { ComposerMenuRow } from "./composer-menu";
import { COMPOSER_MENU_SELECT, COMPOSER_STRIP_SELECT } from "./composer-strip-select";
import { aspectRatiosFor } from "./image-aspect-ratios";

interface ComposerImageSettingsProps {
    className?: string;
    disabled?: boolean;
    onSettingsChange: (settings: Partial<ImageGenerationSettings>) => void;
    /** `main` shows what is changed most, `more` the rest. Both when left out. */
    part?: "main" | "more";
    settings: ImageGenerationSettings;
    supportedAspectRatios?: ReadonlyArray<string>;
    supportsNegativePrompt?: boolean;
}

// Abbreviated for compact display
const QUALITY_OPTIONS: { label: string; value: "hd" | "standard" }[] = [
    { label: "Std", value: "standard" },
    { label: "HD", value: "hd" },
];

const STYLE_OPTIONS: { label: MessageDescriptor; value: string }[] = [
    { label: msg`Auto`, value: "" },
    { label: msg`Vivid`, value: "vivid" },
    { label: msg`Natural`, value: "natural" },
    { label: msg`Anime`, value: "anime" },
    { label: msg`Photo`, value: "photographic" },
    { label: msg`Digital`, value: "digital-art" },
    { label: msg`Cinema`, value: "cinematic" },
];

const COUNT_OPTIONS: { label: string; value: number }[] = [
    { label: "1", value: 1 },
    { label: "2", value: 2 },
    { label: "3", value: 3 },
    { label: "4", value: 4 },
];

const DEFAULT_CINEMA = { enabled: true } as const;

/**
 * Pure size computation for an aspect ratio string.
 */
const getAspectRatioSize = (ratio: string): { height: number; width: number } => {
    const parts = ratio.replace("-hd", "").split(":");
    const w = Number(parts[0]) || 1;
    const h = Number(parts[1]) || 1;
    const baseSize = 12;

    if (w > h) {
        return { height: Math.round((baseSize * h) / w), width: baseSize };
    }

    if (h > w) {
        return { height: baseSize, width: Math.round((baseSize * w) / h) };
    }

    return { height: baseSize, width: baseSize };
};

/**
 * Visual preview of aspect ratio as a small rectangle.
 */
const AspectRatioPreview: FC<{ ratio: ImageSize }> = ({ ratio }) => {
    const size = getAspectRatioSize(ratio);

    return <div className="border-muted-foreground/50 shrink-0 border" style={{ height: size.height, width: size.width }} />;
};

/** In the More menu a setting stands on a row with its name; in a strip it stands alone. */
const Setting: FC<{ children: ReactNode; inMenu: boolean; label: string }> = ({ children, inMenu, label }) =>
    inMenu ? <ComposerMenuRow label={label}>{children}</ComposerMenuRow> : children;

const ComposerImageSettings: FC<ComposerImageSettingsProps> = ({
    className,
    disabled,
    onSettingsChange,
    part,
    settings,
    supportedAspectRatios,
    supportsNegativePrompt,
}) => {
    const { i18n, t } = useLingui();

    const availableAspectRatios = useMemo(() => aspectRatiosFor(supportedAspectRatios), [supportedAspectRatios]);

    const triggerClass = part === undefined ? "h-7 gap-1.5 border-border/50 px-2 text-xs" : { main: COMPOSER_STRIP_SELECT, more: COMPOSER_MENU_SELECT }[part];
    const showsMain = part !== "more";
    const showsMore = part !== "main";

    const aspectRatioItems = availableAspectRatios.map((ratio) => {
        return { label: typeof ratio.label === "string" ? ratio.label : i18n._(ratio.label), value: ratio.value };
    });
    const styleItems = STYLE_OPTIONS.map((option) => {
        return { label: i18n._(option.label), value: option.value || "auto" };
    });

    return (
        <div className={clsx(part === "more" ? "flex flex-col items-start gap-0.5" : "flex flex-wrap items-center gap-1", className)}>
            {/* ── Group 1: visual style ── */}

            {/* Aspect ratio */}
            {showsMain && availableAspectRatios.length > 1 && (
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <div className="inline-flex">
                                <Select
                                    disabled={disabled}
                                    items={aspectRatioItems}
                                    onValueChange={(value) => onSettingsChange({ aspectRatio: value as ImageSize })}
                                    value={settings.aspectRatio}
                                >
                                    <SelectTrigger aria-label={t`Aspect ratio`} className={triggerClass}>
                                        {/* On a narrow strip the frame beside the text shows the shape already. */}
                                        <span className="contents @max-[26rem]/strip:hidden">
                                            <AspectRatioPreview ratio={settings.aspectRatio} />
                                        </span>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {availableAspectRatios.map((ratio) => (
                                            <SelectItem key={ratio.value} value={ratio.value}>
                                                <div className="flex items-center gap-2">
                                                    <div className="w-4">
                                                        <AspectRatioPreview ratio={ratio.value} />
                                                    </div>
                                                    <span>{typeof ratio.label === "string" ? ratio.label : i18n._(ratio.label)}</span>
                                                    <span className="text-muted-foreground text-xs">{i18n._(ratio.description)}</span>
                                                </div>
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        }
                    />
                    <TooltipContent side="top">{t`Aspect ratio`}</TooltipContent>
                </Tooltip>
            )}

            {showsMore && (
                <>
                    {/* Quality */}
                    <Setting inMenu={part === "more"} label={t`Quality`}>
                        <Tooltip>
                            <TooltipTrigger
                                render={
                                    <div className="inline-flex">
                                        <Select
                                            disabled={disabled}
                                            items={QUALITY_OPTIONS}
                                            onValueChange={(value) => onSettingsChange({ quality: value as "hd" | "standard" })}
                                            value={settings.quality || "standard"}
                                        >
                                            <SelectTrigger aria-label={t`Quality`} className={triggerClass}>
                                                <LightningIcon className="text-muted-foreground size-3 shrink-0" />
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {QUALITY_OPTIONS.map((option) => (
                                                    <SelectItem key={option.value} value={option.value}>
                                                        {option.value === "hd" ? t`HD — sharp & detailed` : t`Standard — fast & efficient`}
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    </div>
                                }
                            />
                            <TooltipContent side="top">{t`Quality`}</TooltipContent>
                        </Tooltip>
                    </Setting>

                    {/* Style */}
                    <Setting inMenu={part === "more"} label={t`Style`}>
                        <Tooltip>
                            <TooltipTrigger
                                render={
                                    <div className="inline-flex">
                                        <Select
                                            disabled={disabled}
                                            items={styleItems}
                                            onValueChange={(value) => onSettingsChange({ style: value || undefined })}
                                            value={settings.style || ""}
                                        >
                                            <SelectTrigger aria-label={t`Style`} className={triggerClass}>
                                                <MagicWandIcon className="text-muted-foreground size-3 shrink-0" />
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
                                }
                            />
                            <TooltipContent side="top">{t`Style`}</TooltipContent>
                        </Tooltip>
                    </Setting>
                </>
            )}
            {part === undefined && <Separator className="mx-0.5 h-4" orientation="vertical" />}

            {showsMain && (
                <>
                    {/* ── Group 2: output count ── */}
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <div className="inline-flex">
                                    <Select
                                        disabled={disabled}
                                        onValueChange={(value) => onSettingsChange({ numImages: Number(value) })}
                                        value={String(settings.numImages ?? 1)}
                                    >
                                        <SelectTrigger aria-label={t`Number of images`} className={triggerClass}>
                                            <ImagesIcon className="text-muted-foreground size-3 shrink-0 @max-[26rem]/strip:hidden" />
                                            {part === "main" ? <Plural one="# image" other="# images" value={settings.numImages ?? 1} /> : <SelectValue />}
                                        </SelectTrigger>
                                        <SelectContent>
                                            {COUNT_OPTIONS.map((option) => (
                                                <SelectItem key={option.value} value={String(option.value)}>
                                                    <Plural one="# image" other="# images" value={option.value} />
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                            }
                        />
                        <TooltipContent side="top">{t`Number of images`}</TooltipContent>
                    </Tooltip>
                </>
            )}
            {part === undefined && <Separator className="mx-0.5 h-4" orientation="vertical" />}

            {showsMore && (
                <>
                    {/* ── Group 3: seed ── */}
                    <Setting inMenu={part === "more"} label={t`Seed`}>
                        <div className="border-border/50 flex h-7 items-center rounded-md border">
                            <HashIcon className="text-muted-foreground mx-1.5 size-3 shrink-0" />
                            <input
                                className="focus-visible:ring-ring/50 w-14 [appearance:textfield] bg-transparent text-xs focus:outline-none focus-visible:ring-1 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                                disabled={disabled}
                                max={2_147_483_647}
                                min={0}
                                onChange={(e) => onSettingsChange({ seed: e.target.value ? Number(e.target.value) : undefined })}
                                placeholder={t`Random`}
                                type="number"
                                value={settings.seed ?? ""}
                            />
                            <Tooltip>
                                <TooltipTrigger
                                    render={
                                        <button
                                            aria-label={t`Random seed`}
                                            className={clsx(
                                                "text-muted-foreground hover:text-foreground border-border/50 flex h-full items-center border-l px-1.5 transition-colors",
                                                disabled && "cursor-not-allowed opacity-50",
                                            )}
                                            disabled={disabled}
                                            onClick={() => onSettingsChange({ seed: Math.floor(Math.random() * 2_147_483_647) })}
                                            type="button"
                                        >
                                            <ShuffleIcon className="size-3" />
                                        </button>
                                    }
                                />
                                <TooltipContent side="top">{t`Random seed`}</TooltipContent>
                            </Tooltip>
                        </div>
                    </Setting>

                    {/* Negative prompt — only when model supports it */}
                    {supportsNegativePrompt && (
                        <>
                            {part === undefined && <Separator className="mx-0.5 h-4" orientation="vertical" />}
                            <Setting inMenu={part === "more"} label={t`Leave out`}>
                                <Tooltip>
                                    <TooltipTrigger
                                        render={
                                            <div className="border-border/50 inline-flex h-7 items-center rounded-md border">
                                                <ProhibitIcon className="text-muted-foreground mx-1.5 size-3 shrink-0" />
                                                <input
                                                    className="focus-visible:ring-ring/50 w-28 bg-transparent text-xs focus:outline-none focus-visible:ring-1"
                                                    disabled={disabled}
                                                    onChange={(e) => onSettingsChange({ negativePrompt: e.target.value || undefined })}
                                                    placeholder={t`Avoid...`}
                                                    type="text"
                                                    value={settings.negativePrompt ?? ""}
                                                />
                                            </div>
                                        }
                                    />
                                    <TooltipContent side="top">{t`Negative prompt — what to exclude`}</TooltipContent>
                                </Tooltip>
                            </Setting>
                        </>
                    )}

                    {part === undefined && <Separator className="mx-0.5 h-4" orientation="vertical" />}

                    {/* ── Cinema toggle ── */}
                    <CinemaToggleButton compact disabled={disabled} value={settings.cinema ?? DEFAULT_CINEMA} />
                </>
            )}
        </div>
    );
};

export default ComposerImageSettings;
