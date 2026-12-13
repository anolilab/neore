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
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { gitEnvironment, SIGN_MARGIN_MS } from "./clone";

/** The longest a commit and push may take, whatever the call allows. */
export const COMMIT_TIMEOUT_MS = 4 * 60_000;
/** The most the bookkeeping after a push may take. */
const RECORD_TIMEOUT_MS = 3000;
/** The longest one git step may take. */
const STEP_TIMEOUT_MS = 90_000;
/** The most output read from one git step: a list of staged paths. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

export const GIT_MISSING = "git is not installed on this computer";
export const NOT_A_REPOSITORY = "that folder is not the top of a git repository";
export const NO_HISTORY = "the repository has no commits yet";
export const SETTINGS_REFUSED = "this repository's own git settings are not ones this app will run git under";
export const DETACHED = "the repository is on no branch; check out a branch first";
export const DEFAULT_BRANCH = "this is the default branch; start a branch for this work first";
export const BRANCH_UNREPORTABLE = "the branch name is not one this app can report";
export const DEFAULT_UNKNOWN = "the repository does not say which branch is its default, so this app cannot tell";
export const NO_REMOTE = "the repository has no origin to push to";
export const REMOTE_REFUSED = "the repository's origin is not an https address this app will push to";
export const LOCAL_COMMITS = "this branch has commits that are not on a remote yet, and only a commit from this chat is pushed here";
export const OTHER_STAGED = "other files are already staged in this repository";
export const PARTLY_STAGED = "a file of this chat is staged in part, and staging it again would replace what was staged";
export const HOOK_CHANGED_COMMIT = "a hook changed what the commit holds, so it was not pushed; the commit stays on this computer";
export const STAGE_FAILED = "git could not stage this chat's files";
export const NOTHING_TO_COMMIT = "none of this chat's files has a change to commit";
export const COMMIT_FAILED = "git could not make the commit (a hook or signing may have refused it)";
export const PUSH_FAILED = "the commit was made here, but the push was refused or failed, and nothing was forced";
export const TIMED_OUT = "git did not finish in time";
export const CANCELLED = "the commit was cancelled";
export const FOLDER_NOT_APPROVED = "not approved on this computer";
export const PAIRING_CHANGED = "the pairing changed before the commit started, so it was not made";

/** Branches never committed to from here, besides the one the repository itself names as its default. */
const DEFAULT_BRANCH_NAMES = new Set(["dev", "develop", "development", "main", "master", "production", "release", "trunk"]);

/** Hosts a push may go to: the same short list a clone may name, over https, without credentials, port or query. */
const REMOTE_HOSTS = new Set(["bitbucket.org", "codeberg.org", "github.com", "gitlab.com"]);
const SEGMENT = /^[\w.-]{1,100}$/u;
const ORIGIN_HEADS_PREFIX = "refs/remotes/origin/";
const HEADS_PREFIX = "refs/heads/";
const TRAILING_DOT_GIT = /\.git$/u;
const TRAILING_NEWLINE = /\n$/u;
/** The longest branch name, in bytes: the signed detail (branch, commit id, address) must fit `acp_commit.rs#DETAIL_MAX`. */
const BRANCH_MAX_BYTES = 200;

export interface GitResult {
    code: number;
    stdout: string;
}

export interface GitOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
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
    /** The shared folder, from the person's approval. */
    folderPath: string;
    /** The commit message, already checked by the core. */
    message: string;
    /** The files this chat changed, relative, already checked by the core. */
    paths: ReadonlyArray<string>;
    /** Aborted when the person cancels: git is stopped. A commit already made, or a push already sent, is not undone. */
    signal?: AbortSignal;
}

export interface CommitResult {
    branch: string;
    /** `https://<host>/<owner>/<name>.git`, the address that was pushed to. */
    remote: string;
    sha: string;
}

/** Flags every step runs with: a repository's config cannot turn a monitor, a redirect or another protocol on. */
const SAFE_FLAGS = [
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
 * The certificate and redirect settings again for the owner's address and for the repository's own: git prefers the most specific
 * setting that matches, so one of the person's for this repository would otherwise outrank the generic ones.
 */
const urlScopedFlags = (remote: string): string[] =>
    [path.posix.dirname(remote.replace(TRAILING_DOT_GIT, "")), remote].flatMap((prefix) => ["-c", `http.${prefix}.sslVerify=true`, "-c", `http.${prefix}.followRedirects=false`]);

/** The real git, run with `execFile` (no shell): the arguments are fixed flags and values this file checked. */
export const runGitCommand: Git = async (args, { cwd, env, signal, timeoutMs }) =>
    await new Promise<GitResult>((resolve, reject) => {
        // `git` is the person's own, found on their PATH like the agents they run, and run by its absolute path, never by a bare name.
        const program = process.platform === "win32" ? findWindowsGit(env.PATH ?? env.Path, existsSync) : findPosixGit(env.PATH, isExecutableFile);

        if (program === undefined) {
            reject(new Error(GIT_MISSING));

            return;
        }

        // A stop or a deadline ends git with SIGTERM, not SIGKILL: git removes its own lock files on it, and a killed one leaves `index.lock` behind.
        execFile(
            program,
            [...args],
            { cwd, env, killSignal: "SIGTERM", maxBuffer: MAX_OUTPUT_BYTES, signal, timeout: timeoutMs, windowsHide: true },
            (error, stdout) => {
                if (error === null) {
                    resolve({ code: 0, stdout });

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

                // A hook that prints more than the buffer holds gets git killed: that is a failed step, not a timeout.
                if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
                    resolve({ code: 1, stdout: "" });

                    return;
                }

                if ((error as { killed?: boolean }).killed === true) {
                    reject(new Error(TIMED_OUT));

                    return;
                }

                const { code } = error as { code?: unknown };

                resolve({ code: typeof code === "number" ? code : 1, stdout: typeof stdout === "string" ? stdout : "" });
            },
        );
    });

/**
 * The https address a push goes to, or `undefined` when it is not one this app will push to: the host is on the short list, the
 * address has no credential, port, query or fragment, and names exactly an owner and a repository.
 */
export const pushAddress = (raw: string): string | undefined => {
    const address = raw.trim();

    if (address.length > 300 || [...address].some((character) => (character.codePointAt(0) ?? 0) < 32)) {
        return undefined;
    }

    const rest = address.startsWith("https://") ? address.slice("https://".length) : undefined;
    const [host, ...segments] = rest?.split("/") ?? [];

    if (host === undefined || !REMOTE_HOSTS.has(host)) {
        return undefined;
    }

    const parts = segments.at(-1) === "" ? segments.slice(0, -1) : segments;

    if (parts.length !== 2) {
        return undefined;
    }

    const [owner, repo] = parts as [string, string];
    // The name's own length is limited, not the name with its `.git`.
    const name = repo.endsWith(".git") ? repo.slice(0, -".git".length) : repo;

    return [owner, name].every((part) => SEGMENT.test(part) && !part.startsWith(".")) ? `https://${host}/${owner}/${name}.git` : undefined;
};

/** The settings a repository may hold: what git itself writes, and nothing that names a program or moves where git writes or pushes. */
const PLAIN_KEYS: ReadonlyArray<RegExp> = [
    /^core\.(?:autocrlf|bare|eol|filemode|ignorecase|logallrefupdates|longpaths|precomposeunicode|repositoryformatversion|safecrlf|symlinks|untrackedcache)$/u,
    /^branch\..+\.(?:description|merge|rebase|remote|vscode-merge-base)$/u,
    /^remote\..+\.(?:fetch|partialclonefilter|promisor|pushurl|tagopt|url)$/u,
    /^submodule\..+\.(?:active|url)$/u,
    /^extensions\.objectformat$/u,
    /^(?:commit|tag)\.gpgsign$/u,
    /^user\.(?:email|name|signingkey)$/u,
    /^(?:fetch\.prune|init\.defaultbranch|lfs\.repositoryformatversion|pull\.(?:ff|rebase)|push\.default|rebase\.autostash)$/u,
];
/** The values git-lfs itself writes for its filter: any other program there is the repository's own. */
/** The only values git-lfs writes for how it signs in to a host; it saves them in the repository's own config after a push. */
const LFS_ACCESS = /^lfs\..+\.access$/u;
const LFS_ACCESS_VALUES = new Set(["basic", "negotiate", "none"]);
const LFS_FILTER = new Map([
    ["filter.lfs.clean", "git-lfs clean -- %f"],
    ["filter.lfs.process", "git-lfs filter-process"],
    ["filter.lfs.required", "true"],
    ["filter.lfs.smudge", "git-lfs smudge -- %f"],
]);

const REMOTE_FETCH = /^remote\..+\.fetch$/u;

/** A fetch mapping that records only under `refs/remotes/`: the place a push records what it sent, so it cannot reach a local branch. */
const mapsIntoTracking = (refspec: string): boolean => {
    const destination = refspec.includes(":") ? refspec.slice(refspec.indexOf(":") + 1) : "refs/remotes/";

    return destination.startsWith("refs/remotes/");
};

const isPlainSetting = (entry: string): boolean => {
    const [key = "", ...value] = entry.split("\n");
    const lowered = key.toLowerCase();
    const lfs = LFS_FILTER.get(lowered);

    if (REMOTE_FETCH.test(lowered)) {
        return mapsIntoTracking(value.join("\n"));
    }

    if (LFS_ACCESS.test(lowered)) {
        return LFS_ACCESS_VALUES.has(value.join("\n"));
    }

    return lfs === undefined ? PLAIN_KEYS.some((pattern) => pattern.test(lowered)) : value.join("\n") === lfs;
};

/**
 * Whether the repository's own config (`git config --local --list -z`) holds only settings that cannot run a program or move
 * where git writes or pushes: a short allowlist, and anything else (a hooks path, a filter, a signing program, an ssh command, a
 * credential helper, an include, a URL rewrite, an alias) makes it not plain. A push address in it is judged separately.
 */
export const settingsArePlain = (listing: string): boolean =>
    listing
        .split("\0")
        .filter((entry) => entry !== "")
        .every((entry) => isPlainSetting(entry));

/** `untilDeadline`: a step that runs hooks or sends data gets all the time left, since cutting it off can leave a lock or a half push. */
type Run = (args: ReadonlyArray<string>, options?: { untilDeadline?: boolean }) => Promise<GitResult>;

/** The exit code of one git step. */
const exitOf = async (run: Run, args: ReadonlyArray<string>, options?: { untilDeadline?: boolean }): Promise<number> => {
    const result = await run(args, options);

    return result.code;
};

const exists = async (target: string): Promise<boolean> => {
    try {
        await access(target);

        return true;
    } catch {
        return false;
    }
};

const realpathOrEmpty = async (target: string): Promise<string> => {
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

/** The repository is the shared folder itself, and its own settings are plain. */
const requireRepo = async (run: Run, folder: string): Promise<void> => {
    const top = await run(["rev-parse", "--show-toplevel"]);
    const topReal = top.code === 0 ? await realpathOrEmpty(top.stdout.replace(TRAILING_NEWLINE, "")) : "";

    if (topReal === "" || topReal !== folder) {
        throw new Error(NOT_A_REPOSITORY);
    }

    // The git directory and the common one are the folder's own `.git`: a linked worktree or a redirected git directory would have the commit
    // write objects and refs, and read hooks, outside the folder the person shared.
    const own = (await isRealDirectory(path.join(folder, ".git"))) ? await realpathOrEmpty(path.join(folder, ".git")) : "";
    const absolute = await run(["rev-parse", "--absolute-git-dir"]);
    const common = await run(["rev-parse", "--git-common-dir"]);

    if (own === "" || absolute.code !== 0 || common.code !== 0 || (await realpathOrEmpty(absolute.stdout.replace(TRAILING_NEWLINE, ""))) !== own || (await realpathOrEmpty(path.resolve(folder, common.stdout.replace(TRAILING_NEWLINE, "")))) !== own) {
        throw new Error(NOT_A_REPOSITORY);
    }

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

    // Git takes an address that is also a remote's name as that remote, with its own mapping of where the push is recorded: none is named so.
    const names = await run(["remote"]);

    if (names.code !== 0 || names.stdout.split("\n").some((name) => name === remote || name === remote.replace(TRAILING_DOT_GIT, ""))) {
        throw new Error(REMOTE_REFUSED);
    }

    // The remote-tracking branches are for what is fetched from `origin`: a push to another address (a fork) is not recorded on them.
    const fetched = await run(["remote", "get-url", "origin"]);

    // Recorded only where git's own default puts a remote's branches: under another mapping the ref could belong to a remote that is not this one.
    const mapping = await run(["config", "--get-all", "remote.origin.fetch"]);
    const isDefaultMapping = mapping.code === 0 && mapping.stdout.trim() === "+refs/heads/*:refs/remotes/origin/*";

    return { remote, tracked: isDefaultMapping && pushAddress(fetched.stdout) === remote };
};

/** Nothing but this commit goes with the push: no commit that is on no remote, and nothing else staged. */
const requireOnlyThisChat = async (run: Run, paths: ReadonlyArray<string>): Promise<string> => {
    // The tip this check judges, read first and named in the check: the commit is made on it, or not made.
    const head = await run(["rev-parse", "--verify", "HEAD"]);
    const tip = head.stdout.trim();

    if (tip === "" || head.code !== 0) {
        throw new Error(NO_HISTORY);
    }

    const unpushed = await run(["rev-list", "--count", tip, "--not", "--remotes"]);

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

interface Changes {
    /** Every path the commit takes: a rename names both its new and its old path. */
    all: string[];
    /** The paths whose working copy differs from the index: the only ones `add` has anything to do for. */
    toAdd: string[];
}

interface StatusEntry {
    /** Whether the index holds a change to the file that the working copy has changed again: `add` would replace the staged version. */
    isPartlyStaged: boolean;
    /** Whether the working copy differs from the index (`Y` is not blank). */
    isUnstaged: boolean;
    name: string;
    /** The path a rename or copy came from. */
    source?: string;
}

/** The entries of `git status --porcelain=v1 -z`: `XY path`, and after a rename or copy the path it came from. */
const statusEntries = (output: string): StatusEntry[] => {
    const fields = output.split("\0").filter((field) => field !== "");
    const entries: StatusEntry[] = [];

    for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index] ?? "";
        const isMove = field[0] === "R" || field[0] === "C";
        const source = isMove ? fields[index + 1] : undefined;

        entries.push({ isPartlyStaged: field[0] !== " " && field[0] !== "?" && field[1] !== " ", isUnstaged: field[1] !== " ", name: field.slice(3), ...(source !== undefined && { source }) });
        index += isMove ? 1 : 0;
    }

    return entries;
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

    for (const entry of statusEntries(status.stdout)) {
        if (!chosen.has(entry.name)) {
            continue;
        }

        // A rename whose source is not the chat's would commit the removal of a file that is not.
        if (entry.source !== undefined && !chosen.has(entry.source)) {
            throw new Error(OTHER_STAGED);
        }

        if (entry.isPartlyStaged) {
            throw new Error(PARTLY_STAGED);
        }

        // eslint-disable-next-line no-await-in-loop -- a few paths, one stat each
        if (await isDirectory(folder, entry.name)) {
            throw new Error(STAGE_FAILED);
        }

        changes.all.push(entry.name, ...(entry.source === undefined ? [] : [entry.source]));

        if (entry.isUnstaged) {
            changes.toAdd.push(entry.name);
        }
    }

    return changes;
};

/** Stages the chat's files that changed and commits them, as the person's own git setup has hooks and signing; returns the new commit's id. */
const stageAndCommit = async (
    run: Run,
    folder: string,
    request: CommitRequest & { checkedHead: string },
    unstage: (paths: ReadonlyArray<string>, staged: ReadonlyMap<string, string> | undefined) => Promise<void>,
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

        staged = changes.toAdd.length > 0 ? await indexEntries((args) => run(args), changes.toAdd) : undefined;

        const before = await run(["rev-parse", "HEAD"]);

        // A commit that landed since the history was checked is one this chat did not make, and would go with the push.
        if (before.stdout.trim() !== request.checkedHead) {
            throw new Error(LOCAL_COMMITS);
        }

        // `--only` commits these paths and leaves any other staged change; nothing is skipped (`--no-verify` is never passed).
        if ((await exitOf(run, ["commit", "--only", "-m", request.message, "--", ...changes.all], { untilDeadline: true })) !== 0) {
            throw new Error(COMMIT_FAILED);
        }

        const after = await run(["rev-parse", "HEAD"]);

        sha = after.stdout.trim();
        await requireOnlyTheseFiles(run, { expected: changes.all, parent: before.stdout.trim(), paths: request.paths, sha });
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

/** The index entry of each of these paths (`mode object stage`), by path. */
const indexEntries = async (read: (args: ReadonlyArray<string>) => Promise<GitResult>, paths: ReadonlyArray<string>): Promise<Map<string, string>> => {
    const listed = await read(["ls-files", "--stage", "-z", "--", ...paths]);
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
 * Takes these paths out of the index again, outside the deadline and the cancel: it runs when one of them has ended the commit. Only an
 * entry that is still what `add` put there goes: one the person staged since is theirs. A failure changes nothing that was signed.
 */
const unstagePaths = async (
    git: Git,
    where: { cwd: string; env: NodeJS.ProcessEnv },
    paths: ReadonlyArray<string>,
    staged: ReadonlyMap<string, string> | undefined,
): Promise<void> => {
    if (paths.length === 0) {
        return;
    }

    try {
        const now = staged === undefined ? undefined : await indexEntries(async (args) => await git([...SAFE_FLAGS, ...args], { ...where, timeoutMs: RECORD_TIMEOUT_MS }), paths);
        const ours = paths.filter((name) => staged === undefined || now?.get(name) === staged.get(name));

        if (ours.length > 0) {
            await git([...SAFE_FLAGS, "reset", "-q", "--", ...ours], { ...where, timeoutMs: RECORD_TIMEOUT_MS });
        }
    } catch {
        // The files stay staged; the next commit from another chat is refused as one with other files staged, and the person is told so.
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

/** Commits and pushes the chat's files. Resolves the branch, the commit and the address; rejects with a fixed phrase. */
export const commitAndPush = async (request: CommitRequest, git: Git = runGitCommand, now: () => number = Date.now): Promise<CommitResult> => {
    const deadline = Math.min(request.expiresAt - SIGN_MARGIN_MS, now() + COMMIT_TIMEOUT_MS);
    // A partial clone would fetch a missing object from its remote while the checks run, before the push address was judged: none is fetched.
    const inherited = gitEnvironment(process.env);
    // The search path is spelled `Path` on Windows: whichever spelling is there is cleaned, and the one `runGitCommand` reads is the one git gets.
    const cleaned = Object.fromEntries(
        (["PATH", "Path"] as const).flatMap((name) => (inherited[name] === undefined ? [] : [[name, absolutePathOnly(inherited[name], process.platform)]])),
    );
    const env = { ...inherited, GIT_NO_LAZY_FETCH: "1", ...cleaned };
    const folder = await realpathOrEmpty(request.folderPath);

    // The approval holds the folder's canonical path: one that now resolves elsewhere (swapped for a link) is not the folder that was approved.
    if (folder === "" || !isApprovedFolder(folder, request.folderPath, process.platform)) {
        throw new Error(NOT_A_REPOSITORY);
    }

    const run: Run = async (args, { untilDeadline = false } = {}) => {
        const remaining = deadline - now();

        if (remaining <= 0) {
            throw new Error(TIMED_OUT);
        }

        if (request.signal?.aborted === true) {
            throw new Error(CANCELLED);
        }

        return await git([...SAFE_FLAGS, ...args], { cwd: folder, env, signal: request.signal, timeoutMs: untilDeadline ? remaining : Math.min(STEP_TIMEOUT_MS, remaining) });
    };

    await requireRepo(run, folder);

    const branch = await requireBranch(run);
    const { remote, tracked } = await requireRemote(run);

    const checkedHead = await requireOnlyThisChat(run, request.paths);

    const sha = await stageAndCommit(run, folder, { ...request, checkedHead }, async (paths, staged) => await unstagePaths(git, { cwd: folder, env }, paths, staged));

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

    return { branch, remote, sha };
};

/** The one line the computer signs back: branch, commit id and address, tab separated (`acp_commit.rs#detail`). */
export const detailOf = (result: CommitResult): string => `${result.branch}\t${result.sha}\t${result.remote}`;
