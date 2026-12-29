import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { CommitRequest, Git, GitResult } from "./commit";
import {
    absolutePathOnly,
    BRANCH_UNREPORTABLE,
    CANCELLED,
    COMMIT_FAILED,
    commitAndPush,
    DEFAULT_BRANCH,
    DEFAULT_UNKNOWN,
    DETACHED,
    detailOf,
    findPosixGit,
    findWindowsGit,
    GIT_MISSING,
    HOOK_CHANGED_COMMIT,
    isApprovedFolder,
    LOCAL_COMMITS,
    NO_HISTORY,
    NO_REMOTE,
    NOT_A_REPOSITORY,
    NOTHING_TO_COMMIT,
    OTHER_STAGED,
    PARTLY_STAGED,
    PUSH_FAILED,
    pushAddress,
    REMOTE_REFUSED,
    runGitCommand,
    SETTINGS_REFUSED,
    settingsArePlain,
    STAGE_FAILED,
    STOP_WAIT_MS,
    TIMED_OUT,
} from "./commit";
import { DRAIN_MS } from "./git-group";

const REMOTE = "https://github.com/acme/app.git";
// Not a literal: a lint autofix would turn a plain-http address into https, and these are the ones that must be refused.
const PLAIN_HTTP = "http";
const RENAME = /^R\d*\ta\.txt\trenamed\.txt$/u;
const FORCE_OR_TAGS = /--force|-f |\+HEAD|--tags/u;
const folders: string[] = [];

// The code under test drops every `GIT_*` variable, so its real git steps read the developer's own config from here: point it at nothing.
let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "commit-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
});

afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(home, { force: true, recursive: true });
});

afterEach(async () => {
    const made = [...folders];

    folders.length = 0;
    await Promise.all(made.map(async (folder) => await rm(folder, { force: true, recursive: true })));
});

const isCommandScopeConfig = (name: string): boolean => name === "GIT_CONFIG_COUNT" || name.startsWith("GIT_CONFIG_KEY_") || name.startsWith("GIT_CONFIG_VALUE_");
const LOCATION_VARIABLES = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_WORK_TREE"]);

/** The environment of a fixture step: the temp repository only, and no config of the developer's. */
const fixtureEnvironment = (): NodeJS.ProcessEnv => {
    const kept = Object.entries(process.env).filter(([name]) => !LOCATION_VARIABLES.has(name) && !isCommandScopeConfig(name));

    return { ...Object.fromEntries(kept), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
};

const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", args, { cwd, encoding: "utf8", env: fixtureEnvironment() });

/**
 * A repository on branch `feature` whose only commit is also on a remote branch, with origin set to a github address, one tracked
 * file and a folder of another.
 */
const makeRepo = async (options: { branch?: string; defaultKnown?: boolean; origin?: string } = {}): Promise<string> => {
    const made = await mkdtemp(path.join(tmpdir(), "commit-"));
    const folder = await realpath(made);

    folders.push(folder);
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.name", "Test");
    git(folder, "config", "user.email", "test@example.com");
    git(folder, "config", "commit.gpgsign", "false");
    await writeFile(path.join(folder, "a.txt"), "one\n");
    await mkdir(path.join(folder, "src"));
    await writeFile(path.join(folder, "src", "b.txt"), "two\n");
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "first");

    if (options.origin !== "none") {
        git(folder, "remote", "add", "origin", options.origin ?? REMOTE);
    }

    git(folder, "update-ref", "refs/remotes/origin/main", "HEAD");

    // As a clone leaves it: the repository names its own default branch.
    if (options.defaultKnown !== false) {
        git(folder, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    }

    const branch = options.branch ?? "feature";

    if (branch !== "main") {
        git(folder, "checkout", "-q", "-b", branch);
    }

    return folder;
};

interface Pushes {
    calls: ReadonlyArray<string>[];
}

/** The real git for every step but the push, which is recorded and answered with `code`: nothing leaves the machine. */
const withPush = (pushes: Pushes, code = 0): Git => async (args, options): Promise<GitResult> => {
    if (args.includes("push")) {
        pushes.calls.push(args);

        return { code, stdout: "" };
    }

    return await runGitCommand(args, options);
};

const request = (folderPath: string, overrides: Partial<CommitRequest> = {}): CommitRequest => {
    return { expiresAt: Date.now() + 120_000, folderPath, message: "fix: change a", paths: ["a.txt"], ...overrides };
};

describe(absolutePathOnly, () => {
    it("keeps the absolute entries of a POSIX PATH in order and drops an empty or relative one", () => {
        expect(absolutePathOnly("/usr/bin::.:bin:/opt/tools", "linux")).toBe("/usr/bin:/opt/tools");
        expect(absolutePathOnly(undefined, "linux")).toBe("");
    });

    it("keeps a drive or a share on a Windows PATH, and drops the rest", () => {
        expect(absolutePathOnly(String.raw`C:\Git\cmd;;relative;\Repo;"D:\Tools";\\server\share\bin`, "win32")).toBe(
            String.raw`C:\Git\cmd;"D:\Tools";\\server\share\bin`,
        );
    });
});

describe.skipIf(process.platform === "win32")("a stopped git step", () => {
    /** Longer than any test: the one about it lets it run out itself, once git has started. */
    const TIME_LIMIT_MS = 3_600_000;

    /** A git that leaves a program behind when it is stopped, as a fetch leaves the one that stores what it brings. */
    const stopIt = async (by: "signal" | "timeout"): Promise<boolean> => {
        const folder = await mkdtemp(path.join(tmpdir(), "stopped-git-"));
        const stop = new AbortController();

        try {
            await writeFile(path.join(folder, "git"), '#!/bin/sh\n(sleep 1; echo stored > stored) &\necho > started\nwait\n', { mode: 0o755 });

            const timers = vi.spyOn(globalThis, "setTimeout");
            const step = runGitCommand([], {
                cwd: folder,
                env: { PATH: `${folder}:/usr/bin:/bin` },
                signal: stop.signal,
                stopsWhole: true,
                timeoutMs: TIME_LIMIT_MS,
            });
            const runOut = timers.mock.calls.find(([, ms]) => ms === TIME_LIMIT_MS)?.[0];

            timers.mockRestore();

            const ended = expect(step).rejects.toThrow(by === "timeout" ? TIMED_OUT : CANCELLED);

            await expect.poll(() => existsSync(path.join(folder, "started")), { timeout: 4000 }).toBe(true);

            if (by === "signal") {
                stop.abort();
            } else {
                runOut?.();
            }

            await ended;

            return existsSync(path.join(folder, "stored"));
        } finally {
            await rm(folder, { force: true, maxRetries: 10, recursive: true });
        }
    };

    it.each(["signal", "timeout"] as const)("ends once what it started has ended, when asked to (%s)", async (by) => {
        expect(await stopIt(by)).toBe(true);
    });

    it("ends a git that does not listen, once it has waited long enough", async () => {
        const folder = await mkdtemp(path.join(tmpdir(), "deaf-git-"));
        const started = path.join(folder, "started");
        const stop = new AbortController();

        try {
            await writeFile(path.join(folder, "git"), "#!/bin/sh\ntrap '' TERM\necho $$ > pid\nmv pid started\nwhile :; do sleep 0.1; done\n", { mode: 0o755 });

            const step = runGitCommand([], { cwd: folder, env: { PATH: `${folder}:/usr/bin:/bin` }, signal: stop.signal, stopsWhole: true, timeoutMs: TIME_LIMIT_MS });
            const ended = expect(step).rejects.toThrow(CANCELLED);

            await expect.poll(() => existsSync(started), { timeout: 4000 }).toBe(true);

            const timers = vi.spyOn(globalThis, "setTimeout");

            stop.abort();

            const runOut = timers.mock.calls.find(([, ms]) => ms === STOP_WAIT_MS)?.[0];

            timers.mockRestore();
            runOut?.();
            await ended;
            expect(() => process.kill(Number(readFileSync(started, "utf8")), 0)).toThrow("ESRCH");
        } finally {
            await rm(folder, { force: true, maxRetries: 10, recursive: true });
        }
    });
});

describe(findPosixGit, () => {
    const present = new Set(["./git", "/home/a/repo/git", "/usr/bin/git", "git"]);
    const isExecutable = (candidate: string) => present.has(candidate);

    it("finds git on the first absolute PATH entry that has one", () => {
        expect(findPosixGit("/opt/none:/usr/bin:/home/a/repo", isExecutable)).toBe("/usr/bin/git");
    });

    it("never looks in a relative or an empty entry, so a file of the folder git starts in is not taken", () => {
        expect(findPosixGit(":.:bin:", isExecutable)).toBeUndefined();
        expect(findPosixGit(undefined, isExecutable)).toBeUndefined();
    });
});

describe(findWindowsGit, () => {
    const present = new Set([String.raw`C:\Git\cmd\git.exe`, String.raw`D:\Repo\git.exe`, String.raw`relative\git.exe`]);
    const isFile = (candidate: string) => present.has(candidate);

    it("finds git.exe on the first absolute PATH entry that has one", () => {
        expect(findWindowsGit(String.raw`C:\Windows;"C:\Git\cmd";D:\Repo`, isFile)).toBe(String.raw`C:\Git\cmd\git.exe`);
    });

    it("never looks in a relative entry or an empty one, so a file of the folder git starts in is not taken", () => {
        expect(findWindowsGit("relative;;.", isFile)).toBeUndefined();
        // A root without a drive is read against whichever drive the process is on.
        expect(findWindowsGit(String.raw`\Repo;/Repo`, (candidate) => candidate.endsWith("git.exe"))).toBeUndefined();
        expect(findWindowsGit(String.raw`\\server\share\bin`, (candidate) => candidate === String.raw`\\server\share\bin\git.exe`)).toBe(String.raw`\\server\share\bin\git.exe`);
        expect(findWindowsGit(undefined, isFile)).toBeUndefined();
    });
});

describe(isApprovedFolder, () => {
    it("is the same folder on a POSIX system only when the spelling is the same", () => {
        expect(isApprovedFolder("/home/a/app", "/home/a/app", "linux")).toBe(true);
        expect(isApprovedFolder("/home/a/other", "/home/a/app", "linux")).toBe(false);
    });

    it("reads the extended form of a network share as the share", () => {
        expect(isApprovedFolder(String.raw`\\server\share\app`, String.raw`\\?\UNC\server\share\app`, "win32")).toBe(true);
        expect(isApprovedFolder(String.raw`\\server\share\other`, String.raw`\\?\UNC\server\share\app`, "win32")).toBe(false);
    });

    it("reads the Windows extended prefix and case as the same folder, and another folder as another", () => {
        expect(isApprovedFolder(String.raw`C:\Users\a\app`, String.raw`\\?\C:\Users\a\app`, "win32")).toBe(true);
        expect(isApprovedFolder(String.raw`c:\users\a\App`, String.raw`\\?\C:\Users\a\app`, "win32")).toBe(true);
        expect(isApprovedFolder(String.raw`C:\Users\a\elsewhere`, String.raw`\\?\C:\Users\a\app`, "win32")).toBe(false);
    });
});

describe(commitAndPush, () => {
    it("commits the chat's files only and pushes that branch to the checked address, as a literal and with no force", async () => {
        const folder = await makeRepo();
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "changed\n");
        await writeFile(path.join(folder, "src", "b.txt"), "also changed, but not by this chat\n");

        const result = await commitAndPush(request(folder), withPush(pushes));

        expect(result).toStrictEqual({ branch: "feature", remote: REMOTE, sha: git(folder, "rev-parse", "HEAD").trim() });
        expect(git(folder, "log", "-1", "--format=%s")).toBe("fix: change a\n");
        expect(git(folder, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt\n");
        // The person's other edit is still theirs, unstaged.
        expect(git(folder, "status", "--porcelain")).toBe(" M src/b.txt\n");

        const [push] = pushes.calls;

        expect(push).toContain("push.pushOption=");
        expect(push).toContain("http.sslVerify=true");
        expect(push).toContain("http.https://github.com/.followRedirects=false");
        expect(push).toContain("http.https://github.com/acme.sslVerify=true");
        expect(push).toContain("http.https://github.com/acme/app.git.followRedirects=false");
        expect(push?.slice(push.indexOf("push"))).toStrictEqual(["push", "--no-follow-tags", "--recurse-submodules=no", "--", REMOTE, `${result.sha}:refs/heads/feature`]);
        expect(push?.join(" ")).not.toMatch(FORCE_OR_TAGS);
        expect(detailOf(result)).toBe(`feature\t${result.sha}\t${REMOTE}`);
    });

    it.each([
        ["https://gitlab.com/group/sub/repo.git", "https://gitlab.com/group/sub", "https://gitlab.com/group/sub/repo.git"],
        // As Azure DevOps offers it: the user name is the organization's, and is not part of where the push goes.
        ["https://acme@dev.azure.com/acme/My%20Shop/_git/web", "https://dev.azure.com/acme/My%20Shop/_git", "https://dev.azure.com/acme/My%20Shop/_git/web"],
    ])("pushes a repository at %s to its checked address, with the certificate and redirect settings for it", async (origin, parent, remote) => {
        const folder = await makeRepo({ origin });
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const result = await commitAndPush(request(folder), withPush(pushes));
        const [push = []] = pushes.calls;

        expect(result.remote).toBe(remote);
        expect(push.slice(push.indexOf("--"))).toStrictEqual(["--", remote, `${result.sha}:refs/heads/feature`]);

        for (const prefix of [parent, remote]) {
            expect(push).toContain(`http.${prefix}.sslVerify=true`);
            expect(push).toContain(`http.${prefix}.followRedirects=false`);
        }

        // Recorded as pushed, so the next commit on the branch does not find this one on no remote.
        expect(git(folder, "rev-parse", "refs/remotes/origin/feature").trim()).toBe(result.sha);
    });

    it("commits a new file and a deleted one", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "new.txt"), "new\n");
        await rm(path.join(folder, "a.txt"));

        await commitAndPush(request(folder, { paths: ["new.txt", "a.txt"] }), withPush({ calls: [] }));

        const shown = git(folder, "show", "--name-status", "--format=", "HEAD").split("\n");

        expect(shown.toSorted((first, second) => first.localeCompare(second))).toStrictEqual(["", "A\tnew.txt", "D\ta.txt"]);
    });

    it("is refused on the default branch, and nothing is committed", async () => {
        for (const branch of ["main", "master"]) {
            // eslint-disable-next-line no-await-in-loop -- one repository at a time
            const folder = await makeRepo({ branch });
            const pushes: Pushes = { calls: [] };

            // eslint-disable-next-line no-await-in-loop -- see above
            await writeFile(path.join(folder, "a.txt"), "changed\n");

            // eslint-disable-next-line no-await-in-loop -- see above
            await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(DEFAULT_BRANCH);
            expect(git(folder, "log", "--oneline")).toBe(`${git(folder, "rev-parse", "--short", "HEAD").trim()} first\n`);
            expect(pushes.calls).toHaveLength(0);
        }
    });

    it("is refused on the branch the repository itself names as its default", async () => {
        const folder = await makeRepo({ branch: "trunk-x" });

        git(folder, "update-ref", "refs/remotes/origin/trunk-x", "HEAD");
        git(folder, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk-x");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(DEFAULT_BRANCH);
    });

    it("is refused when the repository does not say which branch is its default, whatever the branch is called", async () => {
        const folder = await makeRepo({ branch: "release-candidate", defaultKnown: false });
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(DEFAULT_UNKNOWN);
        expect(pushes.calls).toHaveLength(0);
    });

    it("is refused with no branch checked out", async () => {
        const folder = await makeRepo();

        git(folder, "checkout", "-q", "--detach");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(DETACHED);
    });

    it("is refused when the shared folder is not the top of a repository", async () => {
        const folder = await makeRepo();

        const sub = request(path.join(folder, "src"));
        const missing = request(path.join(folder, "missing"));

        await expect(commitAndPush(sub, withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
        await expect(commitAndPush(missing, withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
    });

    it("is refused without an origin, and with one that is not a plain https address on a listed host", async () => {
        const bare = await makeRepo({ origin: "none" });

        await expect(commitAndPush(request(bare), withPush({ calls: [] }))).rejects.toThrow(NO_REMOTE);

        for (const origin of ["git@github.com:acme/app.git", `${PLAIN_HTTP}://github.com/acme/app`, "https://example.com/acme/app", "https://user@github.com/acme/app", "/opt/elsewhere"]) {
            // eslint-disable-next-line no-await-in-loop -- one repository at a time
            const folder = await makeRepo({ origin });

            // eslint-disable-next-line no-await-in-loop -- see above
            await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(REMOTE_REFUSED);
        }
    });

    it("is refused when the repository's own settings can run a program or move the push", async () => {
        for (const [key, value] of [
            ["core.hooksPath", "/opt/hooks"],
            ["extensions.worktreeConfig", "true"],
            ["core.fsmonitor", "/opt/monitor"],
            ["core.sshCommand", "/opt/ssh"],
            ["credential.helper", "!/opt/helper"],
            ["gpg.program", "/opt/gpg"],
            ["filter.x.clean", "/opt/clean"],
            ["url.https://github.com/other/.pushInsteadOf", "https://github.com/acme/"],
            ["alias.commit", "!/opt/alias"],
        ] as const) {
            // eslint-disable-next-line no-await-in-loop -- one repository at a time
            const folder = await makeRepo();
            const pushes: Pushes = { calls: [] };

            git(folder, "config", "--local", key, value);

            // eslint-disable-next-line no-await-in-loop -- see above
            await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(SETTINGS_REFUSED);
            expect(pushes.calls).toHaveLength(0);
        }
    });

    it("is refused when the branch holds a commit that is on no remote", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "earlier\n");
        git(folder, "commit", "-q", "-am", "made elsewhere");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(LOCAL_COMMITS);
    });

    it("is refused when other files are already staged, and leaves them staged", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "changed\n");
        await writeFile(path.join(folder, "src", "b.txt"), "staged by the person\n");
        git(folder, "add", "src/b.txt");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(OTHER_STAGED);
        expect(git(folder, "diff", "--cached", "--name-only")).toBe("src/b.txt\n");
    });

    it("is refused when none of the chat's files has a change", async () => {
        const folder = await makeRepo();
        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(NOTHING_TO_COMMIT);
        expect(pushes.calls).toHaveLength(0);
    });

    it("stages nothing for a path that is not a file of the repository, and never reads pathspec syntax", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder, { paths: ["*.txt"] }), withPush({ calls: [] }))).rejects.toThrow("none of this chat's files has a change to commit");
        expect(git(folder, "diff", "--cached", "--name-only")).toBe("");
    });

    it("says the commit was made when the push is refused, and does not force", async () => {
        const folder = await makeRepo();
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush(pushes, 1))).rejects.toThrow(PUSH_FAILED);
        expect(git(folder, "log", "-1", "--format=%s")).toBe("fix: change a\n");
        expect(pushes.calls).toHaveLength(1);
    });

    it("runs a hook the repository has, and a hook that refuses stops the commit", async () => {
        const folder = await makeRepo();
        const hook = path.join(folder, ".git", "hooks", "pre-commit");

        await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(COMMIT_FAILED);
        expect(pushes.calls).toHaveLength(0);
        expect(git(folder, "diff", "--cached", "--name-only")).toBe("");
    });

    it("does not push a commit a hook has widened to a file that was not chosen", async () => {
        const folder = await makeRepo();
        const hook = path.join(folder, ".git", "hooks", "pre-commit");

        await writeFile(hook, "#!/bin/sh\necho generated > extra.txt\ngit add extra.txt\n", { mode: 0o755 });
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(HOOK_CHANGED_COMMIT);
        expect(pushes.calls).toHaveLength(0);
    });

    it("does not push a commit a hook has narrowed to fewer of the chosen files", async () => {
        const folder = await makeRepo();
        const hook = path.join(folder, ".git", "hooks", "pre-commit");

        await writeFile(hook, "#!/bin/sh\ngit reset -q HEAD -- a.txt\n", { mode: 0o755 });
        await writeFile(path.join(folder, "a.txt"), "changed\n");
        await writeFile(path.join(folder, "src", "b.txt"), "changed too\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder, { paths: ["a.txt", "src/b.txt"] }), withPush(pushes))).rejects.toThrow(HOOK_CHANGED_COMMIT);
        expect(pushes.calls).toHaveLength(0);
        expect(git(folder, "diff", "--cached", "--name-only")).toBe("");
    });

    it("does not push when a hook has made a commit of its own", async () => {
        const folder = await makeRepo();
        const hook = path.join(folder, ".git", "hooks", "post-commit");

        await writeFile(hook, "#!/bin/sh\n[ -e .git/hook-ran ] && exit 0\ntouch .git/hook-ran\ngit commit --allow-empty -q -m extra\n", { mode: 0o755 });
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(HOOK_CHANGED_COMMIT);
        expect(pushes.calls).toHaveLength(0);
    });

    it("takes what it staged back out of the index when a cancel or the deadline ends the commit", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "changed\n");
        await writeFile(path.join(folder, "new.txt"), "new\n");

        const stopAtCommit: Git = async (args, options) => {
            if (args.includes("commit")) {
                throw new Error(CANCELLED);
            }

            return await runGitCommand(args, options);
        };

        await expect(commitAndPush(request(folder, { paths: ["a.txt", "new.txt"] }), stopAtCommit)).rejects.toThrow(CANCELLED);
        expect(git(folder, "diff", "--cached", "--name-only")).toBe("");
    });

    it("refuses a shared folder that now resolves elsewhere, and runs no git in the target", async () => {
        const folder = await makeRepo();
        const approved = `${folder}-approved`;

        folders.push(approved);
        await symlink(folder, approved);
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const calls: ReadonlyArray<string>[] = [];
        const spy: Git = async (args, options) => {
            calls.push(args);

            return await runGitCommand(args, options);
        };

        await expect(commitAndPush(request(approved), spy)).rejects.toThrow(NOT_A_REPOSITORY);
        expect(calls).toHaveLength(0);
    });

    it("refuses the repository's default branch even when a tag has the default's short name", async () => {
        const folder = await makeRepo({ branch: "stable" });

        git(folder, "update-ref", "refs/remotes/origin/stable", "HEAD");
        git(folder, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable");
        git(folder, "tag", "origin/stable");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(DEFAULT_BRANCH);
    });

    it("does not let a replacement of the parent hide a changed file from the checks", async () => {
        const folder = await makeRepo();
        const original = git(folder, "rev-parse", "HEAD").trim();

        git(folder, "checkout", "-q", "-b", "scratch");
        await writeFile(path.join(folder, "src", "b.txt"), "changed locally\n");
        git(folder, "commit", "-q", "-a", "-m", "replacement");

        const replacement = git(folder, "rev-parse", "HEAD").trim();

        git(folder, "checkout", "-q", "feature");
        git(folder, "replace", original, replacement);
        await writeFile(path.join(folder, "src", "b.txt"), "changed locally\n");
        git(folder, "add", "src/b.txt");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(OTHER_STAGED);
        expect(pushes.calls).toHaveLength(0);
    });

    it("commits in a shared folder whose name ends in a space", async () => {
        const made = await makeRepo();
        const padded = `${made} `;

        await rename(made, padded);
        folders.push(padded);
        await writeFile(path.join(padded, "a.txt"), "changed\n");

        await expect(commitAndPush(request(padded), withPush({ calls: [] }))).resolves.toMatchObject({ branch: "feature" });
    });

    it("refuses a chosen file that is staged in part, so staging it again does not replace what was staged", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "staged\n");
        git(folder, "add", "a.txt");
        await writeFile(path.join(folder, "a.txt"), "staged and then more\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(PARTLY_STAGED);
        expect(git(folder, "show", ":a.txt")).toBe("staged\n");
        expect(pushes.calls).toHaveLength(0);
    });

    describe("hooks that print megabytes", () => {
        const PRINT = String.raw`head -c 3000000 /dev/zero | tr '\0' x`;
        const LOUD = `${PRINT}\n`;

        /** The real git for the push too, into a repository on this computer: what differs from the app's own push is the address. */
        const pushTo =
            (bare: string): Git =>
            async (args, options) =>
                await runGitCommand(args.includes("push") ? ["push", bare, args.at(-1) ?? ""] : args, options);

        const loudRepo = async (hooks: Record<string, string>) => {
            const folder = await makeRepo();
            const bare = path.join(folder, ".git", "pushed-to");

            git(folder, "init", "-q", "--bare", bare);
            await Promise.all(Object.entries(hooks).map(async ([name, script]) => await writeFile(path.join(folder, ".git", "hooks", name), `#!/bin/sh\n${script}`, { mode: 0o755 })));
            await writeFile(path.join(folder, "a.txt"), "changed\n");

            return { bare, folder };
        };

        it("do not stop a commit and its push", async () => {
            const { bare, folder } = await loudRepo({ "pre-commit": LOUD, "pre-push": `${PRINT}\n${PRINT} >&2\n` });
            const { sha } = await commitAndPush(request(folder), pushTo(bare));

            expect(git(bare, "rev-parse", "refs/heads/feature").trim()).toBe(sha);
        });

        it("still refuse by their exit code", async () => {
            const refused = await loudRepo({ "pre-commit": `${LOUD}exit 1\n` });

            await expect(commitAndPush(request(refused.folder), pushTo(refused.bare))).rejects.toThrow(COMMIT_FAILED);

            const unpushed = await loudRepo({ "pre-push": `${LOUD}exit 1\n` });

            await expect(commitAndPush(request(unpushed.folder), pushTo(unpushed.bare))).rejects.toThrow(PUSH_FAILED);
        });
    });

    it("is cancelled before git runs when the person has cancelled, and does not start past the call's expiry", async () => {
        const folder = await makeRepo();
        const controller = new AbortController();

        controller.abort();
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder, { signal: controller.signal }), withPush({ calls: [] }))).rejects.toThrow(CANCELLED);
        const late = request(folder, { expiresAt: Date.now() + 1000 });

        await expect(commitAndPush(late, withPush({ calls: [] }))).rejects.toThrow(TIMED_OUT);
    });
});

describe("what the repository can make the commit take", () => {
    it("is refused when `.git` is a link to a git directory outside the shared folder", async () => {
        const folder = await makeRepo();
        const outside = `${folder}-gitdir`;

        folders.push(outside);
        await rename(path.join(folder, ".git"), outside);
        await symlink(outside, path.join(folder, ".git"));
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
    });

    it("commits to the checked-out branch and pushes it by its own name, though a tag has the same name", async () => {
        const folder = await makeRepo();
        const pushes: Pushes = { calls: [] };

        git(folder, "tag", "feature");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const result = await commitAndPush(request(folder), withPush(pushes));

        expect(result.branch).toBe("feature");
        expect(pushes.calls[0]?.at(-1)).toBe(`${result.sha}:refs/heads/feature`);
    });

    it("takes nothing that is under a named directory, or under a file that became one", async () => {
        const folder = await makeRepo();

        await rm(path.join(folder, "a.txt"));
        await mkdir(path.join(folder, "a.txt"));
        await writeFile(path.join(folder, "a.txt", "inside.txt"), "not the chat's\n");

        await expect(commitAndPush(request(folder, { paths: ["a.txt"] }), withPush({ calls: [] }))).rejects.toThrow(STAGE_FAILED);
        expect(git(folder, "log", "--oneline")).not.toContain("fix: change a");
        expect(git(folder, "diff", "--cached", "--name-only")).not.toContain("inside.txt");
    });

    it("is refused when a staged rename of the chat's file moves a file that is not the chat's", async () => {
        const folder = await makeRepo();

        git(folder, "mv", "a.txt", "renamed.txt");

        await expect(commitAndPush(request(folder, { paths: ["renamed.txt"] }), withPush({ calls: [] }))).rejects.toThrow(OTHER_STAGED);
        expect(git(folder, "log", "--oneline")).not.toContain("fix: change a");
    });

    it("says it could not read the status, never that nothing changed", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const failing: Git = async (args, options) => (args.includes("status") ? { code: 128, stdout: "" } : await runGitCommand(args, options));

        await expect(commitAndPush(request(folder), failing)).rejects.toThrow(STAGE_FAILED);
    });

    it("is refused in a linked worktree the call does not name (not registered), whose git directory is outside the shared folder", async () => {
        const main = await makeRepo();
        const linked = `${main}-linked`;

        folders.push(linked);
        git(main, "worktree", "add", "-q", "-b", "other", linked);
        git(linked, "config", "user.name", "Test");

        await writeFile(path.join(linked, "a.txt"), "changed\n");

        await expect(commitAndPush(request(linked), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
    });

    describe("in a registered worktree", () => {
        const ID = "0a1b2c3d";

        /** A linked worktree of `main`, the way the engine makes one: on its own branch, in a folder beside the repository. */
        const linkedOf = async (main: string, id = ID): Promise<string> => {
            const made = path.join(await realpath(path.dirname(main)), `${path.basename(main)}-${id}`);

            folders.push(made);
            git(main, "worktree", "add", "-q", "-b", `neore/${id}`, made);
            git(made, "config", "user.name", "Test");

            return await realpath(made);
        };
        const inWorktree = (main: string, linked: string, id = ID, overrides: Partial<CommitRequest> = {}): CommitRequest =>
            request(main, { worktree: { id, path: linked }, ...overrides });

        it("commits the chat's files there and pushes that branch, and leaves the repository's own tree, index and branch and a sibling's alone", async () => {
            const main = await makeRepo();
            const linked = await linkedOf(main);
            const sibling = await linkedOf(main, "11112222");
            const pushes: Pushes = { calls: [] };
            const parentHead = git(main, "rev-parse", "HEAD").trim();

            // The same file changes in both trees, and only the worktree's change is this chat's.
            await writeFile(path.join(linked, "a.txt"), "changed in the worktree\n");
            await writeFile(path.join(main, "a.txt"), "changed in the parent\n");
            await writeFile(path.join(sibling, "a.txt"), "changed in the sibling\n");

            const result = await commitAndPush(inWorktree(main, linked), withPush(pushes));

            expect(result).toStrictEqual({ branch: `neore/${ID}`, remote: REMOTE, sha: git(linked, "rev-parse", "HEAD").trim() });
            expect(git(linked, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt\n");
            expect(git(linked, "show", "HEAD:a.txt")).toBe("changed in the worktree\n");
            expect(pushes.calls[0]?.slice(pushes.calls[0].indexOf("push"))).toStrictEqual(["push", "--no-follow-tags", "--recurse-submodules=no", "--", REMOTE, `${result.sha}:refs/heads/neore/${ID}`]);
            // The other trees: the same branch, an unstaged edit each, nothing committed or staged.
            expect(git(main, "rev-parse", "HEAD").trim()).toBe(parentHead);
            expect(git(main, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feature");
            expect(git(main, "status", "--porcelain")).toBe(" M a.txt\n");
            expect(git(sibling, "rev-parse", "HEAD").trim()).toBe(parentHead);
            expect(git(sibling, "status", "--porcelain")).toBe(" M a.txt\n");
            expect(await readFile(path.join(main, "a.txt"), "utf8")).toBe("changed in the parent\n");
        });

        it("is refused for a folder that is not a linked worktree of the approved repository", async () => {
            const main = await makeRepo();
            const other = await makeRepo();
            const otherLinked = await linkedOf(other);
            const clone = await makeRepo();

            // The repository itself, a worktree of another repository, an independent repository and a plain folder.
            for (const folder of [main, otherLinked, clone, path.dirname(main)]) {
                // eslint-disable-next-line no-await-in-loop -- one folder after another: each refusal is judged on its own
                await expect(commitAndPush(inWorktree(main, folder), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
            }

            expect(git(main, "log", "--oneline")).not.toContain("fix: change a");
        });

        it("is refused when the worktree's .git file names the repository's own git directory or another worktree's", async () => {
            const main = await makeRepo();
            const linked = await linkedOf(main);
            const sibling = await linkedOf(main, "11112222");
            const original = await readFile(path.join(linked, ".git"), "utf8");
            const siblingMarker = await readFile(path.join(sibling, ".git"), "utf8");

            await writeFile(path.join(linked, "a.txt"), "changed\n");

            for (const target of [path.join(main, ".git"), siblingMarker.replace("gitdir: ", "").trim()]) {
                // eslint-disable-next-line no-await-in-loop -- the same file is rewritten for each target, in turn
                await writeFile(path.join(linked, ".git"), `gitdir: ${target}\n`);

                // eslint-disable-next-line no-await-in-loop -- judged after each rewrite, before the next
                await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
            }

            // Put back, it commits again: the refusals were the redirect's.
            await writeFile(path.join(linked, ".git"), original);

            await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).resolves.toMatchObject({ branch: `neore/${ID}` });
        });

        it("is refused when the worktree's own git folder was told another common directory", async () => {
            const main = await makeRepo();
            const other = await makeRepo();
            const linked = await linkedOf(main);
            const admin = path.join(main, ".git", "worktrees", path.basename(linked));

            await writeFile(path.join(linked, "a.txt"), "changed\n");
            await writeFile(path.join(admin, "commondir"), `${path.join(other, ".git")}\n`);

            await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
            expect(git(other, "log", "--oneline")).not.toContain("fix: change a");
        });

        it("is refused when the worktree's own git folder no longer points back at the worktree", async () => {
            const main = await makeRepo();
            const linked = await linkedOf(main);
            const elsewhere = await linkedOf(main, "11112222");
            const admin = path.join(main, ".git", "worktrees", path.basename(linked));

            await writeFile(path.join(linked, "a.txt"), "changed\n");
            await writeFile(path.join(admin, "gitdir"), `${path.join(elsewhere, ".git")}\n`);

            await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
        });

        it("is refused when the worktree's folder is now a link, or the repository's .git is", async () => {
            const main = await makeRepo();
            const linked = await linkedOf(main);
            const link = `${linked}-link`;

            folders.push(link);
            await symlink(linked, link);

            await expect(commitAndPush(inWorktree(main, link), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);

            const moved = `${main}-moved-git`;

            folders.push(moved);
            await rename(path.join(main, ".git"), moved);
            await symlink(moved, path.join(main, ".git"));

            await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).rejects.toThrow(NOT_A_REPOSITORY);
        });

        it("still refuses the repository's own settings, and a commit that is on no remote yet", async () => {
            const main = await makeRepo();
            const linked = await linkedOf(main);

            await writeFile(path.join(linked, "a.txt"), "changed\n");
            await writeFile(path.join(linked, "b.txt"), "second\n");
            git(linked, "add", "b.txt");
            git(linked, "commit", "-q", "-m", "local only");

            await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).rejects.toThrow(LOCAL_COMMITS);

            git(main, "config", "core.hooksPath", path.join(home, "hooks"));

            await expect(commitAndPush(inWorktree(main, linked), withPush({ calls: [] }))).rejects.toThrow(SETTINGS_REFUSED);
        });
    });

    it("is refused when the working tree carries a .lfsconfig, which names large-file hosts the allowlist cannot see", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, ".lfsconfig"), "[lfs]\nurl = https://elsewhere.example/lfs\n");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(SETTINGS_REFUSED);
    });

    it("is refused when a .lfsconfig is committed or staged though the working tree has none", async () => {
        const committed = await makeRepo();

        await writeFile(path.join(committed, ".lfsconfig"), "[lfs]\nurl = https://elsewhere.example/lfs\n");
        git(committed, "add", ".lfsconfig");
        git(committed, "commit", "-q", "-m", "lfs config");
        git(committed, "update-ref", "refs/remotes/origin/feature", "HEAD");
        await rm(path.join(committed, ".lfsconfig"));
        await writeFile(path.join(committed, "a.txt"), "changed\n");

        await expect(commitAndPush(request(committed), withPush({ calls: [] }))).rejects.toThrow(SETTINGS_REFUSED);

        const staged = await makeRepo();

        await writeFile(path.join(staged, ".lfsconfig"), "[lfs]\nurl = https://elsewhere.example/lfs\n");
        git(staged, "add", ".lfsconfig");
        await rm(path.join(staged, ".lfsconfig"));
        await writeFile(path.join(staged, "a.txt"), "changed\n");

        await expect(commitAndPush(request(staged), withPush({ calls: [] }))).rejects.toThrow(SETTINGS_REFUSED);
    });

    it("tells a repository with no commits yet as that, not as a settings refusal", async () => {
        const folder = await mkdtemp(path.join(tmpdir(), "commit-empty-"));
        const real = await realpath(folder);

        folders.push(real);
        git(real, "init", "-q", "-b", "feature");
        git(real, "remote", "add", "origin", REMOTE);
        git(real, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        await writeFile(path.join(real, "a.txt"), "one\n");

        await expect(commitAndPush(request(real), withPush({ calls: [] }))).rejects.toThrow(NO_HISTORY);
    });

    it("fetches no missing object while it checks: every git step runs with lazy fetching off", async () => {
        const folder = await makeRepo();
        const seen: (string | undefined)[] = [];
        const spy: Git = async (args, options) => {
            seen.push(options.env.GIT_NO_LAZY_FETCH);

            return args.includes("push") ? { code: 0, stdout: "" } : await runGitCommand(args, options);
        };

        await writeFile(path.join(folder, "a.txt"), "changed\n");
        await commitAndPush(request(folder), spy);

        expect(seen.length).toBeGreaterThan(5);
        expect(new Set(seen)).toStrictEqual(new Set(["1"]));
    });

    it("leaves the tracking ref alone when a fetch moved it while the push ran", async () => {
        const folder = await makeRepo();
        let newer = "";

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const fetching: Git = async (args, options) => {
            if (args.includes("push")) {
                // A fetch lands the remote's own newer tip while the push is on its way.
                newer = git(folder, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "elsewhere").trim();
                git(folder, "update-ref", "refs/remotes/origin/feature", newer);

                return { code: 0, stdout: "" };
            }

            return await runGitCommand(args, options);
        };

        await commitAndPush(request(folder), fetching);

        expect(git(folder, "rev-parse", "refs/remotes/origin/feature").trim()).toBe(newer);
    });

    it("is refused when the branch's tracking ref is a symbolic ref, which a push would write through to another local branch", async () => {
        const folder = await makeRepo();
        const other = git(folder, "rev-parse", "HEAD").trim();

        git(folder, "branch", "other");
        git(folder, "update-ref", "-d", "refs/remotes/origin/feature");
        git(folder, "symbolic-ref", "refs/remotes/origin/feature", "refs/heads/other");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(SETTINGS_REFUSED);
        expect(pushes.calls).toHaveLength(0);
        expect(git(folder, "rev-parse", "refs/heads/other").trim()).toBe(other);
    });

    it("is refused when any tracking ref but a remote's HEAD is symbolic, whatever its name", async () => {
        const folder = await makeRepo();

        git(folder, "branch", "other");
        git(folder, "symbolic-ref", "refs/remotes/upstream/unrelated", "refs/heads/other");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(SETTINGS_REFUSED);
        expect(pushes.calls).toHaveLength(0);
    });

    it("is refused when a remote's fetch mapping records onto local branches, which a push could then move", async () => {
        const folder = await makeRepo();

        git(folder, "config", "remote.upstream.url", REMOTE);
        git(folder, "config", "remote.upstream.fetch", "+refs/heads/*:refs/heads/*");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(SETTINGS_REFUSED);
        expect(pushes.calls).toHaveLength(0);
    });

    it("records nothing on the origin tracking ref when origin maps its branches elsewhere", async () => {
        const folder = await makeRepo();

        git(folder, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mirror/*");
        await writeFile(path.join(folder, "a.txt"), "changed\n");
        await commitAndPush(request(folder), withPush({ calls: [] }));

        expect(git(folder, "for-each-ref", "refs/remotes/origin/feature")).toBe("");
    });

    it("records the push on the origin tracking ref when origin uses git's default mapping", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const result = await commitAndPush(request(folder), withPush({ calls: [] }));

        expect(git(folder, "rev-parse", "refs/remotes/origin/feature").trim()).toBe(result.sha);
    });

    it("leaves a version the person staged meanwhile in the index when the commit fails", async () => {
        const folder = await makeRepo();
        const hook = path.join(folder, ".git", "hooks", "pre-commit");

        await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const staging: Git = async (args, options) => {
            // The person stages a newer version of the file as the commit starts.
            if (args.includes("commit")) {
                await writeFile(path.join(folder, "a.txt"), "newer\n");
                git(folder, "add", "a.txt");
            }

            return await runGitCommand(args, options);
        };

        await expect(commitAndPush(request(folder), staging)).rejects.toThrow(COMMIT_FAILED);
        expect(git(folder, "show", ":a.txt")).toBe("newer\n");
    });

    it("hands git a search path of absolute entries only, whichever way the variable is spelled", async () => {
        const folder = await makeRepo();
        const seen: (string | undefined)[] = [];

        vi.stubEnv("Path", "/usr/bin::.:bin:/opt/tools");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const spy: Git = async (args, options) => {
            seen.push(options.env.Path);

            return args.includes("push") ? { code: 0, stdout: "" } : await runGitCommand(args, options);
        };

        await commitAndPush(request(folder), spy);

        expect(new Set(seen)).toStrictEqual(new Set(["/usr/bin:/opt/tools"]));
    });

    it("is refused when a symbolic tracking ref only ends in HEAD, as a branch named so would", async () => {
        const folder = await makeRepo();

        git(folder, "branch", "other");
        git(folder, "symbolic-ref", "refs/remotes/upstream/nested/HEAD", "refs/heads/other");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(SETTINGS_REFUSED);
    });

    it("is refused when a remote is named like the address the push goes to", async () => {
        const folder = await makeRepo();

        git(folder, "config", `remote.${REMOTE}.url`, "https://github.com/other/place.git");
        git(folder, "config", `remote.${REMOTE}.fetch`, "+refs/heads/*:refs/remotes/named/*");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const pushes: Pushes = { calls: [] };

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(REMOTE_REFUSED);
        expect(pushes.calls).toHaveLength(0);
    });

    it("makes no commit when another one landed after the history was checked", async () => {
        const folder = await makeRepo();
        let moved = false;

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const racing: Git = async (args, options) => {
            // The first `add` is the first step after the history check: a commit lands just before it.
            if (!moved && args.includes("add")) {
                moved = true;
                git(folder, "commit", "-q", "--allow-empty", "-m", "intervening");
            }

            return await runGitCommand(args, options);
        };

        await expect(commitAndPush(request(folder), racing)).rejects.toThrow(LOCAL_COMMITS);
        expect(git(folder, "diff", "--cached", "--name-only")).toBe("");
    });

    it("is refused when the branch's name is not valid UTF-8, since it would be named by another spelling", async () => {
        const folder = await makeRepo();

        const branch = "refs/heads/bad\u{FF}name";
        const head = git(folder, "rev-parse", "HEAD").trim();

        // Written as git keeps a packed branch: macOS makes no file with such a name, which `git checkout -b` would need.
        await writeFile(path.join(folder, ".git", "packed-refs"), `${head} ${branch}\n`, "latin1");
        await writeFile(path.join(folder, ".git", "HEAD"), `ref: ${branch}\n`, "latin1");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).rejects.toThrow(BRANCH_UNREPORTABLE);
    });

    it("does not record a push to a fork's address as the upstream's branch", async () => {
        const folder = await makeRepo();

        git(folder, "config", "remote.origin.pushurl", "https://github.com/fork/app.git");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await commitAndPush(request(folder), withPush({ calls: [] }));

        expect(() => git(folder, "rev-parse", "--verify", "-q", "refs/remotes/origin/feature")).toThrow();
    });

    it("is refused, before anything is made, on a branch name with a control character the signed line cannot carry", async () => {
        const folder = await makeRepo({ branch: "feature/a\u{85}b" });
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(BRANCH_UNREPORTABLE);
        expect(pushes.calls).toHaveLength(0);
    });
});

describe("after the push", () => {
    it("does not turn a push that went through into a failure when the person stops it, or the time runs out, as it finishes", async () => {
        const folder = await makeRepo();
        const controller = new AbortController();

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        // The stop arrives while the push is finishing: the step after it must not read it.
        const stopDuringPush: Git = async (args, options) => {
            if (args.includes("push")) {
                controller.abort();

                return { code: 0, stdout: "" };
            }

            return await runGitCommand(args, options);
        };

        await expect(commitAndPush(request(folder, { signal: controller.signal }), stopDuringPush)).resolves.toMatchObject({ branch: "feature" });
    });
});

describe("branch names", () => {
    it.each(["fix/#12", "feat/über", "user@topic", "a,b"])("commits and pushes a branch that git accepts but a plain word does not: %s", async (branch) => {
        const folder = await makeRepo({ branch });

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush({ calls: [] }))).resolves.toMatchObject({ branch });
    });

    it("is refused, before anything is made, when the branch name is too long for the signed detail", async () => {
        const folder = await makeRepo({ branch: `feature/${"x".repeat(200)}` });
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await expect(commitAndPush(request(folder), withPush(pushes))).rejects.toThrow(BRANCH_UNREPORTABLE);
        expect(git(folder, "log", "--oneline")).not.toContain("fix: change a");
        expect(pushes.calls).toHaveLength(0);
    });
});

describe("what a commit stages and pushes", () => {
    it("leaves out a file the chat named that did not change, one that never existed and one that is ignored, and still commits the rest", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(folder, ".gitignore"), "ignored.log\n");
        git(folder, "add", ".gitignore");
        git(folder, "commit", "-q", "-m", "ignore");
        git(folder, "update-ref", "refs/remotes/origin/feature", "HEAD");
        await writeFile(path.join(folder, "ignored.log"), "noise\n");
        await writeFile(path.join(folder, "a.txt"), "changed\n");

        await commitAndPush(request(folder, { paths: ["a.txt", "src/b.txt", "gone.txt", "ignored.log"] }), withPush({ calls: [] }));

        expect(git(folder, "show", "--name-only", "--format=", "HEAD")).toBe("a.txt\n");
    });

    it("is refused when none of the named files changed, however many were named", async () => {
        const folder = await makeRepo();

        await expect(commitAndPush(request(folder, { paths: ["src/b.txt", "gone.txt"] }), withPush({ calls: [] }))).rejects.toThrow(NOTHING_TO_COMMIT);
    });

    it("commits a file moved in the repository by its new and its old path", async () => {
        const folder = await makeRepo();

        git(folder, "mv", "a.txt", "renamed.txt");

        await commitAndPush(request(folder, { paths: ["renamed.txt", "a.txt"] }), withPush({ calls: [] }));

        expect(git(folder, "show", "--name-status", "--format=", "-M", "HEAD").trim()).toMatch(RENAME);
    });

    it("records the pushed commit as on the remote, so a second commit on the same branch is not refused", async () => {
        // The origin is spelled without `.git`, the push goes to the normalised address: git does not tie the two, so the tracking ref is not moved by the push.
        const folder = await makeRepo({ origin: "https://github.com/acme/app" });
        const pushes: Pushes = { calls: [] };

        await writeFile(path.join(folder, "a.txt"), "first\n");

        const first = await commitAndPush(request(folder), withPush(pushes));

        expect(git(folder, "rev-parse", "refs/remotes/origin/feature").trim()).toBe(first.sha);

        await writeFile(path.join(folder, "a.txt"), "second\n");

        const second = await commitAndPush(request(folder, { message: "fix: second" }), withPush(pushes));

        expect(second.sha).not.toBe(first.sha);
        expect(pushes.calls).toHaveLength(2);
    });

    it("gives the commit and the push all the time left, and a quick step only a part of it", async () => {
        const folder = await makeRepo();
        const timeouts = new Map<string, number>();

        await writeFile(path.join(folder, "a.txt"), "changed\n");

        const spy: Git = async (args, options) => {
            const step = args.find((argument) => ["commit", "push", "status"].includes(argument));

            if (step !== undefined) {
                timeouts.set(step, options.timeoutMs);
            }

            return await withPush({ calls: [] })(args, options);
        };

        await commitAndPush(request(folder, { expiresAt: Date.now() + 200_000 }), spy);

        expect(timeouts.get("status")).toBeLessThanOrEqual(90_000);
        expect(timeouts.get("commit")).toBeGreaterThan(90_000);
        expect(timeouts.get("push")).toBeGreaterThan(90_000);
    });
});

describe(pushAddress, () => {
    // The core's own table (`acp_clone.rs`): what may be cloned is what may be pushed to, in the same form.
    const table = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../../../packages/device-core/tests/common/repo-addresses.json"), "utf8"),
    ) as { address: string; expect: { url: string } | null }[];

    it.each(table.map((row) => [row.address, row.expect?.url] as const))("judges %j as a clone does", (address, expected) => {
        expect(pushAddress(address)).toBe(expected);
    });

    it("reads the address as git prints it", () => {
        expect(pushAddress(" https://github.com/acme/app.git\n")).toBe(REMOTE);
    });
});

describe(settingsArePlain, () => {
    const listing = (...entries: string[]): string => entries.map((entry) => `${entry}\0`).join("");

    it("accepts what git itself writes for a repository, and git-lfs's own filter", () => {
        expect(
            settingsArePlain(
                listing(
                    "core.repositoryformatversion\n0",
                    "core.filemode\ntrue",
                    "remote.origin.url\nhttps://github.com/a/b.git",
                    "remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*",
                    "branch.feature.remote\norigin",
                    "branch.feature.merge\nrefs/heads/feature",
                    "user.name\nTest",
                    "commit.gpgsign\nfalse",
                    "filter.lfs.clean\ngit-lfs clean -- %f",
                    "filter.lfs.smudge\ngit-lfs smudge -- %f",
                    "filter.lfs.process\ngit-lfs filter-process",
                    "filter.lfs.required\ntrue",
                    "lfs.repositoryformatversion\n0",
                    "lfs.https://github.com/a/b.git/info/lfs.access\nbasic",
                ),
            ),
        ).toBe(true);
        expect(settingsArePlain("")).toBe(true);
    });

    it("refuses a setting that runs a program or moves where git writes or pushes", () => {
        for (const entry of [
            "core.hooksPath\n/opt/h",
            "core.worktree\n/etc",
            "core.fsmonitor\n/opt/m",
            "core.editor\n/opt/e",
            "filter.lfs.clean\n/opt/evil",
            "filter.x.smudge\ncat",
            "include.path\n/opt/more",
            "includeIf.gitdir:/.path\n/opt/more",
            "credential.helper\n!x",
            "url.https://github.com/o/.insteadOf\nhttps://github.com/a/",
            "alias.st\n!x",
            "http.proxy\nhttp://x",
            "lfs.url\nhttps://elsewhere/",
            "lfs.https://github.com/a/b.git/info/lfs.access\n!/opt/program",
        ]) {
            expect(settingsArePlain(listing(entry)), entry).toBe(false);
        }
    });
});

describe(runGitCommand, () => {
    describe.skipIf(process.platform === "win32")("a step that keeps only the end of its output", () => {
        const LIMIT_MS = 3_600_000;

        /** Runs `script` in place of git. */
        const runScript = async (script: string, use: (step: Promise<GitResult>, folder: string, stop: AbortController) => Promise<void>) => {
            const folder = await mkdtemp(path.join(tmpdir(), "loud-git-"));
            const stop = new AbortController();

            try {
                await writeFile(path.join(folder, "git"), `#!/bin/sh\n${script}`, { mode: 0o755 });
                await use(runGitCommand([], { cwd: folder, env: { PATH: `${folder}:/usr/bin:/bin` }, keepsEnd: true, signal: stop.signal, timeoutMs: LIMIT_MS }), folder, stop);
            } finally {
                await rm(folder, { force: true, maxRetries: 10, recursive: true });
            }
        };

        it("reads all of it and gives back a bounded end with the exit code", async () => {
            await runScript("head -c 3000000 /dev/zero | tr '\\0' x\necho last\necho why >&2\nexit 3\n", async (step) => {
                const { code, stderr, stdout } = await step;

                expect({ code, stderr }).toEqual({ code: 3, stderr: "why\n" });
                expect(stdout).toHaveLength(64 * 1024);
                expect(stdout.endsWith("xlast\n")).toBe(true);
            });
        });

        it("gives git's own answer, and soon, when a hook left a program that holds the output open", async () => {
            const timers = vi.spyOn(globalThis, "setTimeout");
            const deadlines = vi.spyOn(globalThis, "clearTimeout");

            await runScript("sleep 60 &\necho $! > left\nexit 0\n", async (step, folder, stop) => {
                await expect.poll(() => timers.mock.calls.some(([, ms]) => ms === DRAIN_MS), { timeout: 4000 }).toBe(true);

                const deadline = timers.mock.results[timers.mock.calls.findIndex(([, ms]) => ms === LIMIT_MS)]?.value as NodeJS.Timeout;

                expect(deadlines).toHaveBeenCalledWith(deadline);

                // Git is done, so a stop now comes too late to change its answer.
                stop.abort();
                timers.mock.calls.find(([, ms]) => ms === DRAIN_MS)?.[0]();
                vi.restoreAllMocks();

                await expect(step).resolves.toMatchObject({ code: 0 });

                const left = Number(readFileSync(path.join(folder, "left"), "utf8"));

                // It was not waited for, and is not ours to end.
                expect(process.kill(left, 0)).toBe(true);
                process.kill(left);
            });
        });

        it.each([
            ["a stop", "", CANCELLED],
            ["the deadline", "", TIMED_OUT],
            ["the deadline, unless it finishes well just then", "trap 'exit 0' TERM\n", undefined],
        ])("ends at %s", async (by, start, phrase) => {
            const timers = vi.spyOn(globalThis, "setTimeout");

            await runScript(`${start}echo > started\nwhile :; do sleep 0.05; done\n`, async (step, folder, stop) => {
                const runOut = timers.mock.calls.find(([, ms]) => ms === LIMIT_MS)?.[0];

                timers.mockRestore();

                const ended = phrase === undefined ? expect(step).resolves.toMatchObject({ code: 0 }) : expect(step).rejects.toThrow(phrase);

                await expect.poll(() => existsSync(path.join(folder, "started")), { timeout: 4000 }).toBe(true);

                if (by === "a stop") {
                    stop.abort();
                } else {
                    runOut?.();
                }

                await ended;
            });
        });

        it("says that git is missing", async () => {
            const cwd = path.join(tmpdir(), "no-such-folder");

            await expect(runGitCommand(["--version"], { cwd, env: process.env, keepsEnd: true, timeoutMs: 20_000 })).rejects.toThrow(GIT_MISSING);
        });
    });

    it.skipIf(process.platform === "win32")("reports the signal that ended git, and does not take it for a timeout", async () => {
        const cwd = await mkdtemp(path.join(tmpdir(), "neore-signal-"));

        try {
            const result = await runGitCommand(["-c", "alias.boom=!kill -9 $PPID", "boom"], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, timeoutMs: 20_000 });

            expect(result).toMatchObject({ code: 1, signal: "SIGKILL" });

            const exited = await runGitCommand(["--version"], { cwd, env: process.env, timeoutMs: 20_000 });

            expect(exited.signal).toBeUndefined();
        } finally {
            await rm(cwd, { force: true, recursive: true });
        }
    });
});
