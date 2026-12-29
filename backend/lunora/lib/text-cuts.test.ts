/**
 * A text cut to a limit keeps an emoji whole or drops it whole. `String.prototype.slice` counts UTF-16 units, so a plain cut at the
 * limit halves an emoji that straddles it and leaves a lone surrogate in what is stored or sent to a model (`lib/cut-text.ts`).
 */
import { describe, expect, it } from "vitest";

import { CARD_TITLE_MAX, cardFields } from "../agent/share-card";
import { EMBED_MAX_CHARS, embedInput } from "../agent/thread-search-plan";
import { clampSummary, SUMMARY_MAX_CHARS } from "../agent/thread-summary-logic";
import { OUTLINE_TEXT_CHARS, outlineText } from "../chat/prompt-outline";
import { cleanImportLine, IMPORT_MAX_FACT_CHARS } from "../memory/import-logic";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** `limit` units of text whose last character is the first half of an emoji, so any cut at `limit` splits it. */
const straddling = (limit: number): string => `${"a".repeat(limit - 1)}😀 and more`;

describe("a cut of a person's text", () => {
    it.each([
        ["a thread summary", SUMMARY_MAX_CHARS, (text: string) => clampSummary(text)],
        ["the input of an embedding", EMBED_MAX_CHARS, (text: string) => embedInput(text) ?? ""],
        ["a line of an import", IMPORT_MAX_FACT_CHARS, (text: string) => cleanImportLine(text)],
        ["the text of an outline prompt", OUTLINE_TEXT_CHARS, (text: string) => outlineText(text)],
        ["the title on a shared card", CARD_TITLE_MAX, (text: string) => cardFields({ title: text } as never, 0).title ?? ""],
    ])("never leaves half an emoji at the end of %s", (_name, limit, cut) => {
        const result = cut(straddling(limit));

        expect(result).not.toMatch(LONE_SURROGATE);
        expect(result.length).toBeLessThanOrEqual(limit);
    });
});
