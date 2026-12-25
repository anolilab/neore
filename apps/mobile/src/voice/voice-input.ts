import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import { MAX_DICTATION_SECONDS } from "@neore/backend/document-limits";

import { isNetworkFailure } from "../offline/connectivity";

/** `failed`: the recording is still on the phone, to be sent again or discarded. */
export type VoicePhase = "failed" | "idle" | "recording" | "transcribing";

/** How a recording stands, read by whoever shows it. */
export interface VoiceProgress {
    /** The system took the microphone (a call, another app that records): what was said is kept, and it goes on after. */
    isPaused: boolean;
    limitSeconds: number;
    seconds: number;
}

/** A recording shorter than this holds no speech: nothing is sent. */
export const MIN_CLIP_MS = 400;

/** Recording stops here by itself, and the words are added. The server refuses longer recordings. */
export const MAX_CLIP_MS = MAX_DICTATION_SECONDS * 1000;

export const MIC_BUSY_MESSAGE = "Another chat is still recording. End it there first, then try again.";
export const MIC_DENIED_MESSAGE = "Voice input needs the microphone. Allow it in the system settings, or type your message.";
export const TOO_SHORT_MESSAGE = "That was too short. Tap the microphone and speak, or hold it while you speak.";
export const NOTHING_HEARD_MESSAGE = "No speech was heard in the recording.";
export const RECORDING_FAILED_MESSAGE = "The recording could not be made. Try again, or type your message.";
export const KEPT_MESSAGE = "This recording is not in your message yet. Try again, or discard it.";
const OFFLINE_MESSAGE = "The recording did not reach Neore. It is still on this phone: check your connection, then try again.";
const TRANSCRIBE_FAILED_MESSAGE = "The recording could not be turned into text. It is still on this phone: try again, or discard it.";

/** The server's code for a person who may not use voice input at all. */
const FORBIDDEN_CODE = "FORBIDDEN";
/** The server's code for a spent allowance, or for too many recordings in a minute. */
const LIMIT_CODE = "TOO_MANY_REQUESTS";

/** No answer came: the recording may never have arrived. */
export const VOICE_NETWORK_CODE = "NETWORK";

export class VoiceError extends Error {
    public readonly code: string | undefined;

    public constructor(message: string, code?: string) {
        super(message);
        this.name = "VoiceError";
        this.code = code;
    }
}

const ENDS_IN_SPACE = /\s$/u;

/** The transcript goes after what is already typed, separated by one space. */
export const appendTranscript = (draft: string, text: string): string => {
    const words = text.trim();

    if (words === "") {
        return draft;
    }

    return draft === "" || ENDS_IN_SPACE.test(draft) ? `${draft}${words}` : `${draft} ${words}`;
};

/** The server's code of a failure: a Lunora error carries it on `.code` or on `.data.code`. */
const codeOf = (error: unknown): unknown => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } | null };

    return typeof code === "string" ? code : data?.code;
};

/** A refusal in the server's own words, which are written to be shown: a guest, a spent allowance, an organization's rule. */
const refusalOf = (error: unknown): string | undefined => {
    const code = codeOf(error);
    const message = error instanceof Error ? error.message : "";

    return message !== "" && (code === FORBIDDEN_CODE || code === LIMIT_CODE) ? message : undefined;
};

/** No answer came back: the recording was cut off, or never arrived. */
export const didNotArrive = (error: unknown): boolean => codeOf(error) === VOICE_NETWORK_CODE || isNetworkFailure(error);

/** What to tell the person when a recording could not be turned into text. Their draft is kept either way. */
export const voiceErrorMessage = (error: unknown): string => {
    if (didNotArrive(error)) {
        return OFFLINE_MESSAGE;
    }

    return refusalOf(error) ?? TRANSCRIBE_FAILED_MESSAGE;
};

/** Whether sending the same recording again can help: not for a person who may not use voice input. */
export const canSendAgain = (error: unknown): boolean => codeOf(error) !== FORBIDDEN_CODE;

/** The slice of the client this uses, so tests can fake it. */
export type VoiceClient = Pick<LunoraClient, "action">;

/**
 * Asks, as a recording starts, how long it may be: a refusal after ten minutes of speaking would cost the person all of it.
 * No answer (no connection, an older server) refuses nothing; the recording is judged again when it is sent.
 */
export const readVoiceAllowance = async (client: VoiceClient): Promise<{ limitMs: number } | { refusal: string }> => {
    try {
        const { secondsLeft } = await client.action(api.voice.transcription.getVoiceAllowance, {});

        return { limitMs: Math.min(secondsLeft * 1000, MAX_CLIP_MS) };
    } catch (error) {
        const refusal = refusalOf(error);

        return refusal === undefined ? { limitMs: MAX_CLIP_MS } : { refusal };
    }
};
