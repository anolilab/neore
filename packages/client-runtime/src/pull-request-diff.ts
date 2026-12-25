/** A pull request's patch as lines a screen can draw, number and comment on. Shared by the web and the phone. */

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
