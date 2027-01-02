export type PatchLineKind = "add" | "context" | "header" | "hunk" | "remove";

export interface PatchLine {
    /** Unique within the patch. */
    id: string;
    kind: PatchLineKind;
    text: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** The numbers of a hunk header: the line each side starts at, as the header names it, and how many lines it holds (1 where the header gives none). */
export const parseHunkHeader = (text: string): { newCount: number; newStart: number; oldCount: number; oldStart: number } | undefined => {
    const hunk = HUNK_HEADER.exec(text);

    return hunk === null ? undefined : { newCount: Number(hunk[4] ?? 1), newStart: Number(hunk[3]), oldCount: Number(hunk[2] ?? 1), oldStart: Number(hunk[1]) };
};

/** A line of a patch with what `classifyPatch` says it is, and whether it belongs to the body of the hunk above it. */
export interface WalkedLine {
    /** Inside a hunk: its lines by the header's counts, and a "no newline" note that follows the last of them. */
    isBody: boolean;
    line: PatchLine;
}

/**
 * Walks the lines of a unified diff once, by the counts in each hunk header: an addition or a removal is one by where it sits, not by how it starts.
 * Inside a hunk a removed line of `-- comment` begins with `---` and is still a removal; `---` and `+++` are file headers only between hunks.
 */
export const walkPatch = (patch: string): WalkedLine[] => {
    const lines = patch.split("\n");

    if (lines.at(-1) === "") {
        lines.pop();
    }

    let oldLeft = 0;
    let newLeft = 0;
    let isAfterBody = false;

    return lines.map((text, index): WalkedLine => {
        const id = `line-${String(index)}`;
        const was = isAfterBody;

        isAfterBody = false;

        if (oldLeft > 0 || newLeft > 0) {
            isAfterBody = true;

            if (text.startsWith("+")) {
                newLeft -= 1;

                return { isBody: true, line: { id, kind: "add", text } };
            }

            if (text.startsWith("-")) {
                oldLeft -= 1;

                return { isBody: true, line: { id, kind: "remove", text } };
            }

            // A context line, or the "no newline" note, which counts for neither side.
            if (!text.startsWith("\\")) {
                oldLeft -= 1;
                newLeft -= 1;
            }

            return { isBody: true, line: { id, kind: "context", text } };
        }

        // The note after the last line of a hunk belongs to it, and so does one after that.
        if (was && text.startsWith("\\")) {
            isAfterBody = true;

            return { isBody: true, line: { id, kind: "context", text } };
        }

        const hunk = parseHunkHeader(text);

        if (hunk) {
            oldLeft = hunk.oldCount;
            newLeft = hunk.newCount;

            return { isBody: false, line: { id, kind: "hunk", text } };
        }

        return { isBody: false, line: { id, kind: text.startsWith("---") || text.startsWith("+++") ? "header" : "context", text } };
    });
};

/** Sorts the lines of a unified diff into what they are (`walkPatch`). */
export const classifyPatch = (patch: string): PatchLine[] => walkPatch(patch).map(({ line }) => line);

export interface PatchFile {
    lines: PatchLine[];
    /** Absent for a patch that names no file. */
    path?: string;
}

const PATH_PREFIX = /^[ab]\//u;

/** The path in a `---` or `+++` line, `undefined` for a side that is not there. */
const headerPath = (text: string): string | undefined => (text.endsWith("/dev/null") ? undefined : text.slice(4).replace(PATH_PREFIX, ""));

/** Whether a line opens the next file of a patch. A line of a file never reads so: it starts with `+`, `-` or a space. */
export const isGitLine = (text: string): boolean => text.startsWith("diff --git ");

/** Every line of a classified patch, by file. A file starts at its `diff --git` line, or at its `---` line in a patch without those. */
export const splitPatchFiles = (lines: ReadonlyArray<PatchLine>): PatchFile[] => {
    const files: PatchFile[] = [];
    let hasChanges = false;

    for (const line of lines) {
        const startsFile = isGitLine(line.text);
        const isHeader = line.kind === "header";

        if (files.length === 0 || startsFile || (hasChanges && isHeader && line.text.startsWith("---"))) {
            files.push({ lines: [] });
            hasChanges = false;
        }

        const file = files.at(-1) as PatchFile;

        file.lines.push(line);
        hasChanges ||= line.kind === "hunk";

        if (isHeader) {
            file.path = headerPath(line.text) ?? file.path;
        } else if (startsFile) {
            file.path = line.text.split(" b/").at(-1);
        }
    }

    return files;
};
