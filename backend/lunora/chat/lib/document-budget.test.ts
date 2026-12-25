import { buildCustomModelId, MODEL_LOOKUP } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES, READ_DOCUMENT_NOTE, readDocumentTexts } from "../../lib/extracted-text";
import { getModelContextWindow } from "./auto-continue";
import { BYTES_PER_TOKEN, DOCUMENT_CONTEXT_SHARE, UNKNOWN_MODEL_CONTEXT_TOKENS, documentBudgetBytes } from "./document-budget";

// A registered model with a small window, and the registered one with the largest.
const SMALL = "cf-qwen3.8-27b";
const BIG = [...MODEL_LOOKUP.keys()].toSorted((a, b) => getModelContextWindow(b) - getModelContextWindow(a))[0]!;

describe("documentBudgetBytes", () => {
    it("takes a share of the model's context when that is less than a message row holds", () => {
        const window = getModelContextWindow(SMALL);

        expect(window).toBeLessThan(1_000_000);
        expect(documentBudgetBytes(SMALL)).toBe(Math.floor(window * DOCUMENT_CONTEXT_SHARE) * BYTES_PER_TOKEN);
        expect(documentBudgetBytes(SMALL)).toBeLessThan(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES);
    });

    it("never exceeds the row budget, whatever the window", () => {
        expect(documentBudgetBytes(BIG)).toBeLessThanOrEqual(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES);
    });

    it("uses the 60k-token floor for a model it does not know", () => {
        expect(documentBudgetBytes("some-unregistered-model")).toBe(Math.floor(UNKNOWN_MODEL_CONTEXT_TOKENS * 0.35) * 4);
        expect(documentBudgetBytes(undefined)).toBe(84_000);
    });

    it("keeps the row budget for a custom endpoint, whose context size is not stored: a self-hosted model does not regress", () => {
        expect(documentBudgetBytes(buildCustomModelId("my-endpoint", "llama-70b"))).toBe(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES);
    });

    it("counts the smallest window among the models that may serve the run, and the floor when Auto routes later", () => {
        expect(documentBudgetBytes(BIG, { backupModelIds: [SMALL] })).toBe(documentBudgetBytes(SMALL));
        expect(documentBudgetBytes(BIG, { backupModelIds: ["some-unregistered-model"] })).toBe(84_000);
        expect(documentBudgetBytes(BIG, { auto: true })).toBe(84_000);
    });
});

describe("a turn's document text under the prompt budget", () => {
    const doc = (fileId: string, chars: number) => {
        return { extractedChars: chars, extractedText: "a".repeat(chars), fileId, filename: `${fileId}.txt` };
    };

    it("splits the budget across the documents in order and cuts what does not fit, naming the file id", async () => {
        const budget = 100_000;
        const [first, second, third] = await readDocumentTexts({}, [doc("file-1", 60_000), doc("file-2", 60_000), doc("file-3", 10_000)], 0, budget);

        expect(first).toBe("a".repeat(60_000));
        // The second gets what is left, with the marker; the third gets nothing but its marker.
        expect(second!.length).toBeLessThan(60_000);
        expect(second).toContain("[Only the first ");
        expect(second).toContain('of 60000 characters of file-2.txt are shown (file id "file-2").]');
        expect(third).toContain('(file id "file-3")');
        expect(new TextEncoder().encode(first! + second! + third!).byteLength).toBeLessThanOrEqual(budget + 1000); // the markers sit on top of the budget, in the row's headroom
    });

    it("carries the whole text, with no marker, when it fits", async () => {
        const [text] = await readDocumentTexts({}, [doc("file-1", 1000)], 0, 100_000);

        expect(text).toBe("a".repeat(1000));
    });

    it("keeps the row budget when no prompt budget is given", async () => {
        const [text] = await readDocumentTexts({}, [doc("file-1", 1_950_000)]);

        expect(new TextEncoder().encode(text!).byteLength).toBeLessThanOrEqual(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES);
        expect(text).toContain('(file id "file-1")');
    });

    it("never names a tool in the saved marker: the run's own system prompt does, and only when it offers the tool", async () => {
        const [text] = await readDocumentTexts({}, [doc("file-1", 1000)], 0, 100);

        expect(text).not.toContain("readDocument");
        expect(READ_DOCUMENT_NOTE).toContain("readDocument");
        expect(READ_DOCUMENT_NOTE).toContain("file id");
    });
});
