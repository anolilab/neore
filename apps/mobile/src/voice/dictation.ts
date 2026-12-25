import type { KeyValueStore } from "../chat/last-thread-storage";
import { createSerialQueue } from "../lib/serial-queue";

export const ON_DEVICE_KEY = "neore.mobile.on-device-dictation";

export const SETTING_UNREADABLE_MESSAGE
    = 'The voice input setting could not be read, so nothing was recorded. Switch "Transcribe on this device" in Settings to save your choice.';

/** Cloud transcription unless "Transcribe on this device" was switched on; there is no fallback between the two. */
export type DictationPath = "cloud" | "on-device";

/**
 * Reads and writes "Transcribe on this device". Off by default. A read waits for a save still in progress, so a press
 * right after switching it on never reads the earlier off.
 */
export const createDictationSetting = (store: Pick<KeyValueStore, "getItem" | "setItem">) => {
    const inOrder = createSerialQueue();

    return {
        /** Off when never chosen. A value this app never writes is unreadable, not off: it must not send audio away. */
        readOnDevice: async (): Promise<boolean> => {
            const value = await inOrder(async () => await store.getItem(ON_DEVICE_KEY));

            if (value === null || value === "off") {
                return false;
            }

            if (value === "on") {
                return true;
            }

            throw new Error("Unrecognized on-device transcription setting.");
        },
        writeOnDevice: async (isOn: boolean): Promise<void> => {
            await inOrder(async () => {
                await store.setItem(ON_DEVICE_KEY, isOn ? "on" : "off");
            });
        },
    };
};

/** A release this soon after the recording began was a tap: the recording goes on without the finger, until it is ended or discarded. */
export const TAP_MS = 500;

export interface DictationEngine {
    /** Drops the recording: no text comes of it. */
    discard: () => Promise<void>;
    finish: () => Promise<void>;
    isRecording: () => boolean;
    /** Settles once it records, or will not. */
    start: () => Promise<void>;
}

/**
 * Sends each press to the path the setting names at that moment, read afresh so a change in Settings applies to the
 * next press. A setting that cannot be read records nothing: it is not known whether the audio may leave the phone.
 *
 * Held, the button records until it is released. Tapped, or released before the microphone was ready (the permission prompt
 * takes the finger off it), the recording goes on hands-free, and the next press ends it.
 */
export const createDictationRouter = ({
    engine,
    now = Date.now,
    onError,
    onHandsFree,
    onPath,
    quiet,
    readOnDevice,
}: {
    engine: (path: DictationPath) => DictationEngine;
    now?: () => number;
    onError: (message: string | undefined) => void;
    onHandsFree: (isHandsFree: boolean) => void;
    onPath: (path: DictationPath) => void;
    /** Silences what the phone plays, so it is not recorded. Never rejects. */
    quiet: () => Promise<void>;
    readOnDevice: () => Promise<boolean>;
}) => {
    let isStarting = false;
    let isHandsFree = false;
    let startedAt = 0;
    // The path of the latest press, so its end goes to it.
    let pressed: DictationPath | undefined;

    const isRecording = (): boolean => pressed !== undefined && engine(pressed).isRecording();

    const setHandsFree = (isOn: boolean): void => {
        isHandsFree = isOn;
        onHandsFree(isOn);
    };

    const finish = async (): Promise<void> => {
        if (pressed !== undefined) {
            await engine(pressed).finish();
        }
    };

    return {
        discard: async (): Promise<void> => {
            if (pressed === undefined) {
                return;
            }

            onError(undefined);
            await engine(pressed).discard();
        },
        finish,
        release: async (): Promise<void> => {
            // The release of the press that ended a hands-free recording, or of one that was refused.
            if (!isStarting && (isHandsFree || !isRecording())) {
                return;
            }

            if (isStarting || now() - startedAt < TAP_MS) {
                setHandsFree(true);
            } else {
                await finish();
            }
        },
        start: async (): Promise<void> => {
            if (isStarting) {
                // Pressed again before the press before was through: that one records, for this finger.
                setHandsFree(false);

                return;
            }

            if (isRecording()) {
                await finish();

                return;
            }

            isStarting = true;
            setHandsFree(false);
            onError(undefined);

            let path: DictationPath;

            try {
                await quiet();
                path = await readOnDevice() ? "on-device" : "cloud";
            } catch (readError) {
                console.warn("Could not read the voice input setting.", readError);
                onError(SETTING_UNREADABLE_MESSAGE);
                isStarting = false;

                return;
            }

            onPath(path);
            pressed = path;

            try {
                await engine(path).start();
            } finally {
                startedAt = now();
                isStarting = false;
            }
        },
    };
};
