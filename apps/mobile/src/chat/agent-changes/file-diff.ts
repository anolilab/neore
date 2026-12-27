import type { DiffFileLine } from "@neore/client-runtime";
import { classifyPatch, parsePatchFiles, splitPatchFiles } from "@neore/client-runtime";

/** One file of a coding agent's patch, as the phone draws it. */
export interface AgentFileDiff {
    /** A file the turn made or deleted; a file it only edited is `modified`. */
    change: "added" | "modified" | "removed";
    lines: ReadonlyArray<DiffFileLine>;
}

/** The part of the patch that is about `path`, or `undefined` when it has none: a binary file, for one. */
export const agentFileDiff = (patch: string, path: string): AgentFileDiff | undefined => {
    const lines = parsePatchFiles(patch).find((file) => file.path === path)?.lines;

    if (lines === undefined || lines.length === 0) {
        return undefined;
    }

    const headers = splitPatchFiles(classifyPatch(patch)).find((file) => file.path === path)?.lines.filter((line) => line.kind === "header") ?? [];

    if (headers.some((line) => line.text === "--- /dev/null")) {
        return { change: "added", lines };
    }

    return { change: headers.some((line) => line.text === "+++ /dev/null") ? "removed" : "modified", lines };
};

/** The most of one line that is drawn: a built file can be a single line of the whole patch, which the phone could not lay out. */
export const MAX_LINE_CHARS = 2000;

const HIGH_SURROGATE = /[\uD800-\uDBFF]/;

/** The text of a line to draw, and how many of its characters are left out. */
export const shownLine = (text: string): { left: number; text: string } => {
    if (text.length <= MAX_LINE_CHARS) {
        return { left: 0, text };
    }

    // A cut never leaves half an emoji: it steps back from the first half of one.
    const end = HIGH_SURROGATE.test(text.charAt(MAX_LINE_CHARS - 1)) ? MAX_LINE_CHARS - 1 : MAX_LINE_CHARS;

    return { left: text.length - end, text: text.slice(0, end) };
};
