/**
 * One block of what a turn changed, found again from the turn's two recorded states, and the bytes a file has with some of
 * its blocks undone. The call names a block by its fingerprint alone (`@neore/ai/utils/diff-blocks`), so every byte written
 * comes from this computer's own record. Files are cut at `\n` and never decoded on the way back: line endings, a missing
 * final newline and a byte order mark stay as recorded.
 */
import type { DiffBlock } from "@neore/ai/utils/diff-blocks";
import { blockId, diffBlocks } from "@neore/ai/utils/diff-blocks";

import { MAX_FILE_BYTES, textOf } from "../folder-files";
import { newDiffLimits, unifiedDiff } from "../unified-diff";
import type { RunGit } from "./git";
import { listTree, readBlobs, statPaths } from "./tree";

/** The most changed files of a turn that are looked through for a block, and how many have their bytes read at once. */
const MAX_FILES_SEARCHED = 500;
const FILES_PER_READ = 16;
const REGULAR = new Set(["100644", "100755"]);

/** One file of a turn that holds the block asked for. */
export interface FoundBlock {
    after: Buffer;
    before: Buffer;
    /** The blocks of the file, in order, and their fingerprints. */
    blocks: DiffBlock[];
    ids: string[];
    path: string;
}

/** The lines of a file, each with its `\n`, as `unified-diff.ts` counts them. */
const linesOf = (bytes: Buffer): Buffer[] => {
    const lines: Buffer[] = [];

    for (let at = 0; at < bytes.length;) {
        const end = bytes.indexOf(0x0a, at);
        const next = end === -1 ? bytes.length : end + 1;

        lines.push(bytes.subarray(at, next));
        at = next;
    }

    return lines;
};

/** The file as the turn left it, with the blocks named in `undone` as they were before it. */
export const withUndone = ({ after, before, blocks, ids }: FoundBlock, undone: ReadonlySet<string>): Buffer => {
    const oldLines = linesOf(before);
    const newLines = linesOf(after);
    const parts: Buffer[] = [];
    let at = 0;

    for (const [index, block] of blocks.entries()) {
        const end = block.newStart + block.newCount;

        parts.push(
            ...newLines.slice(at, block.newStart),
            ...(undone.has(ids[index] as string) ? oldLines.slice(block.oldStart, block.oldStart + block.oldCount) : newLines.slice(block.newStart, end)),
        );
        at = end;
    }

    parts.push(...newLines.slice(at));

    return Buffer.concat(parts);
};

/** The blocks of one file, made the way its turn's summary made them (`changes.ts`); undefined when it has none to undo. */
const blocksOf = async (path: string, before: Buffer, after: Buffer): Promise<FoundBlock | undefined> => {
    const oldText = textOf(before);
    const newText = textOf(after);

    if (oldText === undefined || newText === undefined) {
        return undefined;
    }

    const diff = unifiedDiff(path, oldText, newText, newDiffLimits(Number.MAX_SAFE_INTEGER), { isExactOnly: true });
    const blocks = diffBlocks(diff.patch);
    const ids = await Promise.all(blocks.map(async (block) => await blockId(block)));

    return { after, before, blocks, ids, path };
};

/**
 * The file of the turn that holds the block, among those that were a regular file both before and after it: a new, a deleted,
 * a linked, a binary and a non-UTF-8 file has no block to undo. Undefined when no file holds it. `left` is the time the search
 * still has, asked before each read of the store (it throws when there is none): the root's lock is held meanwhile.
 */
export const findBlock = async (run: RunGit, beforeTree: string, afterTree: string, wanted: string, left: () => number): Promise<FoundBlock | undefined> => {
    const old = await listTree(run, beforeTree, left());
    const changed = [...(await listTree(run, afterTree, left()))]
        .filter(([file, { mode, oid }]) => {
            const was = old.get(file);

            return was !== undefined && was.oid !== oid && REGULAR.has(was.mode) && REGULAR.has(mode);
        })
        .map(([file]) => file)
        .slice(0, MAX_FILES_SEARCHED);
    const before = await statPaths(run, beforeTree, changed, left());
    const after = await statPaths(run, afterTree, changed, left());
    const readable = changed.flatMap((file) => {
        const was = before.get(file);
        const is = after.get(file);

        return was !== undefined && is !== undefined && Math.max(was.size, is.size) <= MAX_FILE_BYTES ? [{ file, newOid: is.oid, oldOid: was.oid }] : [];
    });

    for (let start = 0; start < readable.length; start += FILES_PER_READ) {
        const group = readable.slice(start, start + FILES_PER_READ);
        // eslint-disable-next-line no-await-in-loop -- a few files at a time, and the first that holds the block ends it
        const blobs = await readBlobs(run, group.flatMap(({ newOid, oldOid }) => [oldOid, newOid]), left);

        for (const { file, newOid, oldOid } of group) {
            // eslint-disable-next-line no-await-in-loop -- in order, so that the search stops at the first file that holds the block
            const found = await blocksOf(file, blobs.get(oldOid) as Buffer, blobs.get(newOid) as Buffer);

            if (found?.ids.includes(wanted) === true) {
                return found;
            }
        }
    }

    return undefined;
};
