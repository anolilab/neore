import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createWorktree } from "./worktree";
import { looseCommit } from "./worktree-loose";
import { WorktreeSaveRefused } from "./worktree-save";

const ID = "0a1b2c3d";
const GIB = 1024 ** 3;
const roots: string[] = [];
let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "loose-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
});

afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(home, { force: true, recursive: true });
});

afterEach(async () => {
    const made = [...roots];

    roots.length = 0;
    await Promise.all(made.map(async (root) => await rm(root, { force: true, recursive: true })));
});

const LOCATION = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_WORK_TREE"]);
const fixtureEnvironment = (): NodeJS.ProcessEnv => {
    const kept = Object.entries(process.env).filter(
        ([name]) => !LOCATION.has(name) && name !== "GIT_CONFIG_COUNT" && !name.startsWith("GIT_CONFIG_KEY_") && !name.startsWith("GIT_CONFIG_VALUE_"),
    );

    return { ...Object.fromEntries(kept), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" };
};
const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", args, { cwd, encoding: "utf8", env: fixtureEnvironment() });

/** A repository with one commit and a worktree of it, as the app makes them. */
const setup = async () => {
    const made = await mkdtemp(path.join(tmpdir(), "loose-"));
    const parent = await realpath(made);
    const folder = path.join(parent, "repo");

    roots.push(parent);
    await mkdir(folder);
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.name", "Test");
    git(folder, "config", "user.email", "test@example.com");
    git(folder, "config", "commit.gpgsign", "false");
    await writeFile(path.join(folder, "a.txt"), "one\n");
    await writeFile(path.join(folder, ".gitignore"), "ignored.log\n");
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "first");

    const result = await createWorktree({ folderPath: folder, id: ID, live: 0 }, { freeBytes: async () => 100 * GIB });

    if (result.status !== "created") {
        throw new Error(`not created: ${result.reason}`);
    }

    return { container: result.container, folder, worktree: result.path };
};

const BRANCH = `neore/${ID}`;

/** A file and a commit of it, named after it. Its id. */
const commit = async (worktree: string, name: string): Promise<string> => {
    await writeFile(path.join(worktree, name), `${name}\n`);
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", name);

    return git(worktree, "rev-parse", "HEAD").trim();
};
const look = async ({ folder, worktree }: { folder: string; worktree: string }) => await looseCommit({ folderPath: folder, worktreePath: worktree });

/** Another repository, with one commit on `up`. */
const elsewhere = async (folder: string): Promise<string> => {
    const other = path.join(path.dirname(folder), "other");

    await mkdir(other);
    git(other, "init", "-q", "-b", "up");
    git(other, "config", "user.name", "Test");
    git(other, "config", "user.email", "test@example.com");
    await commit(other, "theirs");

    return other;
};

describe("a commit only the worktree remembers", () => {
    it.each<[string, (fixture: { folder: string; worktree: string }) => Promise<void>]>([
        ["nothing was committed", async () => {}],
        [
            "commits were put together by a rebase",
            async ({ folder, worktree }) => {
                await commit(folder, "main");
                await commit(worktree, "one");
                await commit(worktree, "two");
                await writeFile(path.join(worktree, "one"), "better\n");
                git(worktree, "commit", "-q", "-a", "--fixup=HEAD~1");
                git(worktree, "rebase", "-q", "-i", "--autosquash", "main");
            },
        ],
        [
            "a rebase changed a message, and another one followed",
            async ({ folder, worktree }) => {
                await commit(worktree, "one");
                await commit(worktree, "two");

                const list = path.join(path.dirname(folder), "list");

                await writeFile(list, "#!/bin/sh\nsed '1s/pick/reword/' \"$1\" > \"$1.new\" && mv \"$1.new\" \"$1\"\n", { mode: 0o755 });
                git(worktree, "-c", `sequence.editor=${list}`, "-c", "core.editor=echo again >", "rebase", "-q", "-i", "HEAD~2");
                await commit(folder, "main");
                git(worktree, "rebase", "-q", "main");
            },
        ],
        [
            "a rebase was given up",
            async ({ folder, worktree }) => {
                await writeFile(path.join(folder, "a.txt"), "main\n");
                git(folder, "commit", "-q", "-a", "-m", "main");
                await commit(worktree, "fine");
                await writeFile(path.join(worktree, "a.txt"), "mine\n");
                git(worktree, "commit", "-q", "-a", "-m", "in the way");
                expect(() => git(worktree, "rebase", "-q", "main")).toThrow();
                git(worktree, "rebase", "--abort");
            },
        ],
        [
            "a fetched commit was looked at",
            async ({ folder, worktree }) => {
                git(worktree, "fetch", "-q", await elsewhere(folder), "up");
                git(worktree, "checkout", "-q", "FETCH_HEAD");
                git(worktree, "switch", "-q", BRANCH);
            },
        ],
        [
            "a pull rebased onto what it fetched, and was taken back",
            async ({ folder, worktree }) => {
                await commit(worktree, "one");
                git(worktree, "pull", "-q", "--rebase", await elsewhere(folder), "up");
                git(worktree, "reset", "-q", "--hard", "ORIG_HEAD");
            },
        ],
        [
            "a commit was taken back on its branch",
            async ({ worktree }) => {
                await commit(worktree, "one");
                git(worktree, "reset", "-q", "--hard", "HEAD~1");
            },
        ],
    ])("is none when %s", async (_case, make) => {
        const fixture = await setup();

        await make(fixture);
        await expect(look(fixture)).resolves.toBeUndefined();
    });

    it("is none when a commit was amended while a rebase stood, and all of it was rebased once more", async () => {
        const fixture = await setup();

        await commit(fixture.worktree, "one");
        await commit(fixture.worktree, "two");
        // Stops after the first of the two.
        expect(() => git(fixture.worktree, "rebase", "-q", "-i", "--exec", "test -e ../stop || { touch ../stop; false; }", "HEAD~2")).toThrow();
        git(fixture.worktree, "commit", "-q", "--amend", "-m", "one, amended");
        git(fixture.worktree, "rebase", "--continue");
        await commit(fixture.folder, "main");
        git(fixture.worktree, "rebase", "-q", "main");

        await expect(look(fixture)).resolves.toBeUndefined();
    });

    it.each<[string, (fixture: { folder: string; worktree: string }) => Promise<unknown>]>([
        ["committed", async ({ worktree }) => await commit(worktree, "loose")],
        [
            "merged",
            async ({ folder, worktree }) => {
                await commit(folder, "main");
                git(worktree, "commit", "-q", "--allow-empty", "-m", "beside");
                git(worktree, "merge", "-q", "--no-edit", "main");
            },
        ],
        [
            "picked",
            async ({ folder, worktree }) => {
                await commit(folder, "main");
                git(worktree, "commit", "-q", "--allow-empty", "-m", "beside");
                git(worktree, "cherry-pick", "main");
            },
        ],
        [
            "committed on a fetched one",
            async ({ folder, worktree }) => {
                git(worktree, "fetch", "-q", await elsewhere(folder), "up");
                git(worktree, "checkout", "-q", "FETCH_HEAD");
                await commit(worktree, "loose");
            },
        ],
    ])("is the one that was %s on no branch, until it has one", async (_case, make) => {
        const fixture = await setup();

        git(fixture.worktree, "switch", "-q", "--detach");
        await make(fixture);

        const loose = git(fixture.worktree, "rev-parse", "HEAD").trim();

        git(fixture.worktree, "switch", "-q", BRANCH);
        await expect(look(fixture)).resolves.toBe(loose);

        git(fixture.folder, "branch", "saved", loose);
        await expect(look(fixture)).resolves.toBeUndefined();
    });

    it("is still found, and not said of what a branch's log holds, in a repository with 60,000 entries and a branch that leads nowhere", async () => {
        const fixture = await setup();
        const taken = await commit(fixture.worktree, "taken back");

        git(fixture.worktree, "reset", "-q", "--hard", "HEAD~1");

        const tip = git(fixture.folder, "rev-parse", "main").trim();
        const logs = path.join(fixture.folder, ".git", "logs", "refs", "heads");

        await appendFile(path.join(logs, "main"), `${tip} ${tip} T <t@example.com> 1700000000 +0000\treset: moving to HEAD\n`.repeat(60_000));
        await writeFile(path.join(fixture.folder, ".git", "refs", "heads", "nowhere"), `${"1".repeat(40)}\n`);
        await expect(look(fixture)).resolves.toBeUndefined();

        await rm(path.join(logs, "neore", ID));
        await expect(look(fixture)).resolves.toBe(taken);
    });

    it("is none where git keeps no logs", async () => {
        const fixture = await setup();

        await rm(path.join(fixture.folder, ".git", "logs"), { recursive: true });
        await rm(path.join(git(fixture.worktree, "rev-parse", "--absolute-git-dir").trim(), "logs"), { recursive: true });
        await expect(look(fixture)).resolves.toBeUndefined();
    });

    it.skipIf(process.platform === "win32")("does not wait for a pipe in the place of a log, nor read one that is far too long", async () => {
        const fixture = await setup();
        const own = path.join(git(fixture.worktree, "rev-parse", "--absolute-git-dir").trim(), "logs", "HEAD");
        const ofMain = path.join(fixture.folder, ".git", "logs", "refs", "heads", "main");

        git(fixture.worktree, "switch", "-q", "--detach");

        const loose = await commit(fixture.worktree, "loose");

        git(fixture.worktree, "switch", "-q", BRANCH);
        await rm(ofMain);
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- a system tool, in a temp folder of the test
        execFileSync("mkfifo", [ofMain]);
        await expect(look(fixture)).resolves.toBe(loose);

        const entries = await readFile(own);

        await truncate(own, 70 * 1024 * 1024);
        await expect(look(fixture)).rejects.toBeInstanceOf(WorktreeSaveRefused);
        await writeFile(own, entries);
        await expect(look(fixture)).resolves.toBe(loose);
        await rm(own);
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- as above
        execFileSync("mkfifo", [own]);
        await expect(look(fixture)).rejects.toBeInstanceOf(WorktreeSaveRefused);
    });
});
