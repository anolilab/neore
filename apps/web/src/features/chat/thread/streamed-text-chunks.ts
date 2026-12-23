/**
 * Cuts a reply that is still streaming into the pieces a screen reader hears: whole sentences or lines, never single tokens. Offsets are
 * into the raw Markdown, which only grows while it streams; each piece is turned into plain text on its own.
 */
import { markdownToPlainText } from "@neore/chat-ui/utils/markdown-text";

/** A sentence end (which needs a space after it, unless full-width) or a line end. */
const BOUNDARY_RE = /[!.?…]["'’”)\]*_]*(?=\s)|[\n。！？]/g;
/** What stands before the full stop of a list marker, which ends no sentence. */
const LIST_NUMBER_RE = /^[\t ]*\d{1,3}$/;
const FENCE_RE = /^[\t ]*(?:```|~~~)/gm;

const isListMarker = (text: string, index: number): boolean => text[index] === "." && LIST_NUMBER_RE.test(text.slice(text.lastIndexOf("\n", index) + 1, index));

/** The Markdown with each fenced block, closed or not, replaced by `label`. */
const withoutCodeBlocks = (markdown: string, label: string): string => {
    const lines: string[] = [];
    let inBlock = false;

    for (const line of markdown.split("\n")) {
        const trimmed = line.trimStart();

        if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
            if (!inBlock) {
                lines.push(label);
            }

            inBlock = !inBlock;
        } else if (!inBlock) {
            lines.push(line);
        }
    }

    return lines.join("\n");
};

/**
 * Where the next piece ends: after the last complete sentence or line past `from`, or `from` when there is none yet. An open code block
 * is held back until it closes, so it is named once rather than read line by line.
 */
export const streamedChunkEnd = (text: string, from: number): number => {
    const fences = [...text.matchAll(FENCE_RE)].map((match) => match.index);
    const boundary = new RegExp(BOUNDARY_RE);
    let end = from;
    let passed = 0;

    boundary.lastIndex = from;

    for (let match = boundary.exec(text); match !== null; match = boundary.exec(text)) {
        const matchEnd = match.index + match[0].length;

        while (passed < fences.length && (fences[passed] as number) < matchEnd) {
            passed += 1;
        }

        if (passed % 2 === 0 && !isListMarker(text, match.index)) {
            end = matchEnd;
        }
    }

    return end;
};

/** A piece as it is said: plain text, with a code block named by `codeLabel` instead of read out. */
export const spokenChunk = (markdown: string, codeLabel: string): string =>
    // Private-use characters are the converter's own placeholders, and have no spoken form.
    markdownToPlainText(withoutCodeBlocks(markdown.replaceAll(/\p{Co}/gu, ""), codeLabel))
        .replaceAll(/\s+/g, " ")
        .trim();
