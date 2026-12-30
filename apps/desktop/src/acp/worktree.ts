/**
 * The git worktree engine: gives one thread its own checkout of a repository the person shared, on its own branch, and takes it away again
 * when nothing in it would be lost.
 *
 * Every function takes the shared folder and the worktree's id, never a path: the path is made here, as
 * `<parent of the folder>/<folder name>.neore-worktrees/<id>`, so nothing signed, typed or read from a repository can steer where this code
 * creates or removes a folder. That container lies outside every grant, so it is made with an exclusive `mkdir`, its device and inode are
 * handed back, and a later call must pass them again: a container that is a link, or a different folder from the recorded one, is refused.
 *
 * git runs through the one runner the commit uses (`commit.ts`), in the environment `isolatedGitEnvironment` builds, with hooks and the
 * file-system monitor off (`HOOKS_OFF`: the hook files and the events these steps can fire), every protocol but https off, and the repository's own config held to the allowlist of `settingsArePlain`.
 * Large-file filters are not run (`GIT_LFS_SKIP_SMUDGE`), submodules are not initialised or looked into, and nothing from the person's folder is
 * copied or run by this module. A start runs the new checkout's `.neore/setup` afterwards, only once the person approved it (`setup/`).
 * Every refusal is a fixed phrase: no path and no git line leaves this module, because the phrase may be stored by the backend.
 *
 * A worktree is removed only when it is clean: nothing tracked changed, no untracked file, no ignored file with content outside a folder that a tool
 * makes again (`worktree-contents.ts`), no repository of its own, no merge, rebase or cherry-pick under way, no commit that only this worktree's HEAD holds, and nothing git is told not to report (a file marked skip-worktree or
 * assume-unchanged, a folder where a submodule would be). Anything git cannot say for sure counts as not clean. The branch is never deleted. A stash is not looked at (it is
 * shared by every worktree of the repository), and neither is whether the branch was merged.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, statfs, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { BaseFetch } from "./base/note";
import { startNote } from "./base/note";
import type { StartBranch } from "./commands";
import type { Git, GitResult } from "./commit";
import { CANCELLED, GIT_MISSING, isApprovedFolder, isolatedGitEnvironment, realpathOrEmpty, requireRepo, runGitCommand, SAFE_FLAGS, SETTINGS_REFUSED, TIMED_OUT } from "./commit";
import { settingsArePlain, withoutConfigHooks } from "./git-env";
import { normalisedRemote } from "./handoff/remote";
import { isBeingDeleted, isWorkedIn } from "./working-folders";
import type { LookReason } from "./worktree-contents";
import { LookEnded, lookThrough } from "./worktree-contents";

/**
 * Hooks off for the steps of the worktree engine: `core.hooksPath=` for the hook files, and the switch of each event a step of ours can fire for
 * the `hook.<name>.command` entries a global config may hold. Git 2.54 has such hooks and ignores that switch, so a step also runs in the environment
 * `quietEnvironment` gives. A hook of another event is not covered by the switch: none of these steps fires one.
 */
export const HOOKS_OFF = ["-c", "core.hooksPath=", ...["post-checkout", "post-index-change", "reference-transaction"].flatMap((event) => ["-c", `hook.${event}.enabled=false`])];

/** `env` for the steps in `cwd` with the hooks of the person's config off (`withoutConfigHooks`), read once, at the first step. */
export const quietEnvironment = (git: Git, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): (() => Promise<NodeJS.ProcessEnv>) => {
    let quiet: Promise<NodeJS.ProcessEnv> | undefined;

    return async () => {
        quiet ??= withoutConfigHooks(env, async (args) => {
            const listed = await git(args, { cwd, env, signal, timeoutMs: STEP_TIMEOUT_MS });

            if (listed.code !== 0) {
                throw new Error("git could not list its settings");
            }

            return listed.stdout;
        });

        return await quiet;
    };
};

/** What a folder may hold and how long a step may take; the numbers are provisional, so a caller can narrow them in a test. */
export interface WorktreeLimits {
    /** The longest `git worktree add` may take: a checkout of a large repository. */
    addTimeoutMs: number;
    /** The most files and folders a look goes through; a worktree with more reads as one that could not be checked. */
    entries: number;
    /** The most worktrees one folder may have alive. */
    maxLive: number;
    /** The least free space left on the volume, in bytes. */
    minFreeBytes: number;
    /** The most output of `git status` and `git ls-tree` read; a longer one reads as a failed step, never as an empty one. */
    outputBytes: number;
    /** The longest `git worktree remove` may take: installed packages can be hundreds of thousands of files, and a git that is stopped leaves the rest of them. */
    removeTimeoutMs: number;
    /** The longest a worktree's path may be on Windows, which the checkout's own files are added to. */
    windowsPathMax: number;
}

export const WORKTREE_LIMITS: WorktreeLimits = {
    addTimeoutMs: 5 * 60_000,
    entries: 2_000_000,
    maxLive: 10,
    minFreeBytes: 2 * 1024 ** 3,
    outputBytes: 64 * 1024 * 1024,
    removeTimeoutMs: 30 * 60_000,
    windowsPathMax: 200,
};

/** The free space needed beside the repository's tracked files, as a multiple of their size. */
const SIZE_MULTIPLE = 2;
const STEP_TIMEOUT_MS = 90_000;
const STATUS_TIMEOUT_MS = 3 * 60_000;
/** The most branch names tried: the plain one, then `-2` to `-9`. */
const MAX_ATTEMPTS = 9;
const PREFIX_MAX_BYTES = 40;

export const DEFAULT_BRANCH_PREFIX = "neore/";
const CONTAINER_SUFFIX = ".neore-worktrees";

const ID = /^[0-9a-f]{8}$/u;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const CONTROL_OR_SPACE = /[\s\p{Cc}\\]/u;
const REFUSED_CODES = new Set(["EACCES", "EPERM", "EROFS"]);
const LFS_FILTER_LINE = /\bfilter=lfs\b/u;
const NEWLINE_END = /\n$/u;
const HEADS = "refs/heads/";

/** Every way this module refuses, each with the one phrase that leaves the computer. */
export const WORKTREE_PHRASES = {
    already_exists: "a worktree folder with this name already exists",
    branch_in_use: "this thread's branch is checked out in another folder",
    branch_taken: "no free branch name was left for this worktree",
    cancelled: "the worktree step was cancelled",
    container_failed: "the folder for worktrees could not be made",
    container_foreign: "the folder for worktrees is not one this app made",
    folder_not_approved: "the shared folder is not available on this computer",
    git_failed: "git could not make or read the worktree",
    git_missing: GIT_MISSING,
    invalid_id: "the worktree id is not one this app makes",
    invalid_prefix: "the branch prefix is not one this app can use",
    low_disk_space: "there is not enough free disk space for another worktree",
    no_repository: "that folder is not a git repository with a commit",
    not_a_worktree: "that folder is not a worktree of this repository",
    not_plain_repository: "that folder is not the top of a plain git repository",
    parent_not_writable: "the folder next to the repository is not writable",
    path_too_long: "the worktree's path would be too long",
    remove_failed: "git could not remove the worktree",
    set_aside: "a second folder of this worktree, ending in .undo, is beside it and holds work",
    settings_refused: SETTINGS_REFUSED,
    size_unknown: "the size of the repository could not be read",
    timed_out: TIMED_OUT,
    too_many: "this folder already has as many worktrees as this app keeps",
} as const;

export type WorktreeReason = keyof typeof WORKTREE_PHRASES;

/** A refusal with a fixed phrase for a message. */
export class WorktreeRefused extends Error {
    public readonly reason: WorktreeReason;

    public constructor(reason: WorktreeReason) {
        super(WORKTREE_PHRASES[reason]);
        this.name = "WorktreeRefused";
        this.reason = reason;
    }
}

/** Things worth telling the person when a worktree was made. */
export const WORKTREE_NOTICES = {
    large_files_skipped: "large files are left as pointers in the worktree",
    parent_has_changes: "the folder has changes that are not in the worktree",
    submodules_not_initialised: "submodules are not set up in the worktree",
} as const;

export type WorktreeNotice = keyof typeof WORKTREE_NOTICES;

/** The device and inode of the container folder, as decimal text: what the registry keeps to know the folder is still the one this app made. */
export interface ContainerIdentity {
    dev: string;
    ino: string;
}

export interface WorktreeDependencies {
    /** Free bytes on the volume of a folder; tests swap it. */
    freeBytes?: (directory: string) => Promise<number>;
    git?: Git;
    limits?: Partial<WorktreeLimits>;
    platform?: NodeJS.Platform;
}

interface Context {
    env: NodeJS.ProcessEnv;
    freeBytes: (directory: string) => Promise<number>;
    git: Git;
    limits: WorktreeLimits;
    platform: NodeJS.Platform;
}

const contextOf = (dependencies: WorktreeDependencies): Context => {
    const platform = dependencies.platform ?? process.platform;

    return {
        // The environment is the real system's, whatever `platform` a test pretends for the path rules.
        env: isolatedGitEnvironment(process.env, process.platform),
        freeBytes:
            dependencies.freeBytes ??
            (async (directory) => {
                const { bavail, bsize } = await statfs(directory);

                return Number(bavail) * Number(bsize);
            }),
        git: dependencies.git ?? runGitCommand,
        limits: { ...WORKTREE_LIMITS, ...dependencies.limits },
        platform,
    };
};

/** The id every worktree of a thread carries: 8 lower-case hex digits. */
export const isWorktreeId = (value: string): boolean => ID.test(value);

/** The container folder next to the repository. */
export const containerPath = (folderPath: string): string => path.join(path.dirname(folderPath), `${path.basename(folderPath)}${CONTAINER_SUFFIX}`);

/** Where the worktree of this id lives. Made, never read: nothing outside this module names a worktree path. */
export const worktreePath = (folderPath: string, id: string): string => {
    if (!isWorktreeId(id)) {
        throw new WorktreeRefused("invalid_id");
    }

    return path.join(containerPath(folderPath), id);
};

/** The prefix with exactly one trailing slash, or a refusal when it cannot start a branch name. */
const normalisedPrefix = (prefix: string): string => {
    let end = prefix.length;

    while (end > 0 && prefix[end - 1] === "/") {
        end -= 1;
    }

    const stripped = prefix.slice(0, end);

    if (stripped === "" || stripped.startsWith("-") || Buffer.byteLength(stripped) > PREFIX_MAX_BYTES || CONTROL_OR_SPACE.test(stripped) || stripped.includes("//")) {
        throw new WorktreeRefused("invalid_prefix");
    }

    return `${stripped}/`;
};

/** The branch of a worktree: the prefix, the id, and `-2` to `-9` when the plain name is taken by another ref. */
export const branchName = (prefix: string, id: string, attempt = 1): string => {
    if (!isWorktreeId(id)) {
        throw new WorktreeRefused("invalid_id");
    }

    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > MAX_ATTEMPTS) {
        throw new WorktreeRefused("branch_taken");
    }

    return `${normalisedPrefix(prefix)}${id}${attempt === 1 ? "" : `-${attempt}`}`;
};

const REFUSALS = new Map<string, WorktreeReason>([
    [CANCELLED, "cancelled"],
    [GIT_MISSING, "git_missing"],
    [TIMED_OUT, "timed_out"],
]);

/** Runs git in a folder; a missing git, a deadline and a cancel become their phrases, and anything else git threw is a failed step. */
type Step = (args: ReadonlyArray<string>, options?: { maxOutputBytes?: number; timeoutMs?: number }) => Promise<GitResult>;
/** A step for the reads shared with others, whose own steps take other options. */
type Read = (args: ReadonlyArray<string>) => Promise<GitResult>;

const stepIn = (cwd: string, context: Context, signal: AbortSignal | undefined): Step => {
    const quiet = quietEnvironment(context.git, cwd, context.env, signal);

    return async (args, { maxOutputBytes, timeoutMs = STEP_TIMEOUT_MS } = {}) => {
        if (signal?.aborted === true) {
            throw new WorktreeRefused("cancelled");
        }

        try {
            // Hooks are off for every step (`HOOKS_OFF`), and a status read takes no lock that could race the agent's own git.
            return await context.git([...SAFE_FLAGS, ...HOOKS_OFF, "--no-optional-locks", ...args], { cwd, env: await quiet(), maxOutputBytes, signal, timeoutMs });
        } catch (error) {
            throw new WorktreeRefused(REFUSALS.get(error instanceof Error ? error.message : "") ?? "git_failed");
        }
    };
};

const trimmed = (output: string): string => output.replace(NEWLINE_END, "");

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

const exists = async (target: Buffer | string): Promise<boolean> => {
    try {
        await lstat(target);

        return true;
    } catch (error) {
        if (isMissing(error)) {
            return false;
        }

        throw error;
    }
};

/** The shared folder as the approval holds it: its canonical path, which must still be that path. */
export const approvedFolder = async (folderPath: string, platform: NodeJS.Platform): Promise<string> => {
    const resolved = await realpathOrEmpty(folderPath);

    if (resolved === "" || !path.isAbsolute(folderPath) || !isApprovedFolder(resolved, folderPath, platform) || path.basename(resolved) === "") {
        throw new WorktreeRefused("folder_not_approved");
    }

    return resolved;
};

/** The container's device and inode, read without following a link; a link, a file or a folder that is not the same one twice is refused. */
const identityOf = async (container: string): Promise<ContainerIdentity> => {
    try {
        const found = await lstat(container, { bigint: true });

        if (found.isSymbolicLink() || !found.isDirectory()) {
            throw new WorktreeRefused("container_foreign");
        }

        // Where the system has `O_NOFOLLOW`, the folder is opened that way too, so a link swapped in after the first read is not followed.
        if (constants.O_NOFOLLOW !== undefined && constants.O_NOFOLLOW !== 0) {
            // eslint-disable-next-line no-bitwise -- open flags are combined with `|`
            const handle = await open(container, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

            try {
                const opened = await handle.stat({ bigint: true });

                if (opened.dev !== found.dev || opened.ino !== found.ino) {
                    throw new WorktreeRefused("container_foreign");
                }
            } finally {
                await handle.close();
            }
        }

        // A file system that reports no inode number cannot tell two folders apart, so it cannot vouch for this one.
        if (found.ino === 0n) {
            throw new WorktreeRefused("container_failed");
        }

        return { dev: found.dev.toString(), ino: found.ino.toString() };
    } catch (error) {
        throw error instanceof WorktreeRefused ? error : new WorktreeRefused("container_foreign");
    }
};

const sameIdentity = (left: ContainerIdentity, right: ContainerIdentity): boolean => left.dev === right.dev && left.ino === right.ino;

interface Container {
    created: boolean;
    identity: ContainerIdentity;
}

/**
 * Makes the container, or accepts the one this app made before. An existing folder is accepted only with the recorded identity: one that
 * nobody recorded was not made here, and nothing is created inside it.
 */
const ensureContainer = async (container: string, recorded: ContainerIdentity | undefined): Promise<Container> => {
    try {
        await mkdir(container);
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (code !== "EEXIST") {
            throw new WorktreeRefused(REFUSED_CODES.has(code ?? "") ? "parent_not_writable" : "container_failed");
        }

        const identity = await identityOf(container);

        if (recorded === undefined || !sameIdentity(identity, recorded)) {
            throw new WorktreeRefused("container_foreign");
        }

        return { created: false, identity };
    }

    return { created: true, identity: await identityOf(container) };
};

/**
 * Takes the container of a repository's worktrees away once its last worktree is gone, when it is empty and still the folder this app made (the
 * identity the registry held). The registry forgets that identity with its last entry, and an existing folder is accepted only with one, so a
 * container left behind would refuse the repository's next worktree. A folder with anything in it, a link, or another folder stays as it is.
 * The caller decides that no other worktree of the repository is registered, and holds the repository's lock (`worktree-locks.ts`): a start that
 * is creating a worktree in the container must not meet this.
 */
export const dropEmptyContainer = async (folderPath: string, recorded: ContainerIdentity): Promise<void> => {
    const container = containerPath(folderPath);

    try {
        if (sameIdentity(await identityOf(container), recorded)) {
            await rmdir(container);
        }
    } catch {
        // Not empty, already gone, or not the one this app made: it stays.
    }
};

const isWritable = async (directory: string): Promise<boolean> => {
    try {
        await access(directory, constants.W_OK);

        return true;
    } catch {
        return false;
    }
};

/** The sum of the sizes of the files in the last commit, or `undefined` when git could not say (a listing past the limit included). */
const trackedBytes = async (step: Step, limits: WorktreeLimits): Promise<number | undefined> => {
    const listing = await step(["ls-tree", "-r", "-l", "-z", "HEAD"], { maxOutputBytes: limits.outputBytes });

    if (listing.code !== 0) {
        return undefined;
    }

    let total = 0;

    for (const record of listing.stdout.split("\0")) {
        // `<mode> <type> <object> <size>\t<name>`: the size is the last field before the tab, and `-` for a submodule.
        const size = Number(record.split("\t", 1)[0]?.split(" ").at(-1));

        total += Number.isFinite(size) ? size : 0;
    }

    return total;
};

const refExists = async (step: Step, branch: string): Promise<boolean> => {
    const found = await step(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);

    return found.code === 0;
};

/** Whether git lists this branch as checked out in a worktree whose folder is still there, the parent's own included. */
const isCheckedOut = async (step: Step, branch: string): Promise<boolean> => {
    const listing = await step(["worktree", "list", "--porcelain", "-z"]);

    if (listing.code !== 0) {
        throw new WorktreeRefused("git_failed");
    }

    // Records are separated by an empty field; one whose folder is gone carries a `prunable` field and holds nothing.
    return listing.stdout.split("\0\0").some((record) => {
        const fields = record.split("\0");

        return fields.includes(`branch refs/heads/${branch}`) && fields.every((field) => !field.startsWith("prunable"));
    });
};

const noticesFor = async (step: Step): Promise<WorktreeNotice[]> => {
    const notices: WorktreeNotice[] = [];
    // A failed read is not "nothing changed": the notice is the cautious answer.
    const changes = await step(["status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=all"]);

    if (changes.code !== 0 || changes.stdout !== "") {
        notices.push("parent_has_changes");
    }

    const modules = await step(["ls-tree", "-z", "HEAD", "--", ".gitmodules"]);

    if (modules.stdout !== "") {
        notices.push("submodules_not_initialised");
    }

    const attributes = await step(["cat-file", "blob", "HEAD:.gitattributes"]);

    if (attributes.code === 0 && LFS_FILTER_LINE.test(attributes.stdout)) {
        notices.push("large_files_skipped");
    }

    return notices;
};

export interface CreateRequest {
    /**
     * A new branch starts from the tip of this branch instead of the folder's own commit: the branch of another worktree of this folder (a fork of a
     * worktree thread starts where its source stands). Ignored when the thread's own branch comes back. It must exist, or the step is refused.
     */
    baseBranch?: string;
    /** What the fetch before this came to (`base/fetch.ts`), for a new branch. Absent, nothing was fetched and nothing is said of it. */
    baseFetch?: BaseFetch;
    /** From the registry: the identity `createWorktree` returned the first time. A container that exists without it is refused. */
    container?: ContainerIdentity;
    /** The shared folder's canonical path, from the person's approval. */
    folderPath: string;
    /** 8 lower-case hex digits: the thread's worktree id. */
    id: string;
    /** How many worktrees of this folder are alive, from the registry. */
    live: number;
    /** The branch this thread already has, when it comes back (resume after a removal): reused instead of counted as a collision. */
    ownBranch?: string;
    /** The project's branch prefix; `neore/` when absent. */
    prefix?: string;
    signal?: AbortSignal;

    /**
     * The branch new work starts from in each repository of the project. The one for this folder's own remote is taken when the folder has that
     * branch; without one the new branch starts from the folder's own commit, as it does with no list. Ignored beside `baseBranch`.
     */
    startBranches?: ReadonlyArray<StartBranch>;
}

export type CreateResult =
    | {
          base: string;
          branch: string;
          container: ContainerIdentity;
          id: string;
          notices: WorktreeNotice[];
          path: string;
          /** What to tell the chat when the new branch does not start from the newest commit there is. */
          startNote?: string;
          status: "created";
      }
    // Nothing was made and nothing is wrong: the folder is not a repository, or has no commit. The thread starts in the folder, with a notice.
      | { reason: "no_commits" | "not_a_repository"; status: "not_created" };

const refusalOfRepo = (error: unknown): WorktreeRefused => {
    if (error instanceof WorktreeRefused) {
        return error;
    }

    return new WorktreeRefused(error instanceof Error && error.message === SETTINGS_REFUSED ? "settings_refused" : "not_plain_repository");
};

interface Target {
    base: string;
    branch: string;
    isNew: boolean;
}

/** Whether a `.git` (a folder, or the file a linked worktree has) stands in the folder or in any folder above it. */
const hasGitEntry = async (folder: string): Promise<boolean> => {
    if (await exists(path.join(folder, ".git"))) {
        return true;
    }

    const parent = path.dirname(folder);

    return parent === folder ? false : await hasGitEntry(parent);
};

/** The commit a branch points at, or a refusal when git cannot say. */
const tipOf = async (step: Step, branch: string): Promise<string> => {
    const tip = await step(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);

    if (tip.code !== 0 || !COMMIT_ID.test(trimmed(tip.stdout))) {
        throw new WorktreeRefused("git_failed");
    }

    return trimmed(tip.stdout);
};

/** The commit a new branch starts from: the tip of `baseBranch` when one is named (it must be a branch name that exists), else the folder's own commit. */
const startOf = async (step: Step, baseBranch: string | undefined, head: string): Promise<string> => {
    if (baseBranch === undefined) {
        return head;
    }

    const format = await step(["check-ref-format", "--branch", baseBranch]);

    if (format.code !== 0) {
        throw new WorktreeRefused("git_failed");
    }

    return await tipOf(step, baseBranch);
};

/** The commit `ref` points at, or `undefined` when there is none. */
export const commitAt = async (step: Read, ref: string): Promise<string | undefined> => {
    const found = await step(["rev-parse", "--verify", "-q", `${ref}^0`]);
    const commit = trimmed(found.stdout);

    return found.code === 0 && COMMIT_ID.test(commit) ? commit : undefined;
};

/** The branch the project names for this folder's repository, by its own remote, or `undefined` when it names none for it. */
export const projectBranchOf = async (step: Read, startBranches: ReadonlyArray<StartBranch>): Promise<string | undefined> => {
    if (startBranches.length === 0) {
        return undefined;
    }

    const origin = await step(["config", "--get", "remote.origin.url"]);
    const remote = origin.code === 0 ? normalisedRemote(trimmed(origin.stdout)) : undefined;
    // A host that tells two paths apart by their case has the exact one listed; every other clone may spell it another way.
    const listed = remote === undefined ? undefined : startBranches.find((entry) => normalisedRemote(entry.repository)?.toLowerCase() === remote.toLowerCase());

    if (listed === undefined) {
        return undefined;
    }

    const format = await step(["check-ref-format", "--branch", listed.branch]);

    return format.code === 0 ? listed.branch : undefined;
};

/** The branch the folder is on, when `origin` has one of the same name as far as this repository knows. */
export const folderBranchOf = async (step: Read): Promise<string | undefined> => {
    // The whole name: the short one of a branch that a tag is named like is `heads/<branch>`.
    const head = await step(["symbolic-ref", "-q", "HEAD"]);
    const name = trimmed(head.stdout);

    if (head.code !== 0 || !name.startsWith(HEADS)) {
        return undefined;
    }

    const branch = name.slice(HEADS.length);
    const tracking = `refs/remotes/origin/${branch}`;
    const upstream = await step(["for-each-ref", "--format=%(upstream)", name]);

    return trimmed(upstream.stdout) === tracking || (await commitAt(step, tracking)) !== undefined ? branch : undefined;
};

const isAncestor = async (step: Read, older: string, newer: string): Promise<boolean> => {
    const found = await step(["merge-base", "--is-ancestor", older, newer]);

    return found.code === 0;
};

/**
 * The commit new work starts from instead of the folder's own, or `undefined` when it is the folder's own. The branch is the project's for this repository,
 * or, once it was fetched, the one the folder is on. The one rule for both: what the remote has of the branch is taken when it is the branch's own later
 * state, and the branch itself when it holds commits of its own, so work that was not pushed is never left out.
 */
const findNewStart = async (step: Step, { baseFetch, startBranches = [] }: CreateRequest, ownCommit: string): Promise<string | undefined> => {
    const fresh = baseFetch !== undefined && "commit" in baseFetch ? baseFetch : undefined;
    const listed = await projectBranchOf(step, startBranches);

    if (listed === undefined) {
        // The folder may be on another branch since the fetch.
        if (fresh === undefined || (await folderBranchOf(step)) !== fresh.branch) {
            return undefined;
        }

        return (await isAncestor(step, ownCommit, fresh.commit)) ? fresh.commit : undefined;
    }

    const local = await commitAt(step, `refs/heads/${listed}`);
    const fetched = fresh?.branch === listed ? fresh.commit : await commitAt(step, `refs/remotes/origin/${listed}`);

    if (local === undefined || fetched === undefined) {
        return local ?? fetched;
    }

    return (await isAncestor(step, local, fetched)) ? fetched : local;
};

/** The start as {@link findNewStart} finds it. It only ever adds a choice: a step that fails leaves the folder's own commit, and only a stop stops the start. */
const newStartOf = async (step: Step, request: CreateRequest, ownCommit: string): Promise<string | undefined> => {
    try {
        return await findNewStart(step, request, ownCommit);
    } catch (error) {
        if (error instanceof WorktreeRefused && error.reason === "cancelled") {
            throw error;
        }

        return undefined;
    }
};

/**
 * What the chat is told of the commit a new branch started from: nothing when a fetch was not tried, or when all it brought is in there. `isShort`: the
 * start was a newer commit whose files are not all here. The worktree is made by now, so a step that fails here only leaves words out.
 */
const startNoteOf = async (
    step: Step,
    baseFetch: BaseFetch | undefined,
    { base, isNew }: Pick<Target, "base" | "isNew">,
    isShort: boolean,
): Promise<{ startNote?: string }> => {
    if (baseFetch === undefined || !isNew) {
        return {};
    }

    let reason = "reason" in baseFetch ? baseFetch.reason : undefined;

    try {
        if ("commit" in baseFetch && !(await isAncestor(step, baseFetch.commit, base))) {
            reason = isShort ? "incomplete" : "diverged";
        }

        if (reason === undefined) {
            return {};
        }

        const day = await step(["-c", "log.showSignature=false", "log", "-1", "--format=%cs", base]);

        return { startNote: startNote(reason, base, day.code === 0 ? trimmed(day.stdout) : undefined) };
    } catch {
        return reason === undefined ? {} : { startNote: startNote(reason, base, undefined) };
    }
};

/**
 * The branch the worktree goes on, and the commit it starts from. This thread's own branch comes first wherever it still is, even when a
 * lower-numbered name is free again; otherwise the first free name.
 */
const chooseBranch = async (step: Step, request: CreateRequest, prefix: string, startFrom: () => Promise<string>): Promise<Target> => {
    const format = await step(["check-ref-format", "--branch", branchName(prefix, request.id)]);

    if (format.code !== 0) {
        throw new WorktreeRefused("invalid_prefix");
    }

    const names = Array.from({ length: MAX_ATTEMPTS }, (_unused, index) => branchName(prefix, request.id, index + 1));

    if (request.ownBranch !== undefined && names.includes(request.ownBranch) && (await refExists(step, request.ownBranch))) {
        return { base: await tipOf(step, request.ownBranch), branch: request.ownBranch, isNew: false };
    }

    let free: string | undefined;

    for (const branch of names) {
        // eslint-disable-next-line no-await-in-loop -- the names are tried in order, and at most nine
        if (!(await refExists(step, branch))) {
            free = branch;

            break;
        }
    }

    if (free === undefined) {
        throw new WorktreeRefused("branch_taken");
    }

    // After the loop: the base is read once, for the one name taken.
    return { base: await startFrom(), branch: free, isNew: true };
};

/** Drops git's registration of a worktree folder that is gone, this one's alone: other worktrees whose folders are away (a drive not mounted) are left registered. */
const forgetMissing = async (step: Step, folder: string): Promise<void> => {
    await step(["worktree", "remove", "--", folder]);
};

/** Removes what a failed `worktree add` left: the folder this call made, its registration, and the branch it made while it still points where it started. */
const undoAdd = async (step: Step, target: Target, folder: string, madeContainer: boolean, container: string): Promise<void> => {
    try {
        await rm(folder, { force: true, recursive: true });

        if (madeContainer) {
            await rmdir(container);
        }
    } catch {
        // The reason of the failure is the answer; a cleanup error would replace it.
    }

    try {
        await forgetMissing(step, folder);

        if (target.isNew) {
            // With the commit it was made at as the expected value, the branch is deleted only while nothing was committed on it.
            await step(["update-ref", "-d", `refs/heads/${target.branch}`, target.base]);
        }
    } catch {
        // The same: the next attempt finds the branch taken and names another.
    }
};

interface Room {
    folder: string;
    live: number;
    target: string;
}

/** The limits: how many worktrees the folder has, how long the path is, whether the parent can be written, and whether the disk has room for the checkout. */
const requireRoom = async (context: Context, step: Step, room: Room): Promise<void> => {
    const { limits } = context;

    if (room.live >= limits.maxLive) {
        throw new WorktreeRefused("too_many");
    }

    if (context.platform === "win32" && room.target.length > limits.windowsPathMax) {
        throw new WorktreeRefused("path_too_long");
    }

    const parent = path.dirname(room.folder);

    if (!(await isWritable(parent))) {
        throw new WorktreeRefused("parent_not_writable");
    }

    const size = await trackedBytes(step, limits);

    if (size === undefined) {
        throw new WorktreeRefused("size_unknown");
    }

    const free = await context.freeBytes(parent);

    if (free < limits.minFreeBytes || free < size * SIZE_MULTIPLE) {
        throw new WorktreeRefused("low_disk_space");
    }
};

/**
 * Makes the worktree of this thread: on `<prefix>/<id>` (or this thread's own branch again), at the commit {@link findNewStart} names or the
 * folder's current one, in the container beside the repository. A folder that is no repository, or has no commit, is `not_created`, not an error. Anything else that
 * stands in the way is a `WorktreeRefused`; nothing is created before every check has passed.
 */
export const createWorktree = async (request: CreateRequest, dependencies: WorktreeDependencies = {}): Promise<CreateResult> => {
    const context = contextOf(dependencies);
    const { limits } = context;
    const prefix = request.prefix ?? DEFAULT_BRANCH_PREFIX;

    // The id and the prefix are checked before anything is read.
    branchName(prefix, request.id);

    const folder = await approvedFolder(request.folderPath, context.platform);
    const step = stepIn(folder, context, request.signal);
    const top = await step(["rev-parse", "--show-toplevel"]);

    // Git could not say where a repository is. With no `.git` here or above, there is none; with one, git refused to look (a repository owned by
    // another account, a setting it cannot read), which is a refusal and not "no repository": the caller would start the thread in the folder itself.
    if (top.code !== 0) {
        if (await hasGitEntry(folder)) {
            throw new WorktreeRefused("not_plain_repository");
        }

        return { reason: "not_a_repository", status: "not_created" };
    }

    // A folder inside a larger repository is not that repository: a worktree would be of the whole of it, so none is made.
    if (!isApprovedFolder(await realpathOrEmpty(trimmed(top.stdout)), folder, context.platform)) {
        return { reason: "not_a_repository", status: "not_created" };
    }

    const head = await step(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);

    // `--verify -q` says "no such commit" with exit 1 and nothing else; any other failure is git refusing, not an empty repository.
    if (head.code > 1) {
        throw new WorktreeRefused("git_failed");
    }

    if (head.code !== 0 || !COMMIT_ID.test(trimmed(head.stdout))) {
        return { reason: "no_commits", status: "not_created" };
    }

    try {
        await requireRepo(async (args) => await step(args), folder);
    } catch (error) {
        throw refusalOfRepo(error);
    }

    const container = containerPath(folder);
    const target = path.join(container, request.id);

    await requireRoom(context, step, { folder, live: request.live, target });

    const ownCommit = trimmed(head.stdout);
    let newStart: string | undefined;
    let chosen = await chooseBranch(step, request, prefix, async () => {
        newStart = request.baseBranch === undefined ? await newStartOf(step, request, ownCommit) : undefined;

        return newStart ?? (await startOf(step, request.baseBranch, ownCommit));
    });

    if (!chosen.isNew && (await isCheckedOut(step, chosen.branch))) {
        throw new WorktreeRefused("branch_in_use");
    }

    const notices = await noticesFor(step);
    const made = await ensureContainer(container, request.container);

    // Whatever was there is not this call's to remove, so a folder already in the way is a refusal before the add, not a cleanup after it.
    if (await exists(target)) {
        throw new WorktreeRefused("already_exists");
    }

    // Flags: no hook (every step), no file-system monitor (`SAFE_FLAGS`), long paths on Windows, no submodule update. Large-file filters stay
    // pointers through `GIT_LFS_SKIP_SMUDGE` in the environment.
    let add: GitResult;
    let isShort = false;
    const addOnce = async (on: Target): Promise<GitResult> => {
        // A registration of this folder from an earlier worktree that was deleted by hand would make git refuse the add.
        await forgetMissing(step, target);

        return await step(
            ["-c", "core.longpaths=true", "-c", "submodule.recurse=false", "worktree", "add", "--quiet", ...(on.isNew ? ["-b", on.branch] : []), "--", target, on.isNew ? on.base : on.branch],
            { timeoutMs: limits.addTimeoutMs },
        );
    };

    try {
        add = await addOnce(chosen);

        // A newer commit can be known here and its files not (a clone that fetches files as they are needed, and no step may fetch them):
        // the start goes on from the folder's own commit, as it would without that one.
        if (newStart !== undefined && newStart !== ownCommit && chosen.isNew && add.code !== 0) {
            await undoAdd(stepIn(folder, context, undefined), chosen, target, false, container);
            chosen = { ...chosen, base: ownCommit };
            isShort = true;
            add = await addOnce(chosen);
        }
    } catch (error) {
        await undoAdd(stepIn(folder, context, undefined), chosen, target, made.created, container);

        throw error;
    }

    if (add.code !== 0) {
        await undoAdd(stepIn(folder, context, undefined), chosen, target, made.created, container);

        throw new WorktreeRefused("git_failed");
    }

    return {
        base: chosen.base,
        branch: chosen.branch,
        container: made.identity,
        id: request.id,
        notices,
        path: target,
        ...(await startNoteOf(step, request.baseFetch, chosen, isShort)),
        status: "created",
    };
};

/** Whether the folder this call made is still where it made it: the one folder this app makes for this id, in the container it made it in. */
const stillInContainer = async (created: Extract<CreateResult, { status: "created" }>, folderPath: string): Promise<boolean> => {
    try {
        return created.path === worktreePath(folderPath, created.id) && sameIdentity(await identityOf(containerPath(folderPath)), created.container);
    } catch {
        return false;
    }
};

/** The name a worktree's folder has while an undo judges it. */
const asideOf = (folder: string): string => `${folder}.undo`;

/** A name under `root` as git prints it, one character per byte, so a name that is not UTF-8 is still the one on disk. */
const under = (root: string, raw: string): Buffer => Buffer.concat([Buffer.from(`${root}${path.sep}`), Buffer.from(raw, "latin1")]);

/** What a worktree's folder held when it was listed, by raw name: each file with how it looked, and the folders, one after what it holds. */
export interface Listing {
    files: ReadonlyMap<string, string>;
    folders: ReadonlyArray<string>;
}

const stampOf = async (target: Buffer): Promise<string> => {
    const found = await lstat(target, { bigint: true });

    return [found.ino, found.size, found.mtimeNs, found.ctimeNs].join(":");
};

/** Everything under `root`, the root's `.git` included. No link is followed. */
const listTree = async (root: string): Promise<Listing> => {
    const files = new Map<string, string>();
    const folders: string[] = [];
    const walk = async (folder: string): Promise<void> => {
        const entries = await readdir(folder === "" ? root : under(root, folder), { encoding: "buffer", withFileTypes: true });

        for (const entry of entries) {
            const raw = `${folder === "" ? "" : `${folder}/`}${entry.name.toString("latin1")}`;

            if (entry.isDirectory()) {
                // eslint-disable-next-line no-await-in-loop -- depth first, so a folder comes after what it holds
                await walk(raw);
                folders.push(raw);
            } else {
                // eslint-disable-next-line no-await-in-loop -- one look per file
                files.set(raw, await stampOf(under(root, raw)));
            }
        }
    };

    await walk("");

    return { files, folders };
};

const GIT_LINK = ".git";

/** A stamp without its last part, the change time, which a rename moves. */
const withoutChangeTime = (stamp: string): string => stamp.slice(0, stamp.lastIndexOf(":"));

/**
 * Deletes one listed file, or throws when it is not as it was listed. It is taken to a name of this call's own first and looked at again there: what is
 * saved to its path meanwhile is a new file, which stays, and one that was replaced or edited just before goes back.
 */
const removeUnchanged = async (root: string, raw: string, stamp: string, own: string): Promise<void> => {
    const target = under(root, raw);

    if ((await stampOf(target)) !== stamp) {
        throw new Error("a file changed");
    }

    await rename(target, own);

    if (withoutChangeTime(await stampOf(Buffer.from(own))) !== withoutChangeTime(stamp)) {
        // Never over something that is at the path again: it then stays in the folder under the other name.
        if (!(await exists(target))) {
            await rename(own, target);
        }

        throw new Error("a file changed");
    }

    await unlink(own);
};

/** Deletes exactly what was listed, or throws: at a file that changed since, and at a folder that holds anything new. The `.git` file goes last, and comes back when the folder cannot go. */
const removeListed = async (root: string, { files, folders }: Listing): Promise<void> => {
    const own = path.join(root, `.undo-${randomUUID()}`);

    for (const [raw, stamp] of files) {
        if (raw !== GIT_LINK) {
            // eslint-disable-next-line no-await-in-loop -- each file is looked at just before it goes
            await removeUnchanged(root, raw, stamp, own);
        }
    }

    for (const raw of folders) {
        // eslint-disable-next-line no-await-in-loop -- the deepest first
        await rmdir(under(root, raw));
    }

    const link = path.join(root, GIT_LINK);
    const pointer = await readFile(link);

    await removeUnchanged(root, GIT_LINK, files.get(GIT_LINK) ?? "", own);

    try {
        await rmdir(root);
    } catch (error) {
        await writeFile(link, pointer, { flag: "wx" });

        throw error;
    }
};

/**
 * Writes the files of the index that are not there, and no other, as far as it can: a removal that stopped half way leaves a checkout around what it
 * stopped at. Never under a config this app will not run git under, whose filters a checkout would run. What it could not write is missing, as any
 * deleted file is, and a removal finds that.
 */
const fillIn = async (root: string, context: Context): Promise<void> => {
    const run = stepIn(root, context, undefined);

    try {
        const settings = await run(["config", "--local", "--list", "-z"]);

        if (settings.code === 0 && settingsArePlain(settings.stdout)) {
            await run(["checkout-index", "--all", "--quiet"], { timeoutMs: context.limits.addTimeoutMs });
        }
    } catch {
        // The folder is what matters, and it is there.
    }
};

/** Whether the folder was there and empty, and is gone now: a removal that the app stopped in at its very last step. */
const wasEmpty = async (folder: string): Promise<boolean> => {
    try {
        await rmdir(folder);

        return true;
    } catch {
        return false;
    }
};

/**
 * Gives a worktree's folder its name back when an undo the app stopped in left it under the other one, so that a start and a removal find what it holds.
 * Only inside the worktree's lock: an undo that runs holds it. Refuses in the app's own words when the container is not the recorded one, and when
 * something is at the worktree's path too: both folders then stay, and the person is told of the second.
 */
export const bringBack = async ({ container, folderPath, id }: WorktreeRequest, dependencies: WorktreeDependencies = {}): Promise<void> => {
    const root = worktreePath(folderPath, id);
    const aside = asideOf(root);

    try {
        if (!(await exists(aside))) {
            return;
        }

        if (!sameIdentity(await identityOf(containerPath(folderPath)), container)) {
            throw new WorktreeRefused("container_foreign");
        }

        if (await wasEmpty(aside)) {
            return;
        }

        if (await exists(root)) {
            throw new WorktreeRefused("set_aside");
        }

        await fillIn(aside, contextOf(dependencies));
        await rename(aside, root);
    } catch (error) {
        throw error instanceof WorktreeRefused ? error : new WorktreeRefused("git_failed");
    }
};

/**
 * Takes away a worktree `createWorktree` made a moment ago and the caller could not finish with (a move whose copy failed). The folder is renamed first, in
 * its container and in one step, so a file saved to the worktree's path meanwhile cannot land in what is deleted. Then it is listed and judged (`isOurs`),
 * and exactly what was listed is deleted. A program that runs inside the folder follows the rename: what it saves after the listing stops the removal and
 * stays, and the files gone by then are written back. What is somebody's is renamed back. Then git's record goes, and the branch while it still points at
 * the commit it was made at. The registry and the container are the caller's. `false` when the folder was kept. Not covered: a write
 * through a file that was open already.
 */
export const undoCreatedWorktree = async (
    created: Extract<CreateResult, { status: "created" }>,
    folderPath: string,
    isOurs: (aside: string, listing: Listing) => Promise<boolean>,
    dependencies: WorktreeDependencies = {},
): Promise<boolean> => {
    const context = contextOf(dependencies);
    const aside = asideOf(created.path);

    try {
        if (!(await stillInContainer(created, folderPath)) || (await exists(aside))) {
            return false;
        }

        await rename(created.path, aside);
    } catch {
        return false;
    }

    const takeAway = async (): Promise<boolean> => {
        let listing: Listing;

        try {
            listing = await listTree(aside);

            if (!(await isOurs(aside, listing))) {
                return false;
            }
        } catch {
            return false;
        }

        try {
            await removeListed(aside, listing);

            return true;
        } catch {
            await fillIn(aside, context);

            return false;
        }
    };

    if (!(await takeAway())) {
        try {
            // Never over something that is at the path again: the folder then stays under its other name, which the next start or removal tells of.
            if (!(await exists(created.path))) {
                await rename(aside, created.path);
            }
        } catch {
            // Kept under its other name.
        }

        return false;
    }

    // Something was saved at the path meanwhile: it stays, and so does git's record of it.
    if (await exists(created.path)) {
        return false;
    }

    const step = stepIn(folderPath, context, undefined);

    try {
        await forgetMissing(step, created.path);
        await step(["update-ref", "-d", `refs/heads/${created.branch}`, created.base]);
    } catch {
        // The next worktree finds the branch taken and names another.
    }

    return true;
};

export interface WorktreeRequest {
    /** From the registry: the identity `createWorktree` returned. */
    container: ContainerIdentity;
    /** The shared folder's canonical path, from the person's approval. */
    folderPath: string;
    id: string;
    signal?: AbortSignal;
    /** Epoch ms: also looks for files written after it in the folders that a tool makes again (`Inspection.hasNewer`). */
    since?: number;
}

/** Why a worktree could not be looked at. Only a `WorktreeReason` ever leaves the computer; the others are for the local window. */
export type UnreadableReason = LookReason | WorktreeReason | "programs_unknown";

/** What `inspectWorktree` found. Only `clean` and `missing` allow a removal. */
export type Inspection =
    /** `hasNewer`: only where it was asked for (`since`). */
    | { hasNewer?: true; status: "clean" }
    | { status: "missing" }
    | { reason: UnreadableReason; status: "unreadable" }
    | {
          /** Tracked files that are not in the folder any more: what a removal that stopped halfway leaves, which an edit never does. */
          deleted: number;
          /** Files marked skip-worktree or assume-unchanged, and folders where a submodule would be that hold something: git does not report changes to either. */
          hidden: number;
          ignoredBytes: number;
          ignoredFiles: number;
          inProgress: boolean;
          /** Git repositories in it, tracked folders and installed packages included. */
          repositories: number;
          status: "unsaved";
          tracked: number;
          /** HEAD is detached and no branch or tag holds its commit, so removing the worktree would leave the commit to be collected. */
          unreachable: boolean;
          untracked: number;
      };

/** The files git leaves in a git directory while a merge, rebase, cherry-pick, revert or bisect is under way. */
export const IN_PROGRESS = ["BISECT_LOG", "CHERRY_PICK_HEAD", "MERGE_HEAD", "REBASE_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"];

interface Located {
    folder: string;
    gitDirectory: string;
    root: string;
}

const GIT_FILE = /^gitdir: (.+)$/mu;

/** Whether the folder's `.git` leads to a git directory that is there. Git says of one that does not only that it failed, as it does of much else. */
const leadsToGit = async (root: string): Promise<boolean> => {
    try {
        const target = GIT_FILE.exec(await readFile(path.join(root, ".git"), "utf8"))?.[1];

        return target !== undefined && (await exists(path.resolve(root, target)));
    } catch {
        return false;
    }
};

/**
 * Finds the worktree and checks that it is what the registry says: the container is the recorded folder, the worktree is a real folder in it,
 * and git agrees that it is a linked worktree of this very repository. `undefined` when it is not there at all.
 */
const locate = async (request: WorktreeRequest, context: Context, step: (cwd: string) => Step): Promise<Located | undefined> => {
    if (!isWorktreeId(request.id)) {
        throw new WorktreeRefused("invalid_id");
    }

    const folder = await approvedFolder(request.folderPath, context.platform);
    const container = containerPath(folder);

    if (!(await exists(container))) {
        return undefined;
    }

    const root = worktreePath(folder, request.id);

    if (!sameIdentity(await identityOf(container), request.container)) {
        throw new WorktreeRefused("container_foreign");
    }

    if (!(await exists(root))) {
        return undefined;
    }

    const found = await lstat(root);

    if (found.isSymbolicLink() || !found.isDirectory() || !(await leadsToGit(root))) {
        throw new WorktreeRefused("not_a_worktree");
    }

    const run = step(root);
    const [top, absolute, common] = [await run(["rev-parse", "--show-toplevel"]), await run(["rev-parse", "--absolute-git-dir"]), await run(["rev-parse", "--git-common-dir"])];

    if (top.code !== 0 || absolute.code !== 0 || common.code !== 0) {
        throw new WorktreeRefused("not_a_worktree");
    }

    const parentGit = await realpathOrEmpty(path.join(folder, ".git"));
    const gitDirectory = await realpathOrEmpty(trimmed(absolute.stdout));
    const reportedTop = await realpathOrEmpty(trimmed(top.stdout));
    const reportedCommon = await realpathOrEmpty(path.resolve(root, trimmed(common.stdout)));
    const realRoot = await realpath(root);
    const { platform } = context;
    const isLinked =
        parentGit !== "" &&
        gitDirectory !== "" &&
        isApprovedFolder(reportedTop, realRoot, platform) &&
        isApprovedFolder(reportedCommon, parentGit, platform) &&
        isApprovedFolder(path.dirname(gitDirectory), path.join(parentGit, "worktrees"), platform);

    if (!isLinked) {
        throw new WorktreeRefused("not_a_worktree");
    }

    return { folder, gitDirectory, root };
};

interface StatusCounts {
    ignored: string[];
    tracked: number;
    untracked: number;
}

/** The records of `git status --porcelain=v2 -z`: changed (`1`, `2`, `u`), untracked (`?`) and ignored (`!`); a rename names its source in one more field. */
const countStatus = (output: string): StatusCounts => {
    const counts: StatusCounts = { ignored: [], tracked: 0, untracked: 0 };
    const fields = output.split("\0");

    for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index] ?? "";

        if (field.startsWith("1 ") || field.startsWith("u ")) {
            counts.tracked += 1;
        } else if (field.startsWith("2 ")) {
            counts.tracked += 1;
            index += 1;
        } else if (field.startsWith("? ")) {
            counts.untracked += 1;
        } else if (field.startsWith("! ")) {
            counts.ignored.push(field.slice(2));
        }
    }

    return counts;
};

const hasInProgressState = async (gitDirectory: string): Promise<boolean> => {
    const found = await Promise.all(IN_PROGRESS.map(async (name) => await exists(path.join(gitDirectory, name))));

    return found.includes(true);
};

/** Entries git is told not to report: skip-worktree (`S`) and assume-unchanged (a lower-case tag) in `ls-files -v`, and a folder where a gitlink is that holds anything. */
const countHidden = async (run: Step, root: string, limits: WorktreeLimits): Promise<number | undefined> => {
    const flags = await run(["ls-files", "-v", "-z"], { maxOutputBytes: limits.outputBytes });
    const staged = await run(["ls-files", "-s", "-z"], { maxOutputBytes: limits.outputBytes });

    if (flags.code !== 0 || staged.code !== 0) {
        return undefined;
    }

    const flagged = flags.stdout.split("\0").filter((record) => record !== "" && (record[0] === "S" || record[0] !== record[0]?.toUpperCase())).length;
    const gitlinks = staged.stdout
        .split("\0")
        .filter((record) => record.startsWith("160000 "))
        .map((record) => record.slice(record.indexOf("\t") + 1));
    const filled = await Promise.all(
        gitlinks.map(async (name) => {
            try {
                const entries = await readdir(path.join(root, name));

                return entries.length > 0;
            } catch (error) {
                // A folder that is not there holds nothing; anything else (a file, a link, no access) cannot be shown to hold nothing.
                return !isMissing(error);
            }
        }),
    );

    return flagged + filled.filter(Boolean).length;
};

/** Whether the worktree's HEAD is detached on a commit that no branch or tag holds. `undefined` when git could not say. */
const isUnreachable = async (run: Step): Promise<boolean | undefined> => {
    const branch = await run(["symbolic-ref", "-q", "HEAD"]);

    if (branch.code === 0) {
        return false;
    }

    // Only the refs that outlive the worktree count: `refs/worktree/*` and `refs/bisect/*` live in its own git directory and go with it.
    const holders = await run(["for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"]);

    return holders.code === 0 ? trimmed(holders.stdout) === "" : undefined;
};

/** A name nobody gives a file: a rule that ignores it ignores whatever is beside it. */
const PROBE = "neore-is-any-name-ignored-here";

const inspectLocated = async (located: Located, context: Context, { signal, since }: Pick<WorktreeRequest, "signal" | "since">): Promise<Inspection> => {
    const run = stepIn(located.root, context, signal);
    // The repository's config is shared by its worktrees: it is held to the same allowlist every time the worktree is touched.
    const settings = await run(["config", "--local", "--list", "-z"]);

    if (settings.code !== 0 || !settingsArePlain(settings.stdout)) {
        return { reason: "settings_refused", status: "unreadable" };
    }

    // `--ignore-submodules=all`: git would otherwise run `git status` inside every nested repository, under that repository's own config and filters.
    const readStatus = async (...listed: string[]): Promise<GitResult> =>
        await run(["status", "--porcelain=v2", "-z", "--ignore-submodules=all", ...listed], { maxOutputBytes: context.limits.outputBytes, timeoutMs: STATUS_TIMEOUT_MS });
    const status = await readStatus("--untracked-files=all");
    // This way git names a folder that holds nothing but ignored files once, and one with a tracked or a new file in it never.
    const ignoredStatus = await readStatus("--untracked-files=normal", "--ignored=traditional");
    const hidden = await countHidden(run, located.root, context.limits);
    const unreachable = await isUnreachable(run);
    const gone = await run(["ls-files", "--deleted", "-z"], { maxOutputBytes: context.limits.outputBytes });

    // A status cut off at the output limit comes back as a failed step: it never reads as an empty one.
    if (hidden === undefined || unreachable === undefined || status.code !== 0 || ignoredStatus.code !== 0 || gone.code !== 0) {
        return { reason: "git_failed", status: "unreadable" };
    }

    const counts = countStatus(status.stdout);
    const { bytes, files, hasNewer, repositories } = await lookThrough(located.root, {
        ignored: countStatus(ignoredStatus.stdout).ignored,
        isRuledOut: async (folder) => {
            // This command takes no literal paths; none that starts with `./` is read as anything else.
            const matched = await run(["--no-literal-pathspecs", "check-ignore", "-q", "--", `./${folder}/${PROBE}`]);

            return matched.code === 0;
        },
        maxEntries: context.limits.entries,
        platform: context.platform,
        ...(since !== undefined && { since }),
    });
    const inProgress = await hasInProgressState(located.gitDirectory);

    if (!inProgress && !unreachable && hidden === 0 && files === 0 && repositories === 0 && counts.tracked === 0 && counts.untracked === 0) {
        return { ...(hasNewer && { hasNewer }), status: "clean" };
    }

    return { deleted: gone.stdout.split("\0").filter((name) => name !== "").length, hidden, ignoredBytes: bytes, ignoredFiles: files, inProgress, repositories, status: "unsaved", tracked: counts.tracked, unreachable, untracked: counts.untracked };
};

/** The inspection, with the one context a removal goes on to use, and where the worktree was found. */
const inspectWith = async (request: WorktreeRequest, context: Context): Promise<{ inspection: Inspection; located?: Located }> => {
    try {
        const located = await locate(request, context, (cwd) => stepIn(cwd, context, request.signal));

        return located === undefined ? { inspection: { status: "missing" } } : { inspection: await inspectLocated(located, context, request), located };
    } catch (error) {
        return { inspection: { reason: error instanceof WorktreeRefused || error instanceof LookEnded ? error.reason : "git_failed", status: "unreadable" } };
    }
};

/**
 * Whether the worktree holds anything that would be lost by removing it. Reads only; fails closed: a git step that did not finish or whose
 * output was cut off is `unreadable`, never "nothing there".
 */
export const inspectWorktree = async (request: WorktreeRequest, dependencies: WorktreeDependencies = {}): Promise<Inspection> => {
    const { inspection } = await inspectWith(request, contextOf(dependencies));

    return inspection;
};

/**
 * What became of a removal that was begun:
 * `leftovers`: git deletes no more, and a tracked file is gone (an edited one is not), or it is no worktree any more.
 * `missing`: the folder is gone.
 * `waiting`: git still deletes, or that cannot be told now.
 * `whole`: git deletes no more and every tracked file is there, so the worktree is the person's again.
 */
export type RemovalState = "leftovers" | "missing" | "waiting" | "whole";

/** What became of a removal whose end nobody saw. Called inside the worktree's lock. */
export const settleRemoval = async (request: WorktreeRequest, dependencies: WorktreeDependencies = {}): Promise<RemovalState> => {
    const context = contextOf(dependencies);

    try {
        // First: outside this worktree's lock no other git begins to delete it, so what is seen after this stays true.
        if (await isBeingDeleted(request.id)) {
            return "waiting";
        }

        const located = await locate(request, context, (cwd) => stepIn(cwd, context, request.signal));

        if (located === undefined) {
            return "missing";
        }

        const gone = await stepIn(located.root, context, request.signal)(["ls-files", "--deleted", "-z"], { maxOutputBytes: context.limits.outputBytes });

        if (gone.code !== 0) {
            return "waiting";
        }

        return gone.stdout === "" ? "whole" : "leftovers";
    } catch (error) {
        return error instanceof WorktreeRefused && error.reason === "not_a_worktree" ? "leftovers" : "waiting";
    }
};

export type RemoveResult =
    // A program works in the folder (a terminal, a development server): the folder is untouched.
    | { status: "in_use" }
    // The folder was not there; a registration git still held for it was dropped.
    | { status: "missing" }
    // Something would be lost, or git could not say that nothing would: the folder is untouched.
    | { inspection: Inspection; status: "kept" }
    | { status: "removed" }
    // Git began to delete the folder, and something of it is still there. Everything that was committed is on the branch.
    | { status: "stopped" };

/**
 * Whether the folder can be given another name, and gives it back. Windows tells nobody which programs work in a folder, and renames none that one works in, a terminal
 * for instance: git would delete the files there and leave a folder in which nothing can start. The other name is an undo's, so an app that stops in between finds it again
 * (`bringBack`).
 */
export const canBeRenamed = async (root: string, move: typeof rename = rename): Promise<boolean> => {
    try {
        await move(root, asideOf(root));
    } catch {
        return false;
    }

    await move(asideOf(root), root);

    return true;
};

/** The answer for a worktree a program works in, or where that cannot be told; `undefined` when none does. */
const blockedBy = async (root: string, platform: NodeJS.Platform): Promise<RemoveResult | undefined> => {
    try {
        if (platform === "win32") {
            return (await canBeRenamed(root)) ? undefined : { status: "in_use" };
        }

        return (await isWorkedIn(root)) ? { status: "in_use" } : undefined;
    } catch {
        return { inspection: { reason: "programs_unknown", status: "unreadable" }, status: "kept" };
    }
};

/**
 * Whether the worktree is whole after a removal that did not finish: every tracked file is still there. Fails closed: a look that cannot be
 * made, or a worktree that git no longer knows, is not whole.
 */
const untouched = async (request: WorktreeRequest, context: Context): Promise<boolean> => {
    const { inspection } = await inspectWith(request, context);

    return inspection.status === "clean" || (inspection.status === "unsaved" && inspection.deleted === 0);
};

interface RemovalRun {
    context: Context;
    located: Located;
    request: WorktreeRequest;
    root: string;
    step: Step;
}

/**
 * Runs `git worktree remove` and says whether git refused it. A deadline is not a refusal. A step that failed is one only when every tracked file
 * is still there, since only the folder shows whether git began; any other failure is thrown as it is.
 */
const runRemoval = async ({ context, located, request, root, step }: RemovalRun): Promise<boolean> => {
    try {
        const removal = await step(["-c", "core.longpaths=true", "worktree", "remove", "--", root], { timeoutMs: context.limits.removeTimeoutMs });

        // Git looks again itself and refuses before it changes anything; once it deletes, its record of the worktree goes too, whatever it could delete.
        // A git that something outside the app ended (a signal) gave no such answer: it may have deleted files and not yet its record.
        return removal.code !== 0 && removal.signal === undefined && (await exists(located.gitDirectory));
    } catch (error) {
        if (error instanceof WorktreeRefused && error.reason === "timed_out") {
            return false;
        }

        if (error instanceof WorktreeRefused && error.reason === "git_failed" && (await exists(root)) && (await untouched(request, context))) {
            throw new WorktreeRefused("remove_failed");
        }

        throw error;
    }
};

export interface RemovalRequest extends WorktreeRequest {
    /** Called right before git begins to delete, for the caller to write that down: a computer that goes off meanwhile leaves the rest of the folder. */
    onBegin?: () => void;
}

/**
 * Removes the worktree's folder and git's registration of it when it is clean, and nothing else: the branch stays, and no `--force` is passed.
 * `git worktree remove` does not look at ignored files, so the inspection before it is what keeps them. A file made between the inspection and
 * the removal is not seen. Git forgets a worktree even when it could delete only a part of it: that is `stopped`, and nothing here deletes the rest.
 */
export const removeWorktree = async (request: RemovalRequest, dependencies: WorktreeDependencies = {}): Promise<RemoveResult> => {
    const context = contextOf(dependencies);
    const folder = await approvedFolder(request.folderPath, context.platform);

    if (isWorktreeId(request.id)) {
        await bringBack({ ...request, folderPath: folder }, dependencies);
    }

    const { inspection, located } = await inspectWith(request, context);

    if (inspection.status !== "clean" && inspection.status !== "missing") {
        return { inspection, status: "kept" };
    }

    // Without the caller's signal: git is not stopped once it deletes.
    const step = stepIn(folder, context, undefined);
    const root = worktreePath(folder, request.id);

    if (located === undefined) {
        await forgetMissing(step, root);

        return { status: "missing" };
    }

    const blocked = await blockedBy(root, context.platform);

    if (blocked !== undefined) {
        return blocked;
    }

    request.onBegin?.();

    const refused = await runRemoval({ context, located, request, root, step });

    if (!(await exists(root))) {
        if (await exists(located.gitDirectory)) {
            await forgetMissing(step, root);
        }

        return { status: "removed" };
    }

    // Whatever the exit says, a refusal is believed only when the tracked files are all still there: a git that was killed after it began to delete
    // leaves its record behind, and taking the mark back would offer to commit the deletions.
    if (refused && (await untouched(request, context))) {
        throw new WorktreeRefused("remove_failed");
    }

    return { status: "stopped" };
};
