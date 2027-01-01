import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ShownRow } from "./chunk-batcher";
import { appendTexts, createChunkBatcher, MIN_FLUSH_GAP_MS } from "./chunk-batcher";

/** The length of a frame as the tests model it: a timer, so fake timers drive frames and gaps on one clock. */
const FRAME_MS = 16;
const timerFrame = (callback: () => void): number => Number(setTimeout(callback, FRAME_MS));
const cancelTimerFrame = (handle: number): void => {
    clearTimeout(handle);
};

const row = (id: string, text: string): ShownRow => {
    return { createdAt: 0, id, role: "assistant", shareText: text, status: "local", syncedAt: 0, text, threadId: "t", updatedAt: 0 };
};

/** A frame clock driven by the test: `tick` runs what was scheduled for the next frame. */
const frames = () => {
    const scheduled = new Map<number, () => void>();
    let next = 1;

    return {
        cancelFrame: (handle: number) => {
            scheduled.delete(handle);
        },
        pending: () => scheduled.size,
        requestFrame: (callback: () => void) => {
            const handle = next;

            next += 1;
            scheduled.set(handle, callback);

            return handle;
        },
        tick: () => {
            const callbacks = scheduled.values().toArray();

            scheduled.clear();

            for (const callback of callbacks) {
                callback();
            }
        },
    };
};

describe(appendTexts, () => {
    it("replaces only the rows that got text; the others keep their identity", () => {
        const rows = [row("a", "Hi"), row("b", "Hel"), row("c", "")];
        const next = appendTexts(rows, new Map([["b", "lo"]]));

        expect(next).not.toBe(rows);
        expect(next[0]).toBe(rows[0]);
        expect(next[2]).toBe(rows[2]);
        expect(next[1]).toMatchObject({ shareText: "Hello", text: "Hello" });
    });

    it("returns the same array when no row on screen gets text", () => {
        const rows = [row("a", "Hi")];

        expect(appendTexts(rows, new Map([["gone", "x"]]))).toBe(rows);
        expect(appendTexts(rows, new Map())).toBe(rows);
    });
});

describe(createChunkBatcher, () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("applies any number of chunks in one frame as one update", () => {
        const clock = frames();
        const apply = vi.fn();
        const batcher = createChunkBatcher({ apply, cancelFrame: clock.cancelFrame, requestFrame: clock.requestFrame });

        for (let index = 0; index < 40; index += 1) {
            batcher.add("reply", (index % 10).toString());
        }

        expect(apply).not.toHaveBeenCalled();
        expect(clock.pending()).toBe(1);

        clock.tick();

        expect(apply).toHaveBeenCalledOnce();
        expect(apply.mock.calls[0]?.[0]).toStrictEqual(new Map([["reply", "0123456789".repeat(4)]]));
    });

    it("draws the first text of a reply in the next frame, and again in the next frame after a quiet spell", () => {
        const apply = vi.fn();
        const batcher = createChunkBatcher({ apply, cancelFrame: cancelTimerFrame, requestFrame: timerFrame });

        batcher.add("reply", "Hel");
        vi.advanceTimersByTime(FRAME_MS - 1);

        expect(apply).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);

        expect(apply).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS * 5);
        batcher.add("reply", "lo");
        vi.advanceTimersByTime(FRAME_MS);

        expect(apply).toHaveBeenCalledTimes(2);
    });

    it("holds text that arrives within the gap of the last update until the gap is over, in one update", () => {
        const applied: { at: number; text: string }[] = [];
        const batcher = createChunkBatcher({
            apply: (texts) => {
                applied.push({ at: Date.now(), text: texts.get("reply") ?? "" });
            },
            cancelFrame: cancelTimerFrame,
            requestFrame: timerFrame,
        });
        const start = Date.now();

        batcher.add("reply", "a");
        vi.advanceTimersByTime(FRAME_MS);

        for (const chunk of ["b", "c", "d"]) {
            vi.advanceTimersByTime(20);
            batcher.add("reply", chunk);
        }

        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS);

        expect(applied).toStrictEqual([
            { at: start + FRAME_MS, text: "a" },
            { at: start + FRAME_MS + MIN_FLUSH_GAP_MS, text: "bcd" },
        ]);
    });

    it("applies a fast stream at most about ten times a second, and loses none of its text", () => {
        const stream = "abcdefghijklmnopqrst";
        const chunks = 700;
        const everyMs = 43;
        const applyTimes: number[] = [];
        let text = "";
        const batcher = createChunkBatcher({
            apply: (texts) => {
                applyTimes.push(Date.now());
                text += texts.get("reply") ?? "";
            },
            cancelFrame: cancelTimerFrame,
            requestFrame: timerFrame,
        });

        for (let index = 0; index < chunks; index += 1) {
            batcher.add("reply", stream);
            vi.advanceTimersByTime(everyMs);
        }

        batcher.flush();

        const seconds = (chunks * everyMs) / 1000;

        expect(text).toBe(stream.repeat(chunks));
        expect(applyTimes.length).toBeLessThanOrEqual(Math.ceil(seconds * 10) + 2);

        const gaps = applyTimes.slice(1, -1).map((time, index) => time - (applyTimes[index] ?? 0));

        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MIN_FLUSH_GAP_MS);
    });

    it("updates the screen state once per update, and only the streaming row", () => {
        const before = [row("question", "Why?"), row("older", "An earlier answer"), row("reply", "")];
        let rows = before;
        let updates = 0;
        const batcher = createChunkBatcher({
            apply: (texts) => {
                updates += 1;
                rows = appendTexts(rows, texts);
            },
            cancelFrame: cancelTimerFrame,
            requestFrame: timerFrame,
        });

        for (const chunk of ["Be", "cause ", "it ", "is."]) {
            batcher.add("reply", chunk);
        }

        vi.advanceTimersByTime(FRAME_MS);
        batcher.add("reply", " Done.");
        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS);

        expect(updates).toBe(2);
        expect(rows[0]).toBe(before[0]);
        expect(rows[1]).toBe(before[1]);
        expect(rows[2]?.text).toBe("Because it is. Done.");
    });

    it("flushes now, in order, even inside the gap, and leaves nothing scheduled to apply twice", () => {
        const applied: string[] = [];
        const batcher = createChunkBatcher({
            apply: (texts) => {
                applied.push([...texts].map(([id, text]) => `${id}:${text}`).join(","));
            },
            cancelFrame: cancelTimerFrame,
            requestFrame: timerFrame,
        });

        batcher.add("first", "before");
        vi.advanceTimersByTime(FRAME_MS);
        batcher.add("first", " the steer");
        batcher.flush();
        batcher.add("second", "after it");
        batcher.flush();
        batcher.flush();
        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS * 3);

        expect(applied).toStrictEqual(["first:before", "first: the steer", "second:after it"]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("applies the last text at once when the stream settles, and stops listening to the send", () => {
        const controller = new AbortController();
        const removed = vi.spyOn(controller.signal, "removeEventListener");
        const apply = vi.fn();
        const batcher = createChunkBatcher({ apply, cancelFrame: cancelTimerFrame, requestFrame: timerFrame, signal: controller.signal });

        batcher.add("reply", "first");
        vi.advanceTimersByTime(FRAME_MS);
        batcher.add("reply", "last words before an error");
        batcher.detach();

        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply.mock.calls[1]?.[0]).toStrictEqual(new Map([["reply", "last words before an error"]]));
        expect(removed).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps everything queued while no timer fires, as in the background, and applies it in one update at the end", () => {
        const apply = vi.fn();
        const batcher = createChunkBatcher({ apply, cancelFrame: cancelTimerFrame, requestFrame: timerFrame });

        for (let index = 0; index < 200; index += 1) {
            batcher.add("reply", "x");
        }

        expect(apply).not.toHaveBeenCalled();

        batcher.flush();

        expect(apply).toHaveBeenCalledExactlyOnceWith(new Map([["reply", "x".repeat(200)]]));
    });

    it("drops what is queued when the send is stopped, with the frame and the gap that waited for it", () => {
        const apply = vi.fn();
        const batcher = createChunkBatcher({ apply, cancelFrame: cancelTimerFrame, requestFrame: timerFrame });

        batcher.add("reply", "first");
        vi.advanceTimersByTime(FRAME_MS);
        batcher.add("reply", "late");
        batcher.discard();
        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS * 3);
        batcher.flush();

        expect(apply).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("writes nothing once the send is stopped, even from a frame or a gap that began before", () => {
        const apply = vi.fn();
        const controller = new AbortController();
        const batcher = createChunkBatcher({ apply, cancelFrame: cancelTimerFrame, requestFrame: timerFrame, signal: controller.signal });

        batcher.add("reply", "applied");
        vi.advanceTimersByTime(FRAME_MS);
        batcher.add("reply", "queued before the stop");
        controller.abort();
        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS * 3);
        batcher.add("reply", "arrived after it");
        vi.advanceTimersByTime(MIN_FLUSH_GAP_MS * 3);
        batcher.detach();
        batcher.flush();

        expect(apply).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });
});
