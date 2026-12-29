import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { NOT_A_REPOSITORY, SETTINGS_REFUSED } from "./commit";
import { createWorktree, inspectWorktree } from "./worktree";
import { SAVE_MESSAGE, SAVE_PHRASES, saveWork, WorktreeSaveRefused } from "./worktree-save";

const ID = "0a1b2c3d";
const GIB = 1024 ** 3;
const roots: string[] = [];
let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "save-home-"));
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

    return { ...Object.fromEntries(kept), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
};
const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", args, { cwd, encoding: "utf8", env: fixtureEnvironment() });

/** A repository with one commit and a worktree of it, as the app makes them. */
const setup = async () => {
    const made = await mkdtemp(path.join(tmpdir(), "save-"));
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

const request = (fixture: { folder: string; worktree: string }) => {
    return { branch: `neore/${ID}`, folderPath: fixture.folder, worktreePath: fixture.worktree };
};

const log = (cwd: string): string[] => git(cwd, "log", "--format=%s", "neore/0a1b2c3d").trim().split("\n");

describe("committing the work of a worktree to its branch", () => {
    it("commits a changed file, a deleted one and a new one on the worktree's own branch, leaves what git ignores, and pushes nothing", async () => {
        const fixture = await setup();

        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");
        await writeFile(path.join(fixture.worktree, "new.txt"), "new\n");
        await writeFile(path.join(fixture.worktree, "ignored.log"), "local\n");

        await saveWork(request(fixture));

        expect(log(fixture.folder)).toEqual([SAVE_MESSAGE, "first"]);
        expect(
            git(fixture.worktree, "show", "--name-only", "--format=", "HEAD")
                .trim()
                .split("\n")
                .toSorted((a, b) => a.localeCompare(b)),
        ).toEqual(["a.txt", "new.txt"]);
        // The ignored file is still there, so the worktree is still not clean, and the caller keeps it.
        expect(await readFile(path.join(fixture.worktree, "ignored.log"), "utf8")).toBe("local\n");
        expect(await inspectWorktree({ container: fixture.container, folderPath: fixture.folder, id: ID })).toMatchObject({
            ignoredFiles: 1,
            status: "unsaved",
            tracked: 0,
            untracked: 0,
        });
        // The repository's main branch is where it was.
        expect(git(fixture.folder, "log", "--format=%s", "main").trim()).toBe("first");
    });

    it("leaves a worktree that held only the commit's files clean, so the caller can remove it", async () => {
        const fixture = await setup();

        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");
        await saveWork(request(fixture));

        expect(await inspectWorktree({ container: fixture.container, folderPath: fixture.folder, id: ID })).toEqual({ status: "clean" });
    });

    it("runs the repository's commit hooks, as an ordinary commit does, and a hook that refuses stops it with every file where it was", async () => {
        const fixture = await setup();
        const hooks = path.join(fixture.folder, ".git", "hooks");
        const marker = path.join(path.dirname(fixture.folder), "hook-ran");

        await writeFile(path.join(hooks, "pre-commit"), `#!/bin/sh\necho ran > '${marker}'\nexit 1\n`);
        await chmod(path.join(hooks, "pre-commit"), 0o755);
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.commit_failed, name: "WorktreeSaveRefused" });

        expect(existsSync(marker)).toBe(true);
        expect(log(fixture.folder)).toEqual(["first"]);
        expect(await readFile(path.join(fixture.worktree, "a.txt"), "utf8")).toBe("changed\n");
        // Nothing this call staged stays staged, so the thread's next commit is not refused as one with other files staged.
        expect(git(fixture.worktree, "diff", "--cached", "--name-only")).toBe("");
    });

    it("goes through with a hook that prints megabytes", async () => {
        const fixture = await setup();

        await writeFile(path.join(fixture.folder, ".git", "hooks", "pre-commit"), "#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\0' x\n", { mode: 0o755 });
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");
        await saveWork(request(fixture));

        expect(git(fixture.worktree, "status", "--porcelain")).toBe("");
    });

    it("leaves what the person had staged before as it was when the commit is refused", async () => {
        const fixture = await setup();
        const hooks = path.join(fixture.folder, ".git", "hooks");

        await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
        await chmod(path.join(hooks, "pre-commit"), 0o755);
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");
        git(fixture.worktree, "add", "a.txt");
        await writeFile(path.join(fixture.worktree, "new.txt"), "new\n");

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.commit_failed });

        // Their own staging is theirs; the rest of what this call staged is not taken out one file at a time.
        expect(git(fixture.worktree, "diff", "--cached", "--name-only")).toContain("a.txt");
    });

    it.each<[string, (worktree: string) => Promise<void>]>([
        [
            "a new file was staged and deleted again",
            async (worktree) => {
                await writeFile(path.join(worktree, "new.txt"), "new\n");
                git(worktree, "add", "new.txt");
                await rm(path.join(worktree, "new.txt"));
            },
        ],
        [
            "a change was staged and taken back in the file",
            async (worktree) => {
                await writeFile(path.join(worktree, "a.txt"), "changed\n");
                git(worktree, "add", "a.txt");
                await writeFile(path.join(worktree, "a.txt"), "one\n");
            },
        ],
        [
            "a file was taken out of the index and left where it is",
            async (worktree) => {
                git(worktree, "rm", "-q", "--cached", "a.txt");
            },
        ],
        [
            "the commit was made and the index never brought up to it",
            async (worktree) => {
                const index = path.join(git(worktree, "rev-parse", "--absolute-git-dir").trim(), "index");
                const before = await readFile(index);

                await writeFile(path.join(worktree, "a.txt"), "changed\n");
                git(worktree, "commit", "-q", "-am", "made before the app went down");
                await writeFile(index, before);
            },
        ],
    ])("leaves the worktree clean, with no further commit, when staging it all leaves nothing to commit: %s", async (_case, make) => {
        const fixture = await setup();

        await make(fixture.worktree);

        const before = log(fixture.folder);

        expect(await inspectWorktree({ container: fixture.container, folderPath: fixture.folder, id: ID })).toMatchObject({ status: "unsaved" });
        await saveWork(request(fixture));
        expect(log(fixture.folder)).toEqual(before);
        expect(await inspectWorktree({ container: fixture.container, folderPath: fixture.folder, id: ID })).toEqual({ status: "clean" });
    });

    it.each(["--skip-worktree", "--assume-unchanged"])("keeps what %s hides from git out of the commit, also after one that was refused", async (mark) => {
        const fixture = await setup();
        const hook = path.join(fixture.folder, ".git", "hooks", "pre-commit");
        const index = path.join(git(fixture.worktree, "rev-parse", "--absolute-git-dir").trim(), "index");

        git(fixture.worktree, "update-index", mark, "a.txt");
        await writeFile(path.join(fixture.worktree, "a.txt"), "a password of this computer\n");
        await writeFile(path.join(fixture.worktree, "new.txt"), "new\n");
        await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

        const before = await readFile(index);

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.commit_failed });
        await expect(readFile(index)).resolves.toEqual(before);

        await rm(hook);
        await saveWork(request(fixture));
        expect(git(fixture.worktree, "show", "HEAD:a.txt")).toBe("one\n");
        expect(git(fixture.worktree, "show", "HEAD:new.txt")).toBe("new\n");
        expect(await readFile(path.join(fixture.worktree, "a.txt"), "utf8")).toBe("a password of this computer\n");
        // Still hidden, so the caller's next look finds it and keeps the folder.
        expect(await inspectWorktree({ container: fixture.container, folderPath: fixture.folder, id: ID })).toMatchObject({ hidden: 1, status: "unsaved" });
    });

    it("sees an edit made right after the index was put back", async () => {
        const fixture = await setup();

        await writeFile(path.join(fixture.folder, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        await writeFile(path.join(fixture.worktree, "new.txt"), "new\n");
        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.commit_failed });
        // The same size, in the same moment.
        await writeFile(path.join(fixture.worktree, "a.txt"), "two\n");

        expect(git(fixture.worktree, "status", "--porcelain", "a.txt")).toBe(" M a.txt\n");
    });

    it.skipIf(process.platform === "win32")("leaves the index of a commit that was made when it is stopped while a hook of its end runs", async () => {
        const fixture = await setup();
        const controller = new AbortController();
        const marker = path.join(path.dirname(fixture.folder), "hook-runs");

        await writeFile(path.join(fixture.folder, ".git", "hooks", "post-commit"), `#!/bin/sh\ntouch '${marker}'\nsleep 30\n`, { mode: 0o755 });
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");

        const saving = saveWork({ ...request(fixture), signal: controller.signal });
        const settled = expect(saving).rejects.toBeInstanceOf(WorktreeSaveRefused);

        await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
        controller.abort();
        await settled;

        expect(log(fixture.folder)).toEqual([SAVE_MESSAGE, "first"]);
        expect(await inspectWorktree({ container: fixture.container, folderPath: fixture.folder, id: ID })).toEqual({ status: "clean" });
    });

    it.skipIf(process.platform === "win32")("does not wait for a pipe in the place of a log the commit writes to", async () => {
        const fixture = await setup();
        const ofBranch = path.join(fixture.folder, ".git", "logs", "refs", "heads", "neore", ID);

        await rm(ofBranch);
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- a system tool, in a temp folder of the test
        execFileSync("mkfifo", [ofBranch]);
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.other });
        expect(git(fixture.worktree, "diff", "--cached", "--name-only")).toBe("");
    });

    it.skipIf(process.platform === "win32")("writes nothing through a link in the place of the index", async () => {
        const fixture = await setup();
        const index = path.join(git(fixture.worktree, "rev-parse", "--absolute-git-dir").trim(), "index");
        const elsewhere = path.join(path.dirname(fixture.folder), "elsewhere");

        await rename(index, elsewhere);
        await symlink(elsewhere, index);
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");

        const before = await readFile(elsewhere);

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.other });
        await expect(readFile(elsewhere)).resolves.toEqual(before);
        expect(log(fixture.folder)).toEqual(["first"]);
    });

    it("puts the person's own index back exactly when the commit is refused: a file staged in one version and edited again keeps the staged one", async () => {
        const fixture = await setup();
        const hooks = path.join(fixture.folder, ".git", "hooks");

        await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
        await chmod(path.join(hooks, "pre-commit"), 0o755);
        await writeFile(path.join(fixture.worktree, "a.txt"), "staged version\n");
        git(fixture.worktree, "add", "a.txt");
        await writeFile(path.join(fixture.worktree, "a.txt"), "edited after staging\n");
        await writeFile(path.join(fixture.worktree, "new.txt"), "new\n");

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.commit_failed });

        // The index holds the version that was staged, not the edited one, and not the new file; the working files are untouched.
        expect(git(fixture.worktree, "show", ":a.txt")).toBe("staged version\n");
        expect(git(fixture.worktree, "diff", "--cached", "--name-only").trim()).toBe("a.txt");
        expect(await readFile(path.join(fixture.worktree, "a.txt"), "utf8")).toBe("edited after staging\n");
        expect(await readFile(path.join(fixture.worktree, "new.txt"), "utf8")).toBe("new\n");
    });

    it("makes no commit when only ignored files are left, and refuses on a detached HEAD", async () => {
        const fixture = await setup();

        await writeFile(path.join(fixture.worktree, "ignored.log"), "local\n");
        await saveWork(request(fixture));
        expect(log(fixture.folder)).toEqual(["first"]);

        git(fixture.worktree, "checkout", "-q", "--detach");
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");
        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.detached });
        expect(await readFile(path.join(fixture.worktree, "a.txt"), "utf8")).toBe("changed\n");
    });

    it("refuses when the worktree has been moved to another branch than its own, so the dialog's branch is the one that gets the commit", async () => {
        const fixture = await setup();

        git(fixture.worktree, "switch", "-q", "-c", "other");
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SAVE_PHRASES.elsewhere });
        expect(git(fixture.folder, "log", "--format=%s", "other").trim()).toBe("first");
        expect(git(fixture.worktree, "diff", "--cached", "--name-only")).toBe("");
    });

    it("refuses a repository whose own settings name a hooks path or a filter, and runs nothing of it", async () => {
        const fixture = await setup();
        const marker = path.join(path.dirname(fixture.folder), "filter-ran");

        git(fixture.folder, "config", "core.hooksPath", path.join(path.dirname(fixture.folder), "elsewhere"));
        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");

        await expect(saveWork(request(fixture))).rejects.toMatchObject({ message: SETTINGS_REFUSED });
        expect(existsSync(marker)).toBe(false);
        expect(log(fixture.folder)).toEqual(["first"]);
    });

    it("refuses a folder that is not the registered worktree of the approved repository", async () => {
        const fixture = await setup();

        await expect(saveWork({ branch: `neore/${ID}`, folderPath: fixture.folder, worktreePath: fixture.folder })).rejects.toMatchObject({
            message: NOT_A_REPOSITORY,
        });
        const missing = path.join(path.dirname(fixture.folder), "missing");

        await expect(saveWork({ branch: `neore/${ID}`, folderPath: fixture.folder, worktreePath: missing })).rejects.toBeInstanceOf(WorktreeSaveRefused);
    });

    it("never passes --no-verify and never pushes: the commands it runs are add, a staged check and commit", async () => {
        const fixture = await setup();
        const seen: string[][] = [];
        const { runGitCommand } = await import("./commit");

        await writeFile(path.join(fixture.worktree, "a.txt"), "changed\n");
        await saveWork(request(fixture), async (args, options) => {
            seen.push([...args]);

            return await runGitCommand(args, options);
        });

        const verbs = seen.map((args) => args.find((argument) => ["add", "commit", "diff", "push", "symbolic-ref"].includes(argument)) ?? "").filter(Boolean);

        expect(verbs).toContain("commit");
        // The folder may be deleted next: what the commit is made of is on the disk by then.
        expect(seen.filter((args) => args.includes("add") || args.includes("commit")).every((args) => args.includes("core.fsync=all"))).toBe(true);
        expect(verbs).not.toContain("push");
        expect(seen.flat()).not.toContain("--no-verify");
        expect(seen.flat()).not.toContain("--force");
    });
});
