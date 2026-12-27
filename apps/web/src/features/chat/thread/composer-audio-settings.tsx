"use client";

import { useLingui } from "@lingui/react/macro";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Separator } from "@neore/ui/components/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { GaugeIcon, MicrophoneStageIcon, WaveformIcon } from "@phosphor-icons/react";
import { clsx } from "clsx";
import type { FC } from "react";

import { COMPOSER_STRIP_SELECT } from "./composer-strip-select";

export interface AudioGenerationSettings {
    speed?: number;
    voice?: string;
}

interface ComposerAudioSettingsProps {
    className?: string;
    disabled?: boolean;
    onSettingsChange: (settings: Partial<AudioGenerationSettings>) => void;
    /** `voice` is the large frame beside the text, `main` the rest. Both, side by side, when left out. */
    part?: "main" | "voice";
    settings: AudioGenerationSettings;
}

const VOICE_OPTIONS: { label: string; value: string }[] = [
    { label: "Alloy", value: "alloy" },
    { label: "Echo", value: "echo" },
    { label: "Fable", value: "fable" },
    { label: "Onyx", value: "onyx" },
    { label: "Nova", value: "nova" },
    { label: "Shimmer", value: "shimmer" },
];

const SPEED_OPTIONS: { label: string; value: number }[] = [
    { label: "0.5×", value: 0.5 },
    { label: "0.75×", value: 0.75 },
    { label: "1×", value: 1 },
    { label: "1.25×", value: 1.25 },
    { label: "1.5×", value: 1.5 },
];

const SPEED_ITEMS = SPEED_OPTIONS.map((option) => {
    return { label: option.label, value: String(option.value) };
});

const ComposerAudioSettings: FC<ComposerAudioSettingsProps> = ({ className, disabled, onSettingsChange, part, settings }) => {
    const { t } = useLingui();

    const triggerClass = part === "main" ? COMPOSER_STRIP_SELECT : "h-7 gap-1.5 border-border/50 px-2 text-xs";

    return (
        <div className={clsx("flex flex-wrap items-center gap-1", className)}>
            {part !== "main" && (
                <>
                    {/* ── Voice ── */}
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <div className="inline-flex">
                                    <Select
                                        disabled={disabled}
                                        items={VOICE_OPTIONS}
                                        onValueChange={(value) => onSettingsChange({ voice: value ?? undefined })}
                                        value={settings.voice || "alloy"}
                                    >
                                        <SelectTrigger
                                            aria-label={t`Voice`}
                                            className={
                                                part === "voice"
                                                    ? "bg-muted hover:bg-muted flex h-24! w-24 flex-col items-center justify-center gap-1 rounded-[14px] border-0 p-0 text-xs font-medium shadow-none *:data-[slot=select-value]:flex-none max-sm:h-21! max-sm:w-21 [&>svg:last-child]:hidden"
                                                    : triggerClass
                                            }
                                        >
                                            {part === "voice" ? (
                                                <WaveformIcon aria-hidden="true" className="text-foreground size-8 shrink-0" />
                                            ) : (
                                                <MicrophoneStageIcon className="text-muted-foreground size-3 shrink-0" />
                                            )}
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {VOICE_OPTIONS.map((option) => (
                                                <SelectItem key={option.value} value={option.value}>
                                                    {option.label}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                            }
                        />
                        <TooltipContent side="top">{t`Voice`}</TooltipContent>
                    </Tooltip>
                </>
            )}
            {part === undefined && <Separator className="mx-0.5 h-4" orientation="vertical" />}
            {part !== "voice" && (
                <>
                    {/* ── Speed ── */}
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <div className="inline-flex">
                                    <Select
                                        disabled={disabled}
                                        items={SPEED_ITEMS}
                                        onValueChange={(value) => onSettingsChange({ speed: Number(value) })}
                                        value={String(settings.speed || 1)}
                                    >
                                        <SelectTrigger aria-label={t`Speed`} className={triggerClass}>
                                            <GaugeIcon className="text-muted-foreground size-3 shrink-0" />
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {SPEED_OPTIONS.map((option) => (
                                                <SelectItem key={option.value} value={String(option.value)}>
                                                    {option.label}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                            }
                        />
                        <TooltipContent side="top">{t`Speed`}</TooltipContent>
                    </Tooltip>
                </>
            )}
        </div>
    );
};

export default ComposerAudioSettings;
