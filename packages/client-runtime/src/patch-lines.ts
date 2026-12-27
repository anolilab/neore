export type PatchLineKind = "add" | "context" | "header" | "hunk" | "remove";

export interface PatchLine {
    /** Unique within the patch. */
    id: string;
    kind: PatchLineKind;
    text: string;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

/**
 * Sorts the lines of a unified diff into what they are. A line is an addition or a removal by where it sits, not by how
 * it starts: inside a hunk, whose header says how many lines it holds, a removed line of `-- comment` begins with
 * `---` and is still a removal; `---` and `+++` are file headers only between hunks.
 */
export const classifyPatch = (patch: string): PatchLine[] => {
    const lines = patch.split("\n");

    if (lines.at(-1) === "") {
        lines.pop();
    }

    let oldLeft = 0;
    let newLeft = 0;

    return lines.map((text, index): PatchLine => {
        const id = `line-${String(index)}`;

        if (oldLeft > 0 || newLeft > 0) {
            if (text.startsWith("+")) {
                newLeft -= 1;

                return { id, kind: "add", text };
            }

            if (text.startsWith("-")) {
                oldLeft -= 1;

                return { id, kind: "remove", text };
            }

            // A context line, or the "no newline" note, which counts for neither side.
            if (!text.startsWith("\\")) {
                oldLeft -= 1;
                newLeft -= 1;
            }

            return { id, kind: "context", text };
        }

        const hunk = HUNK_HEADER.exec(text);

        if (hunk) {
            oldLeft = Number(hunk[1] ?? 1);
            newLeft = Number(hunk[2] ?? 1);

            return { id, kind: "hunk", text };
        }

        return { id, kind: text.startsWith("---") || text.startsWith("+++") ? "header" : "context", text };
    });
};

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
