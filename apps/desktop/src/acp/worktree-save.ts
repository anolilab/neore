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
    nothing: "Nothing could be committed: what is left is only files that git ignores, which are never committed.",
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

/** An object id as git prints it (SHA-1 or SHA-256). */
const OBJECT_ID = /^[\da-f]{40}(?:[\da-f]{24})?$/u;

type Run = (args: ReadonlyArray<string>, options?: { untilDeadline?: boolean }) => Promise<GitResult>;

/** The branch is the worktree's own, everything git does not ignore is staged, and the commit is made with the repository's hooks. */
const stageAndCommit = async (run: Run, branch: string, staging: (originalIndex: string) => void): Promise<void> => {
    const head = await run(["symbolic-ref", "-q", "HEAD"]);

    if (head.code !== 0 || !head.stdout.startsWith("refs/heads/")) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.detached);
    }

    if (head.stdout.trim() !== `refs/heads/${branch}`) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.elsewhere);
    }

    // The index as the person left it, as a tree: what a failed commit puts back. A plain reset cannot, when part of a file was staged and the file was edited again.
    const original = await run(["write-tree"]);
    const tree = original.stdout.trim();

    if (original.code !== 0 || !OBJECT_ID.test(tree)) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    staging(tree);

    // Tracked changes, deletions and new files; what a `.gitignore` names is left where it is. Literal pathspecs, so `.` is this folder.
    const added = await run(["add", "-A", "--", "."], { untilDeadline: true });

    if (added.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    // 0: nothing is staged (only ignored files are left); 1: something is.
    const staged = await run(["diff", "--cached", "--quiet", "--ignore-submodules=all"]);

    if (staged.code === 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.nothing);
    }

    if (staged.code !== 1) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    // Hooks and signing run as the person's git has them: `--no-verify` is never passed.
    const committed = await run(["commit", "-m", SAVE_MESSAGE], { untilDeadline: true });

    if (committed.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.commit_failed);
    }
};

/**
 * Commits everything git sees changed or new in the worktree, on the branch it is on, and nothing more: no push, no new branch, no force. It is an
 * ordinary commit, so the repository's own commit hooks and signing run (`--no-verify` is never passed): the person asked for it in the window,
 * and a hook that refuses stops it with the files where they were, and with the index exactly as it was when it started: what the person had staged
 * (even part of a file that was edited again) stays staged, and what this call staged is taken out again. Files git ignores are not committed and stay; the worktree is judged again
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

    // The index as it was before `add` ran, as a tree; set only once `write-tree` has answered, so a failure before it has nothing to put back.
    let originalIndex: string | undefined;

    try {
        await requireRepo(run, folder, approved);
        await stageAndCommit(run, request.branch, (tree) => {
            originalIndex = tree;
        });
    } catch (error) {
        if (originalIndex !== undefined) {
            // Outside the deadline and the cancel, as the commit's own clean-up is: a failure leaves the files staged, and says so nowhere.
            try {
                await git([...SAFE_FLAGS, "read-tree", originalIndex], { cwd: folder, env, timeoutMs: STEP_TIMEOUT_MS });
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

/**
 * The branch the worktree is on and its commit, to tell the person where the work is before the folder goes. Read under the same checks as the commit.
 * Refuses a worktree on no branch, and one git cannot say it of.
 */
export const headOf = async ({ folderPath, worktreePath }: Pick<SaveRequest, "folderPath" | "worktreePath">, git: Git = runGitCommand): Promise<WorktreeHead> => {
    const env = isolatedGitEnvironment(process.env, process.platform);
    const approved = await realpathOrEmpty(folderPath);
    const folder = await realpathOrEmpty(worktreePath);

    if (approved === "" || folder === "") {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    const run = async (args: ReadonlyArray<string>) => await git([...SAFE_FLAGS, ...args], { cwd: folder, env, timeoutMs: STEP_TIMEOUT_MS });

    await requireRepo(run, folder, approved);

    const head = await run(["symbolic-ref", "-q", "HEAD"]);
    const branch = head.stdout.trim().replace(BRANCH_REF, "");

    if (head.code !== 0 || !BRANCH_REF.test(head.stdout)) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.detached);
    }

    // The person could not be told where the work is.
    if (Buffer.byteLength(branch) > BRANCH_MAX_BYTES) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.elsewhere);
    }

    const tip = await run(["rev-parse", "--verify", "HEAD^{commit}"]);
    const commit = tip.stdout.trim();

    if (tip.code !== 0 || !OBJECT_ID.test(commit)) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    return { branch, commit };
};
