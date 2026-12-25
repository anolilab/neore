/**
 * Where a comment sits in a GitLab diff. The host wants more than a line number: a comment on an unchanged line names it in both
 * versions of the file, and a range names the "line code" of its two ends. Both are read from the diff's own hunks. Pure.
 */
import type { DiffSide, LineComment } from "../types";

/** A line of a diff: its number in both versions. For an added or removed line, the other number is where it would stand. */
interface DiffLine {
    /** Which hunk of the file it is in, counted from 1. */
    hunk: number;
    newLine: number;
    oldLine: number;
    type: "new" | "old" | null;
}

/** The commits a version of a merge request's diff compares. */
interface DiffRefs {
    baseSha: string;
    headSha: string;
    startSha: string;
}

interface FileDiff {
    diff: string;
    newPath: string;
    oldPath: string;
}

const HUNK = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)(?:,\d+)? @@/u;

const linesOf = (diff: string): DiffLine[] => {
    const lines: DiffLine[] = [];
    let at: { hunk: number; newLine: number; oldLine: number } | undefined;

    for (const text of diff.split("\n")) {
        const hunk = HUNK.exec(text)?.groups;

        if (hunk) {
            at = { hunk: (at?.hunk ?? 0) + 1, newLine: Number(hunk["new"]), oldLine: Number(hunk["old"]) };
        } else if (at && text.startsWith("+")) {
            lines.push({ ...at, type: "new" });
            at.newLine += 1;
        } else if (at && text.startsWith("-")) {
            lines.push({ ...at, type: "old" });
            at.oldLine += 1;
        } else if (at && text.startsWith(" ")) {
            lines.push({ ...at, type: null });
            at.newLine += 1;
            at.oldLine += 1;
        }
    }

    return lines;
};

const lineAt = (lines: DiffLine[], side: DiffSide, line: number): DiffLine | undefined =>
    lines.find((entry) => (side === "new" ? entry.type !== "old" && entry.newLine === line : entry.type !== "new" && entry.oldLine === line));

/** The numbers GitLab takes for a line: only the new one for an added line, only the old one for a removed line, else both. */
const numbersOf = ({ newLine, oldLine, type }: DiffLine): { new_line?: number; old_line?: number } => {
    return { ...(type !== "old" && { new_line: newLine }), ...(type !== "new" && { old_line: oldLine }) };
};

/** The hash GitLab names a file by in a line code. Not a secret, and not ours to choose. */
const sha1 = async (text: string): Promise<string> =>
    // eslint-disable-next-line sonarjs/hashing -- the format of the host, which keeps nothing safe
    [...new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** The `position` of a comment in the version `refs` of the diff, or `null` when its lines are not one stretch of that diff. */
export const positionOf = async (comment: LineComment, files: FileDiff[], refs: DiffRefs): Promise<Record<string, unknown> | null> => {
    const file = files.find((entry) => entry.newPath === comment.path) ?? files.find((entry) => entry.oldPath === comment.path);
    const lines = linesOf(file?.diff ?? "");
    const end = lineAt(lines, comment.side, comment.line);
    const start = comment.startLine === null ? end : lineAt(lines, comment.side, comment.startLine);

    if (file === undefined || end === undefined || start === undefined) {
        return null;
    }

    // The lines between two hunks are not in the diff, and a range that ends before it starts holds none.
    if (start.hunk !== end.hunk || (comment.startLine !== null && comment.startLine > comment.line)) {
        return null;
    }

    const position = {
        base_sha: refs.baseSha,
        head_sha: refs.headSha,
        new_path: file.newPath,
        old_path: file.oldPath,
        position_type: "text",
        start_sha: refs.startSha,
        ...numbersOf(end),
    };

    if (start === end) {
        return position;
    }

    const fileHash = await sha1(file.newPath);
    const edge = (line: DiffLine) => {
        return {
            line_code: `${fileHash}_${String(line.oldLine)}_${String(line.newLine)}`,
            ...(line.type !== null && { type: line.type }),
            ...numbersOf(line),
        };
    };

    return { ...position, line_range: { end: edge(end), start: edge(start) } };
};
