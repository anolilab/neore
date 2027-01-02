/**
 * How a commit of a plan gets its files in: an index of its own that holds exactly what was checked, so that git reads no file of the working
 * tree for the commit, and the putting back of what `add` staged when a commit does not go through. The person's index is only ever replaced whole,
 * under git's own lock.
 */
import { copyFile, mkdtemp, open, rm, stat, utimes } from "node:fs/promises";
import { renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { LOCAL_COMMITS, STAGE_FAILED, TREE_CHANGED } from "./commit-phrases";
import type { Run } from "./commit-run";
import { exitOf } from "./commit-run";
import type { GitResult } from "./commit";

const TRAILING_NEWLINE = /\n$/u;

/** One git step run by the caller with the flags every step takes, for the clean-up that runs outside the deadline and the cancel. */
export type GitStep = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => Promise<GitResult>;

export interface Changes {
    /** Every path the commit takes: a rename names both its new and its old path. */
    all: string[];
    /** The paths whose working copy differs from the index: the only ones `add` has anything to do for. */
    toAdd: string[];
}

/** Where the repository's index is, from what `rev-parse --git-path index` answered. */
export const indexPathOf = (folder: string, found: GitResult): string => path.resolve(folder, found.stdout.replace(TRAILING_NEWLINE, ""));

/**
 * A copy of the index that git reads as it reads the index. Git reads a file's bytes only where the index was written no later than the file was,
 * and a copy is written now: without the original's times a save of the same size in that second would read as no change, for good.
 */
export const copyIndex = async (index: string, copy: string): Promise<void> => {
    // Read first, so an index that changes in between makes the copy look older, never newer.
    const { atime, mtimeMs } = await stat(index);

    await copyFile(index, copy);
    // Whole seconds, rounded down: an older copy only makes git look again.
    await utimes(copy, atime, Math.floor(mtimeMs / 1000));
};

/**
 * Commits exactly these index entries on `parent`, from an index of its own: git reads no file of the working tree for the commit, so one saved
 * after it was checked is not taken. A name without an entry is removed. The person's index, with whatever else is staged in it, is not touched.
 * It starts as a copy of that index, which keeps what git is told to skip and what it knows of each file. Hooks and signing run as for any commit.
 */
export const commitEntries = async (
    run: Run,
    folder: string,
    commit: { entries: ReadonlyMap<string, string>; message: string; names: ReadonlyArray<string>; parent: string },
): Promise<number> => {
    let directory: string;

    try {
        directory = await mkdtemp(path.join(tmpdir(), "neore-index-"));
    } catch (error) {
        throw new Error(STAGE_FAILED, { cause: error });
    }

    const indexFile = path.join(directory, "index");

    try {
        const names = [...new Set(commit.names)];
        const kept = names.flatMap((name) => {
            const [mode, object] = commit.entries.get(name)?.split(" ") ?? [];

            return mode === undefined || object === undefined ? [] : ["--cacheinfo", `${mode},${object},${name}`];
        });
        const removed = names.filter((name) => !commit.entries.has(name));
        const present = names.filter((name) => commit.entries.has(name));

        const found = await run(["rev-parse", "--git-path", "index"]);

        if (found.code !== 0) {
            throw new Error(STAGE_FAILED);
        }

        try {
            await copyIndex(indexPathOf(folder, found), indexFile);
        } catch (error) {
            throw new Error(STAGE_FAILED, { cause: error });
        }

        // `--replace`: a file that became a folder, or the other way round, takes the place of what was there.
        if (
            (await exitOf(run, ["read-tree", "--reset", commit.parent], { indexFile })) !== 0 ||
            (await exitOf(run, ["update-index", "--add", "--replace", ...kept, ...(removed.length > 0 ? ["--force-remove", "--", ...removed] : [])], { indexFile })) !== 0
        ) {
            throw new Error(STAGE_FAILED);
        }

        // The file was compared with the plan, what `add` staged for it was not: a hunk unstaged since, or a save undone before that comparison,
        // would be committed unshown. Git compares the two its own way (filters, line endings), and reads them only after the refresh.
        if (
            present.length > 0 &&
            ((await exitOf(run, ["update-index", "-q", "--refresh"], { indexFile })) !== 0 ||
                (await exitOf(run, ["diff-files", "--quiet", "--ignore-submodules=all", "--", ...present], { indexFile })) !== 0)
        ) {
            throw new Error(TREE_CHANGED);
        }

        // This index holds the parent's files: on a commit made meanwhile (in a terminal) it would undo that one. Git itself refuses a HEAD that
        // moves once it has read it, so only one landing while git starts gets through; the check after the commit keeps that from the push.
        const head = await run(["rev-parse", "HEAD"]);

        if (head.stdout.trim() !== commit.parent) {
            throw new Error(LOCAL_COMMITS);
        }

        return await exitOf(run, ["commit", "-m", commit.message], { indexFile, untilDeadline: true });
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
};

/** The index entry of each of these paths (`mode object stage`), by path. */
export const indexEntries = async (read: (args: ReadonlyArray<string>) => Promise<GitResult>, paths: ReadonlyArray<string>): Promise<Map<string, string>> => {
    const listed = await read(["ls-files", "--stage", "-z", "--", ...paths]);

    // A failed read is not "none of them has one": a commit of a plan would remove them all.
    if (listed.code !== 0) {
        throw new Error(STAGE_FAILED);
    }

    const entries = new Map<string, string>();

    for (const entry of listed.stdout.split("\0")) {
        const tab = entry.indexOf("\t");

        if (tab !== -1) {
            entries.set(entry.slice(tab + 1), entry.slice(0, tab));
        }
    }

    return entries;
};

/**
 * Takes these paths out of the index again, outside the deadline and the cancel: it runs when one of them has ended the commit, and after a
 * commit for what a hook left staged. Only an entry that is still what `add` put there goes: one the person staged since is theirs. Git's own
 * index lock is held from the read to the write, so nothing can be staged in between. A failure changes nothing that was signed.
 */
export const unstagePaths = async (
    step: GitStep,
    where: { cwd: string; env: NodeJS.ProcessEnv },
    paths: ReadonlyArray<string>,
    staged: ReadonlyMap<string, string> | undefined,
): Promise<void> => {
    if (paths.length === 0) {
        return;
    }

    try {
        const found = await step(["rev-parse", "--git-path", "index"], where.env);

        if (found.code !== 0) {
            return;
        }

        const index = indexPathOf(where.cwd, found);
        const lock = `${index}.lock`;
        // Fails when another git holds it: the files then stay as they are.
        const handle = await open(lock, "wx");
        let isReplaced = false;
        // An app that quits runs no `finally`, and a lock left behind stops every git in the repository.
        const release = (): void => {
            rmSync(lock, { force: true });
        };

        process.once("exit", release);

        try {
            await handle.close();
            await copyIndex(index, lock);

            // The lock file is the copy the change is made in, and becomes the index in one rename.
            const env = { ...where.env, GIT_INDEX_FILE: lock };
            const now = staged === undefined ? undefined : await indexEntries(async (args) => await step(args, env), paths);
            const ours = paths.filter((name) => staged === undefined || now?.get(name) === staged.get(name));
            const reset = ours.length > 0 ? await step(["reset", "-q", "--", ...ours], env) : undefined;

            if (reset?.code === 0) {
                // At once, with no await before the flag: from here the lock's name may be another git's.
                renameSync(lock, index);
                isReplaced = true;
            }
        } finally {
            process.removeListener("exit", release);

            if (!isReplaced) {
                release();
            }
        }
    } catch {
        // The files stay staged; the next commit from another chat is refused as one with other files staged, and the person is told so.
    }
};
