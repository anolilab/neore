/**
 * The platform's prompt check for a media send. An image, video or speech prompt is handed to the provider's own client, so no model call
 * brings it to the gateway's check: the send asks the gateway first (`/internal/content-safety`) and a refusal or a failed check ends it
 * before anything is saved, charged or queued. A check that cannot be made refuses the send (fail closed), retryably.
 */
import { describe, expect, it, vi } from "vitest";

import { askGatewayAboutPrompt, mediaPromptTexts, refuseUnsafeMediaPrompt, savedPromptText } from "./media-prompt-safety";

const jsonOf = async (response: Response | undefined) => (response === undefined ? undefined : await response.json());

describe("mediaPromptTexts", () => {
    it("keeps the prompt and the negative prompt, trimmed, in that order", () => {
        expect(mediaPromptTexts({ negativePrompt: " blurry ", prompt: " a cat " })).toEqual(["a cat", "blurry"]);
    });

    it("leaves out what is empty or missing, so an image sent with no prompt screens nothing", () => {
        expect(mediaPromptTexts({ negativePrompt: "  ", prompt: "" })).toEqual([]);
        expect(mediaPromptTexts({})).toEqual([]);
        expect(mediaPromptTexts({ prompt: "a cat" })).toEqual(["a cat"]);
    });
});

describe("savedPromptText", () => {
    it("is the saved text of a prompt the person wrote", () => {
        expect(savedPromptText({ message: { content: [{ text: "a cat", type: "text" }] }, text: "a cat" })).toBe("a cat");
        expect(savedPromptText({ text: "a cat" })).toBe("a cat");
    });

    it("is empty for the placeholder of an image sent with no prompt, known by its tag", () => {
        const placeholder = { providerOptions: { neore: { placeholder: true } }, text: "Generate an image", type: "text" };

        expect(savedPromptText({ message: { content: [placeholder] }, text: "Generate an image" })).toBe("");
    });

    it("still reads the words of a person who typed the placeholder's own words", () => {
        expect(savedPromptText({ message: { content: [{ text: "Generate an image", type: "text" }] }, text: "Generate an image" })).toBe("Generate an image");
    });
});

describe("askGatewayAboutPrompt", () => {
    const asked = (answer: () => Promise<Response>) => {
        const fetcher = vi.fn(async (_input: unknown, _init?: RequestInit) => await answer());

        return { fetcher, result: askGatewayAboutPrompt(fetcher as never, ["a cat", "blurry"]) };
    };

    it("posts every text as a user message to /internal/content-safety", async () => {
        const { fetcher, result } = asked(async () => new Response(null, { status: 204 }));

        await expect(result).resolves.toEqual({ verdict: "clean" });

        const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];

        expect(String(url)).toContain("/internal/content-safety");
        expect(init.method).toBe("POST");
        expect(JSON.parse(String(init.body))).toEqual({
            messages: [
                { content: "a cat", role: "user" },
                { content: "blurry", role: "user" },
            ],
        });
    });

    it("reads the gateway's 400 BANNED_CONTENT as flagged, with its message", async () => {
        const { result } = asked(async () => Response.json({ error: "BANNED_CONTENT", message: "Not allowed." }, { status: 400 }));

        await expect(result).resolves.toEqual({ message: "Not allowed.", verdict: "flagged" });
    });

    it.each([
        ["a 400 that is not the filter's", async () => Response.json({ error: { code: "INVALID_REQUEST" } }, { status: 400 })],
        ["a 404", async () => new Response("not found", { status: 404 })],
        ["a 500", async () => new Response("boom", { status: 500 })],
        ["a 200 that is not the clean answer", async () => Response.json({ ok: true })],
        [
            "a binding that throws",
            async () => {
                throw new Error("service unavailable");
            },
        ],
    ])("is unavailable, never clean, for %s", async (_name, answer) => {
        const { result } = asked(answer);

        await expect(result).resolves.toEqual({ verdict: "unavailable" });
    });
});

describe("refuseUnsafeMediaPrompt", () => {
    const ask = async (verdict: unknown, texts: string[]) => {
        const runAction = vi.fn(async (_reference: unknown, _args: unknown) => {
            if (verdict instanceof Error) {
                throw verdict;
            }

            return verdict;
        });
        const refusal = await refuseUnsafeMediaPrompt({ runAction } as never, texts);

        return { refusal, runAction };
    };

    it("asks nothing when there is no text to check", async () => {
        const { refusal, runAction } = await ask({ verdict: "clean" }, []);

        expect(refusal).toBeUndefined();
        expect(runAction).not.toHaveBeenCalled();
    });

    it("lets a clean prompt through", async () => {
        const { refusal, runAction } = await ask({ verdict: "clean" }, ["a cat"]);

        expect(refusal).toBeUndefined();
        expect(runAction.mock.calls[0]?.[1]).toEqual({ texts: ["a cat"] });
    });

    it("refuses a flagged prompt as the text path does: 400 BANNED_CONTENT, with the filter's message and no words", async () => {
        const { refusal } = await ask({ message: "Not allowed.", verdict: "flagged" }, ["a cat"]);

        expect(refusal?.status).toBe(400);
        expect(await jsonOf(refusal)).toEqual({ error: "BANNED_CONTENT", message: "Not allowed." });
    });

    it("gives a flagged prompt the standard message when the filter sent none", async () => {
        const { refusal } = await ask({ verdict: "flagged" }, ["a cat"]);

        expect(((await jsonOf(refusal)) as { message: string }).message).toBe("Your message contains inappropriate content that cannot be sent.");
    });

    it("fails closed with a retryable 503 when the check is unavailable", async () => {
        const { refusal } = await ask({ verdict: "unavailable" }, ["a cat"]);

        expect(refusal?.status).toBe(503);
        expect(refusal?.headers.get("Retry-After")).not.toBeNull();
        expect(((await jsonOf(refusal)) as { error: string }).error).toBe("PROMPT_CHECK_UNAVAILABLE");
    });

    it("fails closed the same way when the action itself throws", async () => {
        const { refusal } = await ask(new Error("action failed"), ["a cat"]);

        expect(refusal?.status).toBe(503);
    });
});
