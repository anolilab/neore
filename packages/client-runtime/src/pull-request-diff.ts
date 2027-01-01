/** A pull request's patch as lines a screen can draw, number and comment on. Shared by the web and the phone. */

import type { PatchLine } from "./patch-lines";

/** Which side of the diff a line number counts: the file before the change, or after it. */
export type DiffSide = "new" | "old";

export type DiffLineKind = "add" | "context" | "hunk" | "meta" | "remove";

export interface DiffLine {
    kind: DiffLineKind;
    text: string;
}

/**
 * Splits a unified patch into lines tagged for colouring. A line is classified by its
 * first character only, so a line of file content that happens to start with `@@`
 * cannot be mistaken for a hunk header: content lines always carry a leading
 * `+`, `-` or space.
 */
export const parseDiffLines = (patch: string): DiffLine[] =>
    (patch.endsWith("\n") ? patch.slice(0, -1) : patch).split("\n").map((text) => {
        if (text.startsWith("@@")) {
            return { kind: "hunk", text };
        }

        if (text.startsWith("+")) {
            return { kind: "add", text };
        }

        if (text.startsWith("-")) {
            return { kind: "remove", text };
        }

        return { kind: text.startsWith("\\") ? "meta" : "context", text };
    });

/** Where a line stands in the file before and after the change: for a line only one of them has, where it would be in the other. */
export interface DiffPlace {
    new: number;
    old: number;
}

export interface NumberedDiffLine extends DiffLine {
    /** The line's number in the file after the change; `null` for a removed line and for anything that is not file content. */
    newLine: number | null;
    /** The line's number in the file before the change; `null` for an added line and for anything that is not file content. */
    oldLine: number | null;
    /** `null` for anything that is not file content. */
    place: DiffPlace | null;
}

/** The line a link or a comment is about, counted on its own side. */
export interface DiffTarget {
    line: number;
    place: DiffPlace;
    side: DiffSide;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * Tags each line of a patch as {@link parseDiffLines} does, and numbers each content line on both sides, counted from the
 * hunk headers. A line before the first header, or a content line that is empty (the patch's
 * trailing newline, not a blank line of the file: a blank context line is a single space),
 * has no number, so nothing can be commented on it.
 */
export const numberDiffLines = (patch: string): NumberedDiffLine[] => {
    let oldLine: number | null = null;
    let newLine: number | null = null;

    return parseDiffLines(patch).map((line) => {
        if (line.kind === "hunk") {
            const header = HUNK_HEADER.exec(line.text);

            oldLine = header ? Number(header[1]) : null;
            newLine = header ? Number(header[2]) : null;

            return { ...line, newLine: null, oldLine: null, place: null };
        }

        if (oldLine === null || newLine === null || line.kind === "meta" || (line.kind === "context" && !line.text.startsWith(" "))) {
            return { ...line, newLine: null, oldLine: null, place: null };
        }

        const numbered: NumberedDiffLine = {
            ...line,
            newLine: line.kind === "remove" ? null : newLine,
            oldLine: line.kind === "add" ? null : oldLine,
            place: { new: newLine, old: oldLine },
        };

        if (line.kind !== "remove") {
            newLine += 1;
        }

        if (line.kind !== "add") {
            oldLine += 1;
        }

        return numbered;
    });
};

/** Where a link or a new comment on this line goes: a removed line is on the old side, everything else on the new. */
export const diffLineTarget = ({ kind, newLine, oldLine, place }: NumberedDiffLine): DiffTarget | null => {
    if (place === null) {
        return null;
    }

    if (kind === "remove" && oldLine !== null) {
        return { line: oldLine, place, side: "old" };
    }

    return newLine === null ? null : { line: newLine, place, side: "new" };
};

/** A row of a diff read side by side, by position in the patch: one line across both sides, or one on each. An unchanged line is on both. */
export type DiffPair =
    | { full: number }
    /** `same`: the two lines say the same apart from whitespace, and are to be drawn as the new one, unchanged (`quietDiff`). */
    | { new: number | null; old: number | null; same?: true };

/**
 * Lines as rows side by side. In a block of removed and added lines the first of one stands beside the first of the
 * other, and the longer side ends beside nothing. "No newline at end of file" stays on the side of the line before it.
 */
const pairKinds = (kinds: ReadonlyArray<DiffLineKind>): DiffPair[] => {
    const pairs: DiffPair[] = [];
    let removed: number[] = [];
    let added: number[] = [];

    const finishBlock = (): void => {
        for (let row = 0; row < Math.max(removed.length, added.length); row += 1) {
            pairs.push({ new: added[row] ?? null, old: removed[row] ?? null });
        }

        removed = [];
        added = [];
    };

    for (const [index, kind] of kinds.entries()) {
        if (kind === "remove") {
            // Removed lines after added ones are the next block.
            if (added.length > 0) {
                finishBlock();
            }

            removed.push(index);
        } else if (kind === "add" || (kind === "meta" && added.length > 0)) {
            added.push(index);
        } else if (kind === "meta" && removed.length > 0) {
            removed.push(index);
        } else {
            finishBlock();
            pairs.push(kind === "context" ? { new: index, old: index } : { full: index });
        }
    }

    finishBlock();

    return pairs;
};

/** The lines of a numbered patch as rows side by side. A line without a number is no line of a file, so it goes across both. */
export const pairDiffLines = (lines: ReadonlyArray<Pick<NumberedDiffLine, "kind" | "place">>): DiffPair[] =>
    pairKinds(lines.map(({ kind, place }) => (kind === "context" && place === null ? "hunk" : kind)));

/** The same for the lines of an agent's patch (`classifyPatch`). */
export const pairPatchLines = (lines: ReadonlyArray<Pick<PatchLine, "kind" | "text">>): DiffPair[] =>
    pairKinds(
        lines.map(({ kind, text }) => {
            if (kind === "context" && text.startsWith("\\")) {
                return "meta";
            }

            // What stands between two files ("diff --git", "index") counts as context there, without the space of a line of a file.
            return kind === "header" || (kind === "context" && text !== "" && !text.startsWith(" ")) ? "hunk" : kind;
        }),
    );
