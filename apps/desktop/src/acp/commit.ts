/**
 * Carries out `acp_commit`: commits the files one chat changed and pushes the branch, from a repository inside a folder the
 * person shared.
 *
 * The core decided what may be asked (`device-core/src/acp_commit.rs`): the folder path is the person's own approval, the message
 * is plain text and the paths are plain relative names. Everything else is judged HERE, from the repository itself, and never
 * from the call: which branch, where it is pushed, and whether the repository's own settings are ones to run git under.
 *
 * Nothing here can ask for a secret and git's own output never leaves: every failure is a fixed phrase, since the signed answer is
 * stored by the backend and git's lines can quote a local path. The steps are fixed and in this order, each a refusal of its own:
 * a repository at the top of the shared folder; its own settings on a short allowlist (a repository the agent can write could
 * otherwise set a program for git to run or an address to push to); a branch that is not the default one; an `origin` that is an
 * https address on a short host list; no commit that is not already on a remote (so the push carries nothing but this commit);
 * nothing staged but this chat's files; then add, commit (hooks and signing run, nothing is skipped) and a plain push of that
 * branch to the address that was checked. Never a force, never tags.
 *
 * Several commits from one set of changes are this same function, once each. `planCommit` runs the same checks first and keeps how
 * the files stand (`commit-plan.ts`); each commit then names that plan and is made only while they still stand so, from an index of
 * its own that holds exactly what was checked (`commitEntries`). A commit that was made is never taken back when a later one fails.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { SIGN_MARGIN_MS } from "./clone";
import type { Changes, GitStep } from "./commit-index";
import { commitEntries, indexEntries, unstagePaths } from "./commit-index";
import { BRANCH_UNREPORTABLE, CANCELLED, COMMIT_FAILED, DEFAULT_BRANCH, DEFAULT_UNKNOWN, DETACHED, GIT_MISSING, HOOK_CHANGED_COMMIT, LOCAL_COMMITS, MERGE_IN_PROGRESS, NO_HISTORY, NO_REMOTE, NOT_A_REPOSITORY, NOTHING_TO_COMMIT, OTHER_STAGED, PARTLY_STAGED, PUSH_FAILED, REMOTE_REFUSED, SETTINGS_REFUSED, STAGE_FAILED, TIMED_OUT, TREE_CHANGED } from "./commit-phrases";
import type { HeldPlan, StatusEntry } from "./commit-plan";
import { holdPlan, planAfter, printsOf, readTree, requirePlanned, requireShown, statesOf, statusEntries, takePlan, treeOf } from "./commit-plan";
import type { Run } from "./commit-run";
import { exitOf } from "./commit-run";
import { gitEnvironment, settingsArePlain } from "./git-env";
import { runInGroup } from "./git-group";
import { runKeepingEnd } from "./git-long-output";

export * from "./commit-phrases";
export { settingsArePlain } from "./git-env";

/** The longest a commit and push may take, whatever the call allows. */
export const COMMIT_TIMEOUT_MS = 4 * 60_000;
/** The most the bookkeeping after a push may take. */
const RECORD_TIMEOUT_MS = 3000;
/** The longest one git step may take. */
const STEP_TIMEOUT_MS = 90_000;
/** The most output read from one git step: a list of staged paths. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** The longest pointer file of git's own (`gitdir`) that is read: one line holding a path. */
const SMALL_FILE_BYTES = 4096;

/** Branches never committed to from here, besides the one the repository itself names as its default. */
const DEFAULT_BRANCH_NAMES = new Set(["dev", "develop", "development", "main", "master", "production", "release", "trunk"]);

const AZURE_HOST = "dev.azure.com";
/** The one host whose repositories may lie in groups inside groups. */
const GITLAB_HOST = "gitlab.com";

/**
 * Hosts a push may go to: the same short list a clone may name, over https, without credentials, port or query. The rules are those of
 * `acp_clone.rs`; `device-core/tests/common/repo-addresses.json` is read by the tests of both.
 */
const REMOTE_HOSTS = new Set([AZURE_HOST, "bitbucket.org", "codeberg.org", "github.com", GITLAB_HOST]);
/** The longest address, in bytes, as it is given and as it is pushed to and signed. */
const ADDRESS_MAX_BYTES = 300;
/** The most parts of a path on GitLab: the group, up to four subgroups, the repository. */
const GITLAB_PARTS_MAX = 6;

/**
 * Names GitLab gives no project, and `-`, which ends a project's path. In a longer path one of them says that the address is of a page
 * (`group/repo/-/tree/main`, `group/repo/tree/main`), not of a repository.
 */
const GITLAB_RESERVED = new Set([
    "-",
    "badges",
    "blame",
    "blob",
    "builds",
    "commits",
    "create",
    "create_dir",
    "edit",
    "files",
    "find_file",
    "new",
    "preview",
    "raw",
    "refs",
    "tree",
    "update",
    "wikis",
]);
const SEGMENT = /^[\w.-]{1,100}$/u;
const ORIGIN_HEADS_PREFIX = "refs/remotes/origin/";
const HEADS_PREFIX = "refs/heads/";
const TRAILING_DOT_GIT = /\.git$/u;
const TRAILING_NEWLINE = /\n$/u;

/** How long a stopped git step waits for git and what it started (`GitOptions.stopsWhole`), before it ends git by force. */
export const STOP_WAIT_MS = 10_000;
/** The longest branch name, in bytes: the signed detail (branch, commit id, address) must fit `acp_commit.rs#DETAIL_MAX`. */
const BRANCH_MAX_BYTES = 200;

export interface GitResult {
    code: number;
    /** Set when git was stopped for printing more than `maxOutputBytes`: the empty `stdout` is then a cut listing, never a short one. */
    overflow?: true;
    /** The signal that ended git (the system's out-of-memory killer, a `kill`), when it did not exit by itself: its exit code is then no answer of git's. */
    signal?: string;
    /** What git wrote to its error output, only for a step that asked for it (`GitOptions.stderr`). */
    stderr?: string;
    stdout: string;
}

export interface GitOptions {
    /** Read the output as bytes, one character each (`latin1`), so a name that is not UTF-8 can be told from one that is; absent, it is read as UTF-8. */
    bytes?: boolean;
    cwd: string;
    env: NodeJS.ProcessEnv;
    /** Text written to git's standard input, then closed (a list of paths for `check-attr --stdin -z`); with `bytes`, one byte per character, as the output is read. */
    input?: string;
    /** Read all that git and the hooks it runs print, and give back only the end (`git-long-output.ts`): for a step whose exit code alone is the answer. */
    keepsEnd?: boolean;
    /** The most output read before git is stopped and the step reads as failed; defaults to {@link MAX_OUTPUT_BYTES}. */
    maxOutputBytes?: number;
    /** End git together with all it started, at a stop, at the deadline and when it is done (`git-group.ts`). Its error output comes back, and it takes no `input`. */
    ownGroup?: boolean;
    signal?: AbortSignal;

    /** Give back what git wrote to its error output too (`GitResult.stderr`). */
    stderr?: boolean;

    /**
     * After a stop or a timeout, wait until the programs git started have ended too, {@link STOP_WAIT_MS} at most. For a step whose folder is deleted next: the one
     * that stores what a fetch brings outlives the fetch, and makes the folder again.
     */
    stopsWhole?: boolean;
    timeoutMs: number;
}

/**
 * Runs git with these arguments. A non-zero exit is a result, not an error; a missing git, a timeout and a cancel reject with a
 * fixed phrase. Tests swap it.
 */
export type Git = (args: ReadonlyArray<string>, options: GitOptions) => Promise<GitResult>;

export interface CommitRequest {
    /** When the signed call expires, in epoch milliseconds: the commit ends before it, or it is not started. */
    expiresAt: number;
    /** The shared folder, from the person's approval: the repository. With a `worktree`, only the repository that worktree belongs to. */
    folderPath: string;
    /** The commit message, already checked by the core. */
    message: string;
    /** The files this chat changed, relative, already checked by the core. */
    paths: ReadonlyArray<string>;
    /** The plan of several commits this is one of (`planCommit`): it is made only while the files are as the plan found them. */
    planToken?: string;
    /** Aborted when the person cancels: git is stopped. A commit already made, or a push already sent, is not undone. */
    signal?: AbortSignal;

    /**
     * The thread's worktree, as the core found it registered under `folderPath` (never from the call): the commit is made and pushed in it
     * and nowhere else. Absent, the commit is made in `folderPath` itself, which a linked worktree is refused as.
     */
    worktree?: { id: string; path: string };
}

export interface CommitResult {
    branch: string;
    /** The address that was pushed to, as `pushAddress` gives it. */
    remote: string;
    sha: string;
}

/** Flags every step runs with: a repository's config cannot turn a monitor, a redirect or another protocol on. */
export const SAFE_FLAGS = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "http.followRedirects=false",
    // A setting of the person's for one host's address outranks the generic key above, so each host a push may go to is named too.
    ...[...REMOTE_HOSTS].flatMap((host) => ["-c", `http.https://${host}/.followRedirects=false`]),
    "-c",
    "advice.detachedHead=false",
    // An empty value clears the push options the person's config names: one can ask a host to open a merge request.
    "-c",
    "push.pushOption=",
    // The person's own config can turn certificate checks off: a push to a host whose identity was not checked is not made.
    "-c",
    "http.sslVerify=true",
    "--literal-pathspecs",
    // A replacement ref in the repository could show the checks a parent other than the one the remote has.
    "--no-replace-objects",
];

const WINDOWS_PATH_ENTRY_QUOTES = /^"(.*)"$/u;
/** A drive letter and a root, or a network share: a path with a root and no drive is read against the drive the process happens to be on. */
const WINDOWS_FULL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/u;

/**
 * The `git.exe` on a Windows PATH, as an absolute path, or `undefined`. Only absolute entries are looked in: the folder a program starts in
 * is searched first by the system, and the shared folder is a repository's own, so a bare `git` could be one of its files.
 */
export const findWindowsGit = (pathValue: string | undefined, isFile: (candidate: string) => boolean): string | undefined => {
    const entries = (pathValue ?? "").split(";");

    for (const entry of entries) {
        const directory = entry.trim().replace(WINDOWS_PATH_ENTRY_QUOTES, "$1");
        const candidate = WINDOWS_FULL_PATH.test(directory) ? path.win32.join(directory, "git.exe") : "";

        if (candidate !== "" && isFile(candidate)) {
            return candidate;
        }
    }

    return undefined;
};

/**
 * The `git` on a POSIX PATH, as an absolute path, or `undefined`. Only absolute entries are looked in: an empty or relative one means the
 * folder git starts in, which is a repository's own.
 */
export const findPosixGit = (pathValue: string | undefined, isExecutable: (candidate: string) => boolean): string | undefined => {
    const entries = (pathValue ?? "").split(":");

    for (const entry of entries) {
        const candidate = path.posix.isAbsolute(entry) ? path.posix.join(entry, "git") : "";

        if (candidate !== "" && isExecutable(candidate)) {
            return candidate;
        }
    }

    return undefined;
};

const isExecutableFile = (candidate: string): boolean => {
    try {
        accessSync(candidate, constants.X_OK);

        return true;
    } catch {
        return false;
    }
};

/**
 * A PATH with only its absolute entries, in order. Git hands its own PATH on to the programs it runs (a filter, a helper), and an empty or
 * relative entry means the folder they start in, which is the shared repository.
 */
export const absolutePathOnly = (pathValue: string | undefined, platform: NodeJS.Platform): string => {
    const separator = platform === "win32" ? ";" : ":";
    const entries = (pathValue ?? "").split(separator);
    const kept = platform === "win32" ? entries.filter((entry) => WINDOWS_FULL_PATH.test(entry.trim().replace(WINDOWS_PATH_ENTRY_QUOTES, "$1"))) : entries.filter((entry) => path.posix.isAbsolute(entry));

    return kept.join(separator);
};

/**
 * The environment every git step of this app runs in: `gitEnvironment`, no lazy fetch (a partial clone would fetch a missing object from its
 * remote while the checks run, before the push address was judged), and a search path of absolute entries only. The path is spelled `Path` on
 * Windows: whichever spelling is there is cleaned, and the one `runGitCommand` reads is the one git gets.
 */
export const isolatedGitEnvironment = (base: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv => {
    const inherited = gitEnvironment(base);
    const cleaned = Object.fromEntries((["PATH", "Path"] as const).flatMap((name) => (inherited[name] === undefined ? [] : [[name, absolutePathOnly(inherited[name], platform)]])));

    return { ...inherited, GIT_NO_LAZY_FETCH: "1", ...cleaned };
};

/**
 * The certificate and redirect settings again for the owner's address and for the repository's own: git prefers the most specific
 * setting that matches, so one of the person's for this repository would otherwise outrank the generic ones.
 */
export const urlScopedFlags = (remote: string): string[] =>
    [path.posix.dirname(remote.replace(TRAILING_DOT_GIT, "")), remote].flatMap((prefix) => ["-c", `http.${prefix}.sslVerify=true`, "-c", `http.${prefix}.followRedirects=false`]);

/** The real git, run with `execFile` (no shell): the arguments are fixed flags and values this file checked. */
export const runGitCommand: Git = async (args, { bytes = false, cwd, env, input, keepsEnd = false, maxOutputBytes = MAX_OUTPUT_BYTES, ownGroup = false, signal, stderr: wantStderr = false, stopsWhole = false, timeoutMs }) =>
    await new Promise<GitResult>((resolve, reject) => {
        // `git` is the person's own, found on their PATH like the agents they run, and run by its absolute path, never by a bare name.
        const program = process.platform === "win32" ? findWindowsGit(env.PATH ?? env.Path, existsSync) : findPosixGit(env.PATH, isExecutableFile);

        if (program === undefined) {
            reject(new Error(GIT_MISSING));

            return;
        }

        if (keepsEnd || ownGroup) {
            resolve(
                (async () => {
                    const result = keepsEnd
                        ? await runKeepingEnd(program, args, { cwd, env, signal, timeoutMs })
                        : await runInGroup(program, args, { cwd, env, maxOutputBytes, signal, timeoutMs });

                    if (typeof result === "object") {
                        return result;
                    }

                    throw new Error({ late: TIMED_OUT, missing: GIT_MISSING, stopped: CANCELLED }[result]);
                })(),
            );

            return;
        }

        // A stop or a deadline ends git with SIGTERM, not SIGKILL: git removes its own lock files on it, and a killed one leaves `index.lock` behind.
        const child = execFile(
            program,
            [...args],
            { cwd, encoding: bytes ? "latin1" : "utf8", env, killSignal: "SIGTERM", maxBuffer: maxOutputBytes, ...(!stopsWhole && { signal, timeout: timeoutMs }), windowsHide: true },
            (error, stdout, stderr) => {
                const errors = wantStderr ? { stderr: typeof stderr === "string" ? stderr : "" } : {};

                if (error === null) {
                    resolve({ code: 0, stdout, ...errors });

                    return;
                }

                if (signal?.aborted === true) {
                    reject(new Error(CANCELLED));

                    return;
                }

                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    reject(new Error(GIT_MISSING));

                    return;
                }

                // A listing longer than the buffer holds gets git killed: that is a failed step, not a timeout.
                if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
                    resolve({ code: 1, overflow: true, stdout: "" });

                    return;
                }

                if ((error as { killed?: boolean }).killed === true) {
                    reject(new Error(TIMED_OUT));

                    return;
                }

                const { code, signal: ended } = error as { code?: unknown; signal?: unknown };
                const killedBy = typeof ended === "string" && ended !== "" ? { signal: ended } : {};

                resolve({ code: typeof code === "number" ? code : 1, stdout: typeof stdout === "string" ? stdout : "", ...errors, ...killedBy });
            },
        );

        if (stopsWhole) {
            // `execFile` answers a signal and a timeout of its own at once. Without them, it answers when the last program that holds git's output has let go of it.
            const stop = (): void => {
                child.kill("SIGTERM");

                const late = setTimeout(() => {
                    // One that does not listen to SIGTERM would keep this step waiting for good.
                    child.kill("SIGKILL");
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                }, STOP_WAIT_MS);

                child.once("close", () => {
                    clearTimeout(late);
                });
            };

            if (signal?.aborted === true) {
                stop();
            }

            const limit = setTimeout(stop, timeoutMs);

            signal?.addEventListener("abort", stop, { once: true });
            child.once("close", () => {
                clearTimeout(limit);
                signal?.removeEventListener("abort", stop);
            });
        }

        if (input !== undefined) {
            // A git that ends before it reads everything (a bad argument) closes the pipe: its exit code says so, the write error is not news.
            child.stdin?.on("error", () => {});
            child.stdin?.end(bytes ? Buffer.from(input, "latin1") : input);
        }
    });

const isSegment = (text: string): boolean => SEGMENT.test(text) && !text.startsWith(".");

/** `<owner>/<name>`, and on GitLab `<group>/<subgroups>/<name>`, with an optional `.git`: as it is pushed to. */
const ownerAndName = (host: string, repoPath: string): string | undefined => {
    const plain = repoPath.replace(TRAILING_DOT_GIT, "");
    const parts = plain.split("/");
    const isNested = host === GITLAB_HOST && parts.length > 2 && parts.length <= GITLAB_PARTS_MAX && parts.every((part) => !GITLAB_RESERVED.has(part));

    return (isNested || parts.length === 2) && parts.every((part) => isSegment(part)) ? `https://${host}/${plain}.git` : undefined;
};

/** A project's or repository's name on Azure DevOps. It may hold spaces, which the address has as `%20`; any other escape is refused. */
const isAzureName = (text: string): boolean => {
    const name = text.replaceAll("%20", " ");

    return text !== "_apis" && text !== "_git" && !text.includes(" ") && name.trim() === name && isSegment(name.replaceAll(" ", "_"));
};

/**
 * `<organization>/<project>/_git/<name>`. The clone address Azure DevOps offers has the organization as a user name too, which is no
 * credential: it is dropped, and any other user name is refused.
 */
const azureRepo = (user: string | undefined, repoPath: string): string | undefined => {
    const [organization = "", project = "", marker, name = "", ...rest] = repoPath.split("/");

    const isOwnUser = user === undefined || (isSegment(user) && user.toLowerCase() === organization.toLowerCase());

    return isOwnUser && marker === "_git" && rest.length === 0 && isSegment(organization) && isAzureName(project) && isAzureName(name)
        ? `https://${AZURE_HOST}/${repoPath}`
        : undefined;
};

/**
 * The https address a push goes to, or `undefined` when it is not one this app will push to: the host is on the short list, the
 * address has no credential, port, query or fragment, and names exactly one repository there.
 */
export const pushAddress = (raw: string): string | undefined => {
    const address = raw.trim();

    if (Buffer.byteLength(address) > ADDRESS_MAX_BYTES || [...address].some((character) => (character.codePointAt(0) ?? 0) < 32) || !address.startsWith("https://")) {
        return undefined;
    }

    const [authority = "", ...segments] = address.slice("https://".length).split("/");
    const user = authority.endsWith(`@${AZURE_HOST}`) ? authority.slice(0, -AZURE_HOST.length - 1) : undefined;
    const host = user === undefined ? authority : AZURE_HOST;

    if (!REMOTE_HOSTS.has(host)) {
        return undefined;
    }

    const repoPath = (segments.at(-1) === "" ? segments.slice(0, -1) : segments).join("/");
    const remote = host === AZURE_HOST ? azureRepo(user, repoPath) : ownerAndName(host, repoPath);

    // The form pushed to is longer than the address when that had no `.git`, and it is the one the computer signs back.
    return remote !== undefined && Buffer.byteLength(remote) <= ADDRESS_MAX_BYTES ? remote : undefined;
};

const exists = async (target: string): Promise<boolean> => {
    try {
        await access(target);

        return true;
    } catch {
        return false;
    }
};

export const realpathOrEmpty = async (target: string): Promise<string> => {
    try {
        return await realpath(target);
    } catch {
        return "";
    }
};

const EXTENDED_UNC_PREFIX = /^\\\\\?\\UNC\\/iu;
const EXTENDED_PREFIX = /^\\\\\?\\/u;

/**
 * Whether the folder the commit runs in is the one that was approved. Windows spells the approval's canonical path with the `\\?\` prefix
 * that `realpath` drops, and its paths do not differ by case.
 */
export const isApprovedFolder = (resolved: string, approved: string, platform: NodeJS.Platform): boolean => {
    if (platform !== "win32") {
        return resolved === approved;
    }

    const plain = (value: string): string => value.replace(EXTENDED_UNC_PREFIX, "\\\\").replace(EXTENDED_PREFIX, "").toLowerCase();

    return plain(resolved) === plain(approved);
};

/**
 * The folder's own `.git` is the git directory and the common one: a linked worktree or a redirected git directory would have the commit write
 * objects and refs, and read hooks, outside the folder the person shared.
 */
const requireOwnGitFolder = async (run: Run, folder: string): Promise<void> => {
    const own = (await isRealDirectory(path.join(folder, ".git"))) ? await realpathOrEmpty(path.join(folder, ".git")) : "";
    const absolute = await run(["rev-parse", "--absolute-git-dir"]);
    const common = await run(["rev-parse", "--git-common-dir"]);

    if (own === "" || absolute.code !== 0 || common.code !== 0 || (await realpathOrEmpty(absolute.stdout.replace(TRAILING_NEWLINE, ""))) !== own || (await realpathOrEmpty(path.resolve(folder, common.stdout.replace(TRAILING_NEWLINE, "")))) !== own) {
        throw new Error(NOT_A_REPOSITORY);
    }
};

/**
 * `folder` is the linked worktree git made under the repository's own `.git/worktrees`, and nothing else: its `.git` is a file (not a link), the
 * git directory git reads from it is a direct child of `<parent>/.git/worktrees`, its common directory is `<parent>/.git`, and that git directory
 * names this folder's `.git` back. The `.git` file and the git directory's `commondir` can both be rewritten by whoever can write the worktree, so
 * each is checked against the other and against the repository's own `.git`, which is the one thing here that is the person's.
 */
const requireLinkedWorktree = async (run: Run, folder: string, parent: string): Promise<void> => {
    const parentGit = (await isRealDirectory(path.join(parent, ".git"))) ? await realpathOrEmpty(path.join(parent, ".git")) : "";
    const marker = path.join(folder, ".git");
    const absolute = await run(["rev-parse", "--absolute-git-dir"]);
    const common = await run(["rev-parse", "--git-common-dir"]);

    if (parentGit === "" || !(await isRealFile(marker)) || absolute.code !== 0 || common.code !== 0) {
        throw new Error(NOT_A_REPOSITORY);
    }

    const admin = await realpathOrEmpty(absolute.stdout.replace(TRAILING_NEWLINE, ""));
    const reportedCommon = await realpathOrEmpty(path.resolve(folder, common.stdout.replace(TRAILING_NEWLINE, "")));

    if (admin === "" || reportedCommon !== parentGit || path.dirname(admin) !== path.join(parentGit, "worktrees")) {
        throw new Error(NOT_A_REPOSITORY);
    }

    // The folder git admin keeps for this worktree says where the worktree is: it must be this one.
    const pointer = await readSmallText(path.join(admin, "gitdir"));
    const pointed = pointer === undefined ? "" : await realpathOrEmpty(path.resolve(admin, pointer.split("\n", 1)[0]?.trim() ?? ""));

    if (pointed === "" || pointed !== (await realpathOrEmpty(marker))) {
        throw new Error(NOT_A_REPOSITORY);
    }
};

/** The repository is the shared folder itself (or, with `parent`, a linked worktree of the shared folder), and its own settings are plain. */
export const requireRepo = async (run: Run, folder: string, parent?: string): Promise<void> => {
    const top = await run(["rev-parse", "--show-toplevel"]);
    const topReal = top.code === 0 ? await realpathOrEmpty(top.stdout.replace(TRAILING_NEWLINE, "")) : "";

    if (topReal === "" || topReal !== folder) {
        throw new Error(NOT_A_REPOSITORY);
    }

    await (parent === undefined ? requireOwnGitFolder(run, folder) : requireLinkedWorktree(run, folder, parent));

    const settings = await run(["config", "--local", "--list", "-z"]);

    // `.lfsconfig` is read from the working tree, and from the index or the last commit when it is absent there, so what it names for large
    // files is the repository's own say, which the allowlist cannot see.
    if (settings.code !== 0 || !settingsArePlain(settings.stdout) || (await exists(path.join(folder, ".lfsconfig"))) || (await tracksLfsConfig(run))) {
        throw new Error(SETTINGS_REFUSED);
    }
};

/** Whether the index or the last commit holds a `.lfsconfig`, even when the working tree has none. */
const tracksLfsConfig = async (run: Run): Promise<boolean> => {
    const indexed = await run(["ls-files", "--cached", "-z", "--", ".lfsconfig"]);
    const committed = await run(["ls-tree", "-z", "HEAD", "--", ".lfsconfig"]);

    if (indexed.code !== 0 || indexed.stdout !== "" || committed.stdout !== "") {
        return true;
    }

    if (committed.code === 0) {
        return false;
    }

    // No commit yet: there is nothing to read there, and the missing history is told on its own later.
    const head = await run(["rev-parse", "--verify", "-q", "HEAD"]);

    return head.code === 0;
};

const hasControl = (character: string): boolean => {
    const code = character.codePointAt(0) ?? 0;

    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};

const REMOTE_HEAD = /^refs\/remotes\/[^/]+\/HEAD$/u;

/** Whether a line of `for-each-ref` (`refname<TAB>symref`) is a symbolic tracking ref other than a remote's own `HEAD`. */
const isSymbolicTrackingRef = (line: string): boolean => {
    const [name = "", target = ""] = line.split("\t", 2);

    return target !== "" && !REMOTE_HEAD.test(name);
};

/** The branch the commit goes on: a real one, and not the repository's default. */
const requireBranch = async (run: Run): Promise<string> => {
    // The full ref, not `--short`: a tag of the same name makes the short form `heads/<name>`, and a name is taken as git prints it, not trimmed.
    const head = await run(["symbolic-ref", "-q", "HEAD"]);
    const ref = head.stdout.replace(TRAILING_NEWLINE, "");
    const branch = ref.startsWith(HEADS_PREFIX) ? ref.slice(HEADS_PREFIX.length) : "";

    if (branch === "" || branch.startsWith("-") || head.code !== 0) {
        throw new Error(DETACHED);
    }

    if ((await exitOf(run, ["check-ref-format", "--branch", branch])) !== 0) {
        throw new Error(DETACHED);
    }

    // The detail the computer signs back names the branch, and that line is held to a size: a branch too long for it is refused before anything is made.
    if (new TextEncoder().encode(branch).length > BRANCH_MAX_BYTES) {
        throw new Error(BRANCH_UNREPORTABLE);
    }

    // The signed line is read as plain text on the other side: a control character, whatever git allows, would fail it after the push. A name
    // that is not UTF-8 reads here with a replacement character, and the push would then name another branch than the one committed to.
    if ([...branch].some((character) => hasControl(character) || character === "\u{FFFD}")) {
        throw new Error(BRANCH_UNREPORTABLE);
    }

    // The full ref: a tag that shares the short name makes `--short` print `remotes/origin/<name>`, which would pass for another branch.
    const named = await run(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
    const namedRef = named.stdout.replace(TRAILING_NEWLINE, "");
    const defaultBranch = named.code === 0 && namedRef.startsWith(ORIGIN_HEADS_PREFIX) ? namedRef.slice(ORIGIN_HEADS_PREFIX.length) : "";

    // A repository that does not name its default branch (`git remote set-head origin -a`) is refused: a commit and push to a default branch
    // this app cannot recognise would go straight to it.
    if (defaultBranch === "") {
        throw new Error(DEFAULT_UNKNOWN);
    }

    // A push to the repository's address also writes the tracking ref of any remote that has that address, wherever its fetch mapping puts it,
    // through a symbolic ref if it is one, and that could move a local branch: no tracking ref but a remote's `HEAD` may be symbolic.
    const tracking = await run(["for-each-ref", "--format=%(refname)\t%(symref)", "refs/remotes/"]);

    if (tracking.code !== 0 || tracking.stdout.split("\n").some((line) => isSymbolicTrackingRef(line))) {
        throw new Error(SETTINGS_REFUSED);
    }

    if (branch === defaultBranch || DEFAULT_BRANCH_NAMES.has(branch)) {
        throw new Error(DEFAULT_BRANCH);
    }

    return branch;
};

/** Git takes an address that is also a remote's name as that remote, with its own address and its own mapping of where a push is recorded: none may be named so. */
export const isRemoteName = async (run: Run, address: string): Promise<boolean> => {
    const names = await run(["remote"]);

    return names.code !== 0 || names.stdout.split("\n").some((name) => name === address || name === address.replace(TRAILING_DOT_GIT, ""));
};

/** Where the push goes: the address of `origin`'s push URL, checked, and whether the remote's fetch URL is that same address. */
const requireRemote = async (run: Run): Promise<{ remote: string; tracked: boolean }> => {
    const origin = await run(["remote", "get-url", "--push", "origin"]);

    if (origin.code !== 0 || origin.stdout.trim() === "") {
        throw new Error(NO_REMOTE);
    }

    const remote = pushAddress(origin.stdout);

    if (remote === undefined) {
        throw new Error(REMOTE_REFUSED);
    }

    if (await isRemoteName(run, remote)) {
        throw new Error(REMOTE_REFUSED);
    }

    // The remote-tracking branches are for what is fetched from `origin`: a push to another address (a fork) is not recorded on them.
    const fetched = await run(["remote", "get-url", "origin"]);

    // Recorded only where git's own default puts a remote's branches: under another mapping the ref could belong to a remote that is not this one.
    const mapping = await run(["config", "--get-all", "remote.origin.fetch"]);
    const isDefaultMapping = mapping.code === 0 && mapping.stdout.trim() === "+refs/heads/*:refs/remotes/origin/*";

    return { remote, tracked: isDefaultMapping && pushAddress(fetched.stdout) === remote };
};

/**
 * Nothing but this commit goes with the push: no commit that is on no remote, and nothing else staged. `pushed` is a commit an earlier step of the
 * same plan pushed, which a push to an address the remote is not named by leaves no tracking ref of.
 */
const requireOnlyThisChat = async (run: Run, paths: ReadonlyArray<string>, pushed?: string): Promise<string> => {
    // The tip this check judges, read first and named in the check: the commit is made on it, or not made.
    const head = await run(["rev-parse", "--verify", "HEAD"]);
    const tip = head.stdout.trim();

    if (tip === "" || head.code !== 0) {
        throw new Error(NO_HISTORY);
    }

    const unpushed = await run(["rev-list", "--count", tip, "--not", "--remotes", ...(pushed === undefined ? [] : [pushed])]);

    if (unpushed.code !== 0) {
        throw new Error(NO_HISTORY);
    }

    if (Number(unpushed.stdout.trim()) > 0) {
        throw new Error(LOCAL_COMMITS);
    }

    const chosen = new Set(paths);
    // `--no-renames`: a rename's source is listed too, so a staged removal of a file that is not the chat's cannot hide behind its new name.
    const staged = await run(["diff", "--cached", "--name-only", "--no-renames", "-z"]);

    if (staged.code !== 0 || staged.stdout.split("\0").some((name) => name !== "" && !chosen.has(name))) {
        throw new Error(OTHER_STAGED);
    }

    return tip;
};

/** A directory that is itself, not a link to one: a `.git` that links elsewhere would have the commit write there. */
const isRealDirectory = async (target: string): Promise<boolean> => {
    try {
        const found = await lstat(target);

        return found.isDirectory();
    } catch {
        return false;
    }
};

/** A regular file that is itself, not a link to one. */
const isRealFile = async (target: string): Promise<boolean> => {
    try {
        const found = await lstat(target);

        return found.isFile();
    } catch {
        return false;
    }
};

/** The text of a small regular file (git's own pointer files are one line), or `undefined` when it is missing, a link, or large. */
const readSmallText = async (target: string): Promise<string | undefined> => {
    try {
        const found = await lstat(target);

        return found.isFile() && found.size <= SMALL_FILE_BYTES ? await readFile(target, "utf8") : undefined;
    } catch {
        return undefined;
    }
};

/** Whether a path of the working tree is a directory: `add` and `commit` take everything under one named. */
const isDirectory = async (folder: string, name: string): Promise<boolean> => {
    try {
        const found = await lstat(path.join(folder, name));

        return found.isDirectory();
    } catch {
        return false;
    }
};

/**
 * Whether committing `name` would take a deletion that `taken` does not hold: where a file stands in a folder's place, or a folder in a file's, git
 * stages the new one only by dropping the old. Such a commit is refused before anything is staged, or it stays on this computer and blocks the next.
 */
const dropsOther = (entries: ReadonlyArray<StatusEntry>, name: string, taken: ReadonlyArray<string>): boolean =>
    entries.some((entry) => entry.xy.includes("D") && !taken.includes(entry.name) && (entry.name.startsWith(`${name}/`) || name.startsWith(`${entry.name}/`)));

/**
 * The paths of one entry that the index does not hold as the working copy does. The old path of a rename git sees in the working copy alone
 * (`git add -N`) is still in the index: its removal is staged too.
 */
const unstagedOf = ({ isUnstaged, name, source, xy }: StatusEntry): string[] => [
    ...(isUnstaged ? [name] : []),
    ...(source !== undefined && xy[1] === "R" ? [source] : []),
];

/** What stands against committing one of the chat's files that git sees a change in; `entry.isPartlyStaged` is the third thing that does. */
interface JudgedEntry {
    entry: StatusEntry;
    /** The path is now a directory: git would take what is under it. */
    isDirectory: boolean;
    /** A rename whose source is not the chat's: committing it would commit the removal of a file that is not. */
    isOtherStaged: boolean;
}

/**
 * The entries of `chosen` paths with the reasons no commit may take them, in the order git listed them. A commit refuses on the first reason,
 * and a plan marks such a path instead, so both read one judgement.
 */
const judgeEntries = async (entries: ReadonlyArray<StatusEntry>, chosen: ReadonlySet<string>, folder: string): Promise<JudgedEntry[]> => {
    const judged: JudgedEntry[] = [];

    for (const entry of entries) {
        if (chosen.has(entry.name)) {
            // eslint-disable-next-line no-await-in-loop -- a few paths, one stat each
            judged.push({ entry, isDirectory: await isDirectory(folder, entry.name), isOtherStaged: entry.source !== undefined && !chosen.has(entry.source) });
        }
    }

    return judged;
};

/**
 * The chat's files that git sees a change in: modified, added, deleted, renamed or untracked. A file that was made and removed again, one
 * that is ignored and one that did not change are left out, so they do not fail the whole `add`. Nothing the chat did not name is taken,
 * and a named path that is now a directory is refused: git would take what is under it.
 */
const changedAmong = async (run: Run, folder: string, paths: ReadonlyArray<string>): Promise<Changes> => {
    const status = await run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all", "--", ...paths]);

    // A failed read is not "nothing changed".
    if (status.code !== 0) {
        throw new Error(STAGE_FAILED);
    }

    const chosen = new Set(paths);
    const changes: Changes = { all: [], toAdd: [] };

    const judged = await judgeEntries(statusEntries(status.stdout), chosen, folder);

    for (const { entry, isDirectory: isNowDirectory, isOtherStaged } of judged) {
        if (isOtherStaged) {
            throw new Error(OTHER_STAGED);
        }

        if (entry.isPartlyStaged) {
            throw new Error(PARTLY_STAGED);
        }

        if (isNowDirectory) {
            throw new Error(STAGE_FAILED);
        }

        changes.all.push(entry.name, ...(entry.source === undefined ? [] : [entry.source]));
        changes.toAdd.push(...unstagedOf(entry));
    }

    // Of the whole tree: what a path drops need not be one of the chat's. Only a tracked file can be dropped.
    const tree = await readTree(run, "no");

    if (changes.all.some((name) => dropsOther(tree, name, changes.all))) {
        throw new Error(STAGE_FAILED);
    }

    return changes;
};

/** Git makes no commit of chosen files while one of these is under way, and a plain commit would conclude it. */
const requireNoMerge = async (run: Run): Promise<void> => {
    for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
        // eslint-disable-next-line no-await-in-loop -- two refs
        if ((await exitOf(run, ["rev-parse", "--verify", "-q", ref])) === 0) {
            throw new Error(MERGE_IN_PROGRESS);
        }
    }
};

/** Makes the commit of the files `add` staged, and answers git's exit code: `--only` for one commit, an index of its own under a plan. */
type MakeCommit = (commit: { changes: Changes; staged: ReadonlyMap<string, string> }) => Promise<number>;

/**
 * How the commit is made. Nothing is skipped (`--no-verify` is never passed), and any other staged change stays. Under a plan the person was shown
 * what the files hold, so exactly that is committed, after it is checked to be that; otherwise `--only` takes these paths as they are when git reads them.
 */
const makeCommitOf = (run: Run, folder: string, request: CommitRequest & { checkedHead: string }, plan: HeldPlan | undefined): MakeCommit =>
    plan === undefined
        ? async ({ changes }) => await exitOf(run, ["commit", "--only", "-m", request.message, "--", ...changes.all], { untilDeadline: true })
        : async ({ changes, staged }) => {
              await requireShown(folder, plan, changes, staged);

              return await commitEntries(run, folder, { entries: staged, message: request.message, names: changes.all, parent: request.checkedHead });
          };

/** Stages the chat's files that changed and commits them, as the person's own git setup has hooks and signing; returns the new commit's id. */
const stageAndCommit = async (
    run: Run,
    folder: string,
    request: CommitRequest & { checkedHead: string },
    unstage: (paths: ReadonlyArray<string>, staged: ReadonlyMap<string, string> | undefined) => Promise<void>,
    makeCommit: MakeCommit,
): Promise<string> => {
    const changes = await changedAmong(run, folder, request.paths);

    if (changes.all.length === 0) {
        throw new Error(NOTHING_TO_COMMIT);
    }

    let sha: string;
    // What `add` put in the index for each path, to take out again only what is still that.
    let staged: ReadonlyMap<string, string> | undefined;

    try {
        if (changes.toAdd.length > 0 && (await exitOf(run, ["add", "--", ...changes.toAdd], { untilDeadline: true })) !== 0) {
            throw new Error(STAGE_FAILED);
        }

        // Of every file of the commit: what `add` put there, and what the person had staged already.
        staged = await indexEntries((args) => run(args), changes.all);

        const before = await run(["rev-parse", "HEAD"]);

        // A commit that landed since the history was checked is one this chat did not make, and would go with the push.
        if (before.stdout.trim() !== request.checkedHead) {
            throw new Error(LOCAL_COMMITS);
        }

        const committed = await makeCommit({ changes, staged });

        if (committed !== 0) {
            throw new Error(COMMIT_FAILED);
        }

        const after = await run(["rev-parse", "HEAD"]);

        sha = after.stdout.trim();
        await requireOnlyTheseFiles(run, { expected: changes.all, parent: before.stdout.trim(), paths: request.paths, sha });
        // A hook that formats the files and adds them again (`--only` gives it an index of its own) commits the formatted bytes and leaves the
        // older ones staged here. Only an entry that is still what it was before the commit goes: one staged since is the person's.
        await unstage(changes.all, staged);
    } catch (error) {
        // Whatever stopped it (a refusal, a cancel, the deadline, a commit a hook changed): what `add` staged goes back, and a commit that was
        // made stays here and is not pushed. None of it was staged before, since a file staged in part is refused.
        await unstage(changes.toAdd, staged);

        throw error;
    }

    return sha;
};

/**
 * The commit that was made is the one that was asked for: one commit on the parent it started from, holding only the chosen files. A hook
 * runs after the check of what is staged and can add a file, drop one or make a commit of its own; such a commit stays here and is not pushed.
 */
const requireOnlyTheseFiles = async (
    run: Run,
    commit: { expected: ReadonlyArray<string>; parent: string; paths: ReadonlyArray<string>; sha: string },
): Promise<void> => {
    const parents = await run(["rev-list", "--parents", "-n", "1", commit.sha]);
    const changed = await run(["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "-z", commit.sha]);
    const chosen = new Set(commit.paths);
    const names = new Set(changed.stdout.split("\0").filter((name) => name !== ""));

    if (
        parents.code !== 0 ||
        changed.code !== 0 ||
        parents.stdout.trim() !== `${commit.sha} ${commit.parent}` ||
        [...names].some((name) => !chosen.has(name)) ||
        commit.expected.some((name) => !names.has(name))
    ) {
        throw new Error(HOOK_CHANGED_COMMIT);
    }
};

/** Records the pushed commit as the branch on the remote. After the push: no deadline and no cancel is read, and a failure changes nothing that was signed. */
const recordPushed = async (git: Git, record: { branch: string; cwd: string; env: NodeJS.ProcessEnv; expected: string; sha: string }): Promise<void> => {
    try {
        // Only if the ref still holds what it held before the push (an empty value: still none): a fetch that ran meanwhile has the newer tip.
        await git([...SAFE_FLAGS, "update-ref", "--no-deref", `refs/remotes/origin/${record.branch}`, record.sha, record.expected], { cwd: record.cwd, env: record.env, timeoutMs: RECORD_TIMEOUT_MS });
    } catch {
        // The next commit on the branch is refused as one that is on no remote; the person asks the agent.
    }
};

interface Session {
    /** The shared folder's real path. */
    approved: string;
    env: NodeJS.ProcessEnv;
    /** Where every git step runs: `approved`, or the worktree the core registered under it. */
    folder: string;
    run: Run;
}

/** The folder a commit or its plan runs in, judged against the approval, and git run there within the call's time. */
const openSession = async (
    request: Pick<CommitRequest, "expiresAt" | "folderPath" | "signal" | "worktree">,
    git: Git,
    now: () => number,
): Promise<Session> => {
    const deadline = Math.min(request.expiresAt - SIGN_MARGIN_MS, now() + COMMIT_TIMEOUT_MS);
    const env = isolatedGitEnvironment(process.env, process.platform);
    const approved = await realpathOrEmpty(request.folderPath);

    // The approval holds the folder's canonical path: one that now resolves elsewhere (swapped for a link) is not the folder that was approved.
    if (approved === "" || !isApprovedFolder(approved, request.folderPath, process.platform)) {
        throw new Error(NOT_A_REPOSITORY);
    }

    // Where every git step runs: the approved folder, or the worktree the core registered under it. One value from here on, so no step can run
    // in, or stage a path of, the other tree.
    const folder = request.worktree === undefined ? approved : await realpathOrEmpty(request.worktree.path);

    if (folder === "" || (request.worktree !== undefined && !isApprovedFolder(folder, request.worktree.path, process.platform))) {
        throw new Error(NOT_A_REPOSITORY);
    }

    const run: Run = async (args, { indexFile, maxOutputBytes, untilDeadline = false } = {}) => {
        const remaining = deadline - now();

        if (remaining <= 0) {
            throw new Error(TIMED_OUT);
        }

        if (request.signal?.aborted === true) {
            throw new Error(CANCELLED);
        }

        return await git([...SAFE_FLAGS, ...args], {
            cwd: folder,
            env: indexFile === undefined ? env : { ...env, GIT_INDEX_FILE: indexFile },
            keepsEnd: untilDeadline,
            ...(maxOutputBytes !== undefined && { maxOutputBytes }),
            signal: request.signal,
            timeoutMs: untilDeadline ? remaining : Math.min(STEP_TIMEOUT_MS, remaining),
        });
    };

    return { approved, env, folder, run };
};

export interface CommitPlan {
    /** One for each of the request's paths, by index (`commit-plan.ts#statesOf`). */
    states: string[];
    token: string;
}

/**
 * Reads how the chat's files stand, for several commits made from them: the checks a commit would make first, then what each path has to commit.
 * Writes nothing to the repository. Rejects with the phrase the commit itself would.
 */
export const planCommit = async (request: Omit<CommitRequest, "message" | "planToken">, git: Git = runGitCommand, now: () => number = Date.now): Promise<CommitPlan> => {
    const session = await openSession(request, git, now);
    const { approved, folder, run } = session;

    await requireRepo(run, folder, request.worktree === undefined ? undefined : approved);

    const branch = await requireBranch(run);
    const { remote } = await requireRemote(run);

    // Said now, not after the person has written the messages.
    await requireNoMerge(run);

    const head = await requireOnlyThisChat(run, request.paths);
    const entries = await readTree(run);
    const states = statesOf(request.paths, entries);
    const judged = await judgeEntries(entries, new Set(request.paths), folder);

    // As a commit refuses it: a staged rename whose source is not the chat's would commit the removal of a file that is not.
    if (judged.some(({ isOtherStaged }) => isOtherStaged)) {
        throw new Error(OTHER_STAGED);
    }

    // A named path that is now a directory is one git would take the contents of: no commit takes it.
    for (const { entry, isDirectory: isNowDirectory } of judged) {
        if (isNowDirectory) {
            states[request.paths.indexOf(entry.name)] = "";
        }
    }

    // Nor one whose commit would drop a deletion it cannot take: a path under such a directory, or a file in the place of a folder that held others.
    const offered = request.paths.filter((_, index) => states[index] !== "");

    for (const [index, name] of request.paths.entries()) {
        if (dropsOther(entries, name, offered)) {
            states[index] = "";
        }
    }

    // A rename's source stays in the plan with its new name, though no state of its own says so.
    const sources = new Set(entries.flatMap(({ name, source }) => (source !== undefined && request.paths.includes(name) ? [source] : [])));
    const changed = request.paths.filter((name, index) => states[index] !== "" || sources.has(name));

    if (changed.length === 0) {
        throw new Error(NOTHING_TO_COMMIT);
    }

    const { prints, staged } = await printsOf(run, folder, changed);
    const token = holdPlan({ branch, folder, head, paths: changed, prints, pushed: false, remote, staged, tree: treeOf(entries) }, now());

    return { states, token };
};

/** Commits and pushes the chat's files. Resolves the branch, the commit and the address; rejects with a fixed phrase. */
export const commitAndPush = async (request: CommitRequest, git: Git = runGitCommand, now: () => number = Date.now): Promise<CommitResult> => {
    // Taken out before anything runs: a commit of a plan that does not succeed ends the series.
    const plan = request.planToken === undefined ? undefined : takePlan(request.planToken, now());

    if (plan === undefined && request.planToken !== undefined) {
        throw new Error(TREE_CHANGED);
    }

    const session = await openSession(request, git, now);
    const { approved, env, folder, run } = session;

    await requireRepo(run, folder, request.worktree === undefined ? undefined : approved);

    const branch = await requireBranch(run);
    const { remote, tracked } = await requireRemote(run);

    // Under a plan a file another commit of it will take, or one left out, may be staged: the commit leaves it as it is.
    const checkedHead = await requireOnlyThisChat(run, plan === undefined ? request.paths : [...plan.paths, ...request.paths], plan?.pushed ? plan.head : undefined);

    if (plan !== undefined) {
        await requirePlanned(session, plan, { branch, head: checkedHead, paths: request.paths, remote });
        // A merge that changed no file leaves the tree as the plan found it, and a plain commit would conclude it.
        await requireNoMerge(run);
    }

    const recordStep: GitStep = async (args, stepEnv) => await git([...SAFE_FLAGS, ...args], { cwd: folder, env: stepEnv, timeoutMs: RECORD_TIMEOUT_MS });
    const sha = await stageAndCommit(run, folder, { ...request, checkedHead }, async (paths, staged) => await unstagePaths(recordStep, { cwd: folder, env }, paths, staged), makeCommitOf(run, folder, { ...request, checkedHead }, plan));

    const tracking = tracked ? await run(["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]) : undefined;

    // To the address that was checked, as a literal, and not to the name `origin`: a plain push of this branch, no force, no tags.
    const pushed = await run([...urlScopedFlags(remote), "push", "--no-follow-tags", "--recurse-submodules=no", "--", remote, `${sha}:refs/heads/${branch}`], {
        untilDeadline: true,
    });

    if (pushed.code !== 0) {
        throw new Error(PUSH_FAILED);
    }

    // A push to an address records the branch on the remote only when the address is the one the remote is named by, spelled the same. This
    // one was normalised, so it is recorded here: the next commit on the branch must not see this one as a commit that is on no remote.
    if (tracked) {
        await recordPushed(git, { branch, cwd: folder, env, expected: tracking?.code === 0 ? tracking.stdout.trim() : "", sha });
    }

    if (plan !== undefined && request.planToken !== undefined) {
        holdPlan(planAfter(plan, request.paths, sha), now(), request.planToken);
    }

    return { branch, remote, sha };
};

/** The one line the computer signs back: branch, commit id and address, tab separated (`acp_commit.rs#detail`). */
export const detailOf = (result: CommitResult): string => `${result.branch}\t${result.sha}\t${result.remote}`;

/** The line a plan is answered with: its token and one state for each path, by index. */
export const planDetailOf = (plan: CommitPlan): string => `plan\t${plan.token}\t${plan.states.join(",")}`;
