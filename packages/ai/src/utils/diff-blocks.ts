/**
 * The blocks of a unified diff, and the fingerprint one is named by when a person undoes it. Both ends read a block with
 * these functions: the page from the patch it shows, the computer from the patch it makes of its own recorded files. A
 * call then carries the fingerprint alone, never a path or a line of the file.
 */

export interface DiffBlock {
    /** The `@@` line alone: no two blocks of one file of one patch share it. */
    header: string;
    /** Lines the block holds on the new side, and the 0-based index of the first (where it holds none, of the line it stands before). */
    newCount: number;
    newStart: number;
    oldCount: number;
    oldStart: number;
    path: string;
    /** The header and the lines under it, as the patch has them. */
    text: string;
}

const HUNK = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/u;

const NO_SIDE = "/dev/null";

/** A side with no lines is named by the line before it: the index to start at is then that number itself. */
const startOf = (named: number, count: number): number => (count === 0 ? named : named - 1);

/**
 * The blocks of a patch whose hunk headers always give both counts, as `apps/desktop/src/acp/unified-diff.ts` writes them. Only of files
 * that are there on both sides: a new or a deleted file has no block of its own to undo.
 */
export const diffBlocks = (patch: string): DiffBlock[] => {
    const lines = patch.split("\n");
    const blocks: DiffBlock[] = [];
    let path: string | undefined;
    let isThereBefore = false;

    for (let at = 0; at < lines.length; at += 1) {
        const line = lines[at] ?? "";

        if (line.startsWith("--- ")) {
            isThereBefore = line.slice(4) !== NO_SIDE;
        } else if (line.startsWith("+++ ")) {
            // `+++ b/x`: the path after the side's prefix.
            path = isThereBefore && line.slice(4) !== NO_SIDE ? line.slice(6) : undefined;
        }

        const hunk = HUNK.exec(line);

        if (hunk === null || path === undefined) {
            continue;
        }

        const [oldNamed, oldCount, newNamed, newCount] = hunk.slice(1).map(Number) as [number, number, number, number];
        const first = at;
        let oldLeft = oldCount;
        let newLeft = newCount;

        // By the counts, not by how a line starts: a removed line can read `--- `. A "no newline" note counts for neither side.
        while (at + 1 < lines.length && (oldLeft > 0 || newLeft > 0 || lines[at + 1]?.startsWith("\\") === true)) {
            at += 1;

            const body = lines[at] ?? "";

            if (!body.startsWith("\\")) {
                oldLeft -= body.startsWith("+") ? 0 : 1;
                newLeft -= body.startsWith("-") ? 0 : 1;
            }
        }

        blocks.push({
            header: line,
            newCount,
            newStart: startOf(newNamed, newCount),
            oldCount,
            oldStart: startOf(oldNamed, oldCount),
            path,
            text: lines.slice(first, at + 1).join("\n"),
        });
    }

    return blocks;
};

/** The fingerprint of one block of one file: SHA-256 over the path and the block's text, in lower-case hex. */
export const blockId = async ({ path, text }: Pick<DiffBlock, "path" | "text">): Promise<string> => {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- the global is there in the browser and in every Node this runs on
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${path}\n${text}`));

    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
