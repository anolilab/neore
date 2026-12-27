import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RunGit } from "./clone";
import {
    CANCELLED,
    CLONE_TIMEOUT_MS,
    cloneRepo,
    CloneRuns,
    EARLY_CANCEL_MS,
    GIT_FAILED,
    gitArguments,
    gitEnvironment,
    gitFailure,
    NEEDS_SIGN_IN,
    NOT_FOUND,
    runGit,
    UNREACHABLE,
} from "./clone";

const STAGING_PHRASE = /^the clone's staging folder could not be made on this computer$/u;
const QUOTED_FROM_GIT = /someone|corp\.example|\.ssh/u;
const FIXED_PHRASE = /^git could not clone the repository$/u;

let shared = "";
let staging = "";

beforeEach(async () => {
    shared = await mkdtemp(path.join(tmpdir(), "neore-clone-"));
    staging = await mkdtemp(path.join(tmpdir(), "neore-staging-"));
});

afterEach(async () => {
    await rm(shared, { force: true, recursive: true });
    await rm(staging, { force: true, recursive: true });
});

const request = (overrides: Partial<{ directory: string; url: string }> = {}) => {
    return {
        approvedFolders: [],
        directory: "neore",
        expiresAt: Date.now() + 5 * 60_000,
        folderPath: shared,
        stagingRoot: path.join(staging, "clones"),
        url: "https://github.com/anolilab/neore.git",
        ...overrides,
    };
};

describe(cloneRepo, () => {
    it("clones in the staging folder, outside the shared one, and moves the result onto the new folder", async () => {
        const seen: string[] = [];
        const run: RunGit = async (args) => {
            seen.push(args.at(-1) as string);
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
        };

        await cloneRepo(request(), run, {});

        expect(path.basename(seen[0] as string)).toBe("neore");
        expect(path.relative(await realpath(shared), seen[0] as string).startsWith("..")).toBe(true);
        expect(await readdir(path.join(shared, "neore"))).toEqual(["README.md"]);
        expect(await readdir(path.join(staging, "clones"))).toEqual([]);
    });

    it("does not follow a link put in the new folder's place while git runs", async () => {
        const outside = await mkdtemp(path.join(tmpdir(), "neore-outside-"));
        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
            await rm(path.join(shared, "neore"), { force: true, recursive: true });
            await symlink(outside, path.join(shared, "neore"));
        };

        try {
            await expect(cloneRepo(request(), run, {})).rejects.toThrow("could not be moved");
            expect(await readdir(outside)).toEqual([]);
            expect(await readdir(path.join(staging, "clones"))).toEqual([]);
        } finally {
            await rm(outside, { force: true, recursive: true });
        }
    });

    it.skipIf(process.platform === "win32" || !existsSync("/dev/shm"))("refuses to copy when the staging folder is on another volume", async ({ skip }) => {
        // /dev/shm is a mount of its own on Linux, so a rename out of it fails with EXDEV where /tmp is another mount.
        // eslint-disable-next-line sonarjs/publicly-writable-directories -- a folder of its own is made in it with a random name
        const other = await mkdtemp("/dev/shm/neore-staging-");

        // With TMPDIR on /dev/shm both folders are on one volume and the rename succeeds: nothing to refuse.
        const [onOther, onShared] = await Promise.all([stat(other), stat(shared)]);

        if (onOther.dev === onShared.dev) {
            await rm(other, { force: true, recursive: true });
            skip();
        }

        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
        };

        try {
            await expect(cloneRepo({ ...request(), stagingRoot: path.join(other, "clones") }, run, {})).rejects.toThrow("another volume");
            expect(await readdir(shared)).toEqual([]);
            expect(await readdir(path.join(other, "clones"))).toEqual([]);
        } finally {
            await rm(other, { force: true, recursive: true });
        }
    });

    it("refuses when the shared folder was replaced by a link while git ran", async () => {
        const outside = await mkdtemp(path.join(tmpdir(), "neore-outside-"));
        const moved = `${shared}-moved`;
        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
            await rename(shared, moved);
            await symlink(outside, shared);
        };

        try {
            await expect(cloneRepo(request(), run, {})).rejects.toThrow("changed while the clone ran");
            expect(await readdir(outside)).toEqual([]);
        } finally {
            await rm(shared, { force: true, recursive: true });
            await rm(moved, { force: true, recursive: true });
            await rm(outside, { force: true, recursive: true });
            shared = await mkdtemp(path.join(tmpdir(), "neore-clone-"));
        }
    });

    it("refuses when the app's data folder is inside the shared folder, before git runs", async () => {
        let ran = false;
        const run: RunGit = async () => {
            ran = true;
        };

        await expect(cloneRepo({ ...request(), stagingRoot: path.join(shared, "app-data", "clones") }, run, {})).rejects.toThrow("inside a shared folder");
        expect(ran).toBe(false);
        expect(await readdir(shared)).toEqual(["app-data"]);
    });

    it("refuses when the app's data folder is inside another folder the person shared", async () => {
        const other = await mkdtemp(path.join(tmpdir(), "neore-other-share-"));
        let ran = false;
        const run: RunGit = async () => {
            ran = true;
        };

        try {
            await expect(cloneRepo({ ...request(), approvedFolders: [other], stagingRoot: path.join(other, "app-data") }, run, {})).rejects.toThrow(
                "inside a shared folder",
            );
            expect(ran).toBe(false);
        } finally {
            await rm(other, { force: true, recursive: true });
        }
    });

    it("removes staging folders a clone left behind when the app ended, and keeps a recent one", async () => {
        const stale = path.join(staging, "clones", "clone-old");
        const recent = path.join(staging, "clones", "clone-new");
        const clock = Date.parse("2026-12-05T12:00:00Z");
        const hoursAgo = (hours: number) => new Date(clock - hours * 60 * 60_000);

        await mkdir(stale, { recursive: true });
        await mkdir(recent);
        await writeFile(path.join(stale, "partial"), "x");
        await utimes(stale, hoursAgo(2), hoursAgo(2));
        await utimes(recent, hoursAgo(0), hoursAgo(0));

        await cloneRepo(
            { ...request(), expiresAt: clock + 5 * 60_000 },
            async (args) => await mkdir(args.at(-1) as string),
            {},
            () => clock,
        );

        expect(await readdir(path.join(staging, "clones"))).toEqual(["clone-new"]);
    });

    it("refuses with a fixed phrase when the staging folder cannot be made", async () => {
        const blocker = path.join(staging, "blocker");

        await writeFile(blocker, "a file where the staging folder should go");

        let ran = false;
        const run: RunGit = async () => {
            ran = true;
        };

        await expect(cloneRepo({ ...request(), stagingRoot: path.join(blocker, "clones") }, run, {})).rejects.toThrow(STAGING_PHRASE);
        expect(ran).toBe(false);
        expect(await readdir(shared)).toEqual([]);
    });

    it("never moves onto a folder that has files in it", async () => {
        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
            await writeFile(path.join(shared, "neore", "theirs"), "mine");
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("could not be moved");
        expect(await readdir(path.join(shared, "neore"))).toEqual(["theirs"]);
    });

    it("never writes into a folder, file or link that is already there", async () => {
        await mkdir(path.join(shared, "neore"));
        await writeFile(path.join(shared, "neore", "keep.txt"), "mine");
        await symlink(path.join(shared, "neore"), path.join(shared, "linked"));

        let ran = false;
        const run: RunGit = async () => {
            ran = true;
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("already exists");
        await expect(cloneRepo(request({ directory: "linked" }), run, {})).rejects.toThrow("already exists");
        expect(ran).toBe(false);
        expect(await readdir(path.join(shared, "neore"))).toEqual(["keep.txt"]);
    });

    it("removes the folders it made when git fails, and leaves the rest of the shared folder alone", async () => {
        await mkdir(path.join(shared, "other"));

        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "partial"), "x");

            throw new Error("git could not clone the repository: not found");
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("not found");
        expect(await readdir(shared)).toEqual(["other"]);
        expect(await readdir(path.join(staging, "clones"))).toEqual([]);
    });

    it.skipIf(process.platform === "win32")("answers with git's reason when the folder it made cannot be removed", async () => {
        const run: RunGit = async () => {
            // Without write access to the shared folder, removing the new folder inside it fails.
            await chmod(shared, 0o500);

            throw new Error("git could not clone the repository: not found");
        };

        try {
            await expect(cloneRepo(request(), run, {})).rejects.toThrow("git could not clone the repository: not found");
        } finally {
            await chmod(shared, 0o700);
        }
    });

    it("refuses a name that would leave the shared folder, before it makes anything", async () => {
        const run: RunGit = async () => {};

        await expect(cloneRepo(request({ directory: "../escape" }), run, {})).rejects.toThrow("not be inside");
        await expect(cloneRepo(request({ directory: "a/b" }), run, {})).rejects.toThrow("not be inside");
        expect(await readdir(shared)).toEqual([]);
    });

    it("gives git only the time the call has left, less what signing needs, and makes nothing when too little is left", async () => {
        const timeouts: number[] = [];
        const run: RunGit = async (args, _env, timeoutMs) => {
            timeouts.push(timeoutMs);
            await mkdir(args.at(-1) as string);
        };

        await cloneRepo({ ...request(), expiresAt: 100_000 }, run, {}, () => 40_000);
        await cloneRepo(request({ directory: "other" }), run, {});
        expect(timeouts[0]).toBe(45_000);
        expect(timeouts[1]).toBe(CLONE_TIMEOUT_MS);

        await expect(cloneRepo({ ...request({ directory: "late" }), expiresAt: 100_000 }, run, {}, () => 90_000)).rejects.toThrow("too close");
        expect(await readdir(shared)).not.toContain("late");
    });

    it("gives git what is left after its folder was made, and removes that folder when setup used it all", async () => {
        const times = [0, 99_990];
        const run: RunGit = async () => {
            throw new Error("git must not run");
        };

        await expect(cloneRepo({ ...request(), expiresAt: 100_000 }, run, {}, () => times.shift() ?? 99_990)).rejects.toThrow("too close");
        expect(await readdir(shared)).toEqual([]);
    });

    it("leaves a folder with files alone that took the place of the one it made", async () => {
        const run: RunGit = async () => {
            await rename(path.join(shared, "neore"), path.join(shared, "neore-moved"));
            await mkdir(path.join(shared, "neore"));
            await writeFile(path.join(shared, "neore", "theirs"), "x");

            throw new Error("git could not clone the repository: not found");
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("not found");
        expect(await readdir(path.join(shared, "neore"))).toEqual(["theirs"]);
    });

    it("refuses when the shared folder is gone", async () => {
        await expect(cloneRepo({ ...request(), folderPath: path.join(shared, "missing") }, async () => {}, {})).rejects.toThrow("not available");
    });
});

describe("what git is run with", () => {
    it("allows https alone, leaves the computer's own credential setup alone, and passes the address after --", () => {
        const args = gitArguments("https://github.com/a/b.git", "/x/b");

        expect(args).toContain("protocol.allow=never");
        expect(args).toContain("protocol.https.allow=always");
        expect(args.some((argument) => argument.startsWith("credential."))).toBe(false);
        expect(args).toContain("--no-recurse-submodules");
        expect(args).toContain("core.hooksPath=");
        expect(args).toContain("--template=");
        expect(args).toContain("http.followRedirects=false");
        expect(args.slice(-3)).toEqual(["--", "https://github.com/a/b.git", "/x/b"]);
    });

    it("turns every prompt for a secret off and drops variables that redirect git's config or transport", () => {
        const env = gitEnvironment({
            APPIMAGE: "/home/me/Neore.AppImage",
            GIT_ASKPASS: "/bin/ask",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_GLOBAL: "/elsewhere/evil",
            GIT_DIR: "/elsewhere/.git",
            GIT_EXEC_PATH: "/elsewhere/evil",
            GIT_SSH_COMMAND: "evil",
            GIT_WORK_TREE: "/elsewhere",
            HOME: "/home/me",
            LC_ALL: "de_DE.UTF-8",
            PATH: "/usr/bin",
        });

        // git's messages are read for the reason a clone failed, so they stay English whatever the person's language.
        expect(env.LC_ALL).toBe("C");
        expect(env.GIT_LFS_SKIP_SMUDGE).toBe("1");
        expect(env.GIT_TERMINAL_PROMPT).toBe("0");
        expect(env.GIT_ASKPASS).toBe("");
        expect(env.APPIMAGE).toBeUndefined();
        expect(env.GIT_DIR).toBeUndefined();
        expect(env.GIT_WORK_TREE).toBeUndefined();
        expect(env.GIT_CONFIG_COUNT).toBeUndefined();
        expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
        expect(env.GIT_EXEC_PATH).toBeUndefined();
        expect(env.GIT_SSH_COMMAND).toBeUndefined();
        expect(env.HOME).toBe("/home/me");
        expect(env.PATH).toBe("/usr/bin");
    });
});

describe(runGit, () => {
    it("runs no hook the computer's own config names, which `core.hooksPath` does not switch off", async () => {
        const source = path.join(staging, "source");
        const marker = path.join(staging, "hook-ran");
        const config = path.join(staging, "gitconfig");
        const env = { ...gitEnvironment(process.env), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };

        await writeFile(config, "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n");
        await runGit(["init", "-q", source], env, 30_000);
        await runGit(["-C", source, "commit", "-q", "--allow-empty", "-m", "first"], env, 30_000);
        await writeFile(config, `[hook "a=b.c"]\n\tevent = post-checkout\n\tevent = reference-transaction\n\tcommand = touch '${marker}'\n`);

        await runGit(["-c", "core.hooksPath=", "clone", "--quiet", "--template=", "--", source, path.join(shared, "copy")], env, 30_000);

        expect(existsSync(path.join(shared, "copy", ".git"))).toBe(true);
        expect(existsSync(marker)).toBe(false);
    });

    it("says so when git was cut off by the time limit", async () => {
        // Reading standard input that nobody writes: git waits on its own, with no child process holding the pipes open after the kill.
        await expect(runGit(["hash-object", "--stdin"], process.env, 200)).rejects.toThrow("git did not finish the clone in time");
    });

    it("rejects with a fixed phrase that quotes none of git's own output", async () => {
        await expect(runGit(["-C", "/elsewhere/no-such-folder", "status"], process.env, 30_000)).rejects.toThrow(FIXED_PHRASE);
    });

    it("names an unreachable host with a fixed phrase, and quotes neither the address nor the port", async () => {
        // The discard port of this computer: nothing listens there, so the clone fails to connect without leaving the machine, and git's
        // line names the address. No proxy setting is involved, so no environment of the person's can send it elsewhere.
        await expect(
            runGit(["clone", "--quiet", "--", "https://127.0.0.1:9/a/b.git", path.join(staging, "never")], gitEnvironment(process.env), 30_000),
        ).rejects.toThrow(new Error(UNREACHABLE));
    });
});

// What git printed for each case, captured from a real clone of a missing repository on each host, and for a host that cannot be reached.
describe(gitFailure, () => {
    it.each([
        ["github.com", "fatal: could not read Username for 'https://github.com': terminal prompts disabled", NEEDS_SIGN_IN],
        ["gitlab.com", "fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled", NEEDS_SIGN_IN],
        ["bitbucket.org", "fatal: could not read Username for 'https://bitbucket.org': terminal prompts disabled", NEEDS_SIGN_IN],
        ["a rejected sign-in", "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://gitlab.com/a/b.git/'", NEEDS_SIGN_IN],
        ["codeberg.org", "remote: Not found.\nfatal: repository 'https://codeberg.org/a/b.git/' not found", NOT_FOUND],
        ["a signed-in github.com", "remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found", NOT_FOUND],
        [
            "a refused connection",
            "fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com:443 over proxy 127.0.0.1 after 0 ms: Could not connect to server",
            UNREACHABLE,
        ],
        ["a name that does not resolve", "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com", UNREACHABLE],
        // The host's commentary before git's verdict is not the verdict: the last `fatal:` line is.
        [
            "remote commentary that says not found before a refused connection",
            "remote: Repository not found.\nfatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443",
            UNREACHABLE,
        ],
        ["a sign-in word in a hint before another failure", "remote: Authentication failed hint\nfatal: the remote end hung up unexpectedly", GIT_FAILED],
        ["only text that is not a fatal line", "remote: Repository not found.", GIT_FAILED],
        ["anything else", "fatal: the remote end hung up unexpectedly", GIT_FAILED],
        ["nothing at all", "", GIT_FAILED],
    ])("reads %s", (_name, stderr, phrase) => {
        expect(gitFailure(stderr)).toBe(phrase);
    });

    it.each([
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled\nfatal: unable to write /home/someone/secret-project/.git/config",
        "fatal: repository 'https://codeberg.org/someone/private-thing.git/' not found in /home/someone/work",
        "fatal: unable to access 'https://github.com/someone/b.git/': Failed to connect to github.com:443 over proxy corp.example:8080",
        "fatal: the remote end hung up unexpectedly (/home/someone/.ssh/id_ed25519)",
    ])("answers one of the fixed phrases and none of git's own words, for %j", (stderr) => {
        const phrase = gitFailure(stderr);

        expect([NEEDS_SIGN_IN, NOT_FOUND, UNREACHABLE, GIT_FAILED]).toContain(phrase);
        expect(phrase).not.toMatch(QUOTED_FROM_GIT);
        // The core signs the first 200 characters of what it is given.
        expect(phrase.length).toBeLessThanOrEqual(200);
    });
});

describe("cancelling a clone", () => {
    it("stops git and answers the cancel phrase, not what git had printed before it was killed", async ({ skip }) => {
        if (process.platform === "win32") {
            skip();
        }

        const bin = await mkdtemp(path.join(tmpdir(), "neore-fake-git-"));
        const controller = new AbortController();
        let running: Promise<void> | undefined;

        try {
            // A git that lists no settings; asked to clone, it says something that reads as a refused connection and then hangs.
            await writeFile(
                path.join(bin, "git"),
                `#!/bin/sh\n[ "$1" = config ] && exit 0\necho 'fatal: unable to access: Failed to connect' >&2\ntouch "${path.join(bin, "said")}"\nexec sleep 30\n`,
            );
            await chmod(path.join(bin, "git"), 0o755);

            running = runGit(["clone"], { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }, 60_000, controller.signal);

            // Only once git has said its piece: the cancel has to win over what git printed, not over silence.
            await vi.waitFor(() => {
                expect(existsSync(path.join(bin, "said"))).toBe(true);
            });
            controller.abort();

            await expect(running).rejects.toThrow(CANCELLED);
        } finally {
            // A failed expectation above must not leave the stand-in git sleeping, nor its rejection unobserved.
            controller.abort();

            try {
                await running;
            } catch {
                // Its rejection is the one expected above, or the test already failed.
            }

            await rm(bin, { force: true, recursive: true });
        }
    });

    it("starts nothing when the cancel came first", async () => {
        const controller = new AbortController();
        let ran = false;

        controller.abort();

        await expect(
            cloneRepo(
                { ...request(), signal: controller.signal },
                async () => {
                    ran = true;
                },
                {},
            ),
        ).rejects.toThrow(CANCELLED);
        expect(ran).toBe(false);
        expect(await readdir(shared)).toEqual([]);
    });

    it("hands the clone's signal to git, and removes what a cancelled clone had made in the staging folder and in the shared one", async () => {
        const controller = new AbortController();
        // Stops only when the signal it is given is aborted, as git does: a clone that did not pass the signal on would never end.
        const run: RunGit = async (args, _env, _timeout, signal) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "half"), "x");

            await new Promise<void>((_resolve, reject) => {
                signal?.addEventListener("abort", () => reject(new Error(CANCELLED)));
                setTimeout(() => {
                    controller.abort();
                }, 20);
                setTimeout(() => {
                    reject(new Error("the signal never reached git"));
                }, 500);
            });
        };

        await expect(cloneRepo({ ...request(), signal: controller.signal }, run, {})).rejects.toThrow(CANCELLED);
        expect(await readdir(shared)).toEqual([]);
        expect(await readdir(path.join(staging, "clones"))).toEqual([]);
    });

    it("does not move a finished clone in when the cancel came as git ended", async () => {
        const controller = new AbortController();
        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
            controller.abort();
        };

        await expect(cloneRepo({ ...request(), signal: controller.signal }, run, {})).rejects.toThrow(CANCELLED);
        expect(await readdir(shared)).toEqual([]);
        expect(await readdir(path.join(staging, "clones"))).toEqual([]);
    });

    it("does not start git when the cancel came while the staging folder was being made", async () => {
        const controller = new AbortController();
        let ran = false;
        let asked = 0;
        // The clock is read at the start, for the staging folder, and again once it exists: the cancel comes with that last read.
        const now = () => {
            asked += 1;

            if (asked === 3) {
                controller.abort();
            }

            return Date.now();
        };

        await expect(
            cloneRepo(
                { ...request(), signal: controller.signal },
                async () => {
                    ran = true;
                },
                {},
                now,
            ),
        ).rejects.toThrow(CANCELLED);
        expect(ran).toBe(false);
        expect(await readdir(shared)).toEqual([]);
        expect(await readdir(path.join(staging, "clones"))).toEqual([]);
    });

    it("leaves a clone alone that was already moved in", async () => {
        const controller = new AbortController();
        const run: RunGit = async (args) => {
            await mkdir(args.at(-1) as string);
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
        };

        await cloneRepo({ ...request(), signal: controller.signal }, run, {});
        controller.abort();

        expect(await readdir(path.join(shared, "neore"))).toEqual(["README.md"]);
    });
});

describe(CloneRuns, () => {
    it("aborts the clone the call id names and no other", () => {
        const runs = new CloneRuns();
        const first = runs.begin("call-1");
        const second = runs.begin("call-2");

        runs.cancel("call-1");

        expect(first.aborted).toBe(true);
        expect(second.aborted).toBe(false);
    });

    it("aborts every clone that is running when asked to stop them all, and none that ended", () => {
        const runs = new CloneRuns();
        const first = runs.begin("call-1");
        const second = runs.begin("call-2");
        const ended = runs.begin("call-3");

        runs.end("call-3");
        runs.abortAll();

        expect(first.aborted).toBe(true);
        expect(second.aborted).toBe(true);
        expect(ended.aborted).toBe(false);
    });

    it("stops only the runs whose folder is no longer approved", () => {
        const runs = new CloneRuns();
        const withdrawn = runs.begin("call-1", "/work/a");
        const kept = runs.begin("call-2", "/work/b");
        const noFolder = runs.begin("call-3");
        const ended = runs.begin("call-4", "/work/a");

        runs.end("call-4");
        runs.abortOutside(["/work/b"]);

        expect(withdrawn.aborted).toBe(true);
        expect(kept.aborted).toBe(false);
        expect(noFolder.aborted).toBe(false);
        expect(ended.aborted).toBe(false);
    });

    it("says whether a run is under way in exactly this folder", () => {
        const runs = new CloneRuns();

        runs.begin("call-1", "/work/a");
        runs.begin("call-2");

        expect(runs.isRunningIn("/work/a")).toBe(true);
        expect(runs.isRunningIn("/work/a/sub")).toBe(false);
        expect(runs.isRunningIn("/work/b")).toBe(false);

        runs.end("call-1");

        expect(runs.isRunningIn("/work/a")).toBe(false);
    });

    it("meets a cancel that arrived before its clone started", () => {
        const runs = new CloneRuns();

        runs.cancel("call-1");

        expect(runs.begin("call-1").aborted).toBe(true);
        // Used once: a later clone under the same id would be a different call.
        runs.end("call-1");

        expect(runs.begin("call-1").aborted).toBe(false);
    });

    it("forgets a cancel nobody asked for after a while, so an ordinary Stop leaves nothing behind", () => {
        let now = 1_000_000;
        const runs = new CloneRuns(() => now);

        runs.cancel("a-turn");
        now += EARLY_CANCEL_MS + 1;
        // Another id is cancelled later; the old note is pruned then.
        runs.cancel("another-turn");

        expect(runs.begin("a-turn").aborted).toBe(false);
    });

    it("keeps only the newest few cancels that no clone claimed", () => {
        const runs = new CloneRuns();

        for (let index = 0; index < 60; index += 1) {
            runs.cancel(`turn-${index}`);
        }

        expect(runs.begin("turn-0").aborted).toBe(false);
        expect(runs.begin("turn-59").aborted).toBe(true);
    });

    it("keeps a waiting clone's cancel when a repeat of another arrives at the cap", () => {
        const runs = new CloneRuns();

        runs.cancel("clone-call");

        for (let index = 1; index < 50; index += 1) {
            runs.cancel(`turn-${index}`);
        }

        // The same id again, with the store full: it takes no new slot, so nothing else is pushed out.
        runs.cancel("turn-49");

        expect(runs.begin("clone-call").aborted).toBe(true);
    });

    it("does not abort a clone that has ended", () => {
        const runs = new CloneRuns();
        const signal = runs.begin("call-1");

        runs.end("call-1");
        runs.cancel("call-1");

        expect(signal.aborted).toBe(false);
    });
});
