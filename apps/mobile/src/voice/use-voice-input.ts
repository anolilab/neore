import type { RecorderState, RecordingOptions } from "expo-audio";
import { AudioModule, AudioQuality, getRecordingPermissionsAsync, IOSOutputFormat, requestRecordingPermissionsAsync, setAudioModeAsync } from "expo-audio";
// The platform mapping `useAudioRecorder` applies to the options; the recorder here is made outside that hook.
import { createRecordingOptions } from "expo-audio/build/utils/options";
import { useCallback, useEffect, useRef, useState } from "react";

import { appLock } from "../app-lock/phone-lock";
import { getClient } from "../lib/lunora";
import { settleQuietly } from "../offline/quietly";
import { didClaimSession, lastTeardown, leaveRecordingMode, untilStopped } from "./audio-session";
import { deleteClip, deleteLeftoverClips } from "./clip-files";
import { createLazyResource } from "./lazy-resource";
import { sendRecording } from "./send-recording";
import type { VoicePhase, VoiceProgress } from "./voice-input";
import {
    canSendAgain,
    MAX_CLIP_MS,
    MIC_BUSY_MESSAGE,
    MIC_DENIED_MESSAGE,
    MIN_CLIP_MS,
    NOTHING_HEARD_MESSAGE,
    readVoiceAllowance,
    RECORDING_FAILED_MESSAGE,
    TOO_SHORT_MESSAGE,
    voiceErrorMessage,
} from "./voice-input";

/** Speech needs little: 16 kHz mono AAC at 32 kbit/s keeps ten minutes near 2.4 MB. */
const RECORDING_OPTIONS: RecordingOptions = {
    android: { audioEncoder: "aac", outputFormat: "mpeg4" },
    bitRate: 32_000,
    extension: ".m4a",
    ios: { audioQuality: AudioQuality.LOW, outputFormat: IOSOutputFormat.MPEG4AAC },
    numberOfChannels: 1,
    sampleRate: 16_000,
    web: {},
};

/** How often a running recording's length is read, to end it at its limit. */
const WATCH_MS = 250;

/** One recording, from its press until its words are in the draft or it is dropped. */
interface Press {
    /** Stops the recording's way to the server. */
    controller: AbortController;
    durationMs: number;
    /** The person discarded it: whatever is still running for it ends with nothing. */
    isDiscarded: boolean;
    limitMs: number;
    /** The press's claim on the shared audio session. */
    token: symbol;
    /** Where the recording is written, known once the recorder is prepared, so it can be deleted whatever happens after. */
    uri: string | undefined;
}

/**
 * Records for the cloud and turns the recording into text. `onText` gets the words to put into the draft; nothing is ever sent
 * as a message from here. A recording that could not be turned into text stays on the phone (`failed`) until it is sent again or
 * discarded. `error` is voice input's own message for the composer, apart from the screen's send errors, so a press never clears
 * a send failure.
 */
export const useVoiceInput = ({ onText }: { onText: (text: string) => void }) => {
    // Made on the first press, not each time a chat opens: most visits never record. Released when the screen goes.
    const [recorders] = useState(() =>
        createLazyResource(
            () => new AudioModule.AudioRecorder(createRecordingOptions(RECORDING_OPTIONS)),
            (made) => {
                made.release();
            },
        ),
    );

    // Whether a press is preparing the recorder: a native object is not released mid-prepare; that press releases it.
    const isPreparing = useRef(false);

    useEffect(
        () => () => {
            if (!isPreparing.current) {
                recorders.release();
            }
        },
        [recorders],
    );
    const [phase, setPhase] = useState<VoicePhase>("idle");
    const [error, setError] = useState<string | undefined>(undefined);
    // Set from a press until its recording is done with: a second press meanwhile is ignored, so two never share the recorder.
    const press = useRef<Press | undefined>(undefined);
    const isRecording = useRef(false);
    const isMounted = useRef(true);
    const watch = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
    const callbacks = useRef({ onText });

    callbacks.current = { onText };

    const report = useCallback((message: string) => {
        if (isMounted.current) {
            setError(message);
        }
    }, []);

    const show = useCallback((next: VoicePhase) => {
        if (isMounted.current) {
            setPhase(next);
        }
    }, []);

    /** The recording is done with: its file goes, and the next press may record. */
    const drop = useCallback(
        (current: Press) => {
            deleteClip(current.uri);

            if (press.current === current) {
                press.current = undefined;
                show("idle");
            }
        },
        [show],
    );

    const readStatus = useCallback((): RecorderState | undefined => {
        try {
            return recorders.peek()?.getStatus();
        } catch (statusError) {
            console.warn("Could not read the voice recording's length.", statusError);

            return undefined;
        }
    }, [recorders]);

    /** Stops the recorder and lets the microphone go. */
    const stopRecorder = useCallback(
        async (current: Press): Promise<void> => {
            isRecording.current = false;
            clearInterval(watch.current);

            const stopping = (async () => {
                await recorders.peek()?.stop();
            })();
            const leaving = leaveRecordingMode(current.token, stopping);

            try {
                // A stop that never answers ends as a failure here, so the press is cleaned up and the mic freed.
                await untilStopped(stopping);
            } finally {
                await leaving;
            }
        },
        [recorders],
    );

    /** Turns a stopped recording into text. One that fails is kept, to be sent again. */
    const send = useCallback(
        async (current: Press): Promise<void> => {
            const { controller, durationMs, uri } = current;

            if (uri === undefined) {
                report(RECORDING_FAILED_MESSAGE);
                drop(current);

                return;
            }

            setError(undefined);
            show("transcribing");

            try {
                const text = await sendRecording({ durationMs: Math.min(durationMs, MAX_CLIP_MS), signal: controller.signal, uri });

                // Discarded, or the screen was left, as the answer came: whoever did that has cleaned up.
                if (controller.signal.aborted) {
                    return;
                }

                drop(current);

                if (text.trim() === "") {
                    report(NOTHING_HEARD_MESSAGE);
                } else {
                    callbacks.current.onText(text);
                }
            } catch (sendError) {
                if (controller.signal.aborted) {
                    return;
                }

                report(voiceErrorMessage(sendError));

                if (canSendAgain(sendError)) {
                    show("failed");
                } else {
                    drop(current);
                }
            }
        },
        [drop, report, show],
    );

    const finish = useCallback(async () => {
        const { current } = press;

        if (current === undefined || !isRecording.current) {
            return;
        }

        show("transcribing");
        // Read before the stop, which resets it. One that cannot be read leaves the length the watch last saw.
        current.durationMs = Math.max(current.durationMs, readStatus()?.durationMillis ?? 0);

        try {
            await stopRecorder(current);
        } catch (stopError) {
            console.warn("Could not stop the voice recording.", stopError);

            if (!current.isDiscarded) {
                report(RECORDING_FAILED_MESSAGE);
            }

            drop(current);

            return;
        }

        // Discarded while the recorder stopped, or the screen went: nobody would see the text, so the paid call is not made.
        if (current.isDiscarded || !isMounted.current) {
            drop(current);

            return;
        }

        if (current.durationMs < MIN_CLIP_MS) {
            report(TOO_SHORT_MESSAGE);
            drop(current);

            return;
        }

        await send(current);
    }, [drop, readStatus, report, send, show, stopRecorder]);

    /** Drops the recording, whatever it is at: still running, on its way to the server, or waiting to be sent again. */
    const discard = useCallback(async () => {
        const { current } = press;

        if (current === undefined) {
            return;
        }

        setError(undefined);
        current.isDiscarded = true;
        current.controller.abort();

        if (isRecording.current) {
            show("idle");

            try {
                await stopRecorder(current);
            } catch (stopError) {
                console.warn("Could not stop the voice recording.", stopError);
            }
        }

        drop(current);
    }, [drop, show, stopRecorder]);

    const retry = useCallback(async () => {
        if (press.current !== undefined && !isRecording.current) {
            await send(press.current);
        }
    }, [send]);

    /** Ends a recording at its limit, and one the system ended. */
    const watchRecording = useCallback(
        () => {
            clearInterval(watch.current);
            watch.current = setInterval(() => {
                const { current } = press;
                const status = readStatus();

                if (current === undefined || status === undefined) {
                    return;
                }

                current.durationMs = Math.max(current.durationMs, status.durationMillis);

                if (current.durationMs >= current.limitMs || !status.canRecord || status.mediaServicesDidReset) {
                    settleQuietly(finish());
                }
            }, WATCH_MS);
        },
        [finish, readStatus],
    );

    /** Holds the recording to what the person may still use today, and ends it at once when that is nothing. */
    const applyAllowance = useCallback(
        async (asked: Press) => {
            const allowance = await readVoiceAllowance(getClient());
            const { current } = press;

            // Ended before the server answered: the recording is judged when it is sent.
            if (current !== asked || !isRecording.current) {
                return;
            }

            if ("refusal" in allowance) {
                await discard();
                report(allowance.refusal);
            } else {
                current.limitMs = allowance.limitMs;
            }
        },
        [discard, report],
    );

    const start = useCallback(async () => {
        if (press.current !== undefined) {
            return;
        }

        const current: Press = { controller: new AbortController(), durationMs: 0, isDiscarded: false, limitMs: MAX_CLIP_MS, token: Symbol("voice press"), uri: undefined };

        press.current = current;
        setError(undefined);

        try {
            const granted = await getRecordingPermissionsAsync();
            const permission = granted.granted ? granted : await appLock.handOff(requestRecordingPermissionsAsync);

            if (!permission.granted) {
                report(MIC_DENIED_MESSAGE);
                drop(current);

                return;
            }

            await lastTeardown();

            // The screen went while the permission was asked or an earlier press let go of the mic: nothing was taken yet.
            if (!isMounted.current) {
                drop(current);

                return;
            }

            // Another screen's press is still recording (a chat opened over it): this press is dropped.
            if (!didClaimSession(current.token)) {
                report(MIC_BUSY_MESSAGE);
                drop(current);

                return;
            }

            await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });

            // The screen went while the session switched to recording: it already released its recorder, so none is made
            // now (nobody would release it), and the session goes back.
            if (!isMounted.current) {
                await leaveRecordingMode(current.token);
                drop(current);

                return;
            }

            const recorder = recorders.get();

            isPreparing.current = true;

            try {
                await recorder.prepareToRecordAsync();
                // Read before any release below: a released recorder may no longer say where its file is, and the file
                // must be deleted either way.
                current.uri = recorder.uri ?? undefined;
            } finally {
                isPreparing.current = false;

                // The screen went while the recorder was preparing: it is released now that the prepare has settled.
                if (!isMounted.current) {
                    recorders.release();
                }
            }

            if (!isMounted.current) {
                await leaveRecordingMode(current.token);
                drop(current);

                return;
            }

            if (current.uri !== undefined) {
                deleteLeftoverClips(current.uri);
            }

            recorder.record();
            isRecording.current = true;
            show("recording");
            watchRecording();
            // Beside the recording, not before it: nobody waits for the server to begin to speak.
            settleQuietly(applyAllowance(current));
        } catch (startError) {
            console.warn("Could not start the voice recording.", startError);
            report(RECORDING_FAILED_MESSAGE);
            await leaveRecordingMode(current.token);
            drop(current);
        }
    }, [applyAllowance, drop, recorders, report, show, watchRecording]);

    // Leaving the screen: whatever there is of a recording goes, even when the released recorder cannot stop.
    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
            clearInterval(watch.current);

            const { current } = press;

            current?.controller.abort();

            if (current !== undefined && isRecording.current) {
                settleQuietly(async () => {
                    try {
                        await stopRecorder(current);
                    } finally {
                        deleteClip(current.uri);
                    }
                });
            } else {
                deleteClip(current?.uri);
            }
        };
    }, [stopRecorder]);

    const progress = useCallback((): VoiceProgress => {
        const status = readStatus();

        return {
            isPaused: status !== undefined && !status.isRecording,
            limitSeconds: Math.floor((press.current?.limitMs ?? MAX_CLIP_MS) / 1000),
            seconds: Math.floor(Math.max(press.current?.durationMs ?? 0, status?.durationMillis ?? 0) / 1000),
        };
    }, [readStatus]);

    return { discard, error, finish, isRecording: useCallback(() => isRecording.current, []), phase, progress, retry, start };
};
