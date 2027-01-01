import { describe, expect, it } from "vitest";

import { isContinuePrompt } from "./continue-prompt";
import { stripHiddenText } from "./hidden-text";

const SENTENCE = "Continue where you left off.";

describe("the sentence Continue sends", () => {
    it("is known once the backend took hidden characters out of it", () => {
        for (const sentence of [SENTENCE, "Mach dort weiter, wo du aufgehört hast.", "Reprends là où tu t’es arrêté.", "从上次中断的地方继续。"]) {
            expect(isContinuePrompt(stripHiddenText(sentence).text)).toBe(true);
        }
    });

    it.each([`${SENTENCE} @agent-writer`, `/review ${SENTENCE}`, `${SENTENCE}\n`, ` ${SENTENCE}`, SENTENCE.toLowerCase(), "Continue", ""])(
        "is nothing else: %j",
        (text) => {
            expect(isContinuePrompt(text)).toBe(false);
        },
    );
});
