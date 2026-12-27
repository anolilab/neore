/**
 * ElevenLabs Scribe realtime speech-to-text client.
 *
 * Protocol (https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime):
 * - connect to `wss://api.elevenlabs.io/v1/speech-to-text/realtime` with the
 *   single-use `token` from our `/api/scribe-token` route as a query param —
 *   the API key never reaches the browser;
 * - send `{ message_type: "input_audio_chunk", audio_base_64, commit, sample_rate }`;
 * - receive `partial_transcript` / `committed_transcript` (`text`), plus a family
 *   of error message types (`warning` is advisory and deliberately not one).
 *
 * The final commit is an `input_audio_chunk` with an EMPTY `audio_base_64` and
 * `commit: true` — the same message `@elevenlabs/client`'s `commit()` sends.
 *
 * With `commit_strategy=vad` the server commits on pauses; stopping sends one
 * last chunk with `commit: true` so the tail of the utterance is finalised too.
 */

import { bytesToBase64, downsample, floatTo16BitPcm, TARGET_SAMPLE_RATE } from "./pcm";
import { startPcmCapture } from "./pcm-capture";

const SCRIBE_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const SCRIBE_MODEL_ID = "scribe_v2_realtime";
/** How long `stop()` waits for the final commit before giving up on it. */
const FINAL_COMMIT_TIMEOUT_MS = 2000;
/** The same wait when nothing said may be lost (`stop(true)`): the last words can still be on their way, or the socket still opening. */
const FLUSH_TIMEOUT_MS = 4000;
/** After a commit during that wait: a pause in the speech makes the server commit too, so the last one is the one nothing follows. */
const FLUSH_QUIET_MS = 700;
/** Audio captured before the socket opens is buffered, up to ~5 s. */
const MAX_BUFFERED_CHUNKS = 50;

const ERROR_MESSAGE_TYPES = new Set([
    "auth_error",
    "chunk_size_exceeded",
    "commit_throttled",
    "error",
    "input_error",
    "insufficient_audio_activity",
    "invalid_request",
    "queue_overflow",
    "quota_exceeded",
    "rate_limited",
    "resource_exhausted",
    "session_time_limit_exceeded",
    "transcriber_error",
    "unaccepted_terms",
]);

export interface ScribeCallbacks {
    /** A segment was finalised by the server. */
    onCommitted: (text: string) => void;

    /**
     * The server closed the session cleanly on its own (not after `stop()`).
     * Without it a caller waiting for the next commit would wait forever.
     */
    onEnd?: () => void;
    /** The session failed; the caller should tear its UI down. `stop()` is still safe to call. */
    onError: (message: string) => void;
    /** The in-progress (not yet committed) text changed. */
    onPartial: (text: string) => void;
}

export interface ScribeSession {
    /** Releases the microphone and the socket at once and reports nothing more: the take is thrown away. */
    cancel: () => void;
    /** Finalises the current utterance, then releases the microphone and socket. */
    stop: () => Promise<void>;
}

/** The transcription half of a session, for a caller that captures the audio itself. */
export interface ScribeConnection {
    /** Closes the socket at once, without finalising what was heard. */
    cancel: () => void;
    /** Sends microphone samples; those from before the socket opens are kept for it, up to `maxBufferedChunks`. */
    send: (samples: Float32Array, sampleRate: number) => void;

    /**
     * Finalises the current utterance, then closes the socket. With `flush` it also waits for audio the server has not answered yet,
     * a socket still opening included. Answers whether everything heard was finalised.
     */
    stop: (flush?: boolean) => Promise<boolean>;
}

/** What the session says when its connection fails or drops; the composer shows each translated (`composer-voice-input.tsx`). */
export const SCRIBE_CONNECTION_FAILED = "Connection to the transcription service failed";
export const SCRIBE_CONNECTION_LOST = "Connection to the transcription service was lost";

/** What the server says while a stop waits for the last words. */
type FinalAnswer = "commit" | "lost" | "partial" | "refused";

type ScribeServerMessage = { error?: string; message?: string; message_type?: string; text?: string };

/**
 * Statuses meaning "not for this user / not set up / over the dictation rate
 * limit" — expected, so not logged. Every non-OK status falls back to the Web
 * Speech API; only 404/503 are remembered, since a 401/403/429 can clear.
 */
const SCRIBE_UNAVAILABLE_STATUSES = new Set([401, 403, 404, 429, 503]);

/** Remembered for the page's lifetime once the route says it is not configured. */
const scribeAvailability = { unconfigured: false };

/**
 * Mints a single-use token via our server route. Returns `null` when realtime
 * dictation is not available to this user (route unconfigured, anonymous user)
 * so the caller falls back to the Web Speech API. An unconfigured route is
 * remembered for the page's lifetime rather than asked about on every click.
 */
export const fetchScribeToken = async (): Promise<string | null> => {
    if (scribeAvailability.unconfigured) {
        return null;
    }

    try {
        const response = await fetch("/api/scribe-token", { method: "POST" });

        if (!response.ok) {
            await response.body?.cancel();

            if (response.status === 404 || response.status === 503) {
                scribeAvailability.unconfigured = true;
            }

            if (!SCRIBE_UNAVAILABLE_STATUSES.has(response.status)) {
                console.warn(`[dictation] scribe token request failed: HTTP ${response.status}`);
            }

            return null;
        }

        const data = (await response.json()) as { token?: unknown };

        return typeof data.token === "string" && data.token ? data.token : null;
    } catch (error) {
        console.warn("[dictation] scribe token request failed", error);

        return null;
    }
};

export const buildScribeUrl = (token: string, languageCode?: string): string => {
    const parameters = new URLSearchParams({
        audio_format: `pcm_${TARGET_SAMPLE_RATE}`,
        commit_strategy: "vad",
        model_id: SCRIBE_MODEL_ID,
        token,
    });

    if (languageCode) {
        parameters.set("language_code", languageCode);
    }

    return `${SCRIBE_URL}?${parameters.toString()}`;
};

const encodeChunk = (samples: Float32Array, inputRate: number, commit: boolean): string => {
    const pcm = floatTo16BitPcm(downsample(samples, inputRate));

    return JSON.stringify({
        audio_base_64: bytesToBase64(pcm),
        commit,
        message_type: "input_audio_chunk",
        sample_rate: TARGET_SAMPLE_RATE,
    });
};

/** Opens the transcription socket. The caller feeds it samples and learns of its end through `callbacks`. */
export const openScribeConnection = ({
    callbacks,
    languageCode,
    maxBufferedChunks = MAX_BUFFERED_CHUNKS,
    token,
}: {
    callbacks: ScribeCallbacks;
    languageCode?: string;
    maxBufferedChunks?: number;
    token: string;
}): ScribeConnection => {
    const socket = new WebSocket(buildScribeUrl(token, languageCode));
    const pending: string[] = [];
    let closed = false;
    let stopping = false;
    /** Whether the server has shown partial text it has not committed yet. */
    let hasUncommitted = false;
    /** Set while `stop()` waits: what the server answers then. */
    let onAnswer: ((answer: FinalAnswer) => void) | undefined;

    const close = () => {
        if (closed) {
            return;
        }

        closed = true;

        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
            socket.close();
        }
    };

    const fail = (message: string, answer: FinalAnswer = "lost") => {
        if (closed) {
            return;
        }

        // Once stopping, a late error (e.g. about the final empty commit) only
        // means there is nothing more to finalise.
        if (stopping) {
            onAnswer?.(answer);

            return;
        }

        close();
        callbacks.onError(message);
    };

    socket.addEventListener("open", () => {
        for (const chunk of pending) {
            socket.send(chunk);
        }

        pending.length = 0;
    });

    socket.addEventListener("message", (event: MessageEvent<string>) => {
        let data: ScribeServerMessage;

        try {
            data = JSON.parse(event.data) as ScribeServerMessage;
        } catch {
            return;
        }

        switch (data.message_type) {
            case "committed_transcript": {
                hasUncommitted = false;
                callbacks.onCommitted(data.text ?? "");
                onAnswer?.("commit");
                break;
            }
            case "partial_transcript": {
                hasUncommitted = Boolean(data.text?.trim());
                callbacks.onPartial(data.text ?? "");
                onAnswer?.("partial");
                break;
            }
            default: {
                if (data.message_type && ERROR_MESSAGE_TYPES.has(data.message_type)) {
                    fail(data.error ?? data.message ?? data.message_type, "refused");
                }
            }
        }
    });

    socket.addEventListener("error", () => fail(SCRIBE_CONNECTION_FAILED));
    socket.addEventListener("close", (event) => {
        if (closed) {
            return;
        }

        if (!event.wasClean) {
            fail(SCRIBE_CONNECTION_LOST);

            return;
        }

        // A clean close while `stop()` finalises is that stop's own doing.
        if (stopping) {
            onAnswer?.("lost");

            return;
        }

        close();
        callbacks.onEnd?.();
    });

    return {
        cancel: close,
        send: (samples, sampleRate) => {
            if (closed || stopping) {
                return;
            }

            if (socket.readyState === WebSocket.OPEN) {
                socket.send(encodeChunk(samples, sampleRate, false));
            } else if (socket.readyState === WebSocket.CONNECTING && pending.length < maxBufferedChunks) {
                pending.push(encodeChunk(samples, sampleRate, false));
            }
        },
        stop: async (flush = false) => {
            if (closed) {
                return !hasUncommitted;
            }

            stopping = true;

            const isOpen = socket.readyState === WebSocket.OPEN;

            let isComplete = true;

            if (flush || (isOpen && hasUncommitted)) {
                const answered = new Promise<boolean>((resolve) => {
                    let timer = setTimeout(resolve, flush ? FLUSH_TIMEOUT_MS : FINAL_COMMIT_TIMEOUT_MS, false);

                    onAnswer = (answer) => {
                        if (answer === "lost" || answer === "refused") {
                            // A refused commit (too little to write down, for one) loses nothing unless text was still unfinished.
                            resolve(answer === "refused" && !hasUncommitted);
                        } else if (flush) {
                            // Not the end yet: a commit for an earlier pause can come first, with more to follow.
                            clearTimeout(timer);
                            timer = setTimeout(resolve, answer === "commit" ? FLUSH_QUIET_MS : FLUSH_TIMEOUT_MS, answer === "commit");
                        } else if (answer === "commit") {
                            resolve(true);
                        }
                    };
                });
                const commit = (): void => socket.send(encodeChunk(new Float32Array(0), TARGET_SAMPLE_RATE, true));

                if (isOpen) {
                    commit();
                } else {
                    // After the listener that sends what was kept for the socket.
                    socket.addEventListener("open", commit);
                }

                isComplete = await answered;
            }

            close();

            return isComplete;
        },
    };
};

/**
 * Starts a session on the microphone. `audioContext` must be created by the caller inside the user gesture
 * (`startPcmCapture`); the session owns it from here on and closes it on stop.
 */
export const startScribeSession = async ({
    audioContext,
    callbacks,
    languageCode,
    token,
}: {
    audioContext: AudioContext;
    callbacks: ScribeCallbacks;
    languageCode?: string;
    token: string;
}): Promise<ScribeSession> => {
    let connection: ScribeConnection | undefined;
    const capture = await startPcmCapture({ audioContext, onFrame: (samples, sampleRate) => connection?.send(samples, sampleRate) });

    connection = openScribeConnection({
        callbacks: {
            ...callbacks,
            onEnd: () => {
                capture.stop();
                callbacks.onEnd?.();
            },
            onError: (message) => {
                capture.stop();
                callbacks.onError(message);
            },
        },
        languageCode,
        token,
    });

    return {
        cancel: () => {
            capture.stop();
            connection.cancel();
        },
        stop: async () => {
            // Stop capturing first so no audio lands after the commit.
            capture.stop();
            await connection.stop();
        },
    };
};
