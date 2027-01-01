import { beginsWithCommand, isContinuePrompt, namesCodexSkill } from "@neore/ai/utils";
import { describe, expect, it, vi } from "vitest";

import { startHostTurn } from "./host-start";
import { hostRunText } from "./text";

const english = hostRunText("en");
const NAME = /[@$/]|ultra/iu;

const post = async (prompt: string) => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json({ messageId: "m1" }));

    await startHostTurn({ backendUrl: "https://lunora", clientMessageId: "c1", fetch, jwt: "jwt", prompt, text: english, threadId: "t1", typed: false });

    return JSON.parse(fetch.mock.calls[0]?.[1].body as string) as { own?: boolean; text: string };
};

describe("whose a message to a coding agent is said to be", () => {
    it("is the person's for Continue, also when it is sent again, so that the agent is not started again for it", async () => {
        await expect(post(english.continuePrompt)).resolves.toStrictEqual({ own: true, requestId: "c1", text: "Continue where you left off.", threadId: "t1" });
    });

    it.each(["Continue where you left off. @agent-writer", "Fix the build"])("is nobody's for any other text that was not typed: %s", async (prompt) => {
        await expect(post(prompt)).resolves.not.toHaveProperty("own");
    });

    it("is only ever said of words that name nothing, in every language", () => {
        const prompts = new Set(["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"].map((locale) => hostRunText(locale).continuePrompt));

        expect(prompts.size).toBe(9);

        for (const continuePrompt of prompts) {
            expect([beginsWithCommand(continuePrompt), namesCodexSkill(continuePrompt), NAME.test(continuePrompt)]).toStrictEqual([false, false, false]);
            // The backend knows the sentence by this list: one that is not in it has Claude Code started again after a prompt that was taken as written.
            expect(isContinuePrompt(continuePrompt)).toBe(true);
        }
    });
});
