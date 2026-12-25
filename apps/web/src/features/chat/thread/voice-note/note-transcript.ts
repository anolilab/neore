/** The words of a voice note, written down while it is recorded, on the two engines dictation uses. */

import { startWebSpeech } from "@/features/chat/voice-mode/listen";

import { fetchScribeToken, openScribeConnection } from "../dictation/elevenlabs-scribe";
import { joinTranscript } from "../dictation/pcm";
import { getSpeechRecognition } from "../dictation/web-speech";

/** How long a finished recording waits for an engine that does not start, or does not end. */
const ENGINE_TIMEOUT_MS = 4000;

const withTimeout = async <T>(promise: Promise<T>, fallback: T): Promise<T> =>
    await Promise.race([
        promise,
        new Promise<T>((resolve) => {
            setTimeout(resolve, ENGINE_TIMEOUT_MS, fallback);
        }),
    ]);

export interface NoteTranscriptResult {
    /** The engine stopped early or did not finish, so words may be missing. */
    isCut: boolean;
    text: string;
}

export interface NoteTranscript {
    /** Ends it without waiting for the last words. */
    cancel: () => void;
    finish: () => Promise<NoteTranscriptResult>;
    send: (samples: Float32Array, sampleRate: number) => void;
}

interface Engine {
    send?: (samples: Float32Array, sampleRate: number) => void;
    /** Answers whether everything heard was written down. */
    stop: (flush: boolean) => Promise<boolean>;
}

/**
 * Whether the browser's own recognition may run beside the recording. It opens the microphone a second time, and on phones and
 * tablets that can silence the first: there a note without the hosted engine has no transcript, and the person can type one.
 */
const canRecogniseBesideRecording = (): boolean => getSpeechRecognition() !== null && !globalThis.matchMedia("(pointer: coarse)").matches;

export const startNoteTranscript = (lang?: string): NoteTranscript => {
    const committed: string[] = [];
    // Samples from before the engine is up: the recording does not wait for it.
    let held: [Float32Array, number][] = [];
    let partial = "";
    let isCut = false;
    let isDone = false;
    let engine: Engine | undefined;

    const cut = (): void => {
        isCut = true;
    };

    const callbacks = {
        onCommitted: (text: string): void => {
            committed.push(text);
            partial = "";
        },
        onEnd: cut,
        onError: cut,
        onPartial: (text: string): void => {
            partial = text;
        },
    };

    const start = async (): Promise<void> => {
        const token = await fetchScribeToken();

        if (isDone) {
            return;
        }

        if (token) {
            engine = openScribeConnection({ callbacks, languageCode: undefined, maxBufferedChunks: Infinity, token });

            for (const [samples, sampleRate] of held) {
                engine.send?.(samples, sampleRate);
            }
        } else if (canRecogniseBesideRecording()) {
            const recognition = startWebSpeech(callbacks, lang);

            // It listens by itself and takes no samples.
            engine = {
                stop: async () => {
                    await recognition.stop();

                    return await withTimeout(
                        recognition.ended.then(() => true),
                        false,
                    );
                },
            };
        }

        held = [];
    };

    // A note without a transcript is still a note.
    const started = start().catch(cut);

    return {
        cancel: () => {
            isDone = true;
            void engine?.stop(false);
        },
        finish: async () => {
            await withTimeout(started, undefined);

            isDone = true;

            const isComplete = (await engine?.stop(true)) ?? true;

            return { isCut: isCut || !isComplete, text: joinTranscript("", ...committed, partial) };
        },
        send: (samples, sampleRate) => {
            if (engine) {
                engine.send?.(samples, sampleRate);
            } else if (!isDone) {
                held.push([samples, sampleRate]);
            }
        },
    };
};
