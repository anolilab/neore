/** One recording, from the click to the finished note, as a store the recording bar reads. It lives outside React: the click starts it. */

import { classifyListenError } from "@/features/chat/voice-mode/listen";

import type { RecordedNote, VoiceRecorder } from "./recorder";
import { startVoiceRecorder } from "./recorder";

export type VoiceNoteFailure = "busy" | "denied" | "missing" | "other";

export interface VoiceNoteState {
    failure?: VoiceNoteFailure;
    /** The loudness of the last moments, oldest first, 0 to 1. */
    levels: ReadonlyArray<number>;
    phase: "failed" | "finishing" | "recording" | "starting";
    seconds: number;
}

/** Why a recording ended: the person stopped it, it reached the longest note, or the microphone went away. */
export type VoiceNoteEnd = "limit" | "lost" | "stopped";

export interface VoiceNoteSession {
    /** Drops the recording. Also closes a failed one. */
    cancel: () => void;
    finish: () => void;
    getState: () => VoiceNoteState;
    subscribe: (listener: () => void) => () => void;
}

/** How many levels the bar shows: five seconds. */
const LEVELS_SHOWN = 50;

const failureOf = (error: unknown): VoiceNoteFailure => {
    // The browser's name for a microphone it may use but cannot open.
    if (error instanceof DOMException && error.name === "NotReadableError") {
        return "busy";
    }

    const kind = classifyListenError(error);

    return kind === "unsupported" ? "other" : kind;
};

export const createVoiceNoteSession = ({
    audioContext,
    lang,
    onRecorded,
}: {
    /** Created inside the click, see `startPcmCapture`. */
    audioContext: AudioContext;
    lang?: string;
    /** Called once unless the recording is cancelled or fails; without a note when it was too short. */
    onRecorded: (note: RecordedNote | undefined, end: VoiceNoteEnd) => void;
}): VoiceNoteSession => {
    let state: VoiceNoteState = { levels: [], phase: "starting", seconds: 0 };
    let isCancelled = false;
    let recorder: VoiceRecorder | undefined;
    const listeners = new Set<() => void>();

    const update = (change: Partial<VoiceNoteState>): void => {
        state = { ...state, ...change };

        for (const listener of listeners) {
            listener();
        }
    };

    const finish = async (end: VoiceNoteEnd): Promise<void> => {
        if (state.phase !== "recording" || !recorder) {
            return;
        }

        update({ phase: "finishing" });

        try {
            const note = await recorder.finish();

            if (!isCancelled) {
                onRecorded(note, end);
            }
        } catch (error) {
            // The bar would stay on "finishing" for good.
            if (!isCancelled) {
                update({ failure: failureOf(error), phase: "failed" });
            }
        }
    };

    const start = async (): Promise<void> => {
        try {
            recorder = await startVoiceRecorder({
                audioContext,
                lang,
                onProgress: (level, seconds) => update({ levels: [...state.levels, level].slice(-LEVELS_SHOWN), seconds }),
                onStopped: (reason) => {
                    void finish(reason);
                },
            });
        } catch (error) {
            if (!isCancelled) {
                update({ failure: failureOf(error), phase: "failed" });
            }

            return;
        }

        // Cancelled while the browser asked for the microphone: it is not left open.
        if (isCancelled) {
            recorder.cancel();

            return;
        }

        update({ phase: "recording" });
    };

    void start();

    return {
        cancel: () => {
            isCancelled = true;
            recorder?.cancel();
        },
        finish: () => {
            void finish("stopped");
        },
        getState: () => state,
        subscribe: (listener) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
};
