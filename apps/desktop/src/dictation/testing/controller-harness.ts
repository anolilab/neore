/** A dictation controller with everything around it faked, and the steps a person takes with it. Its time is the fake timers'. */
import type { Mock } from "vitest";
import { vi } from "vitest";

import type { ModelSpec } from "../catalog.js";
import type { CaptureWindow, ControllerDependencies, DictationActivity, DictationController, InsertHow } from "../controller.js";
import { createDictationController } from "../controller.js";
import type { ModelStatus } from "../model-store.js";
import type { Recognizer, RecognizerError } from "../recognizer.js";

export const MODEL: ModelSpec = { bytes: 1, file: "m.bin", id: "m", label: "M", sha256: "0".repeat(64), url: "https://x.example/m.bin", version: "v1" };
export const ONE_SECOND = Buffer.alloc(32_000, 3);

const buildDependencies = (window: CaptureWindow, recognizer: Recognizer, notices: string[]) => {
    return {
        confirmDownload: vi.fn(async (_spec: ModelSpec) => true),
        enabled: vi.fn(() => true),
        hasHelper: vi.fn(() => true),
        insert: vi.fn((_text: string, _how: InsertHow) => {}),
        log: vi.fn((_message: string) => {}),
        microphoneAllowed: vi.fn(async () => true),
        model: () => MODEL,
        models: {
            download: vi.fn(async (_spec: ModelSpec) => "/models/m.bin"),
            ensureVerified: vi.fn(async (_spec: ModelSpec) => "/models/m.bin"),
            isDownloading: vi.fn((_spec: ModelSpec) => false),
            status: vi.fn(async (_spec: ModelSpec): Promise<ModelStatus> => { return { bytes: 1, file: "m.bin", state: "present", version: "v1" }; }),
        },
        notify: vi.fn((title: string, body: string) => {
            notices.push(`${title}: ${body}`);
        }),
        // The fake clock of the timers.
        now: () => Date.now(),
        openWindow: vi.fn(() => window),
        // As on macOS: a held shortcut fires once.
        repeatDelayMs: Infinity,
        showActivity: vi.fn((_activity: DictationActivity | undefined) => {}),
        startRecognizer: vi.fn((_modelPath: string) => recognizer),
    };
};

export interface Harness {
    controller: DictationController;
    deps: ReturnType<typeof buildDependencies>;
    notices: string[];
    recognizer: Recognizer & { early?: (error: RecognizerError) => void; transcribed: Buffer[] };
    window: CaptureWindow & { closed: number; lock: Mock; stopped: number; transcribing: Mock };
}

export const harness = (overrides: Partial<ControllerDependencies> = {}, transcribe: (pcm: Buffer) => Promise<{ segments: string[]; text: string }> = async () => {
    return { segments: ["hi"], text: "hi there" };
}): Harness => {
    const notices: string[] = [];
    const window = {
        close: vi.fn(() => {
            window.closed += 1;
        }),
        closed: 0,
        lock: vi.fn(),
        stop: vi.fn(async () => {
            window.stopped += 1;

            return true;
        }),
        stopped: 0,
        transcribing: vi.fn(),
    };
    const recognizer = {
        early: undefined as ((error: RecognizerError) => void) | undefined,
        exited: vi.fn(async () => {}),
        kill: vi.fn(),
        onEarlyExit: (listener: (error: RecognizerError) => void) => {
            recognizer.early = listener;
        },
        pid: 1234,
        transcribe: vi.fn(async (pcm: Buffer) => {
            recognizer.transcribed.push(pcm);

            return transcribe(pcm);
        }),
        transcribed: [] as Buffer[],
    };
    const dependencies = buildDependencies(window, recognizer, notices);

    return { controller: createDictationController({ ...dependencies, ...overrides }), deps: dependencies, notices, recognizer, window };
};

/** Lets the awaits inside a step (status, microphone, window; the stop, a helper and the one after it) run. */
export const settled = async (): Promise<void> => {
    for (let index = 0; index < 30; index += 1) {
        // eslint-disable-next-line no-await-in-loop -- one step after the other
        await Promise.resolve();
    }
};

/** Holds the shortcut for a second and speaks. */
export const speak = async (h: Harness, audio: Buffer = ONE_SECOND): Promise<void> => {
    h.controller.press();
    await vi.advanceTimersByTimeAsync(1000);
    h.controller.addAudio(audio);
};

/** A short press whose release the window sees. */
export const tap = async (h: Harness): Promise<void> => {
    h.controller.press();
    await vi.advanceTimersByTimeAsync(100);
    h.controller.release();
};

/** Taps twice, and speaks a second after that. */
export const speakLocked = async (h: Harness): Promise<void> => {
    await tap(h);
    await vi.advanceTimersByTimeAsync(100);
    await tap(h);
    await vi.advanceTimersByTimeAsync(1000);
    h.controller.addAudio(ONE_SECOND);
};

export const speakFor = async (h: Harness, seconds: number): Promise<void> => {
    for (let second = 0; second < seconds; second += 1) {
        // eslint-disable-next-line no-await-in-loop -- one second after the other
        await vi.advanceTimersByTimeAsync(1000);
        h.controller.addAudio(ONE_SECOND);
    }
};

/** A transcription that ends when the test says so. */
export const heldTranscription = () => {
    const held: { finish: () => void; transcribe: () => Promise<{ segments: string[]; text: string }> } = {
        finish: () => {},
        transcribe: async () =>
            await new Promise((resolve) => {
                held.finish = () => resolve({ segments: ["hi"], text: "hi there" });
            }),
    };

    return held;
};
