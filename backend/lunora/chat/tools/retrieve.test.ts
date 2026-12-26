/** A page the model names is read to a limit in size and time, and the model is told when its end is missing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { retrieveContent } from "./deep-research";
import retrieveTool from "./retrieve";
import { PAGE_CUT_NOTE } from "./utilities";

vi.mock("../../_generated/internal", () => {
    return { internal: { auth: { functions: {} } } };
});
vi.mock("../../agent/client", () => {
    return { createTool: (definition: unknown) => definition };
});
vi.mock("../../env", () => {
    return { EXA_API_KEY: undefined, FIRECRAWL_API_KEY: undefined, TAVILY_API_KEY: undefined };
});
vi.mock("../../lib/rate-limiter", () => {
    return {
        checkRateLimit: async () => {
            return { ok: true };
        },
    };
});

const URL_OF_PAGE = "https://page.example/";

type Retrieved = { results: { content?: { content: string; note?: string; title: string }; success: boolean }[] };

const retrieve = async () => {
    const { execute } = retrieveTool as unknown as { execute: (context: unknown, input: { urls: string[] }) => Promise<Retrieved> };
    const { results } = await execute({ runQuery: async () => null, userId: "user" }, { urls: [URL_OF_PAGE] });

    return results[0];
};

/** Serves a page that starts with `start` and goes on with `next`, which decides when, or whether, more arrives. */
const servePage = (start: string, next: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void): void => {
    vi.stubGlobal("fetch", async () => {
        let hasStarted = false;
        const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                if (hasStarted) {
                    await next(controller);
                } else {
                    hasStarted = true;
                    controller.enqueue(new TextEncoder().encode(start));
                }
            },
        });

        return new Response(body, { headers: { "content-type": "text/html" } });
    });
};

const START = "<title>News</title><p>The start of the page.</p>";

describe("reading a page the model names", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it.each([
        ["never ends", (controller: ReadableStreamDefaultController<Uint8Array>) => controller.enqueue(new Uint8Array(64 * 1024).fill(32))],
        ["stops answering", async () => await new Promise<void>(() => {})],
    ])("gives what was read of a page that %s, with a note", async (_case, next) => {
        servePage(START, next);

        const retrieved = retrieve();

        await vi.advanceTimersByTimeAsync(30_000);
        await expect(retrieved).resolves.toMatchObject({
            content: { content: "News The start of the page.", note: PAGE_CUT_NOTE, title: "News" },
            success: true,
        });

        const source = retrieveContent(URL_OF_PAGE);

        await vi.advanceTimersByTimeAsync(10_000);
        await expect(source).resolves.toStrictEqual({ content: "News The start of the page.", note: PAGE_CUT_NOTE, title: "News" });
    });

    it.each([
        ["a style", "<style>.hero { color: red }"],
        ["a script", '<script>window.data = {"a": "b"};'],
    ])("gives no code to the model from a page cut inside %s", async (_case, open) => {
        servePage(`${START}${open}`, (controller) => controller.enqueue(new TextEncoder().encode(".x { y: z }".repeat(8192))));

        const [result, source] = await Promise.all([retrieve(), retrieveContent(URL_OF_PAGE)]);

        expect(result?.content).toMatchObject({ content: "News The start of the page.", note: PAGE_CUT_NOTE });
        expect(source).toMatchObject({ content: "News The start of the page.", note: PAGE_CUT_NOTE });
    });

    it("adds no note to a page read to its end", async () => {
        servePage(START, (controller) => controller.close());

        const result = await retrieve();

        expect(result?.content).toMatchObject({ content: "News The start of the page." });
        expect(result?.content).not.toHaveProperty("note");
    });
});
