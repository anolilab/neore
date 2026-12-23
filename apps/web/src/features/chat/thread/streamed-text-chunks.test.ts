import { describe, expect, it } from "vitest";

import { spokenChunk, streamedChunkEnd } from "./streamed-text-chunks";

const piece = (text: string, from = 0): string => text.slice(from, streamedChunkEnd(text, from));

describe("streamed text chunks", () => {
    it("holds a sentence until it is complete", () => {
        expect(piece("The answer is")).toBe("");
        expect(piece("The answer is 4.")).toBe("");
        expect(piece("The answer is 4.5 today")).toBe("");
        expect(piece("The answer is 4. Next")).toBe("The answer is 4.");
    });

    it("takes every complete sentence at once, and continues from where it stopped", () => {
        const text = "One. Two! Three? Fo";

        expect(piece(text)).toBe("One. Two! Three?");
        expect(piece(`${text}ur. `, "One. Two! Three?".length)).toBe(" Four.");
    });

    it("ends a piece at a line end and at a full-width stop with no space after it", () => {
        expect(piece("- first item\n- sec")).toBe("- first item\n");
        expect(piece("これは答えです。次")).toBe("これは答えです。");
    });

    it("does not cut at a list number", () => {
        expect(piece("Steps:\n1. Open")).toBe("Steps:\n");
    });

    it("holds an open code block back until it closes", () => {
        const open = "Run this:\n```sh\nnpm test.\n";

        expect(piece(open)).toBe("Run this:\n");
        expect(piece(`${open}\`\`\`\n`)).toBe(`${open}\`\`\`\n`);
    });

    it("says plain text, and names a code block instead of reading it", () => {
        expect(spokenChunk("**Bold** [link](https://example.com).", "Code block.")).toBe("Bold link.");
        expect(spokenChunk("Run:\n```sh\nnpm test\n```\nDone.", "Code block.")).toBe("Run: Code block. Done.");
        expect(spokenChunk("```sh\nnpm te", "Code block.")).toBe("Code block.");
    });
});
