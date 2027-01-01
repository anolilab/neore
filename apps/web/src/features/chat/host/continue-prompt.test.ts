import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { isContinuePrompt } from "@neore/ai/utils";
import { describe, expect, it } from "vitest";

const LOCALES = path.join(import.meta.dirname, "../../../locales");
const SENTENCE = /^msgid "Continue where you left off\."\nmsgstr "(.*)"$/mu;

describe("the words of Continue", () => {
    // The backend knows the sentence by a list: one that is not in it has Claude Code started again after a prompt that was taken as written.
    it.each(readdirSync(LOCALES))("are in the backend's list as the web says them: %s", (locale) => {
        const [, sentence = ""] = SENTENCE.exec(readFileSync(path.join(LOCALES, locale, "messages.po"), "utf8")) ?? [];

        expect(sentence).not.toBe("");
        expect(isContinuePrompt(sentence)).toBe(true);
    });
});
