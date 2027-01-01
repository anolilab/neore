/** Fenced code blocks in Markdown, read line by line as CommonMark has them. */

/** A line that may open a fenced code block. */
export const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** A fenced code block: its marker character and the length of its opening run. */
export interface Fence {
    char: string;
    length: number;
}

/**
 * The fence a line opens, if any. A backtick fence's info string may not contain a
 * backtick: that line is inline code (`` ```a`b` ``), not a fence.
 */
const openingFence = (line: string): Fence | null => {
    const match = OPEN_FENCE_RE.exec(line);

    if (!match) {
        return null;
    }

    const marker = match[1] ?? "";
    const info = line.slice(match[0].length);

    if (marker.startsWith("`") && info.includes("`")) {
        return null;
    }

    return { char: marker.charAt(0), length: marker.length };
};

/**
 * CommonMark closes a fence only with the same character, at least as long as the
 * opening run, and nothing after it but spaces. A longer block (````) therefore
 * holds a ``` line as code, and a ``` line with an info string is code too.
 */
const closesFence = (line: string, fence: Fence): boolean => {
    const marker = CLOSE_FENCE_RE.exec(line)?.[1] ?? "";

    return marker.charAt(0) === fence.char && marker.length >= fence.length;
};

/** The fence state after `line`: opened outside a fence, closed by its closer inside one. */
export const nextFence = (fence: Fence | null, line: string): Fence | null => {
    if (fence === null) {
        return openingFence(line);
    }

    return closesFence(line, fence) ? null : fence;
};

/** `text` without its fenced code blocks. One that is never closed reaches to the end. */
export const withoutFencedCode = (text: string): string => {
    let fence: Fence | null = null;

    return text
        .split("\n")
        .filter((line) => {
            const before = fence;

            fence = nextFence(fence, line);

            return before === null && fence === null;
        })
        .join("\n");
};
