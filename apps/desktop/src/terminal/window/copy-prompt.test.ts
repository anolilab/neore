import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCopyPrompt } from "./copy-prompt";

const LAPSE_MS = 20_000;

const setup = () => {
    const calls: string[] = [];
    const write = vi.fn(async (text: string) => {
        calls.push(text);
    });
    const show = vi.fn();
    const hide = vi.fn();
    const prompt = createCopyPrompt({ hide, lapseMs: LAPSE_MS, show, write });

    return { calls, hide, prompt, show, write };
};

describe("createCopyPrompt", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("asks once per shell, however many copies are refused", () => {
        const { prompt, show } = setup();

        prompt.refused("one");
        prompt.refused("two");

        expect(show).toHaveBeenCalledTimes(1);
    });

    it("writes the latest refused text once the grant is accepted, and only that one", async () => {
        const { calls, hide, prompt } = setup();

        prompt.refused("first");
        prompt.refused("latest");
        await prompt.allow(async () => {});

        expect(hide).toHaveBeenCalled();
        expect(calls).toEqual(["latest"]);
    });

    it("does not replay a refused text over a newer copy issued while the grant was pending, whichever answer comes first", async () => {
        const { calls, prompt } = setup();

        prompt.refused("older");

        // The grant takes a moment to answer; meanwhile the shell yanks again and the main process, which holds the grant, writes it.
        const answered = prompt.allow(() => new Promise((resolve) => {
                setTimeout(resolve, 50);
            }));

        prompt.newer();
        await vi.advanceTimersByTimeAsync(50);
        await answered;

        expect(calls).toEqual([]);
    });

    it("keeps a newer copy as the pending text when it is refused too", async () => {
        const { calls, prompt } = setup();

        prompt.refused("older");
        prompt.newer();
        prompt.refused("newer");
        await prompt.allow(async () => {});

        expect(calls).toEqual(["newer"]);
    });

    it("writes nothing when the grant is refused, and asks again on the next copy", async () => {
        const { calls, prompt, show } = setup();

        prompt.refused("text");
        await expect(
            prompt.allow(async () => {
                throw new Error("no server session");
            }),
        ).rejects.toThrow("no server session");
        prompt.refused("again");

        expect(calls).toEqual([]);
        expect(show).toHaveBeenCalledTimes(2);
    });

    it("lapses unanswered: hides, forgets the stale text, and asks again on the next copy", async () => {
        const { calls, hide, prompt, show } = setup();

        prompt.refused("missed");
        vi.advanceTimersByTime(LAPSE_MS);

        expect(hide).toHaveBeenCalledTimes(1);

        prompt.refused("next");

        expect(show).toHaveBeenCalledTimes(2);

        await prompt.allow(async () => {});

        expect(calls).toEqual(["next"]);
    });

    it("does not lapse while it is still inside its time", () => {
        const { hide, prompt } = setup();

        prompt.refused("text");
        vi.advanceTimersByTime(LAPSE_MS - 1);

        expect(hide).not.toHaveBeenCalled();
    });

    it("drops the text and the question when the shell ends or restarts", async () => {
        const { calls, hide, prompt, show } = setup();

        prompt.refused("old shell");
        prompt.reset();

        expect(hide).toHaveBeenCalled();

        await prompt.allow(async () => {});
        prompt.refused("new shell");

        expect(calls).toEqual([]);
        expect(show).toHaveBeenCalledTimes(2);
    });

    it("never lets text from one shell land from another when the answer is slow", async () => {
        const { calls, prompt } = setup();
        let grant: () => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the project's TypeScript lib does not have it yet
        const slow = new Promise<void>((resolve) => {
            grant = resolve;
        });

        prompt.refused("old shell");

        const allowing = prompt.allow(() => slow);

        prompt.reset();
        prompt.refused("new shell");
        grant();
        await allowing;

        expect(calls).toEqual([]);
    });
});
