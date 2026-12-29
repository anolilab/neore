/** What the composer keeps of a voice note, and what a send needs of it. The recording is an attachment like any other; its words travel on it. */

import { cutText } from "@neore/ai/utils/cut-text";
import { MAX_VOICE_TRANSCRIPT_CHARS } from "@neore/backend/document-limits";
import { VOICE_NOTE_SAMPLE_RATE } from "@neore/client-runtime";

export interface VoiceNote {
    /** Words may be missing from the transcript, so the person is asked to check it. */
    isCut?: boolean;
    transcript: string;
}

/** Whether a stored value is a note's words; storage is read back as untrusted. */
export const isVoiceNote = (value: unknown): value is VoiceNote => typeof (value as Partial<VoiceNote> | null | undefined)?.transcript === "string";

/** What the model the message goes to gets of a recording. */
export type NoteReach =
    /** It hears it. */
    | "heard"
    /** Not text mode: a recording is no part of an image or video request. */
    | "refused"
    /** A stateless chat sends text only. */
    | "stateless"
    /** The person's sensitive terms are kept from models, and nothing can take them out of a recording. */
    | "terms"
    /** It reads the transcript instead. */
    | "transcript"
    /** Not known yet: automatic model choice, or several models at once. */
    | "varies";

interface NoteHolder {
    voiceNote?: VoiceNote;
}

/** The transcript a send carries beside its files (`voiceTranscript` of `/chat/start`), or `undefined` for none. */
export const voiceTranscriptOf = (attachments: ReadonlyArray<NoteHolder> | undefined): string | undefined => {
    const transcript = (attachments ?? []).flatMap(({ voiceNote }) => voiceNote?.transcript.trim() || []).join("\n\n");

    return cutText(transcript, MAX_VOICE_TRANSCRIPT_CHARS) || undefined;
};

/** Why a draft with a voice note cannot go out as it is, or `undefined`. */
export const voiceNoteRefusal = (draft: { attachments: ReadonlyArray<NoteHolder>; text: string }, reach: NoteReach): "empty" | "refused" | undefined => {
    if (draft.attachments.every(({ voiceNote }) => voiceNote === undefined)) {
        return undefined;
    }

    if (reach === "refused") {
        return "refused";
    }

    // The model would be sent nothing at all.
    return reach !== "heard" && draft.text.trim() === "" && voiceTranscriptOf(draft.attachments) === undefined ? "empty" : undefined;
};

const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

/** The length of a recording from its size: the format is fixed. */
export const secondsOf = (bytes: number): number => Math.max(0, bytes - WAV_HEADER_BYTES) / (VOICE_NOTE_SAMPLE_RATE * BYTES_PER_SAMPLE);

/**
 * The waveform of a recording, `count` peaks from 0 to 1. Read here because the player would otherwise fetch the file, and the page's
 * content policy lets media play from a `blob:` address but not a script fetch one.
 */
export const peaksOf = (wav: ArrayBuffer, count = 200): number[] => {
    const samples = new DataView(wav, Math.min(WAV_HEADER_BYTES, wav.byteLength));
    const total = Math.floor(samples.byteLength / BYTES_PER_SAMPLE);
    const slots = Math.min(count, total);
    const peaks: number[] = [];

    for (let index = 0; index < total; index += 1) {
        const slot = Math.floor((index * slots) / total);

        peaks[slot] = Math.max(peaks[slot] ?? 0, Math.abs(samples.getInt16(index * BYTES_PER_SAMPLE, true)) / 0x80_00);
    }

    return peaks;
};

/** `1:05` */
export const clockOf = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
