import { setAudioModeAsync } from "expo-audio";

/**
 * The app's one audio session, shared by every chat screen. `owner` is the press that last switched recording on; a
 * teardown only switches it off while its own press still owns it, so an old screen can never cut off a newer
 * recording, whatever order the native calls finish in. `last` is the latest teardown, which a start waits for.
 */
const session: { last: Promise<void>; owner: symbol | undefined } = { last: Promise.resolve(), owner: undefined };

/**
 * Said with every audio mode the app sets, recording or not: a recording goes on while another app is in front or the phone is locked,
 * and both systems show that the microphone is on (iOS its indicator, Android the notification of the recording service, with a Stop).
 * It stays on between recordings because expo-audio lets go of that service only for a recorder that still has it. It needs
 * `enableBackgroundRecording` in `app.json`, so a native build.
 */
export const RECORDS_ON = { allowsBackgroundRecording: true } as const;

/** How long anything waits for the recorder to stop: a native stop that never answers must not hold the mic forever. */
const STOP_DEADLINE_MS = 5000;

/** `stopping`, or a rejection once the recorder has had long enough to stop. */
export const untilStopped = async (stopping: Promise<unknown>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        await Promise.race([
            stopping,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new Error("The recorder did not stop in time."));
                }, STOP_DEADLINE_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

/** Settles once no earlier press is still letting go of the microphone. */
export const lastTeardown = async (): Promise<void> => {
    await session.last;
};

/** Takes the session for `owner`'s press, unless another screen's press is still recording. Switching it on is the caller's. */
export const didClaimSession = (owner: symbol): boolean => {
    if (session.owner !== undefined) {
        return false;
    }

    session.owner = owner;

    return true;
};

/**
 * Takes the audio session out of recording for `owner`'s press, after `stopping` (the recorder's stop) has settled.
 * It is registered at once, before that stop settles. Failures are dropped here: the caller sees the stop's own.
 */
export const leaveRecordingMode = async (owner: symbol | undefined, stopping?: Promise<unknown>): Promise<void> => {
    // Chained after the one before: a quick teardown must not stand in for a slower one still running.
    const previous = session.last;

    session.last = (async () => {
        await previous;

        // A stop that never answers must not hold every later press: the session is switched off after a while anyway.
        try {
            await untilStopped(Promise.resolve(stopping));
        } catch {
            // The caller handles it.
        }

        // A newer press took the session over: leave its recording alone.
        if (session.owner !== owner) {
            return;
        }

        session.owner = undefined;

        try {
            await setAudioModeAsync({ ...RECORDS_ON, allowsRecording: false });
        } catch {
            // Nothing to do about it.
        }
    })();

    await session.last;
};
