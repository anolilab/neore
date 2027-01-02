/**
 * The blocks of a unified diff, and the fingerprint one is named by when a person undoes it. Both ends read a block with
 * these functions: the page from the patch it shows, the computer from the patch it makes of its own recorded files. A
 * call then carries the fingerprint alone, never a path or a line of the file.
 */

import { parseHunkHeader, walkPatch } from "./patch-lines";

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

const NO_SIDE = "/dev/null";

/** A side with no lines is named by the line before it: the index to start at is then that number itself. */
const startOf = (named: number, count: number): number => (count === 0 ? named : named - 1);

/**
 * The blocks of a patch, as `apps/desktop/src/acp/unified-diff.ts` writes them: a hunk's lines by its header's counts (`walkPatch`), so a removed
 * line that reads `--- ` ends nothing. Only of files that are there on both sides: a new or a deleted file has no block of its own to undo.
 */
export const diffBlocks = (patch: string): DiffBlock[] => {
    const walked = walkPatch(patch);
    const blocks: DiffBlock[] = [];
    let path: string | undefined;
    let isThereBefore = false;

    for (const [at, { line }] of walked.entries()) {
        if (line.kind === "header") {
            if (line.text.startsWith("--- ")) {
                isThereBefore = line.text.slice(4) !== NO_SIDE;
            } else if (line.text.startsWith("+++ ")) {
                // `+++ b/x`: the path after the side's prefix.
                path = isThereBefore && line.text.slice(4) !== NO_SIDE ? line.text.slice(6) : undefined;
            }

            continue;
        }

        const hunk = line.kind === "hunk" ? parseHunkHeader(line.text) : undefined;

        if (hunk === undefined || path === undefined) {
            continue;
        }

        let last = at;

        while (walked[last + 1]?.isBody === true) {
            last += 1;
        }

        blocks.push({
            header: line.text,
            newCount: hunk.newCount,
            newStart: startOf(hunk.newStart, hunk.newCount),
            oldCount: hunk.oldCount,
            oldStart: startOf(hunk.oldStart, hunk.oldCount),
            path,
            text: walked
                .slice(at, last + 1)
                .map((each) => each.line.text)
                .join("\n"),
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
