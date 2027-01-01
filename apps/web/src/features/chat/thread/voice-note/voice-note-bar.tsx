"use client";

import { useLingui } from "@lingui/react/macro";
import { MAX_VOICE_NOTE_SECONDS } from "@neore/backend/document-limits";
import { Button } from "@neore/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { CheckIcon, CircleNotchIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { clockOf } from "@/features/chat/core/utils/voice-note";

import type { VoiceNoteFailure, VoiceNoteSession } from "./voice-note-session";

/** When the time left is pointed out. */
const LAST_SECONDS = 10;

interface VoiceNoteBarProps {
    /** Drops the recording, or closes the notice of a failed one. */
    onCancel: () => void;
    onRetry: () => void;
    session: VoiceNoteSession;
}

/** Takes the place of the composer's text row while a voice note is recorded. */
const VoiceNoteBar: FC<VoiceNoteBarProps> = ({ onCancel, onRetry, session }) => {
    const { t } = useLingui();
    const { failure, levels, phase, seconds } = useSyncExternalStore(session.subscribe, session.getState, session.getState);
    const mainButtonRef = useRef<HTMLButtonElement>(null);

    // The menu that opened the bar is gone, so focus moves to what a person needs next: finish, or try again.
    useEffect(() => {
        if (phase === "recording" || phase === "failed") {
            mainButtonRef.current?.focus();
        }
    }, [phase]);

    if (phase === "failed") {
        const reasons: Record<VoiceNoteFailure, string> = {
            busy: t`The microphone could not be opened. Another app may be using it.`,
            denied: t`Microphone access is blocked. Allow the microphone for this site in your browser's site settings, then try again.`,
            missing: t`No microphone found. Connect one, then try again.`,
            other: t`The recording could not start. Try again.`,
        };

        return (
            <div className="flex w-full flex-wrap items-center gap-2 py-2.5 text-sm">
                <span className="min-w-48 flex-1" role="alert">
                    {reasons[failure ?? "other"]}
                </span>
                <Button onClick={onRetry} ref={mainButtonRef} size="sm" type="button" variant="outline">
                    {t`Try again`}
                </Button>
                <Button onClick={onCancel} size="sm" type="button" variant="ghost">
                    {t`Close`}
                </Button>
            </div>
        );
    }

    const isEnding = phase === "recording" && MAX_VOICE_NOTE_SECONDS - seconds <= LAST_SECONDS;
    const statusTexts = {
        finishing: t`Finishing the transcript…`,
        recording: isEnding ? t`${LAST_SECONDS} seconds left` : t`Recording`,
        starting: t`Allow the microphone if your browser asks.`,
    };

    return (
        <div aria-label={t`Voice note recording`} className="flex w-full items-center gap-2 py-1.5" role="group">
            <span aria-live="polite" className="sr-only" role="status">
                {statusTexts[phase]}
            </span>
            <Tooltip>
                <TooltipTrigger
                    render={
                        <Button
                            aria-label={t`Discard recording`}
                            className="size-[34px] shrink-0 pointer-coarse:size-11"
                            onClick={onCancel}
                            size="icon"
                            type="button"
                            variant="ghost"
                        >
                            <XIcon aria-hidden="true" className="size-4" />
                        </Button>
                    }
                />
                <TooltipContent side="bottom">{t`Discard recording`}</TooltipContent>
            </Tooltip>

            {phase === "recording" ? (
                <>
                    <span aria-hidden="true" className="bg-destructive size-2 shrink-0 rounded-full motion-safe:animate-pulse" />
                    {/* What the microphone hears, newest at the right edge */}
                    <span aria-hidden="true" className="relative h-8 min-w-0 flex-1 overflow-hidden">
                        <span className="absolute inset-y-0 end-0 flex gap-0.5">
                            {levels.map((level, index) => (
                                <span
                                    className="bg-foreground/70 h-full w-0.5 shrink-0 rounded-full"
                                    // The bars slide: each place shows a new level, it is not an item of its own.
                                    key={index}
                                    style={{ transform: `scaleY(${Math.max(0.08, level)})` }}
                                />
                            ))}
                        </span>
                    </span>
                    <span className={cn("text-muted-foreground shrink-0 text-xs tabular-nums", isEnding && "text-foreground font-medium")}>
                        {`${clockOf(seconds)} / ${clockOf(MAX_VOICE_NOTE_SECONDS)}`}
                    </span>
                </>
            ) : (
                <span aria-hidden="true" className="text-muted-foreground flex min-w-0 flex-1 items-center gap-2 text-sm">
                    <CircleNotchIcon className="size-4 shrink-0 motion-safe:animate-spin" />
                    {statusTexts[phase]}
                </span>
            )}

            <Button
                className="shrink-0 pointer-coarse:min-h-11"
                disabled={phase !== "recording"}
                onClick={session.finish}
                ref={mainButtonRef}
                size="sm"
                type="button"
            >
                {/* Not "Stop": a streaming reply's own Stop can be right beside it */}
                <CheckIcon aria-hidden="true" className="size-3.5" />
                {t`Done`}
            </Button>
        </div>
    );
};

export default VoiceNoteBar;
