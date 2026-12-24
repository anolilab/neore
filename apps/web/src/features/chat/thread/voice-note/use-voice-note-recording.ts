import { useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { sendVoiceModeEvent } from "@/features/chat/voice-mode/voice-mode-store";
import { showError, showInfo } from "@/lib/toast";

import type { RecordedNote } from "./recorder";
import type { VoiceNoteSession } from "./voice-note-session";

/** `undefined` where the browser gives no more of them: it limits how many a page may hold. */
const createAudioContext = (): AudioContext | undefined => {
    try {
        return new AudioContext();
    } catch {
        return undefined;
    }
};

/**
 * The composer's voice-note recording: `start` from a click, and the session the recording bar shows while there is one. Leaving the
 * composer drops the recording and says so. The recorder and the dictation engines load on the first recording.
 */
export const useVoiceNoteRecording = ({ onClosed, onRecorded }: { onClosed: () => void; onRecorded: (note: RecordedNote) => void }) => {
    const { t } = useLingui();
    const { data: userSettings } = useUserSettings();
    const [session, setSession] = useState<VoiceNoteSession | null>(null);
    const sessionRef = useRef<VoiceNoteSession | null>(null);
    const isMountedRef = useRef(true);
    const isStartingRef = useRef(false);
    const lang = userSettings?.dictationLanguage;

    const show = useCallback((next: VoiceNoteSession | null): void => {
        sessionRef.current = next;
        setSession(next);
    }, []);

    const reportLeft = useEffectEvent(() => showInfo(t`The voice note was discarded because you left the chat.`));

    useEffect(() => {
        isMountedRef.current = true;

        return () => {
            isMountedRef.current = false;

            const left = sessionRef.current;

            sessionRef.current = null;
            left?.cancel();

            if (left && left.getState().phase !== "failed" && left.getState().seconds > 0) {
                reportLeft();
            }
        };
    }, []);

    // The note arrives up to two minutes after the click, so the callbacks are read then.
    const latest = useRef({ onClosed, onRecorded });

    useLayoutEffect(() => {
        latest.current = { onClosed, onRecorded };
    }, [onClosed, onRecorded]);

    const wasOpen = useRef(false);

    // After the commit that brings the text row back, so it can take focus.
    useEffect(() => {
        if (wasOpen.current && session === null) {
            latest.current.onClosed();
        }

        wasOpen.current = session !== null;
    }, [session]);

    const close = useCallback((): void => {
        sessionRef.current?.cancel();
        show(null);
    }, [show]);

    const open = useCallback(async (): Promise<void> => {
        if (isStartingRef.current) {
            return;
        }

        // Before any `await`: a context made after one starts suspended and records silence.
        const audioContext = createAudioContext();

        if (!audioContext) {
            showError(t`The recording could not start. Try again.`);

            return;
        }

        // Hands-free mode would take the microphone back afterwards, and send the draft with the note in it by itself.
        sendVoiceModeEvent({ type: "STOP" });
        isStartingRef.current = true;
        sessionRef.current?.cancel();

        // With what shows the recording and the note: a part that cannot load after a new release would lose what was said.
        const [loaded] = await Promise.all([import("./voice-note-session"), import("./voice-note-bar"), import("./voice-note-card")]).catch(() => []);

        isStartingRef.current = false;

        if (!loaded || !isMountedRef.current) {
            void audioContext.close();

            if (!loaded) {
                showError(t`The recorder could not load. Check your connection and try again.`);
            }

            return;
        }

        show(
            loaded.createVoiceNoteSession({
                audioContext,
                lang,
                onRecorded: (note, end) => {
                    show(null);

                    if (!note) {
                        showInfo(t`The recording was too short to keep.`);

                        return;
                    }

                    if (end === "limit") {
                        showInfo(t`The recording stopped at the longest length for a voice note.`);
                    } else if (end === "lost") {
                        showInfo(t`The microphone was disconnected. What was recorded until then is kept.`);
                    }

                    latest.current.onRecorded(note);
                },
            }),
        );
    }, [lang, show, t]);

    const start = useCallback((): void => {
        void open();
    }, [open]);

    return { close, session, start };
};
