"use client";

import { useLingui } from "@lingui/react/macro";
import { MAX_VOICE_TRANSCRIPT_CHARS } from "@neore/backend/document-limits";
import { Button } from "@neore/ui/components/button";
import { Textarea } from "@neore/ui/components/textarea";
import cn from "@neore/ui/utils/cn";
import { VoicemailIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useId, useState } from "react";

import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { NoteReach, VoiceNote } from "@/features/chat/core/utils/voice-note";
import { clockOf, peaksOf, secondsOf } from "@/features/chat/core/utils/voice-note";

import type { NoteTarget } from "./note-target-source";

const AudioWaveformPlayer = lazy(() => import("@neore/ui/components/file-renderers/audio-waveform-player"));

interface VoiceNoteCardProps {
    attachment: PendingAttachment & { voiceNote: VoiceNote };
    onRemove: () => void;
    /** Uploads it again after a failure. */
    onRetry: () => void;
    target: NoteTarget;
}

/** A recorded voice note in the composer: listen to it, correct its words, and see what the model gets of it, before it is sent. */
const VoiceNoteCard: FC<VoiceNoteCardProps> = ({ attachment, onRemove, onRetry, target: { modelName, reach } }) => {
    const { t } = useLingui();
    const { file, id, progress, restoredSize, revision = 0, status, voiceNote } = attachment;
    const { isCut, transcript } = voiceNote;
    const fieldId = useId();
    const noticeId = useId();
    const [recording, setRecording] = useState<{ peaks: number[]; url: string } | undefined>();
    // A note restored after a reload is an uploaded file id: its sound is on the server, its words are here.
    const hasBytes = restoredSize === undefined && file.size > 0;
    const seconds = secondsOf(restoredSize ?? file.size);
    const isUploading = status === "pending" || status === "uploading";
    const percent = progress ?? 0;
    const model = modelName ?? t`This model`;

    useEffect(() => {
        if (!hasBytes) {
            return undefined;
        }

        let isCurrent = true;
        const url = URL.createObjectURL(file);
        const read = async (): Promise<void> => {
            const peaks = peaksOf(await file.arrayBuffer());

            if (isCurrent) {
                setRecording({ peaks, url });
            }
        };

        void read();

        return () => {
            isCurrent = false;
            URL.revokeObjectURL(url);
        };
    }, [file, hasBytes]);

    const editTranscript = (text: string): void => {
        // Counted as an edit of the draft, so a send that waits for the upload does not go out with words the person is still changing.
        useChatUIStore.getState().updateAttachment(id, { revision: revision + 1, voiceNote: { transcript: text } });
    };

    const isBlank = transcript.trim() === "";
    const notices: Record<NoteReach, string> = {
        heard: isBlank
            ? t`${model} hears the recording. It has no transcript yet; add one for people who cannot listen.`
            : t`${model} hears the recording and reads the transcript.`,
        refused: t`A voice note cannot go with this request. Use a text chat with a cloud model, or remove the note.`,
        stateless: isBlank
            ? t`In stateless mode models get the transcript only, and this note has none. Type what you said.`
            : t`In stateless mode models get the transcript only.`,
        terms: isBlank
            ? t`Your sensitive terms cannot be taken out of a recording, so models get the transcript only, and this note has none. Type what you said.`
            : t`Your sensitive terms cannot be taken out of a recording, so models get the transcript only.`,
        transcript: isBlank
            ? t`${model} cannot hear recordings, and this note has no transcript. Type what you said, or pick a model that hears.`
            : t`${model} cannot hear recordings. It gets the transcript instead, so check it before you send.`,
        varies: isBlank
            ? t`A model that cannot hear recordings gets the transcript instead, and this note has none. Type what you said.`
            : t`A model that cannot hear recordings gets the transcript instead.`,
    };
    const needsAttention = reach === "refused" || (isBlank && reach !== "heard");

    return (
        <div
            aria-label={t`Voice note`}
            className="border-border w-full max-w-md rounded-lg border p-3"
            data-attachment-name={attachment.name}
            data-attachment-status={status}
            role="group"
        >
            <div className="flex items-center gap-2 text-sm">
                <VoicemailIcon aria-hidden="true" className="size-4 shrink-0" />
                <span className="shrink-0 font-medium">{t`Voice note`}</span>
                <span className="text-muted-foreground text-xs tabular-nums">{clockOf(seconds)}</span>
                {isUploading && <span className="text-muted-foreground min-w-0 truncate text-xs">{t`Uploading ${percent}%`}</span>}
                <Button
                    aria-label={t`Remove voice note`}
                    className="ml-auto pointer-coarse:size-11"
                    onClick={onRemove}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                >
                    <XIcon aria-hidden="true" />
                </Button>
            </div>

            {hasBytes && (
                // The player's own height, so the words below do not move when it arrives.
                <div className="mt-2 min-h-17">
                    {recording && (
                        <Suspense fallback={null}>
                            <AudioWaveformPlayer
                                className="my-0 max-w-none border-0 p-0"
                                duration={seconds}
                                peaks={recording.peaks}
                                showSave={false}
                                url={recording.url}
                            />
                        </Suspense>
                    )}
                </div>
            )}

            <label className="mt-2 block text-xs font-medium" htmlFor={fieldId}>
                {t`Transcript`}
            </label>
            <Textarea
                aria-describedby={noticeId}
                className="mt-1 max-h-40"
                id={fieldId}
                maxLength={MAX_VOICE_TRANSCRIPT_CHARS}
                onChange={(event) => editTranscript(event.target.value)}
                placeholder={t`Type what you said`}
                size="sm"
                value={transcript}
            />
            <div aria-live="polite" className="text-muted-foreground mt-1.5 space-y-1 text-xs" id={noticeId}>
                {isCut && !isBlank && <p>{t`The transcript stopped early, so words may be missing.`}</p>}
                <p className={cn(needsAttention && "text-amber-700 dark:text-amber-400")}>{notices[reach]}</p>
            </div>

            {status === "error" && (
                <div className="mt-2 flex items-center gap-2 text-xs text-red-700 dark:text-red-300">
                    <span role="alert">{t`Upload failed`}</span>
                    <Button onClick={onRetry} size="sm" type="button" variant="outline">
                        {t`Retry upload`}
                    </Button>
                </div>
            )}
        </div>
    );
};

export default VoiceNoteCard;
