import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Git, GitResult } from "./commit";
import {
    CANCELLED,
    COMMIT_TIMEOUT_MS,
    GIT_MISSING,
    isApprovedFolder,
    isolatedGitEnvironment,
    NOT_A_REPOSITORY,
    realpathOrEmpty,
    requireRepo,
    runGitCommand,
    SAFE_FLAGS,
    SETTINGS_REFUSED,
    TIMED_OUT,
} from "./commit";

/** What a person is told when the commit did not happen. Fixed phrases: nothing of git's own output or any path. */
export const SAVE_PHRASES = {
    commit_failed: "The commit was refused (a hook or signing may have stopped it), so nothing was removed.",
    detached: "That worktree is on no branch, so there is nothing to commit to.",
    elsewhere: "That worktree is on another branch than the one this thread works on, so nothing was committed.",
    other: "The commit could not be made, so nothing was removed.",
} as const;

/** The refusals of `commit.ts` that say something the person can act on, and are fixed text. */
const SHOWN: ReadonlySet<string> = new Set([CANCELLED, GIT_MISSING, NOT_A_REPOSITORY, SETTINGS_REFUSED, TIMED_OUT]);

/** The commit was not made; `message` is one of the fixed phrases above or of `commit.ts`, and `reason` which of the ones above (`other` for the rest). */
export class WorktreeSaveRefused extends Error {
    public readonly reason: keyof typeof SAVE_PHRASES;

    public constructor(message: string) {
        super(message);
        this.name = "WorktreeSaveRefused";
        this.reason = (Object.keys(SAVE_PHRASES) as (keyof typeof SAVE_PHRASES)[]).find((key) => SAVE_PHRASES[key] === message) ?? "other";
    }
}

/** Where the work of a worktree is: the branch it is on, and that branch's commit. */
export interface WorktreeHead {
    branch: string;
    commit: string;
}

/** The message of the commit: it says what it is, in words that need no thread. */
export const SAVE_MESSAGE = "Save the work in progress of this worktree";

export interface SaveRequest {
    /** The branch the worktree was made on, as the core lists it: the commit goes there and nowhere else. */
    branch: string;
    /** The shared folder, from the person's approval: the repository the worktree belongs to. */
    folderPath: string;
    signal?: AbortSignal;
    /** The registered worktree's path, from the core. */
    worktreePath: string;
}

const STEP_TIMEOUT_MS = 90_000;

/** The longest branch name the core signs in an answer (`BRANCH_MAX_BYTES` in `acp_worktree.rs`). */
const BRANCH_MAX_BYTES = 100;

const BRANCH_REF = /^refs\/heads\//u;
const LINE_END = /\r?\n$/u;

/** An object id as git prints it (SHA-1 or SHA-256). */
const OBJECT_ID = /^[\da-f]{40}(?:[\da-f]{24})?$/u;

type Run = (args: ReadonlyArray<string>, options?: { untilDeadline?: boolean }) => Promise<GitResult>;

/** The files a commit is made of are flushed to the disk before it counts: the folder, the only other copy, may be deleted next. */
const FLUSHED = ["-c", "core.fsync=all"];

/**
 * Keeps the index file as it is, byte by byte, and gives back what puts it there again. A tree of it (`write-tree`) would lose what it says beside its files: the
 * marks that hide one from git (skip-worktree, assume-unchanged), whose content the next `add` would then commit.
 */
const keepIndex = async (file: string): Promise<() => Promise<void>> => {
    const found = await lstat(file);

    // It lies where an agent can write: a link or a pipe is not read, and nothing is written through one.
    if (!found.isFile()) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    const bytes = await readFile(file);

    return async () => {
        const beside = `${file}.neore-${randomUUID()}`;

        try {
            await writeFile(beside, bytes, { flag: "wx", mode: found.mode });
            // Its own time, never a later one: git looks again at each file that changed since, and a newer index would hide an edit made in between.
            await utimes(beside, found.atimeMs / 1000, Math.floor(found.mtimeMs) / 1000);
            await rename(beside, file);
        } catch (error) {
            await rm(beside, { force: true });

            throw error;
        }
    };
};

/**
 * The branch is the worktree's own, everything git does not ignore is staged, and the commit is made with the repository's hooks. Where staging it all leaves
 * nothing to commit (a file was staged and deleted again, or the commit was made before and the index was not brought up to it), the index stays as `add` made
 * it, and the caller's next look says what the folder still holds.
 */
const stageAndCommit = async (run: Run, folder: string, branch: string, staging: (putBack: () => Promise<void>) => void): Promise<void> => {
    const head = await run(["symbolic-ref", "-q", "HEAD"]);

    if (head.code !== 0 || !BRANCH_REF.test(head.stdout)) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.detached);
    }

    if (head.stdout.trim() !== `refs/heads/${branch}`) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.elsewhere);
    }

    const index = await run(["rev-parse", "--git-path", "index"]);

    if (index.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    const file = path.resolve(folder, index.stdout.replace(LINE_END, ""));

    staging(await keepIndex(file));

    // Tracked changes, deletions and new files; what a `.gitignore` names is left where it is. Literal pathspecs, so `.` is this folder.
    const added = await run([...FLUSHED, "add", "-A", "--", "."], { untilDeadline: true });

    if (added.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    // 0: nothing is staged; 1: something is.
    const staged = await run(["diff", "--cached", "--quiet", "--ignore-submodules=all"]);

    if (staged.code === 0) {
        return;
    }

    if (staged.code !== 1) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    // Hooks and signing run as the person's git has them: `--no-verify` is never passed.
    const committed = await run([...FLUSHED, "commit", "-m", SAVE_MESSAGE], { untilDeadline: true });

    if (committed.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.commit_failed);
    }
};

/** The commit the worktree is on; `undefined` when git cannot say it. */
const tipOf = async (run: (args: ReadonlyArray<string>) => Promise<GitResult>): Promise<string | undefined> => {
    const tip = await run(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    const commit = tip.stdout.trim();

    return tip.code === 0 && OBJECT_ID.test(commit) ? commit : undefined;
};

/**
 * Commits everything git sees changed or new in the worktree, on the branch it is on, and nothing more: no push, no new branch, no force. It is an
 * ordinary commit, so the repository's own commit hooks and signing run (`--no-verify` is never passed): the person asked for it in the window,
 * and a hook that refuses stops it with the files where they were, and with the index exactly as it was when it started: what the person had staged
 * (even part of a file that was edited again) stays staged, what they hid from git stays hidden, and what this call staged is taken out again. A stop that comes
 * after the commit was made (while a hook of its end runs) leaves the index of that commit. Files git ignores are not committed and stay; the worktree is judged again
 * afterwards by the caller, and kept if they are still there. The repository is held to the same checks as a commit from a chat
 * (`commit.ts#requireRepo`): the worktree is the linked one of this folder and its own git settings are plain.
 */
export const saveWork = async (request: SaveRequest, git: Git = runGitCommand, now: () => number = Date.now): Promise<void> => {
    const deadline = now() + COMMIT_TIMEOUT_MS;
    const env = isolatedGitEnvironment(process.env, process.platform);
    const approved = await realpathOrEmpty(request.folderPath);
    const folder = await realpathOrEmpty(request.worktreePath);

    if (
        approved === "" ||
        folder === "" ||
        !isApprovedFolder(approved, request.folderPath, process.platform) ||
        !isApprovedFolder(folder, request.worktreePath, process.platform)
    ) {
        throw new WorktreeSaveRefused(NOT_A_REPOSITORY);
    }

    const run = async (args: ReadonlyArray<string>, { untilDeadline = false } = {}) => {
        const remaining = deadline - now();

        if (remaining <= 0) {
            throw new Error(TIMED_OUT);
        }

        if (request.signal?.aborted === true) {
            throw new Error(CANCELLED);
        }

        return await git([...SAFE_FLAGS, ...args], {
            cwd: folder,
            env,
            keepsEnd: untilDeadline,
            signal: request.signal,
            timeoutMs: untilDeadline ? remaining : Math.min(STEP_TIMEOUT_MS, remaining),
        });
    };

    // Set only once the index was kept, so a failure before it has nothing to put back.
    let putBack: (() => Promise<void>) | undefined;
    let before: string | undefined;

    try {
        await requireRepo(run, folder, approved);
        before = await tipOf(run);
        await stageAndCommit(run, folder, request.branch, (restore) => {
            putBack = restore;
        });
    } catch (error) {
        if (putBack !== undefined) {
            // Outside the deadline and the cancel, as the commit's own clean-up is: a failure leaves the files staged, and says so nowhere.
            try {
                const after = await tipOf(async (args) => await git([...SAFE_FLAGS, ...args], { cwd: folder, env, timeoutMs: STEP_TIMEOUT_MS }));

                if (after === before) {
                    await putBack();
                }
            } catch {
                // The next commit from a chat is refused as one with other files staged, and the person is told so.
            }
        }

        if (error instanceof WorktreeSaveRefused) {
            throw error;
        }

        throw new WorktreeSaveRefused(error instanceof Error && SHOWN.has(error.message) ? error.message : SAVE_PHRASES.other);
    }
};

/** Steps that read the worktree, under the same checks as the commit. */
const readerIn = async ({ folderPath, worktreePath }: Pick<SaveRequest, "folderPath" | "worktreePath">, git: Git) => {
    const env = isolatedGitEnvironment(process.env, process.platform);
    const approved = await realpathOrEmpty(folderPath);
    const folder = await realpathOrEmpty(worktreePath);

    if (approved === "" || folder === "") {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    const run = async (args: ReadonlyArray<string>, { input }: { input?: string; untilDeadline?: boolean } = {}) =>
        await git([...SAFE_FLAGS, ...args], { cwd: folder, env, ...(input !== undefined && { input }), timeoutMs: STEP_TIMEOUT_MS });

    await requireRepo(run, folder, approved);

    return run;
};

/**
 * The branch the worktree is on and its commit, to tell the person where the work is before the folder goes. Refuses a worktree on no branch, and one git cannot
 * say it of.
 */
export const headOf = async (request: Pick<SaveRequest, "folderPath" | "worktreePath">, git: Git = runGitCommand): Promise<WorktreeHead> => {
    const run = await readerIn(request, git);
    const head = await run(["symbolic-ref", "-q", "HEAD"]);
    const branch = head.stdout.trim().replace(BRANCH_REF, "");

    if (head.code !== 0 || !BRANCH_REF.test(head.stdout)) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.detached);
    }

    // The person could not be told where the work is.
    if (Buffer.byteLength(branch) > BRANCH_MAX_BYTES) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.elsewhere);
    }

    const commit = await tipOf(run);

    if (commit === undefined) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    return { branch, commit };
};

const linesOf = (output: string): string[] => output.split("\n").filter((line) => line !== "");

/**
 * Whether a commit was made here that only this worktree still remembers: its own log of where it was (`HEAD`'s reflog, deleted with it) holds it, and no branch,
 * no tag, no remote and no branch's log does. Made on no branch, for example, before the agent went back to one. An amended or rebased commit is held by the log
 * of its branch and does not count.
 */
export const hasLooseCommits = async (request: Pick<SaveRequest, "folderPath" | "worktreePath">, git: Git = runGitCommand): Promise<boolean> => {
    const run = await readerIn(request, git);
    const visited = await run(["rev-list", "--walk-reflogs", "HEAD", "--"]);
    const onBranches = await run(["rev-list", "--walk-reflogs", "--branches", "--"]);

    if (visited.code !== 0 || onBranches.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    const commits = [...new Set(linesOf(visited.stdout)), ...Array.from(new Set(linesOf(onBranches.stdout)), (commit) => `^${commit}`)];
    // A log can name commits that were cleaned up since.
    const loose = await run(["rev-list", "--max-count=1", "--ignore-missing", "--stdin", "--not", "--branches", "--tags", "--remotes"], {
        input: `${commits.join("\n")}\n`,
    });

    if (loose.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    return loose.stdout.trim() !== "";
};
