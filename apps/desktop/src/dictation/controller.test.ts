import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelSpec } from "./catalog.js";
import { LIMIT_WARNING_MS, LOCKED_RECORDING_MS } from "./channels.js";
import type { CaptureWindow, ControllerDependencies, DictationActivity, DictationController } from "./controller.js";
import { createDictationController, FOCUS_WITHIN_MS, MAX_RECORDING_MS, NO_AUDIO_MS, REPEAT_GUARD_MS, SECOND_TAP_MS, TAP_MS } from "./controller.js";
import type { ModelStatus } from "./model-store.js";
import { ModelError } from "./model-store.js";
import type { Recognizer } from "./recognizer.js";
import { RecognizerError } from "./recognizer.js";

const MODEL: ModelSpec = { bytes: 1, file: "m.bin", id: "m", label: "M", sha256: "0".repeat(64), url: "https://x.example/m.bin", version: "v1" };
const ONE_SECOND = Buffer.alloc(32_000, 3);

const buildDependencies = (window: CaptureWindow, recognizer: Recognizer, notices: string[]) => {
    return {
        confirmDownload: vi.fn(async (_spec: ModelSpec) => true),
        enabled: vi.fn(() => true),
        hasHelper: vi.fn(() => true),
        insert: vi.fn((_text: string, _mayFocus: boolean) => {}),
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

interface Harness {
    controller: DictationController;
    deps: ReturnType<typeof buildDependencies>;
    notices: string[];
    recognizer: Recognizer & { early?: (error: RecognizerError) => void; transcribed: Buffer[] };
    window: CaptureWindow & { closed: number; lock: Mock; stopped: number; transcribing: Mock };
}

const harness = (overrides: Partial<ControllerDependencies> = {}, transcribe: (pcm: Buffer) => Promise<{ segments: string[]; text: string }> = async () => {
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
const settled = async (): Promise<void> => {
    for (let index = 0; index < 30; index += 1) {
        await Promise.resolve();
    }
};

/** Holds the shortcut for a second and speaks. */
const speak = async (h: Harness, audio: Buffer = ONE_SECOND): Promise<void> => {
    h.controller.press();
    await vi.advanceTimersByTimeAsync(1000);
    h.controller.addAudio(audio);
};

/** A short press whose release the window sees. */
const tap = async (h: Harness): Promise<void> => {
    h.controller.press();
    await vi.advanceTimersByTimeAsync(100);
    h.controller.release();
};

/** Taps twice, and speaks a second after that. */
const speakLocked = async (h: Harness): Promise<void> => {
    await tap(h);
    await vi.advanceTimersByTimeAsync(100);
    await tap(h);
    await vi.advanceTimersByTimeAsync(1000);
    h.controller.addAudio(ONE_SECOND);
};

const speakFor = async (h: Harness, seconds: number): Promise<void> => {
    for (let second = 0; second < seconds; second += 1) {
        await vi.advanceTimersByTimeAsync(1000);
        h.controller.addAudio(ONE_SECOND);
    }
};

/** A transcription that ends when the test says so. */
const heldTranscription = () => {
    const held: { finish: () => void; transcribe: () => Promise<{ segments: string[]; text: string }> } = {
        finish: () => {},
        transcribe: async () =>
            await new Promise((resolve) => {
                held.finish = () => resolve({ segments: ["hi"], text: "hi there" });
            }),
    };

    return held;
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a dictation", () => {
    it("opens the window on press, and on release closes it, recognises the audio and inserts the text", async () => {
        const h = harness();

        h.controller.press();
        await vi.advanceTimersByTimeAsync(TAP_MS);

        expect(h.controller.state()).toBe("recording");
        expect(h.deps.openWindow).toHaveBeenCalledTimes(1);

        h.controller.addAudio(ONE_SECOND);
        h.controller.addAudio(ONE_SECOND);
        h.controller.release();
        await settled();

        expect(h.window.stopped).toBe(1);
        expect(h.window.closed).toBe(1);
        expect(h.recognizer.transcribed[0]?.length).toBe(64_000);
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.any(Boolean));
        expect(h.controller.lastOutcome()).toBe("inserted");
        expect(h.controller.state()).toBe("idle");
    });

    it("keeps the last chunk the page sends while it stops", async () => {
        const h = harness();
        const tail = Buffer.alloc(32_000, 9);

        vi.mocked(h.window.stop).mockImplementation(async () => {
            expect(h.controller.addAudio(tail)).toBe(true);

            return true;
        });
        await speak(h);
        h.controller.release();
        await settled();

        expect(h.recognizer.transcribed[0]?.length).toBe(64_000);
        expect(h.recognizer.transcribed[0]?.subarray(32_000).equals(tail)).toBe(true);
    });

    it("refuses audio when it is not recording or draining", async () => {
        const h = harness();

        expect(h.controller.addAudio(ONE_SECOND)).toBe(false);

        await speak(h);
        h.controller.release();
        await settled();

        expect(h.controller.addAudio(ONE_SECOND)).toBe(false);
    });

    it("keeps no audio once it is over", async () => {
        const h = harness();

        await speak(h);
        h.controller.release();
        await settled();
        // A late chunk from the closed page is not collected for the next dictation.
        h.controller.addAudio(ONE_SECOND);
        await speak(h, Buffer.alloc(16_000));
        h.controller.release();
        await settled();

        expect(h.recognizer.transcribed.map((pcm) => pcm.length)).toStrictEqual([32_000, 16_000]);
    });

    it("loads the model while the user speaks: the helper starts before the key is released", async () => {
        const h = harness();

        h.controller.press();
        await settled();

        expect(h.deps.models.ensureVerified).toHaveBeenCalledTimes(1);
        expect(h.deps.startRecognizer).toHaveBeenCalledWith("/models/m.bin");
    });

    it("ends on a second press after the repeat guard, not on the keyboard repeating", async () => {
        const h = harness({ repeatDelayMs: 0 });

        await speak(h);
        await vi.advanceTimersByTimeAsync(40);
        h.controller.press();
        await settled();
        expect(h.controller.state()).toBe("recording");

        await vi.advanceTimersByTimeAsync(REPEAT_GUARD_MS + 1);
        h.controller.press();
        await settled();
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.any(Boolean));
    });

    it("ends after the longest recording even if the release never arrives", async () => {
        const h = harness();

        await speak(h);
        await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS + 1);

        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.any(Boolean));
    });

    it("drops audio past the cap instead of growing without limit", async () => {
        const h = harness();

        h.controller.press();
        await vi.advanceTimersByTimeAsync(TAP_MS);

        for (let index = 0; index < 100; index += 1) {
            h.controller.addAudio(Buffer.alloc(100_000));
        }

        h.controller.release();
        await settled();

        expect(h.recognizer.transcribed[0]?.length).toBeLessThanOrEqual(60 * 32_000);
    });

    it("treats a tap as nothing: no recognition and no message, also with the sound of the wait for a second tap", async () => {
        const h = harness();

        await tap(h);
        h.controller.addAudio(Buffer.alloc(1000));
        await vi.advanceTimersByTimeAsync(SECOND_TAP_MS - 1);
        expect(h.controller.state()).toBe("recording");
        h.controller.addAudio(ONE_SECOND);
        await vi.advanceTimersByTimeAsync(1);

        expect(h.recognizer.transcribe).not.toHaveBeenCalled();
        expect(h.deps.insert).not.toHaveBeenCalled();
        expect(h.notices).toStrictEqual([]);
        expect(h.controller.lastOutcome()).toBe("too-short");
        expect(h.recognizer.kill).toHaveBeenCalled();
    });

    it("says so when nothing was recognised, and inserts nothing", async () => {
        const h = harness({}, async () => {
            return { segments: [], text: "" };
        });

        await speak(h);
        h.controller.release();
        await settled();

        expect(h.deps.insert).not.toHaveBeenCalled();
        expect(h.notices).toStrictEqual(["Dictation: No speech was recognised."]);
    });

    it("discards the audio on cancel", async () => {
        const h = harness();

        await speak(h);
        h.controller.cancel();
        await settled();

        expect(h.window.closed).toBe(1);
        expect(h.recognizer.kill).toHaveBeenCalled();
        expect(h.deps.insert).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("cancelled");
    });

    it("cancels while transcribing: the helper is stopped and its late result is dropped", async () => {
        const held = heldTranscription();
        const h = harness({}, held.transcribe);

        await speak(h);
        h.controller.release();
        await settled();

        expect(h.controller.state()).toBe("transcribing");

        h.controller.cancel();
        await settled();

        expect(h.controller.state()).toBe("idle");
        expect(h.controller.lastOutcome()).toBe("cancelled");
        expect(h.recognizer.kill).toHaveBeenCalled();

        held.finish();
        await settled();

        expect(h.deps.insert).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("cancelled");
    });

    it("treats a window closed by the user as a cancel", async () => {
        const h = harness();

        await speak(h);
        h.controller.windowClosed();
        await settled();

        expect(h.controller.lastOutcome()).toBe("cancelled");
        expect(h.controller.state()).toBe("idle");
    });
});

describe("tapping twice", () => {
    it("records without the keys, keeps the speech from the first tap on, and one more press inserts it", async () => {
        const h = harness();

        await tap(h);
        h.controller.addAudio(ONE_SECOND);
        await vi.advanceTimersByTimeAsync(SECOND_TAP_MS - 1);
        await tap(h);
        expect(h.window.lock).toHaveBeenCalledOnce();

        await speakFor(h, MAX_RECORDING_MS / 1000 + 1);
        expect(h.controller.state()).toBe("recording");

        h.controller.press();
        await settled();
        expect(h.recognizer.transcribed[0]?.length).toBe(62 * 32_000);
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.any(Boolean));
        expect(h.deps.openWindow).toHaveBeenCalledOnce();
    });

    it("does not lock when the second tap comes too late: that is a new dictation", async () => {
        const h = harness();

        await tap(h);
        await vi.advanceTimersByTimeAsync(SECOND_TAP_MS);
        expect(h.controller.lastOutcome()).toBe("too-short");

        await tap(h);
        expect(h.window.lock).not.toHaveBeenCalled();
        expect(h.deps.openWindow).toHaveBeenCalledTimes(2);
    });

    it("inserts the words of a short hold once no second tap came, without what was heard while waiting", async () => {
        const h = harness();

        h.controller.press();
        await vi.advanceTimersByTimeAsync(TAP_MS - 1);
        h.controller.addAudio(ONE_SECOND);
        h.controller.release();
        h.controller.addAudio(ONE_SECOND);
        await vi.advanceTimersByTimeAsync(SECOND_TAP_MS);
        // The 150 ms after a release count, as they do for a long hold.
        expect(h.recognizer.transcribed[0]?.length).toBe(32_000 + 4800);
    });

    it("locks when the second press comes while the first is still preparing", async () => {
        const status: { answer: () => void } = { answer: () => {} };
        const h = harness();

        h.deps.models.status.mockImplementation(
            async () =>
                await new Promise((resolve) => {
                    status.answer = () => resolve({ bytes: 1, file: "m.bin", state: "present", version: "v1" });
                }),
        );
        h.controller.press();
        await vi.advanceTimersByTimeAsync(200);
        h.controller.press();
        expect(h.controller.state()).toBe("preparing");

        status.answer();
        await settled();
        expect(h.window.lock).toHaveBeenCalledOnce();
        expect(h.deps.openWindow).toHaveBeenCalledOnce();
    });

    describe("where a held shortcut repeats", () => {
        it("never takes a repeat for the second tap, while preparing or recording", async () => {
            const h = harness({ repeatDelayMs: 0 });

            h.controller.press();
            h.controller.press();
            await vi.advanceTimersByTimeAsync(300);

            for (let index = 0; index < 100; index += 1) {
                h.controller.press();
                await vi.advanceTimersByTimeAsync(33);
            }

            expect(h.window.lock).not.toHaveBeenCalled();
            expect(h.controller.state()).toBe("recording");
        });

        it("locks once a release was seen, and the repeats of the second press do not end the recording", async () => {
            const h = harness({ repeatDelayMs: 0 });

            await tap(h);
            h.controller.press();
            // The longest wait before the first repeat, then a few of them.
            await vi.advanceTimersByTimeAsync(1000);
            h.controller.press();
            await vi.advanceTimersByTimeAsync(33);
            h.controller.press();

            expect(h.window.lock).toHaveBeenCalledOnce();
            expect(h.controller.state()).toBe("recording");

            h.controller.release();
            await vi.advanceTimersByTimeAsync(100);
            h.controller.press();
            expect(h.controller.state()).toBe("transcribing");
        });

        it("locks when the release came unseen but a key of the chord went down anew", async () => {
            const h = harness({ repeatDelayMs: 0 });

            h.controller.press();
            await vi.advanceTimersByTimeAsync(200);
            h.controller.keysWereUp();
            h.controller.press();

            expect(h.window.lock).toHaveBeenCalledOnce();
        });

        it("takes a press that comes sooner than any repeat can for a second tap, but no repeat that follows another", async () => {
            const h = harness({ repeatDelayMs: 200 });
            const held = harness({ repeatDelayMs: 200 });

            h.controller.press();
            await vi.advanceTimersByTimeAsync(199);
            h.controller.press();
            expect(h.window.lock).toHaveBeenCalledOnce();

            held.controller.press();
            await vi.advanceTimersByTimeAsync(200);
            held.controller.press();
            await vi.advanceTimersByTimeAsync(33);
            held.controller.press();
            expect(held.window.lock).not.toHaveBeenCalled();
        });

        it("does not take lost focus for a release", async () => {
            const h = harness({ repeatDelayMs: 0 });

            h.controller.press();
            await vi.advanceTimersByTimeAsync(100);
            h.controller.focusLost();
            h.controller.press();

            expect(h.window.lock).not.toHaveBeenCalled();
        });

        it("starts no new dictation from the repeats of the press that ended one", async () => {
            const h = harness({ repeatDelayMs: 0 });

            await speakLocked(h);
            h.controller.press();
            await vi.advanceTimersByTimeAsync(500);
            expect(h.controller.lastOutcome()).toBe("inserted");

            h.controller.press();
            await settled();
            expect(h.deps.openWindow).toHaveBeenCalledOnce();
        });
    });
});

describe("a locked recording", () => {
    it("goes on when the focus leaves its window, where a held one ends", async () => {
        const held = harness();
        const h = harness();

        await speak(held);
        held.controller.focusLost();
        await settled();
        expect(held.controller.lastOutcome()).toBe("inserted");

        await speakLocked(h);
        h.controller.focusLost();
        await settled();
        expect(h.controller.state()).toBe("recording");
    });

    it("warns before its limit, then finishes and inserts all of it", async () => {
        const h = harness();

        // One second of audio, 1.3 seconds after the first tap.
        await speakLocked(h);
        await speakFor(h, (LOCKED_RECORDING_MS - LIMIT_WARNING_MS) / 1000 - 2);
        expect(h.notices).toStrictEqual([]);
        await speakFor(h, 1);
        expect(h.notices).toStrictEqual([expect.stringContaining("One minute left")]);

        await speakFor(h, LIMIT_WARNING_MS / 1000 - 1);
        expect(h.controller.state()).toBe("recording");
        await vi.advanceTimersByTimeAsync(1000);
        expect(h.controller.lastOutcome()).toBe("inserted");
        expect(h.recognizer.transcribed[0]?.length).toBe(599 * 32_000);
    });

    it("keeps its window to show the transcription, only once the microphone is known to be off", async () => {
        const held = heldTranscription();
        const h = harness({}, held.transcribe);

        await speakLocked(h);
        h.controller.finish();
        await settled();
        expect(h.window.transcribing).toHaveBeenCalledOnce();
        expect(h.window.closed).toBe(0);
        expect(h.deps.showActivity.mock.calls).toStrictEqual([["recording"], ["transcribing"]]);

        held.finish();
        await settled();
        expect(h.window.closed).toBe(1);
        expect(h.deps.showActivity).toHaveBeenLastCalledWith(undefined);

        await vi.advanceTimersByTimeAsync(REPEAT_GUARD_MS);
        vi.mocked(h.window.stop).mockResolvedValue(false);
        await speakLocked(h);
        h.controller.finish();
        await settled();
        expect(h.window.transcribing).toHaveBeenCalledOnce();
        expect(h.window.closed).toBe(2);
    });

    it("can be cancelled while its text is made, and a newer dictation does not get the late result", async () => {
        const held = heldTranscription();
        const h = harness({}, held.transcribe);

        await speakLocked(h);
        h.controller.finish();
        await settled();
        h.controller.cancel();
        await settled();
        expect(h.recognizer.kill).toHaveBeenCalledOnce();
        expect(h.window.closed).toBe(1);

        await speak(h);
        held.finish();
        await settled();
        expect(h.deps.insert).not.toHaveBeenCalled();
        expect(h.controller.state()).toBe("recording");
        expect(h.window.closed).toBe(1);
    });

    it("leaves a newer dictation alone when the page of a cancelled one answers late", async () => {
        const page: { answer: () => void } = { answer: () => {} };
        const h = harness();

        vi.mocked(h.window.stop).mockImplementationOnce(
            async () =>
                await new Promise((resolve) => {
                    page.answer = () => resolve(true);
                }),
        );
        await speakLocked(h);
        h.controller.finish();
        h.controller.cancel();
        await speakLocked(h);
        page.answer();
        await settled();

        expect(h.window.transcribing).not.toHaveBeenCalled();
        expect(h.controller.addAudio(ONE_SECOND)).toBe(true);
        expect(h.controller.state()).toBe("recording");
    });

    it("is cancelled when its window is closed, also while the text is made", async () => {
        const h = harness({}, heldTranscription().transcribe);

        await speakLocked(h);
        h.controller.finish();
        await settled();
        h.controller.windowClosed();
        await settled();

        expect(h.controller.lastOutcome()).toBe("cancelled");
        expect(h.recognizer.kill).toHaveBeenCalled();
    });

    it("finishes with what was said when the computer sleeps, the screen locks or the switch goes off", async () => {
        const h = harness();

        await speakLocked(h);
        h.controller.interrupt();
        expect(h.window.stop).toHaveBeenCalledOnce();
        await settled();
        expect(h.controller.lastOutcome()).toBe("inserted");
    });

    it("says that the microphone is off before a question that would stop everything else", async () => {
        const page: { answer: () => void } = { answer: () => {} };
        const h = harness();
        const off = vi.fn();

        vi.mocked(h.window.stop).mockImplementationOnce(
            async () =>
                await new Promise((resolve) => {
                    page.answer = () => resolve(true);
                }),
        );
        await speakLocked(h);

        void h.controller.endRecording().then(off);
        await settled();
        expect(off).not.toHaveBeenCalled();

        page.answer();
        await settled();
        expect(off).toHaveBeenCalledOnce();
        expect(h.controller.lastOutcome()).toBe("inserted");
    });

    it("opens no window when that comes while it is preparing", async () => {
        const h = harness();

        h.controller.press();
        h.controller.interrupt();
        await settled();
        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.controller.state()).toBe("idle");

        await speak(h);
        expect(h.controller.state()).toBe("recording");
    });

    it.each([
        ["the page says it is gone", (h: Harness) => h.controller.captureFailed("lost")],
        ["no audio comes any more", async () => await vi.advanceTimersByTimeAsync(NO_AUDIO_MS)],
    ])("inserts what was heard when the microphone goes away: %s", async (_name, lose) => {
        const h = harness();

        await speakLocked(h);
        await lose(h);
        await settled();

        expect(h.notices).toStrictEqual([expect.stringContaining("The microphone stopped")]);
        expect(h.controller.lastOutcome()).toBe("inserted");
    });
});

describe("whether Neore may come to the front with the text", () => {
    it.each([
        ["the person pressed the shortcut again", speakLocked, (h: Harness) => h.controller.press(), true],
        ["the person clicked Finish", speakLocked, (h: Harness) => h.controller.finish(), true],
        ["the person let go of the keys", speak, (h: Harness) => h.controller.release(), true],
        ["the person went to another window", speak, (h: Harness) => h.controller.focusLost(), false],
        ["the computer slept or its screen was locked", speakLocked, (h: Harness) => h.controller.interrupt(), false],
        ["the microphone went away", speakLocked, (h: Harness) => h.controller.captureFailed("lost"), false],
        ["the longest hold was over", speak, async () => await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS), false],
    ])("%s: %s", async (_name, record, end, mayFocus) => {
        const h = harness();

        await record(h);
        await end(h);
        await settled();
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", mayFocus);
    });

    it("no longer, once the text took long", async () => {
        const held = heldTranscription();
        const h = harness({}, held.transcribe);

        await speakLocked(h);
        h.controller.finish();
        await vi.advanceTimersByTimeAsync(FOCUS_WITHIN_MS + 1);
        held.finish();
        await settled();
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", false);
    });
});

describe("a speech engine that crashes on a locked recording", () => {
    const CRASH = new RecognizerError("crashed", "The speech engine stopped unexpectedly");

    it("does not end the recording: a new one gets all of the audio at the end", async () => {
        // As the real one: its early exit is what `transcribe` answers with.
        const transcribe = vi.fn().mockRejectedValueOnce(CRASH).mockResolvedValue({ segments: ["hi"], text: "hi there" });
        const h = harness({}, transcribe);

        await speakLocked(h);
        h.recognizer.early?.(CRASH);
        await speakFor(h, 1);
        expect(h.controller.state()).toBe("recording");
        expect(h.deps.startRecognizer).toHaveBeenCalledOnce();

        h.controller.finish();
        await settled();
        expect(h.deps.startRecognizer).toHaveBeenCalledTimes(2);
        expect(h.recognizer.transcribed.at(-1)?.length).toBe(64_000);
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", true);
        expect(h.notices).toStrictEqual([]);
    });

    it("is replaced once: the second crash is reported", async () => {
        const h = harness({}, vi.fn().mockRejectedValue(CRASH));

        await speakLocked(h);
        h.controller.finish();
        await settled();
        expect(h.deps.startRecognizer).toHaveBeenCalledTimes(2);
        expect(h.controller.lastOutcome()).toBe("error");
        expect(h.notices).toStrictEqual(["Dictation: The speech engine stopped unexpectedly"]);
    });

    it("is not replaced after a cancel, or when it took too long", async () => {
        const slow = harness({}, vi.fn().mockRejectedValue(new RecognizerError("timeout", "The speech engine took too long")));
        const crash: { now: () => void } = { now: () => {} };
        const cancelled = harness(
            {},
            async () =>
                await new Promise((_resolve, reject) => {
                    crash.now = () => reject(CRASH);
                }),
        );

        await speakLocked(slow);
        slow.controller.finish();
        await settled();
        expect(slow.controller.lastOutcome()).toBe("error");
        expect(slow.deps.startRecognizer).toHaveBeenCalledOnce();

        await speakLocked(cancelled);
        cancelled.controller.finish();
        await settled();
        cancelled.controller.cancel();
        crash.now();
        await settled();
        expect(cancelled.deps.startRecognizer).toHaveBeenCalledOnce();
    });
});

describe("a failure", () => {
    it("shows the error and recovers when the helper dies during the recording", async () => {
        const h = harness();

        await speak(h);
        h.recognizer.early?.(new RecognizerError("crashed", "The speech engine stopped unexpectedly"));
        await settled();

        expect(h.notices).toStrictEqual(["Dictation: The speech engine stopped unexpectedly"]);
        expect(h.window.closed).toBe(1);
        expect(h.controller.state()).toBe("idle");

        // The next dictation works.
        await speak(h);
        h.controller.release();
        await settled();
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.any(Boolean));
    });

    it("shows the error when the helper dies while recognising", async () => {
        const h = harness({}, async () => {
            throw new RecognizerError("crashed", "The speech engine stopped unexpectedly");
        });

        await speak(h);
        h.controller.release();
        await settled();

        expect(h.notices).toStrictEqual(["Dictation: The speech engine stopped unexpectedly"]);
        expect(h.deps.insert).not.toHaveBeenCalled();
        expect(h.controller.state()).toBe("idle");
    });

    it("shows the error and closes the window when the helper cannot be started", async () => {
        const h = harness();

        h.deps.startRecognizer.mockImplementation(() => {
            throw new RecognizerError("unavailable", "The speech engine could not be started");
        });

        await speak(h);
        await settled();

        expect(h.notices).toStrictEqual(["Dictation: The speech engine could not be started"]);
        expect(h.window.closed).toBe(1);
        expect(h.controller.state()).toBe("idle");
    });

    it("shows the error and uses nothing when the model fails its checksum", async () => {
        const h = harness();

        h.deps.models.ensureVerified.mockRejectedValue(new ModelError("checksum", "The speech model does not match its checksum and was removed"));

        await speak(h);
        await settled();

        expect(h.notices).toStrictEqual(["Dictation: The speech model does not match its checksum and was removed"]);
        expect(h.deps.startRecognizer).not.toHaveBeenCalled();
        expect(h.window.closed).toBe(1);
    });

    it.each([
        ["denied", "Neore can't use the microphone"],
        ["no-device", "No microphone was found."],
        ["error", "The microphone could not be opened."],
    ] as const)("reports a capture failure: %s", async (failure, message) => {
        const h = harness();

        await speak(h);
        h.controller.captureFailed(failure);

        expect(h.notices[0]).toContain(message);
        expect(h.window.closed).toBe(1);
        expect(h.controller.state()).toBe("idle");
    });
});

describe("before a window opens", () => {
    it("refuses cleanly where the helper was not built", async () => {
        const h = harness({ hasHelper: () => false });

        h.controller.press();
        await settled();

        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.notices).toStrictEqual(["Dictation: On-device dictation is not available on this computer yet."]);
        expect(h.controller.lastOutcome()).toBe("no-helper");
    });

    it("opens no window when the operating system denies the microphone", async () => {
        const h = harness({ microphoneAllowed: async () => false });

        h.controller.press();
        await settled();

        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("no-microphone");
        expect(h.notices[0]).toContain("microphone");
    });

    it("ends the press that the system's first microphone prompt held, and says to hold the shortcut again", async () => {
        const h = harness({ microphoneAllowed: async () => "prompted" });

        h.controller.press();
        await settled();

        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("no-microphone");
        expect(h.notices[0]).toContain("Hold the shortcut again");
    });

    it("says where this OS keeps the microphone switch, when it was told", async () => {
        const h = harness({ microphoneAllowed: async () => false, microphoneSettings: "Settings → Privacy & security → Microphone" });

        h.controller.press();
        await settled();

        expect(h.notices[0]).toBe("Dictation: Neore can't use the microphone. Allow it in Settings → Privacy & security → Microphone and try again.");
    });

    it("asks before downloading a missing model, opens no window, and downloads once agreed", async () => {
        const h = harness();

        h.deps.models.status.mockResolvedValue({ state: "missing" });
        h.controller.press();
        await settled();

        expect(h.deps.confirmDownload).toHaveBeenCalledWith(MODEL);
        expect(h.deps.models.download).toHaveBeenCalledWith(MODEL);
        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("download-started");
        expect(h.notices.at(-1)).toContain("ready");
    });

    it("says the model is still downloading, without asking again", async () => {
        const h = harness();

        h.deps.models.status.mockResolvedValue({ state: "missing" });
        h.deps.models.isDownloading.mockReturnValue(true);
        h.controller.press();
        await settled();

        expect(h.deps.confirmDownload).not.toHaveBeenCalled();
        expect(h.deps.models.download).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("downloading");
        expect(h.notices.at(-1)).toContain("still downloading");
    });

    it("downloads nothing when the person declines", async () => {
        const h = harness({ confirmDownload: async () => false });

        h.deps.models.status.mockResolvedValue({ state: "missing" });
        h.controller.press();
        await settled();

        expect(h.deps.models.download).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("download-declined");
    });

    it("reports a failed download", async () => {
        const h = harness();

        h.deps.models.status.mockResolvedValue({ state: "missing" });
        h.deps.models.download.mockRejectedValue(new ModelError("checksum", "The downloaded speech model does not match its checksum"));
        h.controller.press();
        await settled();

        expect(h.notices.at(-1)).toBe("Dictation: The downloaded speech model does not match its checksum");
    });

    it("ignores presses while it is busy", async () => {
        const h = harness();

        await speak(h);
        h.controller.release();
        h.controller.press();
        await settled();

        expect(h.deps.openWindow).toHaveBeenCalledTimes(1);
    });
});

describe("with the switch off", () => {
    it("does nothing at all: no status check, no question, no download, no window, no helper", async () => {
        const h = harness({ enabled: () => false });

        h.controller.press();
        await settled();

        expect(h.controller.lastOutcome()).toBe("disabled");
        expect(h.controller.state()).toBe("idle");
        expect(h.deps.models.status).not.toHaveBeenCalled();
        expect(h.deps.models.isDownloading).not.toHaveBeenCalled();
        expect(h.deps.confirmDownload).not.toHaveBeenCalled();
        expect(h.deps.models.download).not.toHaveBeenCalled();
        expect(h.deps.microphoneAllowed).not.toHaveBeenCalled();
        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.deps.models.ensureVerified).not.toHaveBeenCalled();
        expect(h.deps.startRecognizer).not.toHaveBeenCalled();
        expect(h.notices).toStrictEqual([]);
    });

    it("stays silent for a press made before the switch was turned on", async () => {
        let on = false;
        const h = harness({ enabled: () => on });

        h.controller.press();
        await settled();
        on = true;
        h.controller.press();
        await settled();

        expect(h.deps.openWindow).toHaveBeenCalledTimes(1);
    });

    it("asks for no microphone access when the switch went off while the model status was read", async () => {
        let on = true;
        const microphoneAllowed = vi.fn(async () => true);
        const h = harness({
            enabled: () => on,
            microphoneAllowed,
            models: {
                download: vi.fn(),
                ensureVerified: vi.fn(),
                isDownloading: vi.fn(() => false),
                status: vi.fn(async () => {
                    on = false;

                    return { bytes: 1, file: "m.bin", state: "present" as const, version: "v1" };
                }),
            },
        });

        h.controller.press();
        await settled();

        expect(microphoneAllowed).not.toHaveBeenCalled();
        expect(h.deps.openWindow).not.toHaveBeenCalled();
        expect(h.notices).toStrictEqual([]);
        expect(h.controller.state()).toBe("idle");
    });

    it("downloads nothing when the switch went off while the download question was open", async () => {
        let on = true;
        let answer: (accepted: boolean) => void = () => {};
        const question = {
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the tsconfig lib predates `Promise.withResolvers`
            promise: new Promise<boolean>((resolve) => {
                answer = resolve;
            }),
        };
        const h = harness({ confirmDownload: vi.fn(async () => question.promise), enabled: () => on });

        h.deps.models.status.mockResolvedValue({ state: "missing" });
        h.controller.press();
        await settled();
        on = false;
        answer(true);
        await settled();

        expect(h.deps.models.download).not.toHaveBeenCalled();
        expect(h.controller.lastOutcome()).toBe("disabled");
    });
});

describe("the chosen model", () => {
    it("is read at each press, and the helper loads the one this dictation began with", async () => {
        const other = { ...MODEL, file: "o.bin", id: "o" };
        let current = MODEL;
        const h = harness({ model: () => current });

        await speak(h);
        current = other;
        h.controller.release();
        await settled();

        expect(h.deps.models.status).toHaveBeenCalledWith(MODEL);
        expect(h.deps.models.ensureVerified).toHaveBeenCalledWith(MODEL);
    });

    it("says nothing about a download that was cancelled by turning dictation off", async () => {
        const h = harness();

        h.deps.models.status.mockResolvedValue({ state: "missing" });
        h.deps.models.download.mockRejectedValue(new ModelError("cancelled", "The model download was cancelled"));
        h.controller.press();
        await settled();

        expect(h.notices).toStrictEqual(["Dictation: Downloading the speech model. You will be told when it is ready."]);
    });
});
