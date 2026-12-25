// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendVoiceModeEvent, useVoiceModeStore } from "@/features/chat/voice-mode/voice-mode-store";

import { useVoiceNoteRecording } from "./use-voice-note-recording";
import type { VoiceNoteState } from "./voice-note-session";

const { createVoiceNoteSession, showInfo } = vi.hoisted(() => {
    return { createVoiceNoteSession: vi.fn(), showInfo: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings[0] };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { dictationLanguage: "de" } };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn(), showInfo };
});
vi.mock("./voice-note-session", () => {
    return { createVoiceNoteSession };
});
vi.mock("./voice-note-bar", () => {
    return { default: () => null };
});
vi.mock("./voice-note-card", () => {
    return { default: () => null };
});

type SessionOptions = { lang?: string; onRecorded: (note: object | undefined, end: string) => void };

const session = { cancel: vi.fn(), state: { levels: [], phase: "recording", seconds: 3 } as VoiceNoteState };
const audioContext = { close: vi.fn(async () => undefined) };

// Called with `new`.
function createAudioContext() {
    return audioContext;
}

function refuseAudioContext() {
    throw new Error("no audio");
}

const note = { file: new File([], "voice-note.wav"), isCut: false, text: "hi" };

const options = (): SessionOptions => createVoiceNoteSession.mock.lastCall?.[0] as SessionOptions;

const start = async () => {
    const callbacks = { onClosed: vi.fn(), onRecorded: vi.fn() };
    const { result, unmount } = renderHook(() => useVoiceNoteRecording(callbacks), { wrapper: StrictMode });

    act(() => result.current.start());
    await waitFor(() => expect(result.current.session).not.toBeNull());

    return { ...callbacks, result, unmount };
};

beforeEach(() => {
    vi.clearAllMocks();
    session.state = { levels: [], phase: "recording", seconds: 3 };
    createVoiceNoteSession.mockImplementation(() => {
        return { cancel: session.cancel, getState: () => session.state };
    });
    vi.stubGlobal("AudioContext", createAudioContext);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe(useVoiceNoteRecording, () => {
    it("records in the person's dictation language, once for a double click", async () => {
        const { result } = renderHook(() => useVoiceNoteRecording({ onClosed: vi.fn(), onRecorded: vi.fn() }), { wrapper: StrictMode });

        act(() => {
            result.current.start();
            result.current.start();
        });
        await waitFor(() => expect(result.current.session).not.toBeNull());

        expect(createVoiceNoteSession).toHaveBeenCalledOnce();
        expect(options().lang).toBe("de");
    });

    it("ends hands-free mode for good, so it cannot send the draft with the note by itself afterwards", async () => {
        sendVoiceModeEvent({ type: "START" });

        expect(useVoiceModeStore.getState().state.phase).not.toBe("idle");

        await start();

        expect(useVoiceModeStore.getState().state.phase).toBe("idle");
    });

    it("hands the note over, closes the bar, and says so when it ended by itself", async () => {
        const { onClosed, onRecorded, result } = await start();

        act(() => options().onRecorded(note, "limit"));

        expect(onRecorded).toHaveBeenCalledExactlyOnceWith(note);
        expect(result.current.session).toBeNull();
        expect(onClosed).toHaveBeenCalledOnce();
        expect(showInfo).toHaveBeenCalledOnce();
    });

    it("releases the microphone and says what was lost when the composer goes away", async () => {
        const { onRecorded, unmount } = await start();

        unmount();

        expect(session.cancel).toHaveBeenCalled();
        expect(showInfo).toHaveBeenCalledExactlyOnceWith("The voice note was discarded because you left the chat.");
        expect(onRecorded).not.toHaveBeenCalled();
    });

    it("goes away quietly when nothing was recorded", async () => {
        const { unmount } = await start();

        session.state = { failure: "denied", levels: [], phase: "failed", seconds: 0 };
        unmount();

        expect(showInfo).not.toHaveBeenCalled();
    });

    it("starts anew after a refused microphone, and closes the audio of a composer that left meanwhile", async () => {
        const { result, unmount } = await start();

        act(() => result.current.start());
        await waitFor(() => expect(createVoiceNoteSession).toHaveBeenCalledTimes(2));

        expect(session.cancel).toHaveBeenCalled();

        act(() => result.current.start());
        unmount();
        await waitFor(() => expect(audioContext.close).toHaveBeenCalledOnce());

        expect(createVoiceNoteSession).toHaveBeenCalledTimes(2);
    });

    it("can be started again when the browser allows no audio context", async () => {
        vi.stubGlobal("AudioContext", refuseAudioContext);

        const { result } = renderHook(() => useVoiceNoteRecording({ onClosed: vi.fn(), onRecorded: vi.fn() }));

        await act(async () => {
            result.current.start();
        });
        vi.stubGlobal("AudioContext", createAudioContext);
        act(() => result.current.start());

        await waitFor(() => expect(result.current.session).not.toBeNull());
    });
});
