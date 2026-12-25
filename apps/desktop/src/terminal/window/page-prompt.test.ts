import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPagePrompt } from "./page-prompt";

const setup = () => {
    const shown: (string | undefined)[] = [];
    const open = vi.fn();
    const prompt = createPagePrompt({ hide: () => {
            shown.push(undefined);
        }, lapseMs: 60_000, now: Date.now, open, settleMs: 500, show: (address) => {
            shown.push(address);
        } });

    return { open, prompt, shown: () => shown.at(-1) };
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the question whether a program may open a page", () => {
    it("opens the address that is on screen, and only once the person says so", () => {
        const { open, prompt, shown } = setup();

        prompt.ask("https://a.example/");
        expect(shown()).toBe("https://a.example/");
        expect(open).not.toHaveBeenCalled();
        vi.advanceTimersByTime(500);
        prompt.answer(true);
        expect(open).toHaveBeenCalledExactlyOnceWith("https://a.example/");
        expect(shown()).toBeUndefined();
    });

    it("never changes the address under a click: another one waits, and does not take a click that was meant for the first", () => {
        const { open, prompt, shown } = setup();

        prompt.ask("https://a.example/");
        prompt.ask("https://a.example/");
        prompt.ask("https://b.example/");
        expect(shown()).toBe("https://a.example/");
        prompt.answer(true);
        expect(open).not.toHaveBeenCalled();
        vi.advanceTimersByTime(500);
        prompt.answer(false);
        expect(shown()).toBe("https://b.example/");
        prompt.answer(true);
        expect(open).not.toHaveBeenCalled();
        vi.advanceTimersByTime(500);
        prompt.answer(true);
        expect(open).toHaveBeenCalledExactlyOnceWith("https://b.example/");
    });

    it("asks nothing more once the person has had enough of this shell, until there is another", () => {
        const { prompt, shown } = setup();

        prompt.ask("https://a.example/");
        prompt.ask("https://b.example/");
        prompt.mute();
        expect(shown()).toBeUndefined();
        prompt.ask("https://a.example/");
        expect(shown()).toBeUndefined();
        prompt.reset();
        prompt.ask("https://a.example/");
        expect(shown()).toBe("https://a.example/");
    });

    it("keeps a few of a flood, lets each go unanswered after a while, and forgets all with the shell", () => {
        const { open, prompt, shown } = setup();

        for (let page = 0; page < 100; page += 1) {
            prompt.ask(`https://${String(page)}.example/`);
        }

        vi.advanceTimersByTime(4 * 60_000);
        expect(shown()).toBe("https://4.example/");
        vi.advanceTimersByTime(60_000);
        expect(shown()).toBeUndefined();

        prompt.ask("https://a.example/");
        prompt.reset();
        expect(shown()).toBeUndefined();
        vi.advanceTimersByTime(1000);
        prompt.answer(true);
        expect(open).not.toHaveBeenCalled();
    });
});
