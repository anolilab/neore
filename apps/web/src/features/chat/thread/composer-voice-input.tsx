"use client";

/**
 * ComposerVoiceInput - Speech-to-text button for the composer
 *
 * Two engines, one UI:
 * - ElevenLabs Scribe realtime (`dictation/elevenlabs-scribe.ts`) when
 *   `/api/scribe-token` can mint a token for this user;
 * - otherwise the browser's Web Speech API.
 *
 * Either way the transcript is written live into the composer — partial text
 * shows as it is recognised and is replaced once finalised, in its own stretch of the text: it starts at the end of what the
 * composer holds then, and what is typed around it meanwhile stays. A take belongs to the chat it started in and ends, at any point,
 * when that chat is left (its words stay in that chat's draft). Integrates with the
 * `audioRecordToggle` keyboard shortcut event.
 *
 * While a take runs, a cancel button beside Stop throws it away: the microphone
 * is released at once and the transcript leaves the composer. Where a take cannot
 * start, the button stays, dimmed, and says why (`use-voice-input-block.ts`).
 */

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { buttonVariants } from "@neore/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon, MicrophoneIcon, MicrophoneSlashIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { composerInputNear } from "@/features/chat/split/focus-composer";

import type { ScribeSession } from "./dictation/elevenlabs-scribe";
import { fetchScribeToken, SCRIBE_CONNECTION_FAILED, SCRIBE_CONNECTION_LOST, startScribeSession } from "./dictation/elevenlabs-scribe";
import { joinTranscript } from "./dictation/pcm";
import { useVoiceInputBlock } from "./dictation/use-voice-input-block";
import { canCaptureRealtime, getSpeechRecognition } from "./dictation/web-speech";

type DictationStatus = "connecting" | "idle" | "listening" | "stopping";

/** What the Scribe session says of its own connection, each with its translation. Any other text (the server's) is shown as it came. */
const SCRIBE_REASONS: ReadonlyMap<string, MessageDescriptor> = new Map([
    [SCRIBE_CONNECTION_FAILED, msg`Connection to the transcription service failed`],
    [SCRIBE_CONNECTION_LOST, msg`Connection to the transcription service was lost`],
]);

/** An active session of either engine, reduced to what the button needs. */
interface ActiveDictation {
    /** Throws the take away: nothing it heard stays in the composer. */
    cancel: () => void;
    /** The person left the chat: the microphone and the connection go at once, what is in the draft stays, nothing more is written. */
    release: () => void;
    stop: () => Promise<void>;
}

/**
 * Live transcript bookkeeping. The take owns one stretch of the composer text (`added`) and rewrites only that stretch on every event,
 * so a partial the engine later revises is replaced rather than appended, and what the person typed before or after it, while
 * dictating, stays where it is. The first words go at the end of whatever the composer holds then.
 */
const createTranscriptWriter = () => {
    const committed: string[] = [];
    let partial = "";

    // What this take put into the composer, with the space ahead of it, and that space.
    let added = "";
    let lead = "";
    // The committed pieces the stretch holds; with the stretch edited away, only newer ones are written again.
    let rendered = 0;
    let from = 0;
    // Thrown away or let go: nothing more is written.
    let off = false;

    const render = () => {
        if (off) {
            return;
        }

        const { composerText, editComposerText } = useChatUIStore.getState();

        if (added !== "") {
            const at = composerText.lastIndexOf(added);

            if (at !== -1) {
                const next = joinTranscript("", ...committed.slice(from), partial);
                const replacement = next === "" ? "" : `${lead}${next}`;

                editComposerText(`${composerText.slice(0, at)}${replacement}${composerText.slice(at + added.length)}`);
                added = replacement;
                rendered = committed.length;

                return;
            }

            // Edited away: what stands is the person's now, and the words heard since go after it.
            from = rendered;
            added = "";
        }

        const next = joinTranscript("", ...committed.slice(from), partial);

        if (next === "") {
            return;
        }

        const text = joinTranscript(composerText, next);

        added = text.slice(composerText.length);
        lead = added.slice(0, added.length - next.length);
        rendered = committed.length;
        editComposerText(text);
    };

    return {
        commit: (text: string) => {
            committed.push(text);
            partial = "";
            render();
        },
        /** Takes the transcript out of the composer, and ignores whatever the engine still sends. Text typed around it stays. */
        discard: () => {
            const wrote = added !== "" || rendered > from;
            const { composerText, editComposerText } = useChatUIStore.getState();

            off = true;

            if (!wrote) {
                return;
            }

            const at = added === "" ? -1 : composerText.lastIndexOf(added);

            if (at !== -1) {
                editComposerText(`${composerText.slice(0, at)}${composerText.slice(at + added.length)}`);

                return;
            }

            // Edited since: each piece that still stands as it was heard goes, and the person's own words stay.
            let left = composerText;

            for (const piece of [...committed.slice(from), partial].toReversed()) {
                left = left.replace(piece.trim(), "");
            }

            editComposerText(left.trim());
        },
        /** Keeps whatever partial text is on screen as final — used on stop and on error. */
        finalize: () => {
            if (partial.trim()) {
                committed.push(partial);
            }

            partial = "";
            render();
        },
        /** The take is let go of while its words stay where they are: the composer now may be another chat's, so nothing more is written. */
        release: () => {
            off = true;
        },
        partial: (text: string) => {
            partial = text;
            render();
        },
    };
};

interface ComposerVoiceInputProps {
    compact?: boolean;
    disabled?: boolean;
    /** Visually hide the button without unmounting (preserves active recognition session) */
    hidden?: boolean;
    /** The chat the composer shows; a take ends when it changes. */
    threadId?: string;
}

const ComposerVoiceInput: FC<ComposerVoiceInputProps> = ({ compact, disabled, hidden, threadId }) => {
    const { t } = useLingui();
    const [status, setStatus] = useState<DictationStatus>("idle");
    const [wasCancelled, setWasCancelled] = useState(false);
    const sessionRef = useRef<ActiveDictation | null>(null);
    // Guards against a second start while the token / microphone are still pending.
    const busyRef = useRef(false);
    // The take now starting or running. A cancel moves it on, so a start still waiting for its token or microphone gives up.
    const takeRef = useRef(0);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const cancelFocusedRef = useRef(false);
    const reasonId = useId();
    const block = useVoiceInputBlock(disabled);
    const isListening = status !== "idle";

    const reportMicrophoneError = useCallback(
        (error: unknown) => {
            if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
                toast.error(t`Microphone access denied. Please allow microphone access in your browser settings.`);
            } else if (error instanceof DOMException && error.name === "NotFoundError") {
                toast.error(t`No microphone found.`);
            } else {
                const message = error instanceof Error ? error.message : String(error);

                const reason = SCRIBE_REASONS.get(message);

                toast.error(t`Speech recognition error: ${reason ? t(reason) : message}`);
            }
        },
        [t],
    );

    const startWebSpeech = useCallback((): ActiveDictation | null => {
        const SpeechRecognitionConstructor = getSpeechRecognition();

        if (!SpeechRecognitionConstructor) {
            toast.error(t`Speech recognition is not supported in your browser`);

            return null;
        }

        const recognition = new SpeechRecognitionConstructor();
        const writer = createTranscriptWriter();
        const session: ActiveDictation = {
            cancel: () => {
                writer.discard();
                recognition.abort();
            },
            release: () => {
                writer.release();
                recognition.abort();
            },
            stop: async () => {
                recognition.stop();
            },
        };

        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = navigator.language || "en-US";

        recognition.onresult = (event) => {
            let interim = "";

            for (let i = event.resultIndex; i < event.results.length; i += 1) {
                const result = event.results[i];
                const transcript = result?.[0]?.transcript ?? "";

                if (result?.isFinal) {
                    writer.commit(transcript);
                } else {
                    interim += transcript;
                }
            }

            writer.partial(interim);
        };

        recognition.addEventListener("error", (event) => {
            if (event.error === "not-allowed") {
                toast.error(t`Microphone access denied. Please allow microphone access in your browser settings.`);
            } else if (event.error !== "aborted" && event.error !== "no-speech") {
                toast.error(t`Speech recognition error: ${event.error}`);
            }
        });

        recognition.onend = () => {
            writer.finalize();

            if (sessionRef.current === session) {
                sessionRef.current = null;
                setStatus("idle");
            }
        };

        recognition.start();

        return session;
    }, [t]);

    const startListening = useCallback(async () => {
        if (busyRef.current || sessionRef.current) {
            return;
        }

        const take = takeRef.current;
        const isCancelled = () => takeRef.current !== take;

        busyRef.current = true;
        setStatus("connecting");
        setWasCancelled(false);

        try {
            // Created synchronously inside the gesture — see `startScribeSession`.
            const audioContext = canCaptureRealtime() ? new AudioContext() : null;
            const token = audioContext ? await fetchScribeToken() : null;

            if (isCancelled()) {
                void audioContext?.close().catch(() => undefined);

                return;
            }

            if (audioContext && token) {
                const writer = createTranscriptWriter();
                let scribe: ScribeSession | null = null;
                const session: ActiveDictation = {
                    cancel: () => {
                        writer.discard();
                        scribe?.cancel();
                    },
                    release: () => {
                        writer.release();
                        scribe?.cancel();
                    },
                    stop: async () => {
                        await scribe?.stop();
                        writer.finalize();
                    },
                };

                try {
                    scribe = await startScribeSession({
                        audioContext,
                        callbacks: {
                            onCommitted: writer.commit,
                            // The server closed the session by itself: back to idle, as Web Speech's `onend`.
                            onEnd: () => {
                                writer.finalize();

                                if (sessionRef.current === session) {
                                    sessionRef.current = null;
                                    setStatus("idle");
                                }
                            },
                            onError: (message) => {
                                writer.finalize();
                                const reason = SCRIBE_REASONS.get(message);

                                toast.error(t`Speech recognition error: ${reason ? t(reason) : message}`);

                                if (sessionRef.current === session) {
                                    sessionRef.current = null;
                                    setStatus("idle");
                                }
                            },
                            onPartial: writer.partial,
                        },
                        token,
                    });
                } catch (error) {
                    if (!isCancelled()) {
                        reportMicrophoneError(error);
                        setStatus("idle");
                    }

                    return;
                }

                // Cancelled, or left, while the browser asked for the microphone: it was opened for nothing.
                if (isCancelled()) {
                    session.cancel();

                    return;
                }

                sessionRef.current = session;
                setStatus("listening");

                return;
            }

            void audioContext?.close().catch(() => undefined);

            const session = startWebSpeech();

            sessionRef.current = session;
            setStatus(session ? "listening" : "idle");
        } catch (error) {
            if (!isCancelled()) {
                reportMicrophoneError(error);
                setStatus("idle");
            }
        } finally {
            // A take started after the cancel holds the guard now.
            if (!isCancelled()) {
                busyRef.current = false;
            }
        }
    }, [reportMicrophoneError, startWebSpeech, t]);

    const stopListening = useCallback(async () => {
        const session = sessionRef.current;

        if (!session) {
            return;
        }

        setStatus("stopping");

        try {
            await session.stop();
        } finally {
            // Cancelled meanwhile, and maybe followed by a new take: the status is then that one's.
            if (sessionRef.current === session) {
                sessionRef.current = null;
                setStatus("idle");
            }
        }
    }, []);

    const cancelListening = useCallback(() => {
        const session = sessionRef.current;

        takeRef.current += 1;
        busyRef.current = false;
        sessionRef.current = null;
        session?.cancel();
        setStatus("idle");
        setWasCancelled(true);
        // The cancel button goes away with the take: the focus goes to the microphone button, or to the message where that one goes too.
        (hidden ? composerInputNear(buttonRef.current) : buttonRef.current)?.focus();
    }, [hidden]);

    const toggleListening = useCallback(() => {
        if (status === "listening") {
            void stopListening();
        } else if (status === "idle" && block === undefined) {
            void startListening();
        }
    }, [block, status, startListening, stopListening]);

    // Listen for keyboard shortcut event
    useEffect(() => {
        const handler = () => toggleListening();

        globalThis.addEventListener("audioRecordToggle", handler);

        return () => globalThis.removeEventListener("audioRecordToggle", handler);
    }, [toggleListening]);

    // The take belongs to the chat it was started in. Leaving it (another chat opens in this composer, or the composer goes) lets the
    // take go at any point: a start still waiting for its token or microphone gives up, a running one releases both at once. What was
    // heard stays in that chat's draft; nothing is written into the next chat's.
    useLayoutEffect(
        () => () => {
            const session = sessionRef.current;

            takeRef.current += 1;
            busyRef.current = false;
            sessionRef.current = null;
            session?.release();
            setStatus("idle");
        },
        [threadId],
    );

    // Also while the last words are still being written out: until then the take can be thrown away.
    const canCancel = isListening;

    // A take can end by itself under a focused cancel button, which goes away with it.
    useEffect(() => {
        if (canCancel || !cancelFocusedRef.current) {
            return;
        }

        cancelFocusedRef.current = false;

        if (document.activeElement === document.body) {
            buttonRef.current?.focus();
        }
    }, [canCancel]);

    // Stay mounted but visually hidden so active recognition sessions survive
    if (hidden && !isListening) {
        return null;
    }

    const isPending = status === "connecting" || status === "stopping";
    const labels: Record<DictationStatus, string> = {
        connecting: t`Starting voice input…`,
        idle: t`Voice input`,
        listening: t`Stop listening`,
        stopping: t`Finishing transcription…`,
    };
    const label = labels[status];
    const isBlocked = block !== undefined && !isListening;

    return (
        <>
            <span aria-live="polite" className="sr-only" role="status">
                {status === "listening" ? t`Listening` : ""}
                {status === "idle" && wasCancelled ? t`Voice input cancelled` : ""}
            </span>
            {canCancel && (
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-label={t`Cancel voice input`}
                                className={cn(
                                    buttonVariants({ size: "icon", variant: "ghost" }),
                                    compact ? "my-1.5 size-[30px]" : "size-9 rounded-full max-sm:size-11",
                                )}
                                onBlur={() => {
                                    cancelFocusedRef.current = false;
                                }}
                                onClick={cancelListening}
                                onFocus={() => {
                                    cancelFocusedRef.current = true;
                                }}
                                type="button"
                            >
                                <XIcon aria-hidden="true" className="size-4" />
                            </button>
                        }
                    />
                    <TooltipContent side="bottom">{t`Cancel and remove what was heard`}</TooltipContent>
                </Tooltip>
            )}
            <Tooltip>
                <TooltipTrigger
                    render={
                        <button
                            // Not `disabled` where a take cannot start: a disabled button takes no focus and no pointer, so nobody could read why.
                            aria-describedby={isBlocked ? reasonId : undefined}
                            aria-disabled={isBlocked || undefined}
                            aria-label={label}
                            aria-pressed={status === "listening"}
                            className={cn(
                                buttonVariants({ size: "icon", variant: isListening ? "default" : "ghost" }),
                                compact ? "my-1.5 size-[30px]" : "size-9 rounded-full max-sm:size-11",
                                isBlocked && "cursor-not-allowed opacity-50",
                                status === "listening" && "animate-pulse bg-red-500 hover:bg-red-600 dark:bg-red-600 dark:hover:bg-red-700",
                            )}
                            // A live microphone stays in view with its Stop (`composer-fold.tsx`).
                            data-keeps-open={status === "idle" ? undefined : true}
                            disabled={isPending}
                            onClick={toggleListening}
                            ref={buttonRef}
                            type="button"
                        >
                            {isPending && <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />}
                            {status === "listening" && <MicrophoneSlashIcon aria-hidden="true" className="size-4 text-white" />}
                            {status === "idle" && <MicrophoneIcon aria-hidden="true" className="text-foreground size-4 dark:text-white" />}
                        </button>
                    }
                />
                <TooltipContent side="bottom">{isBlocked ? block : label}</TooltipContent>
            </Tooltip>
            {isBlocked && (
                <span className="sr-only" id={reasonId}>
                    {block}
                </span>
            )}
        </>
    );
};

export default ComposerVoiceInput;
