import { afterEach, describe, expect, it, vi } from "vitest";

import type { VoiceRecorder } from "./recorder";
import { createVoiceNoteSession } from "./voice-note-session";

const recorder = vi.hoisted(() => {
    return { start: vi.fn() };
});

vi.mock("./recorder", () => {
    return { startVoiceRecorder: recorder.start };
});

const settle = async (): Promise<void> => {
    await vi.waitFor(() => {
        expect(recorder.start).toHaveBeenCalled();
    });
    await new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
};

afterEach(() => {
    recorder.start.mockReset();
});

describe("a voice note session", () => {
    it("fails the bar when the recording could not be finished, instead of leaving it on finishing", async () => {
        const failing: VoiceRecorder = {
            cancel: vi.fn(),
            finish: vi.fn(async () => {
                throw new Error("the encoder stopped");
            }),
        };

        recorder.start.mockResolvedValue(failing);

        const onRecorded = vi.fn();
        const session = createVoiceNoteSession({ audioContext: {} as AudioContext, onRecorded });

        await settle();
        session.finish();
        await settle();

        expect(session.getState()).toMatchObject({ failure: "other", phase: "failed" });
        expect(onRecorded).not.toHaveBeenCalled();
    });

    it("hands the note over when it finishes", async () => {
        const note = { file: new File([], "voice-note.wav") };

        recorder.start.mockResolvedValue({ cancel: vi.fn(), finish: vi.fn(async () => note) });

        const onRecorded = vi.fn();
        const session = createVoiceNoteSession({ audioContext: {} as AudioContext, onRecorded });

        await settle();
        session.finish();
        await settle();

        expect(onRecorded).toHaveBeenCalledWith(note, "stopped");
    });
});
