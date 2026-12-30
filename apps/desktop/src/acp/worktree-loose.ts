import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { open, readdir } from "node:fs/promises";
import path from "node:path";

import type { Git } from "./commit";
import { runGitCommand } from "./commit";
import type { SaveRequest } from "./worktree-save";
import { readerIn, SAVE_PHRASES, WorktreeSaveRefused } from "./worktree-save";

/** The longest log that is read, about 400,000 entries. */
const LOG_MAX_BYTES = 64 * 1024 * 1024;

/** How long the logs of all branches are read, and how many commits are taken from them. */
const BRANCH_LOGS_MS = 5000;
const BRANCH_LOGS_COMMITS = 250_000;

/** One entry of a log: the commit before, the commit after, who and when, and after a tab what git did. A name in it that is not UTF-8 is no matter. */
const ENTRY = /^([\da-f]{40}|[\da-f]{64}) ([\da-f]{40}|[\da-f]{64}) [^\t]*(?:\t(.*))?$/u;

const NO_COMMIT = /^0+$/u;
const AMENDED = "commit (amend)";

/** The steps a rebase writes by itself, also one of a pull (`pull --rebase origin main (pick): …`). */
const REBASED = /^(?:rebase\b|pull\b.*? \([a-z]+\): )/u;

/** Went to a commit that was there already, made elsewhere or on a branch: a fetched one, for example. */
const MOVED = /^(?:checkout: |clone: |reset: |(?:merge|pull)\b.*: Fast-forward$)/u;

/** The entries of one log, oldest first. Throws `ENOENT` for one that is not there, and for what is no log: a link, a pipe, or a file too long to be read. */
const entriesOf = async function* (file: string): AsyncGenerator<{ after: string; before: string; did: string }> {
    let handle: FileHandle | undefined;

    try {
        // eslint-disable-next-line no-bitwise -- open flags are combined with `|`; Windows has neither of the last two
        handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

        const found = await handle.stat();

        if (!found.isFile() || found.size > LOG_MAX_BYTES) {
            throw new Error("not a log");
        }

        if (found.size === 0) {
            return;
        }

        const lines = handle.readLines({ autoClose: false, encoding: "latin1", end: found.size - 1 });

        for await (const line of lines) {
            const [, before, after, did = ""] = ENTRY.exec(line) ?? [];

            if (before !== undefined && after !== undefined) {
                yield { after, before, did };
            }
        }
    } finally {
        await handle?.close();
    }
};

/** The commits that were made in this worktree, by its own log, oldest first. One that was amended since is replaced by what it became. */
export const madeHere = async (log: string): Promise<Set<string>> => {
    const made = new Set<string>();

    try {
        for await (const { after, before, did } of entriesOf(log)) {
            // The first entry of a worktree says nothing of the commit it was made on.
            const isStart = did === "" && NO_COMMIT.test(before);

            if (did.startsWith(AMENDED)) {
                made.delete(before);
            }

            if (!isStart && !REBASED.test(did) && !MOVED.test(did)) {
                made.add(after);
            }
        }
    } catch (error) {
        // The person's git keeps no logs: nothing but the branches remembers any commit.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new WorktreeSaveRefused(SAVE_PHRASES.other);
        }
    }

    return made;
};

/** Every commit the worktree was ever at, by its own log. None where git keeps no log. */
export const everAt = async (log: string): Promise<Set<string>> => {
    const commits = new Set<string>();

    try {
        for await (const { after } of entriesOf(log)) {
            commits.add(after);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new WorktreeSaveRefused(SAVE_PHRASES.other);
        }
    }

    return commits;
};

/** The files under the folder of the branches' logs; none where git keeps no logs. */
const logsIn = async (folder: string): Promise<string[]> => {
    try {
        const entries = await readdir(folder, { recursive: true, withFileTypes: true });

        return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    } catch {
        return [];
    }
};

/**
 * The commits the logs of the branches remember, as far as they are read in time. What is missed is only a commit that is named although a log holds it, and the
 * person can still put a branch on it.
 */
const rememberedByBranches = async (folder: string): Promise<Set<string>> => {
    const remembered = new Set<string>();
    const deadline = Date.now() + BRANCH_LOGS_MS;
    const isEnough = (): boolean => Date.now() > deadline || remembered.size >= BRANCH_LOGS_COMMITS;

    const files = await logsIn(folder);

    for (const file of files) {
        try {
            // eslint-disable-next-line no-await-in-loop -- one file at a time: they may be long
            for await (const { after } of entriesOf(file)) {
                if (isEnough()) {
                    return remembered;
                }

                remembered.add(after);
            }
        } catch {
            // This one cannot be read; the others still can.
        }
    }

    return remembered;
};

/**
 * A commit that was made here and that only this worktree still remembers: its own log of where it was (`HEAD`'s reflog, deleted with it) holds it, and no branch,
 * no tag, no remote and no branch's log does. Made on no branch, for example, before the agent went back to one. `undefined` when there is none.
 *
 * What a rebase wrote on its way, and commits that came from elsewhere, are in the same log and are no work of their own. The logs are read here and not by git, which
 * would wait for a pipe, stop at a commit that was cleaned up, or answer more than is kept of an answer: `requireRepo` has refused a repository that keeps them in
 * any other way than as files (`extensions.refStorage`).
 */
export const looseCommit = async (request: Pick<SaveRequest, "folderPath" | "worktreePath">, git: Git = runGitCommand): Promise<string | undefined> => {
    const { pathOf, run } = await readerIn(request, git);
    const made = await madeHere(await pathOf("logs/HEAD"));

    if (made.size === 0) {
        return undefined;
    }

    /** The newest of them that neither these nor any branch, tag or remote leads to. */
    const newestBeside = async (held: Iterable<string>): Promise<string | undefined> => {
        const lines = [...[...made].toReversed(), ...Array.from(held, (commit) => `^${commit}`)];
        // The last one first, and none before one that leads to it: a branch on it holds the others too. A log can name commits that were cleaned up since.
        const found = await run(["rev-list", "--topo-order", "--max-count=1", "--ignore-missing", "--stdin", "--not", "--branches", "--tags", "--remotes"], {
            input: `${lines.join("\n")}\n`,
        });

        if (found.code !== 0) {
            throw new WorktreeSaveRefused(SAVE_PHRASES.other);
        }

        return found.stdout.trim() || undefined;
    };

    const isOnNoBranch = (await newestBeside([])) !== undefined;

    return isOnNoBranch ? await newestBeside(await rememberedByBranches(await pathOf("logs/refs/heads"))) : undefined;
};
