import type { RecordingOptions } from "expo-audio";
import { AudioModule, AudioQuality, getRecordingPermissionsAsync, IOSOutputFormat, requestRecordingPermissionsAsync, setAudioModeAsync } from "expo-audio";
// The platform mapping `useAudioRecorder` applies to the options; the recorder here is made outside that hook.
import { createRecordingOptions } from "expo-audio/build/utils/options";
import { File } from "expo-file-system";
import { useCallback, useEffect, useRef, useState } from "react";

import { getClient } from "../lib/lunora";
import { settleQuietly } from "../offline/quietly";
import { createLazyResource } from "./lazy-resource";
import type { VoicePhase } from "./voice-input";
import {
    MAX_CLIP_MS,
    MIC_BUSY_MESSAGE,
    MIC_DENIED_MESSAGE,
    MIN_CLIP_MS,
    NOTHING_HEARD_MESSAGE,
    RECORDING_FAILED_MESSAGE,
    TOO_SHORT_MESSAGE,
    transcribeClip,
    voiceErrorMessage,
} from "./voice-input";

/** Speech needs little: 16 kHz mono AAC at 32 kbit/s keeps a minute near 240 KB. */
const RECORDING_OPTIONS: RecordingOptions = {
    android: { audioEncoder: "aac", outputFormat: "mpeg4" },
    bitRate: 32_000,
    extension: ".m4a",
    ios: { audioQuality: AudioQuality.LOW, outputFormat: IOSOutputFormat.MPEG4AAC },
    numberOfChannels: 1,
    sampleRate: 16_000,
    web: {},
};

/**
 * The app's one audio session, shared by every chat screen. `owner` is the press that last switched recording on; a
 * teardown only switches it off while its own press still owns it, so an old screen can never cut off a newer
 * recording, whatever order the native calls finish in. `last` is the latest teardown, which a start waits for.
 */
const session: { last: Promise<void>; owner: symbol | undefined } = { last: Promise.resolve(), owner: undefined };

/** How long anything waits for the recorder to stop: a native stop that never answers must not hold the mic forever. */
const STOP_DEADLINE_MS = 5000;

/** `work`, or a rejection once `ms` have passed without it settling. */
const withDeadline = async <T>(work: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        return await Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new Error("The recorder did not stop in time."));
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Takes the audio session out of recording for `owner`'s press, after `stopping` (the recorder's stop) has settled.
 * It is registered at once, before that stop settles. Failures are dropped here: the caller sees the stop's own.
 */
const leaveRecordingMode = async (owner: symbol | undefined, stopping?: Promise<unknown>): Promise<void> => {
    // Chained after the one before: a quick teardown must not stand in for a slower one still running.
    const previous = session.last;

    session.last = (async () => {
        await previous;

        // A stop that never answers must not hold every later press: the session is switched off after a while anyway.
        try {
            await withDeadline(Promise.resolve(stopping), STOP_DEADLINE_MS);
        } catch {
            // The caller handles it.
        }

        // A newer press took the session over: leave its recording alone.
        if (session.owner !== owner) {
            return;
        }

        session.owner = undefined;

        try {
            await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
        } catch {
            // Nothing to do about it.
        }
    })();

    await session.last;
};

/**
 * The clip is a temporary file: it is deleted once it has been read, whatever happened. The audio is never kept.
 * Returns whether the file is gone, so a failed delete can be tried again.
 */
const isDiscarded = (uri: string | undefined): boolean => {
    if (!uri) {
        return true;
    }

    try {
        const file = new File(uri);

        if (file.exists) {
            file.delete();
        }

        return true;
    } catch (error) {
        console.warn("Could not delete the voice clip.", error);

        return false;
    }
};

/**
 * Hold to record, release to transcribe. `onText` gets the words to put into the draft; nothing is ever sent as a
 * message from here. `error` is voice input's own message for the composer, apart from the screen's send errors, so a
 * press never clears a send failure.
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
    // Whether the finger is still on the button: a release during the permission prompt or the recorder's start records nothing.
    const isHeld = useRef(false);
    // From a press until its clip is done with: a second press meanwhile is ignored, so two starts never share the recorder.
    const isBusy = useRef(false);
    const isRecording = useRef(false);
    const isMounted = useRef(true);
    // Where the clip is written, known once the recorder is prepared, so it can be deleted whatever happens after.
    const clipUri = useRef<string | undefined>(undefined);
    // The current press's claim on the shared audio session (see `session`).
    const pressToken = useRef<symbol | undefined>(undefined);
    const stopTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const callbacks = useRef({ onText });

    callbacks.current = { onText };

    const report = useCallback((message: string) => {
        if (isMounted.current) {
            setError(message);
        }
    }, []);

    /** Stops the recorder and returns the clip's path; the caller deletes it. A failed stop still hands the path back. */
    const stopRecording = useCallback(async (): Promise<string | undefined> => {
        isRecording.current = false;

        const recorder = recorders.peek();
        const stopping = (async () => {
            await recorder?.stop();
        })();
        const leaving = leaveRecordingMode(pressToken.current, stopping);

        try {
            // A stop that never answers ends as a failure here, so the press is cleaned up and the mic freed.
            await withDeadline(stopping, STOP_DEADLINE_MS);
        } finally {
            await leaving;
        }

        return clipUri.current ?? recorder?.uri ?? undefined;
    }, [recorders]);

    const finish = useCallback(async () => {
        isHeld.current = false;
        clearTimeout(stopTimer.current);

        if (!isRecording.current) {
            return;
        }

        setPhase("transcribing");

        let uri: string | undefined = clipUri.current;

        try {
            // A status that cannot be read must not skip the stop below: it counts as too short.
            let durationMillis = 0;

            try {
                durationMillis = recorders.peek()?.getStatus().durationMillis ?? 0;
            } catch (statusError) {
                console.warn("Could not read the voice recording's length.", statusError);
            }

            uri = await stopRecording();

            if (!uri) {
                report(RECORDING_FAILED_MESSAGE);

                return;
            }

            if (durationMillis < MIN_CLIP_MS) {
                report(TOO_SHORT_MESSAGE);

                return;
            }

            const audio = await new File(uri).base64();

            // A delete that failed here is tried once more below.
            if (isDiscarded(uri)) {
                uri = undefined;
            }

            // Left the screen meanwhile: nobody would see the text, so the paid call is not made.
            if (!isMounted.current) {
                return;
            }

            const text = await transcribeClip(getClient(), { audio, durationMs: Math.min(durationMillis, MAX_CLIP_MS) });

            if (isMounted.current) {
                if (text.trim() === "") {
                    report(NOTHING_HEARD_MESSAGE);
                } else {
                    callbacks.current.onText(text);
                }
            }
        } catch (transcribeError) {
            report(voiceErrorMessage(transcribeError));
        } finally {
            isDiscarded(uri);
            clipUri.current = undefined;
            isBusy.current = false;

            if (isMounted.current) {
                setPhase("idle");
            }
        }
    }, [recorders, report, stopRecording]);

    const start = useCallback(async () => {
        if (isBusy.current) {
            return;
        }

        isBusy.current = true;

        // This press's claim on the audio session.
        const token = Symbol("voice press");

        pressToken.current = token;
        isHeld.current = true;
        setError(undefined);

        try {
            // Asked only when not yet granted: a first prompt takes the finger off the button, which is no "too short".
            const current = await getRecordingPermissionsAsync();
            const hadPermission = current.granted;
            const permission = hadPermission ? { granted: true } : await requestRecordingPermissionsAsync();

            if (!permission.granted) {
                report(MIC_DENIED_MESSAGE);
                isBusy.current = false;

                return;
            }

            await session.last;

            // The screen went while the permission was asked or an earlier press let go of the mic: nothing was taken yet.
            if (!isMounted.current) {
                isBusy.current = false;

                return;
            }

            // Another screen's press is still recording (a chat opened over it during the hold): this press is dropped.
            if (session.owner !== undefined) {
                report(MIC_BUSY_MESSAGE);
                isBusy.current = false;

                return;
            }

            session.owner = token;
            await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });

            // The screen went while the session switched to recording: it already released its recorder, so none is made
            // now (nobody would release it), and the session goes back.
            if (!isMounted.current) {
                await leaveRecordingMode(token);
                isBusy.current = false;

                return;
            }

            const recorder = recorders.get();

            isPreparing.current = true;

            try {
                await recorder.prepareToRecordAsync();
                // Read before any release below: a released recorder may no longer say where its file is, and the file
                // must be deleted either way.
                clipUri.current = recorder.uri ?? undefined;
            } finally {
                isPreparing.current = false;

                // The screen went while the recorder was preparing: it is released now that the prepare has settled.
                if (!isMounted.current) {
                    recorders.release();
                }
            }

            // Released while the recorder was starting (or while the first permission prompt was up): nothing to record.
            if (!isHeld.current || !isMounted.current) {
                if (hadPermission) {
                    report(TOO_SHORT_MESSAGE);
                }

                await leaveRecordingMode(token);
                isDiscarded(clipUri.current);
                clipUri.current = undefined;
                isBusy.current = false;

                return;
            }

            recorder.record();
            isRecording.current = true;
            setPhase("recording");
            stopTimer.current = setTimeout(() => {
                settleQuietly(finish());
            }, MAX_CLIP_MS);
        } catch (startError) {
            console.warn("Could not start the voice recording.", startError);
            report(RECORDING_FAILED_MESSAGE);
            await leaveRecordingMode(token);
            isDiscarded(clipUri.current);
            clipUri.current = undefined;
            isBusy.current = false;
        }
    }, [finish, recorders, report]);

    // Leaving the screen mid-recording: stop, and delete what was recorded even when the released recorder cannot stop.
    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
            clearTimeout(stopTimer.current);

            if (isRecording.current) {
                const uri = clipUri.current;

                settleQuietly(async () => {
                    try {
                        await stopRecording();
                    } finally {
                        isDiscarded(uri);
                    }
                });
            }
        };
    }, [stopRecording]);

    return { error, finish, phase, start };
};
