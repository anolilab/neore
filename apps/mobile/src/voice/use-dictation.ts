import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from "expo-speech-recognition";
import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";

import { appLock, useAppLock } from "../app-lock/phone-lock";
import { voicePlayer } from "../chat/files/phone-voice-player";
import { subscribeToAppState } from "../chat/use-app-active";
import { withFinally } from "../lib/guarded";
import { settleQuietly } from "../offline/quietly";
import { isInBackground } from "./app-front";
import type { DictationPath } from "./dictation";
import { createDictationRouter } from "./dictation";
import { readOnDeviceDictation } from "./dictation-setting";
import { createOnDeviceSession, createRecognizerLock, speechLocale } from "./on-device";
import { useVoiceInput } from "./use-voice-input";
import type { VoicePhase } from "./voice-input";

/** One recognizer per app: a second screen's press is refused while this is taken. */
const recognizerLock = createRecognizerLock();
const appListeners: { subscriptions?: { remove: () => void }[] } = {};

/**
 * Heard app-wide, once: an end whose screen is gone still frees the recognizer, and a recognition that starts after its
 * press was cut off (iOS starts it later) is aborted, so the microphone never runs without an owner.
 */
const hearAppWide = (): void => {
    appListeners.subscriptions ??= [
        ExpoSpeechRecognitionModule.addListener("end", recognizerLock.ended),
        ExpoSpeechRecognitionModule.addListener("start", () => {
            if (recognizerLock.isStray()) {
                ExpoSpeechRecognitionModule.abort();
            }
        }),
    ];
};

/** Listens on the phone's own recognizer; the audio never leaves the phone. */
const useOnDeviceVoiceInput = ({ onText }: { onText: (text: string) => void }) => {
    const [phase, setPhase] = useState<VoicePhase>("idle");
    const [error, setError] = useState<string | undefined>(undefined);
    const callbacks = useRef({ onText });

    callbacks.current = { onText };

    const [session] = useState(() =>
        createOnDeviceSession({
            lang: speechLocale(new Intl.DateTimeFormat().resolvedOptions().locale),
            lock: recognizerLock,
            now: Date.now,
            onError: setError,
            onPhase: setPhase,
            onText: (text) => {
                callbacks.current.onText(text);
            },
            platform: Platform,
            recognizer: {
                abort: () => ExpoSpeechRecognitionModule.abort(),
                getMicrophonePermissionsAsync: async () => await ExpoSpeechRecognitionModule.getMicrophonePermissionsAsync(),
                getSupportedLocales: async (options) => await ExpoSpeechRecognitionModule.getSupportedLocales(options),
                requestMicrophonePermissionsAsync: async () => await appLock.handOff(async () => await ExpoSpeechRecognitionModule.requestMicrophonePermissionsAsync()),
                start: (options) => ExpoSpeechRecognitionModule.start(options),
                stop: () => ExpoSpeechRecognitionModule.stop(),
                supportsOnDeviceRecognition: () => ExpoSpeechRecognitionModule.supportsOnDeviceRecognition(),
            },
        }),
    );

    useSpeechRecognitionEvent("start", () => {
        session.handle({ type: "start" });
    });
    useSpeechRecognitionEvent("result", (event) => {
        session.handle({ isFinal: event.isFinal, transcript: event.results[0]?.transcript ?? "", type: "result" });
    });
    useSpeechRecognitionEvent("error", (event) => {
        session.handle({ code: event.error, type: "error" });
    });
    useSpeechRecognitionEvent("end", () => {
        session.handle({ type: "end" });
    });

    useEffect(() => {
        hearAppWide();
        session.attach();

        return () => {
            session.detach();
        };
    }, [session]);

    return {
        discard: session.discard,
        error,
        finish: session.finish,
        isRecording: session.isRecording,
        phase,
        progress: session.progress,
        // Its words come as they are spoken: there is no recording left to send again.
        retry: async () => {},
        start: session.start,
    };
};

/** The message box's voice input, for the button and the bar that show it. */
export type Dictation = ReturnType<typeof useDictation>;

/**
 * Hold or tap to dictate into the draft, by the path "Transcribe on this device" names: the cloud by default, the phone's
 * own recognizer when it is on. A press on the on-device path that cannot be served shows why; it never goes to the cloud.
 */
export const useDictation = ({ chatKey, onText }: { chatKey?: string; onText: (text: string) => void }) => {
    const cloud = useVoiceInput({ chatKey, onText });
    const onDevice = useOnDeviceVoiceInput({ onText });
    const engines = useRef({ cloud, "on-device": onDevice });
    // Names this message box to the player of voice notes, which it silences.
    const [press] = useState(() => Symbol("dictation"));
    // The presses still on their way to a recording. A new object each time, so one that was refused counts even when it begins and ends in one render.
    const [starts, setStarts] = useState({ running: 0 });
    const [path, setPath] = useState<DictationPath>("cloud");
    const [error, setError] = useState<string | undefined>(undefined);
    const [isHandsFree, setIsHandsFree] = useState(false);

    engines.current = { cloud, "on-device": onDevice };

    const [router] = useState(() =>
        createDictationRouter({
            engine: (chosen) => engines.current[chosen],
            onError: setError,
            onHandsFree: setIsHandsFree,
            onPath: setPath,
            quiet: async () => await voicePlayer.silence(press),
            readOnDevice: readOnDeviceDictation,
        }),
    );
    const active = engines.current[path];
    const { phase } = active;
    const { setting: lock, status: lockStatus } = useAppLock();
    const isLocked = lockStatus === "locked";
    // A cloud recording goes on behind other apps. The phone's recognizer listens for the app in front only, and a lock that asks every
    // time ends any recording as the app leaves.
    const willGoOnAway = path === "cloud" && !(lock?.isOn === true && lock.delay === 0);

    // The microphone does not run on behind the app's lock, where nobody sees it: what was said until then is kept.
    useEffect(() => {
        if (isLocked) {
            settleQuietly(router.finish());
        }
    }, [isLocked, router]);

    // The phone's own recognizer hears nothing behind another app: what was said until then goes into the message.
    useEffect(
        () =>
            subscribeToAppState(() => {
                if (isInBackground() && engines.current["on-device"].isRecording()) {
                    settleQuietly(engines.current["on-device"].finish());
                }
            }),
        [],
    );

    // Not at the release: a tap records on after it, and the phone's own recognizer listens on for a moment. A recording that waits to be
    // sent again is over.
    useEffect(() => {
        if (starts.running === 0 && (phase === "idle" || phase === "failed")) {
            voicePlayer.allow(press);
        }
    }, [phase, press, starts]);

    // The screen can go while the microphone is on.
    useEffect(() => () => voicePlayer.allow(press), [press]);

    const start = async (): Promise<void> => {
        setStarts(({ running }) => {
            return { running: running + 1 };
        });
        await withFinally(router.start, () => {
            setStarts(({ running }) => {
                return { running: running - 1 };
            });
        });
    };

    return {
        discard: router.discard,
        error: error ?? active.error,
        finish: router.finish,
        isHandsFree,
        phase,
        progress: active.progress,
        release: router.release,
        retry: active.retry,
        start,
        willGoOnAway,
    };
};
