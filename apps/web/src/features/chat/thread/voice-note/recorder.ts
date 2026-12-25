/** Records a voice note: 16 kHz mono WAV, the one format every browser can write and the server takes, with its transcript. */

import { MAX_VOICE_NOTE_SECONDS, VOICE_NOTE_MIME_TYPE } from "@neore/backend/document-limits";
import { VOICE_NOTE_SAMPLE_RATE, voiceNoteWav } from "@neore/client-runtime";

import { downsample, floatTo16BitPcm } from "../dictation/pcm";
import { startPcmCapture } from "../dictation/pcm-capture";
import type { NoteTranscriptResult } from "./note-transcript";
import { startNoteTranscript } from "./note-transcript";

/** The quietest level the meter shows; speech at a desk is around -30 dB. */
const METER_FLOOR_DB = -60;

/** A shorter recording is a slip of the finger. */
const MIN_SECONDS = 0.5;

export interface RecordedNote extends NoteTranscriptResult {
    file: File;
}

export interface VoiceRecorder {
    /** Drops the recording and releases the microphone. */
    cancel: () => void;
    /** Ends the recording; `undefined` when it holds next to nothing. */
    finish: () => Promise<RecordedNote | undefined>;
}

export interface VoiceRecorderOptions {
    /** Created inside the click, see `startPcmCapture`. */
    audioContext: AudioContext;
    lang?: string;
    /** Every 100 ms: how loud it was (0 to 1), and the length so far. */
    onProgress: (level: number, seconds: number) => void;
    /** Nothing more is recorded: the longest note is reached, or the microphone went away. The caller finishes. */
    onStopped: (reason: "limit" | "lost") => void;
}

/** Loudness from 0 (silence) to 1 on a decibel scale, which is how it is heard. */
export const levelOf = (samples: Float32Array): number => {
    let sum = 0;

    for (const sample of samples) {
        sum += sample * sample;
    }

    const decibels = 10 * Math.log10(sum / Math.max(1, samples.length));

    return Math.min(1, Math.max(0, 1 - decibels / METER_FLOOR_DB));
};

/** Throws what `getUserMedia` throws when there is no microphone to record. */
export const startVoiceRecorder = async ({ audioContext, lang, onProgress, onStopped }: VoiceRecorderOptions): Promise<VoiceRecorder> => {
    const maxSamples = MAX_VOICE_NOTE_SECONDS * VOICE_NOTE_SAMPLE_RATE;
    const chunks: Uint8Array[] = [];
    let sampleCount = 0;
    let transcript: ReturnType<typeof startNoteTranscript> | undefined;

    const capture = await startPcmCapture({
        audioContext,
        onEnded: () => onStopped("lost"),
        onFrame: (samples, sampleRate) => {
            if (sampleCount >= maxSamples) {
                return;
            }

            const kept = downsample(samples, sampleRate, VOICE_NOTE_SAMPLE_RATE).subarray(0, maxSamples - sampleCount);

            chunks.push(floatTo16BitPcm(kept));
            sampleCount += kept.length;
            transcript?.send(samples, sampleRate);
            onProgress(levelOf(samples), sampleCount / VOICE_NOTE_SAMPLE_RATE);

            if (sampleCount >= maxSamples) {
                onStopped("limit");
            }
        },
    });

    // Only once the microphone is granted: a refusal costs no transcription token.
    transcript = startNoteTranscript(lang);

    const words = transcript;

    return {
        cancel: () => {
            capture.stop();
            words.cancel();
        },
        finish: async () => {
            capture.stop();

            if (sampleCount < MIN_SECONDS * VOICE_NOTE_SAMPLE_RATE) {
                words.cancel();

                return undefined;
            }

            return { ...(await words.finish()), file: new File([voiceNoteWav(chunks)], "voice-note.wav", { type: VOICE_NOTE_MIME_TYPE }) };
        },
    };
};
