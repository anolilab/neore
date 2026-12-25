import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Question } from "./agent";
import { createQuestions, SETTLE_MS } from "./questions";

const question = (id: string): Question => {
    return { address: "", agent: "Ada", chat: "", host: "mail.example", id, lines: [{ text: "Click" }], tainted: false, thread: "t1" };
};

const yes = { allowed: true } as const;

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the questions of an agent's calls", () => {
    it("are shown one after the other, and a yes counts only for the one shown, once it could be read", async () => {
        const questions = createQuestions();
        const never = new AbortController().signal;
        const first = questions.ask(question("1"), Date.now() + 60_000, never);
        const second = questions.ask(question("2"), Date.now() + 60_000, never);

        questions.answer("2", yes);
        questions.answer("1", yes);
        expect(questions.current()?.question.id).toBe("1");

        vi.advanceTimersByTime(SETTLE_MS);
        questions.answer("1", yes);
        await expect(first).resolves.toEqual(yes);

        // The next one appeared just now: the second click of a double click is not its answer.
        questions.answer("2", yes);
        expect(questions.current()?.question.id).toBe("2");
        questions.answer("2", { allowed: false, reason: "denied" });
        await expect(second).resolves.toEqual({ allowed: false, reason: "denied" });
        expect(questions.current()).toBeUndefined();
    });

    it("end by themselves when the call runs out or agents are stopped", async () => {
        const questions = createQuestions();
        const stop = new AbortController();
        const late = questions.ask(question("1"), Date.now() + 1000, new AbortController().signal);

        vi.advanceTimersByTime(1000);
        await expect(late).resolves.toEqual({ allowed: false, reason: "timeout" });

        const stopped = questions.ask(question("2"), Date.now() + 60_000, stop.signal);

        stop.abort();
        await expect(stopped).resolves.toEqual({ allowed: false, reason: "stopped" });
        await expect(questions.ask(question("3"), Date.now() + 60_000, stop.signal)).resolves.toEqual({ allowed: false, reason: "stopped" });
        expect(questions.current()).toBeUndefined();
    });

    it("take no yes at the end of their time, also before anything has noticed it", () => {
        let now = 0;
        const questions = createQuestions(() => now);

        void questions.ask(question("1"), 60_000, new AbortController().signal);
        now = 60_000;
        expect(questions.answer("1", yes)).toBe(false);
        expect(questions.answer("1", { allowed: false, reason: "denied" })).toBe(true);
    });
});
