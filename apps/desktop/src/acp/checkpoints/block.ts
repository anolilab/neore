/**
 * One block of what a turn changed, found again from the turn's two recorded states, and the bytes a file has with some of
 * its blocks undone. The call names a block by its fingerprint alone (`@neore/ai/utils/diff-blocks`), so every byte written
 * comes from this computer's own record. Files are cut at `\n` and never decoded on the way back: line endings, a missing
 * final newline and a byte order mark stay as recorded.
 */
import type { DiffBlock } from "@neore/ai/utils/diff-blocks";
import { blockId, diffBlocks } from "@neore/ai/utils/diff-blocks";

import { MAX_FILE_BYTES, textOf } from "../folder-files";
import { newDiffLimits, recordedDiff } from "../unified-diff";
import type { RunGit } from "./git";
import type { Entry } from "./tree";
import { blobOid, isRegularMode, listTree, readSides, statSides } from "./tree";
import type { BlockWrite, CheckpointRecord } from "./types";

/** How many changed files of a turn are looked at together, how many have their bytes read at once, and how many writes a record keeps. */
const FILES_PER_LOOK = 500;
const FILES_PER_READ = 16;
const MAX_BLOCK_WRITES = 500;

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

/** One state the file may be in before an undo or a redo, and what it is after: the record then holds `blocksUndone`. */
export interface BlockCandidate {
    blocksUndone: string[];
    /** What the file is after (`to`), as the journal and the record hold it. */
    entry: Entry;
    /** The bytes the file must have now for this candidate to apply. */
    from: Buffer;
    to: Buffer;
}

/**
 * The states a file may be in before undoing (or with `redo`, putting back) `block`, in the order they are tried: with the file's other
 * blocks as the record has them undone, else with none undone, the person having taken them back by hand. What the record holds for
 * other files stays as it is.
 */
export const blockCandidates = (found: FoundBlock, recorded: ReadonlySet<string>, block: string, redo: boolean, mode: Entry["mode"]): BlockCandidate[] => {
    const others = found.ids.filter((id) => id !== block && recorded.has(id));
    const elsewhere = [...recorded].filter((id) => !found.ids.includes(id));

    return [others, []].map((undone) => {
        const without = withUndone(found, new Set(undone));
        const withIt = withUndone(found, new Set([...undone, block]));
        const [from, to] = redo ? [withIt, without] : [without, withIt];

        return { blocksUndone: [...elsewhere, ...undone, ...(redo ? [] : [block])], entry: { mode, oid: blobOid(to) }, from, to };
    });
};

/** The blocks of one file, made the way its turn's summary made them (`changes.ts`); undefined when it has none to undo. */
const blocksOf = async (path: string, { after, before }: { after: Buffer; before: Buffer }): Promise<FoundBlock | undefined> => {
    const oldText = textOf(before);
    const newText = textOf(after);

    if (oldText === undefined || newText === undefined) {
        return undefined;
    }

    // The summary matched all the turn's files within one shared budget; here each file has a whole one. Where the summary's ran
    // short, its lines may be paired otherwise, and its block is then not found here: refused, never other bytes.
    const diff = recordedDiff(path, oldText, newText, newDiffLimits(Number.MAX_SAFE_INTEGER));
    const blocks = diffBlocks(diff.patch);
    const ids = await Promise.all(blocks.map(async (block) => await blockId(block)));

    return { after, before, blocks, ids, path };
};

/** Looks for the block in some of the turn's changed files, a few of which have their bytes in memory at a time. */
const findAmong = async (
    run: RunGit,
    trees: readonly [string, string],
    files: ReadonlyArray<string>,
    wanted: string,
    left: () => number,
): Promise<FoundBlock | undefined> => {
    // Both sides must be files of the turn, each within the size a summary reads: the limits are the summary's own, with no byte budget of a turn.
    const stats = await statSides(run, trees, files, { maxBytes: Infinity, maxFileBytes: MAX_FILE_BYTES }, left);
    const listed = stats.filter(({ after, before }) => after !== undefined && before !== undefined);

    for (let start = 0; start < listed.length; start += FILES_PER_READ) {
        // eslint-disable-next-line no-await-in-loop -- a few files at a time, and the first that holds the block ends it
        const sides = await readSides(run, listed.slice(start, start + FILES_PER_READ), left);

        for (const [file, { after, before }] of sides) {
            // eslint-disable-next-line no-await-in-loop -- in order, so that the search stops at the first file that holds the block
            const found = await blocksOf(file, { after: after as Buffer, before: before as Buffer });

            if (found?.ids.includes(wanted) === true) {
                return found;
            }
        }
    }

    return undefined;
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

            return was !== undefined && was.oid !== oid && isRegularMode(was.mode) && isRegularMode(mode);
        })
        .map(([file]) => file);

    for (let start = 0; start < changed.length; start += FILES_PER_LOOK) {
        // eslint-disable-next-line no-await-in-loop -- git takes the names as arguments, which have a limit
        const found = await findAmong(run, [beforeTree, afterTree], changed.slice(start, start + FILES_PER_LOOK), wanted, left);

        if (found !== undefined) {
            return found;
        }
    }

    return undefined;
};

/** What a turn's record takes once a block of it was written: which are undone now, and what that left the file with. */
export const blockWritten = ({ written = [] }: CheckpointRecord, undone: string[], write: BlockWrite): Required<Pick<CheckpointRecord, "undone" | "written">> => {
    const others = written.filter(({ mode, oid, path }) => mode !== write.mode || oid !== write.oid || path !== write.path);

    return { undone, written: [...others, write].slice(-MAX_BLOCK_WRITES) };
};
