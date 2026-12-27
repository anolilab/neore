import { describe, expect, it, vi } from "vitest";

import { askSmallJob } from "./small-job";

const BASE = ["http", "//localhost:11434/v1"].join(":");

type Answer = DOMException | Error | { content?: string; error?: string; status?: number };

/** A server that gives these answers in turn, and what it was sent. */
const server = (...answers: Answer[]) => {
    const sent: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const answer = answers.shift();

        sent.push(JSON.parse(init.body as string) as Record<string, unknown>);

        if (answer === undefined || answer instanceof Error || answer instanceof DOMException) {
            throw answer ?? new Error("asked too often");
        }

        return answer.error === undefined
            ? Response.json({ choices: [{ message: { content: answer.content } }] })
            : Response.json({ error: { message: answer.error } }, { status: answer.status ?? 400 });
    });
    const ask = async () => await askSmallJob({ baseUrl: BASE, fetchImpl: fetchImpl as never, maxTokens: 40, model: "m", prompt: "p", system: "s" });

    return { ask, sent };
};

describe(askSmallJob, () => {
    it("takes the text of one answer, without the thinking in it", async () => {
        const { ask, sent } = server({ content: "<think>hm\nhm</think>\nA title" });

        await expect(ask()).resolves.toBe("A title");
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ max_tokens: 40, model: "m", stream: false });
    });

    it("asks once more for an answer with no text, and no third time", async () => {
        const second = server({ content: "" }, { content: "Title" });

        await expect(second.ask()).resolves.toBe("Title");

        const never = server({ content: "" }, { content: "<think>only this" });

        await expect(never.ask()).resolves.toBeUndefined();
        expect(never.sent).toHaveLength(2);
    });

    it.each([
        "unknown field: reasoning_effort",
        // Ollama 0.40, asked for a model without thinking.
        '"smollm2:135m" does not support thinking',
    ])("leaves out the one field the server means by %j, and keeps the rest", async (error) => {
        const { ask, sent } = server({ error }, { content: "Title" });

        await expect(ask()).resolves.toBe("Title");
        expect(sent[1]).not.toHaveProperty("reasoning_effort");
        expect(sent[1]).toMatchObject({ max_tokens: 40, temperature: 0.2 });
    });

    it.each([
        ["a refusal that names no field", { error: "messages is empty" }, { name: "LocalHttpError", message: "messages is empty" }],
        [
            "a refusal that names two",
            { error: "temperature and max_tokens are not supported" },
            { name: "LocalHttpError", message: "temperature and max_tokens are not supported" },
        ],
        [
            "a server error, whatever it names",
            { error: "temperature sensor failed", status: 500 },
            { name: "LocalHttpError", message: "temperature sensor failed" },
        ],
        ["a server that cannot be reached", new TypeError("Failed to fetch"), { name: "TypeError", message: "Failed to fetch" }],
        ["a stopped job", new DOMException("aborted", "AbortError"), { name: "AbortError" }],
    ])("does not ask again after %s", async (_label, answer, rejection) => {
        const { ask, sent } = server(answer);

        await expect(ask()).rejects.toMatchObject(rejection);
        expect(sent).toHaveLength(1);
    });
});
