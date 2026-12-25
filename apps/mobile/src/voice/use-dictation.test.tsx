// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDictation } from "./use-dictation";
import type { VoicePhase } from "./voice-input";

const phone = vi.hoisted(() => {
    return {
        /** Whether a press is refused, as without a microphone. */
        isRefused: false,
        lock: { status: "open" },
        /** The recognizer's phase, as its session reports it. */
        report: (_phase: VoicePhase) => {},
        voicePlayer: { allow: vi.fn<(dictation: symbol) => void>(), silence: vi.fn<(dictation: symbol) => Promise<void>>(async () => {}) },
    };
});

// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("../chat/files/phone-voice-player"), () => ({ voicePlayer: phone.voicePlayer } as never));

// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("expo-speech-recognition"), () => {
    const subscription = { remove: () => {} };

    return { ExpoSpeechRecognitionModule: { addListener: () => subscription }, useSpeechRecognitionEvent: () => {} } as never;
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({ Platform: { OS: "ios" } } as never));

// eslint-disable-next-line no-restricted-syntax -- the phone's secure store is a native module
vi.mock(import("./dictation-setting"), () => ({ readOnDeviceDictation: async () => true } as never));

// eslint-disable-next-line no-restricted-syntax -- the lock asks through a native module; the app is open here unless a test locks it
vi.mock(import("../app-lock/phone-lock"), () => ({ appLock: {}, useAppLock: () => phone.lock } as never));

// eslint-disable-next-line no-restricted-syntax -- the cloud path records with a native module, and is not pressed here
vi.mock(import("./use-voice-input"), () => {
    const voice = { isRecording: () => false, phase: "idle" };

    return { useVoiceInput: () => voice } as never;
});

// The recognizer listens on after the release, until its `end`.
// eslint-disable-next-line no-restricted-syntax -- its own rules have their own test
vi.mock(import("./on-device"), () => ({
    createOnDeviceSession: ({ onPhase }: { onPhase: (phase: VoicePhase) => void }) => {
        let isRecording = false;
        const end = (next: VoicePhase) => async () => {
            isRecording = false;
            onPhase(next);
        };

        phone.report = onPhase;

        return {
            attach: () => {},
            detach: () => {},
            discard: end("idle"),
            finish: end("transcribing"),
            handle: () => {},
            isRecording: () => isRecording,
            start: async () => {
                if (phone.isRefused) {
                    return;
                }

                isRecording = true;
                onPhase("recording");
            },
        };
    },
    createRecognizerLock: () => { return { ended: () => {}, isStray: () => false }; },
    speechLocale: () => "en-US",
} as never));

const mounted: { root?: Root; voice?: ReturnType<typeof useDictation> } = {};

const keep = (voice: ReturnType<typeof useDictation>) => {
    mounted.voice = voice;
};

const Box = () => {
    keep(useDictation({ onText: () => {} }));

    return null;
};

describe(useDictation, () => {
    beforeEach(() => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        phone.isRefused = false;
        phone.lock = { status: "open" };
        mounted.root = createRoot(document.createElement("div"));
        act(() => mounted.root?.render(<Box />));
        vi.clearAllMocks();
    });

    afterEach(() => {
        act(() => mounted.root?.unmount());
        vi.unstubAllGlobals();
    });

    it("keeps voice notes silent until the recognizer has ended, not only until the button is released", async () => {
        await act(async () => mounted.voice?.start());

        expect(phone.voicePlayer.silence).toHaveBeenCalledTimes(1);

        await act(async () => mounted.voice?.finish());

        expect(mounted.voice?.phase).toBe("transcribing");
        expect(phone.voicePlayer.allow).not.toHaveBeenCalled();

        act(() => phone.report("idle"));

        expect(phone.voicePlayer.allow).toHaveBeenCalledWith(phone.voicePlayer.silence.mock.lastCall?.[0]);
    });

    it("keeps voice notes silent while a tapped recording goes on without the finger, until it is discarded", async () => {
        await act(async () => mounted.voice?.start());
        await act(async () => mounted.voice?.release());

        expect(mounted.voice).toMatchObject({ isHandsFree: true, phase: "recording" });
        expect(phone.voicePlayer.allow).not.toHaveBeenCalled();

        await act(async () => mounted.voice?.discard());

        expect(phone.voicePlayer.allow).toHaveBeenCalledWith(phone.voicePlayer.silence.mock.lastCall?.[0]);
    });

    it("lets notes play again after a press that was refused, and when the chat is left with the microphone on", async () => {
        phone.isRefused = true;
        await act(async () => mounted.voice?.start());

        expect(phone.voicePlayer.allow).toHaveBeenCalledTimes(1);

        phone.isRefused = false;
        await act(async () => mounted.voice?.start());
        act(() => mounted.root?.render(null));

        expect(phone.voicePlayer.allow).toHaveBeenCalledTimes(2);
    });

    it("ends a dictation when the app locks", async () => {
        await act(async () => mounted.voice?.start());
        phone.lock = { status: "locked" };
        await act(async () => mounted.root?.render(<Box />));

        expect(mounted.voice?.phase).toBe("transcribing");
    });
});
