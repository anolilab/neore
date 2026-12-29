import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LIMIT_WARNING_MS, LOCKED_RECORDING_MS } from "./channels.js";
import { FOCUS_WITHIN_MS, MAX_RECORDING_MS, NO_AUDIO_MS } from "./controller.js";
import { FIRST_REPEAT_MS, SECOND_TAP_MS, TAP_MS } from "./hold.js";
import { RecognizerError } from "./recognizer.js";
import type { Harness } from "./testing/controller-harness.js";
import { harness, heldTranscription, MODEL, ONE_SECOND, settled, speak, speakFor, speakLocked, tap } from "./testing/controller-harness.js";

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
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
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.anything());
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

        await vi.advanceTimersByTimeAsync(FIRST_REPEAT_MS);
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
        void h.controller.interrupt();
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

        void h.controller.interrupt().then(off);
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
        await h.controller.interrupt();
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

describe("a stall of the whole process", () => {
    it("does not pass for a silent microphone", async () => {
        const h = harness();

        await speakLocked(h);
        // Nothing ran for a minute; then the timers fire once, before the audio that waited is handed over.
        vi.setSystemTime(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(1000);
        h.controller.addAudio(ONE_SECOND);
        await vi.advanceTimersByTimeAsync(NO_AUDIO_MS - 1000);

        expect(h.controller.state()).toBe("recording");
        expect(h.notices).toStrictEqual([]);
    });
});

describe("deleting a model", () => {
    it("leaves a dictation with another model alone", async () => {
        const h = harness();

        await speak(h);
        expect(h.controller.releaseModel("another")).toBe(true);
        expect(h.controller.state()).toBe("recording");
    });

    it("cancels a held dictation that uses it", async () => {
        const h = harness();

        await speak(h);
        expect(h.controller.releaseModel(MODEL.id)).toBe(true);
        expect(h.controller.lastOutcome()).toBe("cancelled");
    });

    it("is refused, and cancels nothing, while a locked recording or its text needs it", async () => {
        const h = harness({}, heldTranscription().transcribe);

        await speakLocked(h);
        expect(h.controller.releaseModel(MODEL.id)).toBe(false);
        expect(h.controller.state()).toBe("recording");

        h.controller.finish();
        await settled();
        expect(h.controller.releaseModel(MODEL.id)).toBe(false);
        expect(h.controller.state()).toBe("transcribing");

        h.controller.cancel();
        expect(h.controller.releaseModel(MODEL.id)).toBe(true);
    });
});

describe("whether Neore may come to the front with the text", () => {
    it.each([
        ["the person pressed the shortcut again", speakLocked, (h: Harness) => h.controller.press(), true],
        ["the person clicked Finish", speakLocked, (h: Harness) => h.controller.finish(), true],
        ["the person let go of the keys", speak, (h: Harness) => h.controller.release(), true],
        ["the person went to another window", speak, (h: Harness) => h.controller.focusLost(), false],
        ["the computer slept or its screen was locked", speakLocked, async (h: Harness) => await h.controller.interrupt(), false],
        ["the microphone went away", speakLocked, (h: Harness) => h.controller.captureFailed("lost"), false],
        ["the longest hold was over", speak, async () => await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS), true],
    ])("%s: %s", async (_name, record, end, mayFocus) => {
        const h = harness();

        await record(h);
        await end(h);
        await settled();
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.objectContaining({ mayFocus }));
    });

    it("tells since when typing in Neore is not waiting for the text: from the person's own end, else from the start", async () => {
        const own = harness();
        const byItself = harness();

        await speakLocked(own);

        const endedAt = Date.now();

        own.controller.finish();
        await settled();
        expect(own.deps.insert).toHaveBeenCalledWith("hi there", { mayFocus: true, typingSince: endedAt });

        const startedAt = Date.now();

        await speakLocked(byItself);
        await byItself.controller.interrupt();
        await settled();
        expect(byItself.deps.insert).toHaveBeenCalledWith("hi there", { mayFocus: false, typingSince: startedAt });
    });

    it("no longer, once the text took long", async () => {
        const held = heldTranscription();
        const h = harness({}, held.transcribe);

        await speakLocked(h);
        h.controller.finish();
        await vi.advanceTimersByTimeAsync(FOCUS_WITHIN_MS + 1);
        held.finish();
        await settled();
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.objectContaining({ mayFocus: false }));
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
        expect(h.deps.insert).toHaveBeenCalledWith("hi there", expect.objectContaining({ mayFocus: true }));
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
