import { guarded } from "../guarded.js";
import type { ModelSpec } from "./catalog.js";
import type { CaptureFailure } from "./channels.js";
import { LIMIT_WARNING_MS, LOCKED_RECORDING_MS, RELEASE_GRACE_MS, SAMPLE_RATE } from "./channels.js";
import { createShortcutKeys, SECOND_TAP_MS, TAP_MS } from "./hold.js";
import type { ModelStore } from "./model-store.js";
import { ModelError } from "./model-store.js";
import type { Recognizer } from "./recognizer.js";
import { RecognizerError } from "./recognizer.js";

/** Holding longer than this ends the dictation as if the key had been released. */
export const MAX_RECORDING_MS = 60_000;

/** A locked recording that gets no audio for this long has lost its microphone. */
export const NO_AUDIO_MS = 10_000;
/** Text that is ready later than this after the person ended the recording no longer takes the focus: they went on with something else. */
export const FOCUS_WITHIN_MS = 10_000;

const audioBytes = (milliseconds: number): number => SAMPLE_RATE * 2 * (milliseconds / 1000);

/** Under 0.4 s of audio is a tap, not speech. */
const MIN_AUDIO_BYTES = audioBytes(400);

export type DictationState = "idle" | "preparing" | "recording" | "transcribing";

export type DictationOutcome
    = | "cancelled"
        | "disabled"
        | "download-declined"
        | "download-started"
        | "downloading"
        | "empty"
        | "error"
        | "inserted"
        | "no-helper"
        | "no-microphone"
        | "too-short";

/** What a locked recording is doing, for a sign outside its window. */
export type DictationActivity = "recording" | "transcribing";

/** The dictation window, as the controller sees it. */
export interface CaptureWindow {
    close: () => void;
    /** Shows that the recording goes on without the keys, and keeps the window in sight. */
    lock: () => void;
    /** Asks the page to stop its microphone and send what is left. Resolves with whether it has: `false` when it did not answer in time. */
    stop: () => Promise<boolean>;
    /** Shows that the text is being made. */
    transcribing: () => void;
}

export interface InsertHow {
    /** The person ended the recording just now. Else they may be typing somewhere, and Neore stays where it is. */
    mayFocus: boolean;
    /** Typing in Neore from this time on is something else than waiting for the text: since the recording ended, or since it began when it ended by itself. */
    typingSince: number;
}

export interface ControllerDependencies {
    /** Asks before a large download. Resolves with the answer. */
    confirmDownload: (spec: ModelSpec) => Promise<boolean>;
    /** The opt-in switch, read at every press: off means nothing happens, not even a model download. */
    enabled: () => boolean;
    /** Whether the helper binary exists in this build: dictation refuses cleanly where it was not built. */
    hasHelper: () => boolean;
    insert: (text: string, how: InsertHow) => void;
    log: (message: string) => void;

    /**
     * The OS-level microphone decision; `false` stops before a window opens. `"prompted"` means the system just asked
     * the person: the key may be up by now and nothing could see it, so this press ends and the next one records.
     */
    microphoneAllowed: () => Promise<boolean | "prompted">;
    /** Where this OS keeps the microphone switch, for the "denied" message; a generic phrase when not given. */
    microphoneSettings?: string;
    /** The model the user chose (or this machine's default), read at every press. */
    model: () => ModelSpec;
    models: Pick<ModelStore, "download" | "ensureVerified" | "isDownloading" | "status">;
    notify: (title: string, body: string) => void;
    now: () => number;
    openWindow: () => CaptureWindow;
    /** How soon a held shortcut can fire again (`hold.ts#shortestRepeatDelay`). */
    repeatDelayMs: number;
    /** A locked recording began, went on to its text, or ended (`undefined`). */
    showActivity: (activity: DictationActivity | undefined) => void;
    startRecognizer: (modelPath: string) => Recognizer;
}

export interface DictationController {
    /** A chunk of audio from the page. The caller has already checked who sent it. Whether the chunk was kept. */
    addAudio: (chunk: Buffer) => boolean;
    cancel: () => void;
    /** The page reported a capture failure. */
    captureFailed: (failure: CaptureFailure) => void;
    /** The person ends the recording: its text is inserted. */
    finish: () => void;
    /** Focus left the dictation window: a release can no longer be seen, so it ends a held recording. A locked one goes on. */
    focusLost: () => void;

    /**
     * Ends the recording for a reason that is not the person's own press: sleep, a locked screen, dictation switched off, a question that would stop
     * this process. Resolves once the microphone is off; what was said is still inserted. A dictation that has not opened its window yet opens none.
     */
    interrupt: () => Promise<void>;
    /** The keys were up at some time since the last press, though nobody saw them come up. */
    keysWereUp: () => void;
    lastOutcome: () => DictationOutcome | undefined;
    /** The shortcut was pressed. */
    press: () => void;
    /** The key was released. */
    release: () => void;

    /**
     * Cancels a dictation that uses this model, whose file is about to be deleted. `false`, and nothing is cancelled, when that would lose words
     * nobody wants to say again: a locked recording, or audio whose text is being made. A dictation with another model goes on.
     */
    releaseModel: (id: string) => boolean;
    state: () => DictationState;
    /** The window went away on its own. */
    windowClosed: () => void;
}

const captureMessages = (settings: string): Record<Exclude<CaptureFailure, "lost">, string> => {
    return {
        denied: `Neore can't use the microphone. Allow it in ${settings} and try again.`,
        error: "The microphone could not be opened.",
        "no-device": "No microphone was found.",
    };
};

const TITLE = "Dictation";

/** The helper ran and ended badly; one that cannot be started, or takes too long, would do so again. */
const isCrash = (error: unknown): error is RecognizerError => error instanceof RecognizerError && (error.code === "crashed" || error.code === "failed");

/** Stops the helper once it exists; a helper that never started has nothing to stop. */
const killWhenStarted = async (pending: Promise<Recognizer>): Promise<void> => {
    try {
        const started = await pending;

        started.kill();
    } catch {
        // It failed to start, and the failure was already reported.
    }
};

export const createDictationController = (dependencies: ControllerDependencies): DictationController => {
    const captureText = captureMessages(dependencies.microphoneSettings ?? "your system's privacy settings");
    const keys = createShortcutKeys(dependencies);
    let state: DictationState = "idle";
    let outcome: DictationOutcome | undefined;
    /** Bumped when a dictation ends, so a step that was awaiting for an older one drops its result. */
    let generation = 0;
    let window: CaptureWindow | undefined;
    let chunks: Buffer[] = [];
    let bytes = 0;
    /** The key is up and the page is flushing its last chunk: audio still counts until `stop()` resolves. */
    let draining = false;
    let recognizer: Promise<Recognizer> | undefined;
    /** The page letting go of the microphone; the last one, once it has. */
    let stopping: Promise<boolean> | undefined;
    /** The end of this recording, and the notice before it. */
    let timers: ReturnType<typeof setTimeout>[] = [];
    /** Counts the seconds a locked recording got no audio. */
    let audioWatch: ReturnType<typeof setInterval> | undefined;
    let secondsWithoutAudio = 0;
    /** The one the current dictation began with. */
    let dictationModel: ModelSpec | undefined;
    let openedAt = 0;
    /** Tapped twice: the recording goes on without the keys. Set while preparing too, for the window that opens next. */
    let locked = false;
    /** After a short tap, while the second one may still come: where the audio of the tap ends. */
    let tapEnd: number | undefined;
    let interrupted = false;

    const clearTimers = (): void => {
        for (const timer of timers) {
            clearTimeout(timer);
        }

        clearInterval(audioWatch);
        timers = [];
    };

    const settle = (result: DictationOutcome): void => {
        generation += 1;
        outcome = result;
        state = "idle";
        draining = false;

        if (locked) {
            dependencies.showActivity(undefined);
        }

        locked = false;
        tapEnd = undefined;
        interrupted = false;
        clearTimers();
        // The audio lives only in this array: dropping it is the whole of "released".
        chunks = [];
        bytes = 0;
        window?.close();
        window = undefined;

        const pending = recognizer;

        recognizer = undefined;

        if (pending !== undefined) {
            void killWhenStarted(pending);
        }
    };

    const fail = (message: string, detail?: unknown): void => {
        dependencies.log(`dictation failed: ${message}${detail === undefined ? "" : ` (${String(detail)})`}`);
        settle("error");
        dependencies.notify(TITLE, message);
    };

    const failFrom = (error: unknown): void => {
        if (error instanceof RecognizerError) {
            fail(error.message, error.detail);
        } else if (error instanceof ModelError) {
            fail(error.message);
        } else {
            fail("Dictation stopped unexpectedly.", error);
        }
    };

    const download = async (spec: ModelSpec): Promise<void> => {
        dependencies.notify(TITLE, "Downloading the speech model. You will be told when it is ready.");

        try {
            await dependencies.models.download(spec);
            dependencies.notify(TITLE, "The speech model is ready. Hold the shortcut to dictate, or tap it twice to dictate without holding.");
        } catch (error) {
            // The user turned dictation off or deleted the model: they know, and a notice would only be noise.
            if (error instanceof ModelError && error.code === "cancelled") {
                return;
            }

            dependencies.log(`model download failed: ${String(error)}`);
            dependencies.notify(TITLE, error instanceof ModelError ? error.message : "The speech model could not be downloaded.");
        }
    };

    /** No model on disk: tell the person it is downloading, or ask before starting the download. */
    const handleMissingModel = async (mine: number, model: ModelSpec): Promise<void> => {
        if (dependencies.models.isDownloading(model)) {
            settle("downloading");
            dependencies.notify(TITLE, "The speech model is still downloading. You will be told when it is ready.");

            return;
        }

        const accepted = mine === generation && await dependencies.confirmDownload(model);

        if (mine !== generation) {
            return;
        }

        // Switched off while the question was open: nothing is fetched.
        if (accepted && !dependencies.enabled()) {
            settle("disabled");

            return;
        }

        if (!accepted) {
            settle("download-declined");

            return;
        }

        settle("download-started");
        void download(model);
    };

    /** Whether a window should open now. Every step that waits checks that this dictation is still the current one. */
    const prepare = async (mine: number, model: ModelSpec): Promise<boolean> => {
        if (!dependencies.enabled()) {
            settle("disabled");

            return false;
        }

        if (!dependencies.hasHelper()) {
            settle("no-helper");
            dependencies.notify(TITLE, "On-device dictation is not available on this computer yet.");

            return false;
        }

        const { state: modelState } = await dependencies.models.status(model);

        // Ended, or turned off, while the status was read: neither a download notice nor the system's
        // microphone prompt belongs to this attempt any more.
        if (mine !== generation) {
            return false;
        }

        if (!dependencies.enabled()) {
            settle("disabled");

            return false;
        }

        if (modelState === "missing") {
            await handleMissingModel(mine, model);

            return false;
        }

        const allowed = await dependencies.microphoneAllowed();

        if (mine !== generation) {
            return false;
        }

        if (allowed === "prompted") {
            settle("no-microphone");
            dependencies.notify(TITLE, "Microphone access is on. Hold the shortcut again to dictate, or tap it twice.");

            return false;
        }

        if (!allowed) {
            settle("no-microphone");
            dependencies.notify(TITLE, captureText.denied);

            return false;
        }

        return true;
    };

    const startHelper = async (mine: number, model: ModelSpec): Promise<Recognizer> => {
        const modelPath = await dependencies.models.ensureVerified(model);
        const started = dependencies.startRecognizer(modelPath);

        started.onEarlyExit((error) => {
            if (mine !== generation) {
                return;
            }

            // What was said so far is worth another helper, started once the recording is over (`recognise`).
            if (locked && isCrash(error)) {
                dependencies.log(`dictation: the speech engine stopped during a recording that goes on (${error.detail})`);
            } else {
                failFrom(error);
            }
        });

        return started;
    };

    /** A model that fails its checksum, or a helper that cannot start, ends the dictation with its message. */
    const watchStart = async (pending: Promise<Recognizer>, mine: number): Promise<void> => {
        try {
            await pending;
        } catch (error) {
            if (mine === generation) {
                failFrom(error);
            }
        }
    };

    const microphoneLost = (): void => {
        dependencies.notify(TITLE, "The microphone stopped. Neore uses what it heard until then.");
        void finish();
    };

    const lock = (): void => {
        const left = LOCKED_RECORDING_MS - (dependencies.now() - openedAt);

        locked = true;
        tapEnd = undefined;
        clearTimers();
        timers = [
            setTimeout(guarded(finish), left),
            setTimeout(() => dependencies.notify(TITLE, "One minute left. Then Neore stops listening and turns what you said into text."), left - LIMIT_WARNING_MS),
        ];
        secondsWithoutAudio = 0;
        // Counted, not timed: when this process itself stood still, one tick comes and then the audio that waited.
        audioWatch = setInterval(() => {
            secondsWithoutAudio += 1;

            if (secondsWithoutAudio * 1000 >= NO_AUDIO_MS) {
                microphoneLost();
            }
        }, 1000);
        window?.lock();
        dependencies.showActivity("recording");
    };

    /** `byHand`: the person let go of the keys, rather than the focus leaving the window. */
    const endHold = (byHand: boolean): void => {
        if (state !== "recording" || locked || tapEnd !== undefined) {
            return;
        }

        if (keys.heldFor() >= TAP_MS) {
            void finish(byHand);

            return;
        }

        tapEnd = bytes + audioBytes(RELEASE_GRACE_MS);
        clearTimers();
        timers = [setTimeout(guarded(finish), SECOND_TAP_MS, byHand)];
    };

    const begin = async (): Promise<void> => {
        state = "preparing";

        const mine = generation;
        // One model for this whole dictation: a change in settings applies to the next one.
        const model = dependencies.model();

        dictationModel = model;

        try {
            if (!await prepare(mine, model)) {
                return;
            }
        } catch (error) {
            // A cancelled attempt's late error is not a newer press's to carry.
            if (mine === generation) {
                failFrom(error);
            }

            return;
        }

        if (mine !== generation) {
            return;
        }

        if (interrupted) {
            settle("cancelled");

            return;
        }

        window = dependencies.openWindow();
        openedAt = dependencies.now();
        state = "recording";

        if (locked) {
            lock();
        } else {
            // The keys are still held: the person is there and waits, as after a release.
            timers = [setTimeout(guarded(finish), MAX_RECORDING_MS, true)];
        }

        // The model is checked while the user speaks; the helper starts as soon as it passes, so it is loading by the time the key is up.
        recognizer = startHelper(mine, model);
        void watchStart(recognizer, mine);
    };

    /** The text of the audio. A helper that crashes on a locked recording, before or during this, is replaced once. */
    const recognise = async (mine: number, audio: Buffer): Promise<string> => {
        const transcribe = async (): Promise<string> => {
            const helper = await recognizer;
            const { text } = await helper?.transcribe(audio) ?? { text: "" };

            return text;
        };

        try {
            return await transcribe();
        } catch (error) {
            if (!locked || dictationModel === undefined || mine !== generation || !isCrash(error)) {
                throw error;
            }

            dependencies.log(`dictation: starting the speech engine again (${error.message}, ${error.detail})`);
            recognizer = startHelper(mine, dictationModel);

            return await transcribe();
        }
    };

    /** Whether the page confirmed that its microphone is off. */
    const stopMicrophone = async (): Promise<boolean> => {
        stopping = window?.stop();

        try {
            return await stopping ?? false;
        } catch {
            // The page is gone; what arrived is what there is.
            return false;
        }
    };

    const howToInsert = (byHand: boolean, endedAt: number): InsertHow => byHand ? { mayFocus: dependencies.now() - endedAt <= FOCUS_WITHIN_MS, typingSince: endedAt } : { mayFocus: false, typingSince: openedAt };

    const finish = async (byHand = false): Promise<void> => {
        if (state !== "recording") {
            return;
        }

        if (tapEnd !== undefined && Math.min(bytes, tapEnd) < MIN_AUDIO_BYTES) {
            settle("too-short");

            return;
        }

        state = "transcribing";
        clearTimers();

        const mine = generation;
        const endedAt = dependencies.now();

        if (locked) {
            dependencies.showActivity("transcribing");
        }

        draining = true;

        const stopped = await stopMicrophone();

        // Settled meanwhile, which closed our window; a newer dictation may have started since, and its flag and window are not ours to clear.
        if (mine !== generation) {
            return;
        }

        draining = false;

        const audio = Buffer.concat(chunks).subarray(0, tapEnd);

        chunks = [];

        // Making the text of a long recording can take minutes, so its window stays to say so, but only once its microphone is known to be off.
        // Else it is closed: the page, with its microphone and any audio it held, is destroyed.
        if (locked && stopped) {
            window?.transcribing();
        } else {
            window?.close();
            window = undefined;
        }

        if (audio.length < MIN_AUDIO_BYTES) {
            settle("too-short");

            return;
        }

        try {
            const text = await recognise(mine, audio);

            if (mine !== generation) {
                return;
            }

            if (text === "") {
                settle("empty");
                dependencies.notify(TITLE, "No speech was recognised.");

                return;
            }

            // Before the window closes: it still tells whether the person is in Neore's main window.
            dependencies.insert(text, howToInsert(byHand, endedAt));
            settle("inserted");
        } catch (error) {
            if (mine === generation) {
                failFrom(error);
            }
        }
    };

    return {
        addAudio: (chunk) => {
            if (state !== "recording" && !draining) {
                return false;
            }

            secondsWithoutAudio = 0;

            if (bytes + chunk.length > audioBytes(locked ? LOCKED_RECORDING_MS : MAX_RECORDING_MS)) {
                return false;
            }

            chunks.push(chunk);
            bytes += chunk.length;

            return true;
        },
        cancel: () => {
            // Transcribing too: settling kills the helper, and the late result is dropped by the generation check.
            if (state !== "idle") {
                settle("cancelled");
            }
        },
        captureFailed: (failure) => {
            if (state !== "recording") {
                return;
            }

            if (failure === "lost") {
                microphoneLost();
            } else {
                fail(captureText[failure]);
            }
        },
        finish: () => {
            void finish(true);
        },
        focusLost: () => endHold(false),
        interrupt: async () => {
            interrupted = state === "preparing";
            void finish();
            await Promise.allSettled([stopping]);
        },
        keysWereUp: keys.wereUp,
        lastOutcome: () => outcome,
        press: () => {
            const press = keys.press();

            if (press === "repeat") {
                return;
            }

            const isSecondTap = press === "again" || tapEnd !== undefined;

            if (state === "idle") {
                void begin();
            } else if (state === "preparing") {
                locked ||= isSecondTap;
            } else if (state === "recording" && isSecondTap && !locked) {
                lock();
            } else {
                void finish(true);
            }
        },
        release: () => {
            keys.wereUp();
            endHold(true);
        },
        releaseModel: (id) => {
            if (state === "idle" || dictationModel?.id !== id) {
                return true;
            }

            if (state === "transcribing" || (state === "recording" && locked)) {
                return false;
            }

            settle("cancelled");

            return true;
        },
        state: () => state,
        windowClosed: () => {
            if (state === "recording" || (state === "transcribing" && locked)) {
                settle("cancelled");
            }
        },
    };
};
