import { File, UploadTask, UploadType } from "expo-file-system";

import { fetchAccessToken } from "../auth/grant";
import { secureGrantStore } from "../auth/secure-store";
import { sendSessions } from "../chat/send-sessions";
import { loadConfig } from "../lib/config";
import { VOICE_NETWORK_CODE, VoiceError } from "./voice-input";

/** Upload and transcription together. The server gives up on the provider well before it for the longest recording. */
export const SEND_DEADLINE_MS = 5 * 60_000;

interface Answer {
    error?: { code?: unknown; message?: unknown };
    text?: unknown;
}

/** The answer's JSON. A long transcription's is preceded by the spaces that kept its connection open. */
const parseAnswer = (body: string): Answer => {
    try {
        const parsed: unknown = JSON.parse(body);

        return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
        return {};
    }
};

/** The text of an answer, or a rejection with its code. A failure after the transcription began comes with a 200 (`voice/transcription-http.ts`). */
export const textOfAnswer = ({ body, status }: { body: string; status: number }): string => {
    const { error, text } = parseAnswer(body);

    if (status === 200 && typeof text === "string") {
        return text;
    }

    const { code, message } = typeof error === "object" && error !== null ? error : {};

    throw new VoiceError(typeof message === "string" ? message : `The transcription was answered with ${String(status)}.`, typeof code === "string" ? code : undefined);
};

/**
 * Sends a recording to the server from its file, and answers its text; the server keeps neither. `signal` stops it: the person
 * discarded the recording or left. So does a sign-out (`sendSessions`), as it stops a send.
 */
export const sendRecording = async ({ durationMs, signal, uri }: { durationMs: number; signal: AbortSignal; uri: string }): Promise<string> => {
    const controller = new AbortController();
    const session = sendSessions.begin(controller);
    const stop = (): void => {
        controller.abort();
    };
    const timer = setTimeout(stop, SEND_DEADLINE_MS);
    const { lunoraUrl } = loadConfig();

    signal.addEventListener("abort", stop);

    try {
        const jwt = await fetchAccessToken({ fetch, lunoraUrl, store: secureGrantStore });

        if (jwt === null || controller.signal.aborted) {
            throw new VoiceError("The recording was not sent.");
        }

        const upload = new UploadTask(new File(uri), `${lunoraUrl}/voice/transcribe?durationMs=${String(Math.round(durationMs))}`, {
            headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "audio/mp4" },
            httpMethod: "POST",
            sessionType: "foreground",
            signal: controller.signal,
            uploadType: UploadType.BINARY_CONTENT,
        });
        let answer: { body: string; status: number };

        try {
            answer = await upload.uploadAsync();
        } catch (error) {
            // The uploader rejects only when no answer came: a refusal is an answer with a status.
            console.warn("The recording did not reach the server.", error);

            throw new VoiceError("The recording did not reach the server.", VOICE_NETWORK_CODE);
        }

        return textOfAnswer(answer);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        session.end();
    }
};
