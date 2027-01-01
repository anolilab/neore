import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Git, GitResult } from "./commit";
import { CANCELLED, GIT_MISSING, runGitCommand, TIMED_OUT } from "./commit";
import type { ContainerIdentity, CreateRequest, WorktreeDependencies, WorktreeReason, WorktreeRequest } from "./worktree";
import { branchName, bringBack, canBeRenamed, containerPath, createWorktree, dropEmptyContainer, inspectWorktree, removeWorktree, settleRemoval, worktreePath, WorktreeRefused } from "./worktree";

const ID = "0a1b2c3d";
const OTHER_ID = "ffeeddcc";
const GIB = 1024 ** 3;
const roots: string[] = [];

// The engine drops every `GIT_*` variable, so its git steps read the developer's own config from here: point it at nothing.
let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "worktree-home-"));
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

interface Fixture {
    folder: string;
    parent: string;
}

/** A repository named `repo` on branch `main` with one commit holding `a.txt` and `src/b.txt`, in a temp folder of its own (the container goes beside it). */
const makeRepo = async (options: { commit?: boolean } = {}): Promise<Fixture> => {
    const made = await mkdtemp(path.join(tmpdir(), "worktree-"));
    const parent = await realpath(made);
    const folder = path.join(parent, "repo");

    roots.push(parent);
    await mkdir(folder);
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.name", "Test");
    git(folder, "config", "user.email", "test@example.com");
    git(folder, "config", "commit.gpgsign", "false");

    if (options.commit !== false) {
        await writeFile(path.join(folder, "a.txt"), "one\n");
        await mkdir(path.join(folder, "src"));
        await writeFile(path.join(folder, "src", "b.txt"), "two\n");
        git(folder, "add", "-A");
        git(folder, "commit", "-q", "-m", "first");
    }

    return { folder, parent };
};

/** A new temp folder, by its real path, removed after the test. */
const folderOf = async (prefix: string): Promise<string> => {
    const made = await mkdtemp(path.join(tmpdir(), prefix));
    const real = await realpath(made);

    roots.push(real);

    return real;
};

/** Plenty of room, so only the case under test refuses. */
const roomy: WorktreeDependencies = { freeBytes: async () => 100 * GIB };

const create = async (fixture: Fixture, overrides: Partial<CreateRequest> = {}, dependencies: WorktreeDependencies = roomy) =>
    await createWorktree({ folderPath: fixture.folder, id: ID, live: 0, ...overrides }, dependencies);

const created = async (fixture: Fixture, overrides: Partial<CreateRequest> = {}, dependencies: WorktreeDependencies = roomy) => {
    const result = await create(fixture, overrides, dependencies);

    if (result.status !== "created") {
        throw new Error(`not created: ${result.reason}`);
    }

    return result;
};

const requestOf = (fixture: Fixture, container: ContainerIdentity, id = ID): WorktreeRequest => {
    return { container, folderPath: fixture.folder, id };
};

/** What a refusal looks like, for `rejects.toMatchObject`. */
const refused = (reason: string): { name: string; reason: string } => {
    return { name: "WorktreeRefused", reason };
};

const setup = async () => {
    const fixture = await makeRepo();
    const result = await created(fixture);

    return { fixture, request: requestOf(fixture, result.container), root: result.path };
};

describe("the hooks of the person's own config", () => {
    it("are not run by a worktree that is made and removed", async () => {
        const fixture = await makeRepo();
        const marker = path.join(fixture.parent, "hook-ran");
        const events = ["post-checkout", "post-index-change", "reference-transaction"].map((event) => `\tevent = ${event}\n`).join("");

        await writeFile(path.join(home, ".gitconfig"), `[hook "a=b.c"]\n${events}\tcommand = touch '${marker}'\n`);

        try {
            const { container } = await created(fixture);

            await removeWorktree(requestOf(fixture, container), roomy);

            expect(existsSync(marker)).toBe(false);
        } finally {
            await rm(path.join(home, ".gitconfig"));
        }
    });
});

describe("names", () => {
    it("makes the branch from the prefix and the id, with one slash and a counter after the first try", () => {
        expect(branchName("neore/", ID)).toBe(`neore/${ID}`);
        expect(branchName("team//", ID)).toBe(`team/${ID}`);
        expect(branchName("neore", ID, 3)).toBe(`neore/${ID}-3`);
    });

    it.each([
        ["an id that is not 8 lower-case hex digits", () => branchName("neore/", "0A1B2C3D"), "invalid_id"],
        ["an id with a path in it", () => worktreePath("/x/repo", "../../etc"), "invalid_id"],
        ["an empty prefix", () => branchName("", ID), "invalid_prefix"],
        ["a prefix that starts with a dash", () => branchName("-x/", ID), "invalid_prefix"],
        ["a prefix with a space", () => branchName("my team/", ID), "invalid_prefix"],
        ["a prefix past 40 bytes", () => branchName(`${"p".repeat(41)}/`, ID), "invalid_prefix"],
        ["a tenth attempt", () => branchName("neore/", ID, 10), "branch_taken"],
    ])("refuses %s", (_name, call, reason) => {
        expect(call).toThrow(new WorktreeRefused(reason as WorktreeReason));
    });

    it("puts the worktree in a container beside the repository, whatever else is asked", () => {
        expect(containerPath("/home/me/code/repo")).toBe("/home/me/code/repo.neore-worktrees");
        expect(worktreePath("/home/me/code/repo", ID)).toBe(`/home/me/code/repo.neore-worktrees/${ID}`);
    });
});

describe(createWorktree, () => {
    it("makes a linked worktree on the named branch at the parent's commit, with the files in it", async () => {
        const fixture = await makeRepo();
        const result = await created(fixture);
        const head = git(fixture.folder, "rev-parse", "HEAD").trim();

        expect(result.path).toBe(path.join(`${fixture.folder}.neore-worktrees`, ID));
        expect(result.branch).toBe(`neore/${ID}`);
        expect(result.base).toBe(head);
        expect(git(result.path, "rev-parse", "HEAD").trim()).toBe(head);
        expect(git(result.path, "branch", "--show-current").trim()).toBe(`neore/${ID}`);
        expect(readFileSync(path.join(result.path, "src", "b.txt"), "utf8")).toBe("two\n");
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).toContain(`worktree ${result.path}`);
        expect(result.notices).toStrictEqual([]);
    });

    it("leaves a dirty parent as it is, and says its changes are not in the worktree", async () => {
        const fixture = await makeRepo();

        await writeFile(path.join(fixture.folder, "a.txt"), "changed\n");
        await writeFile(path.join(fixture.folder, "new.txt"), "untracked\n");
        const before = git(fixture.folder, "status", "--porcelain");
        const result = await created(fixture);

        expect(git(fixture.folder, "status", "--porcelain")).toBe(before);
        expect(readFileSync(path.join(fixture.folder, "a.txt"), "utf8")).toBe("changed\n");
        expect(readFileSync(path.join(result.path, "a.txt"), "utf8")).toBe("one\n");
        expect(existsSync(path.join(result.path, "new.txt"))).toBe(false);
        expect(result.notices).toContain("parent_has_changes");
    });

    it("tells of submodules and large files, which are not set up or fetched", async () => {
        const fixture = await makeRepo();

        await writeFile(path.join(fixture.folder, ".gitmodules"), '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n');
        await writeFile(path.join(fixture.folder, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
        git(fixture.folder, "add", "-A");
        git(fixture.folder, "commit", "-q", "-m", "second");

        const result = await created(fixture);

        expect(result.notices).toStrictEqual(["submodules_not_initialised", "large_files_skipped"]);
    });

    it("names another branch when the plain one is taken by another ref", async () => {
        const fixture = await makeRepo();

        git(fixture.folder, "branch", `neore/${ID}`);

        const result = await created(fixture);

        expect(result.branch).toBe(`neore/${ID}-2`);
    });

    it("refuses when every name is taken", async () => {
        const fixture = await makeRepo();

        for (let attempt = 1; attempt <= 9; attempt += 1) {
            git(fixture.folder, "branch", attempt === 1 ? `neore/${ID}` : `neore/${ID}-${attempt}`);
        }

        await expect(create(fixture)).rejects.toMatchObject(refused("branch_taken"));
        expect(existsSync(containerPath(fixture.folder))).toBe(false);
    });

    it("brings this thread's own branch back where it was left, and counts it as taken for another thread", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);

        await writeFile(path.join(first.path, "work.txt"), "saved\n");
        git(first.path, "add", "work.txt");
        git(first.path, "commit", "-q", "-m", "work");
        const tip = git(first.path, "rev-parse", "HEAD").trim();

        expect(await removeWorktree(requestOf(fixture, first.container))).toStrictEqual({ status: "removed" });
        expect(existsSync(first.path)).toBe(false);

        // Without the branch named as its own, the old one is only a collision.
        const other = await created(fixture, { container: first.container, id: OTHER_ID, live: 1 });

        expect(other.branch).toBe(`neore/${OTHER_ID}`);

        const again = await created(fixture, { container: first.container, ownBranch: `neore/${ID}` });

        expect(again.branch).toBe(`neore/${ID}`);
        expect(again.base).toBe(tip);
        expect(readFileSync(path.join(again.path, "work.txt"), "utf8")).toBe("saved\n");
    });

    it("refuses, and does not report an empty or missing repository, when git refuses to read a folder that has a .git", async () => {
        const fixture = await makeRepo();
        const refusing = (failing: "head" | "top"): WorktreeDependencies => {
            return {
                ...roomy,
                git: async (args, options) => {
                    const joined = args.join(" ");

                    if ((failing === "top" && joined.includes("--show-toplevel")) || (failing === "head" && joined.includes("HEAD^{commit}"))) {
                        return { code: 128, stdout: "" };
                    }

                    return await runGitCommand(args, options);
                },
            };
        };

        await expect(create(fixture, {}, refusing("top"))).rejects.toMatchObject(refused("not_plain_repository"));
        await expect(create(fixture, {}, refusing("head"))).rejects.toMatchObject(refused("git_failed"));
        expect(existsSync(containerPath(fixture.folder))).toBe(false);
    });

    it("starts a new branch from another branch's tip when it is named, and from the folder's own commit otherwise", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);

        await writeFile(path.join(first.path, "work.txt"), "saved\n");
        git(first.path, "add", "work.txt");
        git(first.path, "commit", "-q", "-m", "work");

        const tip = git(first.path, "rev-parse", "HEAD").trim();
        const parentHead = git(fixture.folder, "rev-parse", "HEAD").trim();
        const forked = await created(fixture, { baseBranch: first.branch, container: first.container, id: OTHER_ID, live: 1 });

        expect(tip).not.toBe(parentHead);
        expect(forked.base).toBe(tip);
        expect(forked.branch).toBe(`neore/${OTHER_ID}`);
        expect(readFileSync(path.join(forked.path, "work.txt"), "utf8")).toBe("saved\n");

        // The source's own folder and branch are left as they were.
        expect(git(first.path, "rev-parse", "HEAD").trim()).toBe(tip);
    });

    describe("with the project's own branch to start from", () => {
        const START = [
            { branch: "main", repository: "https://github.com/acme/other" },
            { branch: "develop", repository: "https://github.com/Acme/app.git" },
        ];

        /** A repository whose `main` is checked out, with a commit of its own on `develop`. */
        const withDevelop = async (): Promise<{ develop: string; fixture: Fixture; main: string }> => {
            const fixture = await makeRepo();

            git(fixture.folder, "remote", "add", "origin", "git@github.com:acme/app.git");
            git(fixture.folder, "checkout", "-q", "-b", "develop");
            git(fixture.folder, "commit", "-q", "--allow-empty", "-m", "on develop");

            const develop = git(fixture.folder, "rev-parse", "HEAD").trim();

            git(fixture.folder, "checkout", "-q", "main");

            return { develop, fixture, main: git(fixture.folder, "rev-parse", "HEAD").trim() };
        };

        it("starts there, whichever way the folder spells its remote, and leaves the branch alone", async () => {
            const { develop, fixture } = await withDevelop();
            const made = await created(fixture, { startBranches: START });

            expect(made.base).toBe(develop);
            expect(made.branch).toBe(`neore/${ID}`);
            expect(git(fixture.folder, "rev-parse", "develop").trim()).toBe(develop);
        });

        it("takes what was fetched last when the local branch only trails it, and the local branch when it has work of its own", async () => {
            const { develop, fixture, main } = await withDevelop();

            git(fixture.folder, "update-ref", "refs/remotes/origin/develop", develop);
            git(fixture.folder, "update-ref", "refs/heads/develop", main);

            const first = await created(fixture, { startBranches: START });

            expect(first.base).toBe(develop);

            git(fixture.folder, "update-ref", "refs/remotes/origin/develop", main);
            git(fixture.folder, "update-ref", "refs/heads/develop", develop);

            await expect(created(fixture, { container: first.container, id: OTHER_ID, live: 1, startBranches: START })).resolves.toMatchObject({ base: develop });
        });

        it("starts from the folder's own commit when the branch's files are not here, as in a clone that fetches them when needed", async () => {
            const { fixture, main } = await withDevelop();

            // The commit and its tree stay known and one file's content is gone: what git can list and cannot check out.
            git(fixture.folder, "checkout", "-q", "develop");
            await writeFile(path.join(fixture.folder, "only-here.txt"), "x\n");
            git(fixture.folder, "add", "-A");
            git(fixture.folder, "commit", "-q", "-m", "a file of its own");

            const blob = git(fixture.folder, "rev-parse", "HEAD:only-here.txt").trim();

            git(fixture.folder, "checkout", "-q", "main");
            await rm(path.join(fixture.folder, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });

            const develop = git(fixture.folder, "rev-parse", "develop").trim();
            const made = await created(fixture, { baseFetch: { branch: "develop", commit: develop }, startBranches: START });

            expect(made.base).toBe(main);
            expect(made.branch).toBe(`neore/${ID}`);
            expect(git(made.path, "status", "--porcelain")).toBe("");
            expect(made.startNote).toContain("not all of its files are on this computer");
        });

        it("goes on from the folder's own commit when a step of the look fails, and stops when the start was stopped", async () => {
            const { fixture, main } = await withDevelop();
            const failing =
                (message: string): Git =>
                async (args, options) => {
                    if (args.includes("remote.origin.url")) {
                        throw new Error(message);
                    }

                    return await runGitCommand(args, options);
                };

            await expect(created(fixture, { startBranches: START }, { ...roomy, git: failing(TIMED_OUT) })).resolves.toMatchObject({ base: main });
            await expect(create(fixture, { id: OTHER_ID, startBranches: START }, { ...roomy, git: failing(CANCELLED) })).rejects.toMatchObject(refused("cancelled"));
        });

        it("starts from the folder's own commit without the branch, for another repository, and with no remote", async () => {
            const { fixture, main } = await withDevelop();

            await expect(created(fixture, { startBranches: [{ branch: "gone", repository: "https://github.com/acme/app" }] })).resolves.toMatchObject({ base: main });

            const other = await makeRepo();
            const head = git(other.folder, "rev-parse", "HEAD").trim();

            await expect(created(other, { startBranches: START })).resolves.toMatchObject({ base: head });
        });
    });

    it("refuses a base branch that does not exist or is not a branch name, and makes nothing", async () => {
        const fixture = await makeRepo();

        for (const baseBranch of ["neore/nothing", "-x", "a..b", "HEAD", "refs/heads/main"]) {
            // eslint-disable-next-line no-await-in-loop -- one case at a time
            await expect(create(fixture, { baseBranch })).rejects.toMatchObject(refused("git_failed"));
        }

        expect(existsSync(containerPath(fixture.folder))).toBe(false);
        expect(git(fixture.folder, "branch", "--list", "neore/*")).toBe("");
    });

    it("refuses a branch that is checked out in another folder", async () => {
        const fixture = await makeRepo();

        git(fixture.folder, "branch", `neore/${ID}`);
        git(fixture.folder, "checkout", "-q", `neore/${ID}`);

        await expect(create(fixture, { ownBranch: `neore/${ID}` })).rejects.toMatchObject(refused("branch_in_use"));
    });

    it("starts nothing in a folder that is not a repository, has no commit, is bare or is inside a repository", async () => {
        const empty = await makeRepo({ commit: false });
        const plain = await folderOf("worktree-plain-");
        const bare = await folderOf("worktree-bare-");
        const inner = await makeRepo();

        git(bare, "init", "-q", "--bare");
        await mkdir(path.join(inner.folder, "src", "deep"));

        expect(await create(empty)).toStrictEqual({ reason: "no_commits", status: "not_created" });
        expect(await create({ folder: plain, parent: path.dirname(plain) })).toStrictEqual({ reason: "not_a_repository", status: "not_created" });
        expect(await create({ folder: bare, parent: path.dirname(bare) })).toStrictEqual({ reason: "not_a_repository", status: "not_created" });
        expect(await create({ folder: path.join(inner.folder, "src"), parent: inner.folder })).toStrictEqual({ reason: "not_a_repository", status: "not_created" });
        expect(existsSync(containerPath(empty.folder))).toBe(false);
    });

    it("starts nothing when the repository's own config moves the work tree", async () => {
        const fixture = await makeRepo();

        git(fixture.folder, "config", "core.worktree", "/etc");

        expect(await create(fixture)).toMatchObject({ status: "not_created" });
        expect(existsSync(containerPath(fixture.folder))).toBe(false);
    });

    it("refuses a folder that is not the one that was approved", async () => {
        const fixture = await makeRepo();
        const link = path.join(fixture.parent, "link");

        await symlink(fixture.folder, link);

        await expect(createWorktree({ folderPath: link, id: ID, live: 0 }, roomy)).rejects.toMatchObject(refused("folder_not_approved"));
        await expect(createWorktree({ folderPath: "relative/repo", id: ID, live: 0 }, roomy)).rejects.toMatchObject(refused("folder_not_approved"));
    });

    it.each([
        ["a hooks path", ["core.hooksPath", "/elsewhere/hooks"]],
        ["a clean filter", ["filter.x.clean", "touch marker"]],
        ["an include", ["include.path", "/elsewhere/config"]],
    ])("refuses a repository whose own config holds %s", async (_name, [key, value]) => {
        const fixture = await makeRepo();

        git(fixture.folder, "config", key as string, value as string);

        await expect(create(fixture)).rejects.toMatchObject(refused("settings_refused"));
        expect(existsSync(containerPath(fixture.folder))).toBe(false);
    });

    it("refuses a repository that has a .lfsconfig, in the work tree or only in the last commit", async () => {
        const present = await makeRepo();
        const tracked = await makeRepo();

        await writeFile(path.join(present.folder, ".lfsconfig"), "[lfs]\n\turl = https://example.com/lfs\n");
        await writeFile(path.join(tracked.folder, ".lfsconfig"), "[lfs]\n\turl = https://example.com/lfs\n");
        git(tracked.folder, "add", ".lfsconfig");
        git(tracked.folder, "commit", "-q", "-m", "lfs");
        await rm(path.join(tracked.folder, ".lfsconfig"));

        await expect(create(present)).rejects.toMatchObject(refused("settings_refused"));
        await expect(create(tracked)).rejects.toMatchObject(refused("settings_refused"));
    });

    it("refuses a folder that is itself a linked worktree", async () => {
        const fixture = await makeRepo();
        const result = await created(fixture);

        await expect(createWorktree({ folderPath: result.path, id: OTHER_ID, live: 0 }, roomy)).rejects.toMatchObject(refused("not_plain_repository"));
    });

    it("runs no hook of the repository, and the same hooks do run without the flag that turns them off", async () => {
        const fixture = await makeRepo();
        const marker = path.join(fixture.parent, "marker");

        for (const name of ["post-checkout", "reference-transaction", "post-commit", "post-merge"]) {
            const hook = path.join(fixture.folder, ".git", "hooks", name);

            // eslint-disable-next-line no-await-in-loop -- four small files
            await writeFile(hook, `#!/bin/sh\necho ${name} >> "${marker}"\n`);
            // eslint-disable-next-line no-await-in-loop -- four small files
            await chmod(hook, 0o755);
        }

        // The control: the same add, made the way a bare `git worktree add` is, does run them, so the test can tell.
        git(fixture.folder, "worktree", "add", "-q", "-b", "control", path.join(fixture.parent, "control"));
        expect(existsSync(marker)).toBe(true);
        await rm(marker);

        await created(fixture);

        expect(existsSync(marker)).toBe(false);
    });

    it("ignores a repository location in the environment", async () => {
        const fixture = await makeRepo();
        const decoy = await makeRepo();

        vi.stubEnv("GIT_DIR", path.join(decoy.folder, ".git"));
        vi.stubEnv("GIT_WORK_TREE", decoy.folder);

        try {
            const result = await createWorktree({ folderPath: fixture.folder, id: ID, live: 0 }, { freeBytes: roomy.freeBytes });

            expect(result.status).toBe("created");
            expect(existsSync(containerPath(fixture.folder))).toBe(true);
            expect(existsSync(containerPath(decoy.folder))).toBe(false);
        } finally {
            vi.unstubAllEnvs();
            vi.stubEnv("HOME", home);
            vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
        }
    });

    it("keeps to the limits: live count, free space, twice the tracked size, Windows path length", async () => {
        const fixture = await makeRepo();

        await writeFile(path.join(fixture.folder, "big.bin"), Buffer.alloc(10_000));
        git(fixture.folder, "add", "-A");
        git(fixture.folder, "commit", "-q", "-m", "big");

        await expect(create(fixture, { live: 10 })).rejects.toMatchObject(refused("too_many"));
        await expect(create(fixture, {}, { freeBytes: async () => GIB })).rejects.toMatchObject(refused("low_disk_space"));
        // Twice the tracked size: the 10 000 bytes of the big file plus the small ones, against 15 000 free.
        await expect(create(fixture, {}, { freeBytes: async () => 15_000, limits: { minFreeBytes: 0 } })).rejects.toMatchObject(refused("low_disk_space"));
        await expect(create(fixture, {}, { ...roomy, limits: { windowsPathMax: 10 }, platform: "win32" })).rejects.toMatchObject(refused("path_too_long"));

        // Room for twice the tracked size is enough, and the path limit is for Windows only.
        expect(await create(fixture, {}, { freeBytes: async () => 30_000, limits: { minFreeBytes: 0 } })).toMatchObject({ status: "created" });
        expect(existsSync(containerPath(fixture.folder))).toBe(true);
    });

    it("refuses a parent folder that cannot be written", async () => {
        const fixture = await makeRepo();

        await chmod(fixture.parent, 0o555);

        try {
            await expect(create(fixture)).rejects.toMatchObject(refused("parent_not_writable"));
        } finally {
            await chmod(fixture.parent, 0o755);
        }
    });

    it("removes only its own folder, its registration and its fresh branch when the add fails, and leaves a sibling alone", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);
        const marker = path.join(first.path, "mine.txt");

        await writeFile(marker, "keep\n");

        // The add does its work and then reports a failure, the way a checkout that runs out of space or is cut off would.
        const failing: Git = async (args, options) => {
            const result = await runGitCommand(args, options);

            return args.includes("add") && args.includes("worktree") ? { code: 128, stdout: "" } : result;
        };

        await expect(createWorktree({ container: first.container, folderPath: fixture.folder, id: OTHER_ID, live: 1 }, { ...roomy, git: failing })).rejects.toMatchObject(refused("git_failed"));
        const leftover = path.join(containerPath(fixture.folder), OTHER_ID);

        expect(existsSync(leftover)).toBe(false);
        expect(git(fixture.folder, "branch", "--list", `neore/${OTHER_ID}`)).toBe("");
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).not.toContain(OTHER_ID);
        expect(readFileSync(marker, "utf8")).toBe("keep\n");
        expect(git(fixture.folder, "branch", "--list", `neore/${ID}`)).toContain(ID);
    });

    it("still cleans up when the add was cancelled", async () => {
        const fixture = await makeRepo();
        const controller = new AbortController();
        const cancelling: Git = async (args, options) => {
            const result = await runGitCommand(args, options);

            if (args.includes("add") && args.includes("worktree")) {
                controller.abort();
                throw new Error(CANCELLED);
            }

            return result;
        };

        await expect(create(fixture, { signal: controller.signal }, { ...roomy, git: cancelling })).rejects.toMatchObject(refused("cancelled"));
        expect(existsSync(containerPath(fixture.folder))).toBe(false);
        expect(git(fixture.folder, "branch", "--list", `neore/${ID}`)).toBe("");
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).not.toContain(ID);
    });

    it("takes the container away again when it made it and the first add fails", async () => {
        const fixture = await makeRepo();
        const failing: Git = async (args, options) => (args.includes("add") && args.includes("worktree") ? { code: 128, stdout: "" } : await runGitCommand(args, options));

        await expect(create(fixture, {}, { ...roomy, git: failing })).rejects.toMatchObject(refused("git_failed"));
        expect(existsSync(containerPath(fixture.folder))).toBe(false);
    });

    it("turns a missing git, a deadline and a cancel into their phrases", async () => {
        const fixture = await makeRepo();
        const throws = (message: string): Git => async () => {
            throw new Error(message);
        };

        await expect(create(fixture, {}, { ...roomy, git: throws(GIT_MISSING) })).rejects.toMatchObject(refused("git_missing"));
        await expect(create(fixture, {}, { ...roomy, git: throws(TIMED_OUT) })).rejects.toMatchObject(refused("timed_out"));
        await expect(create(fixture, {}, { ...roomy, git: throws(CANCELLED) })).rejects.toMatchObject(refused("cancelled"));
        await expect(create(fixture, {}, { ...roomy, git: throws("/home/me/secret/path exploded") })).rejects.toMatchObject(refused("git_failed"));
    });
});

describe("the container", () => {
    it("takes a second worktree in the container it made, when it is given the recorded identity", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);
        const second = await created(fixture, { container: first.container, id: OTHER_ID, live: 1 });

        expect(second.container).toStrictEqual(first.container);
        expect(git(fixture.folder, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(3);
    });

    it("refuses a container that exists and was not recorded, and creates nothing in it", async () => {
        const fixture = await makeRepo();
        const container = containerPath(fixture.folder);

        await mkdir(container);

        await expect(create(fixture)).rejects.toMatchObject(refused("container_foreign"));
        expect(existsSync(path.join(container, ID))).toBe(false);
    });

    it("refuses a container that is a link, a file, or a folder other than the recorded one", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);
        const container = containerPath(fixture.folder);

        // Another folder at the same name. The recorded one is moved aside, not removed, so the two are alive together and cannot share an inode.
        const aside = path.join(fixture.parent, "recorded-aside");

        await rename(container, aside);
        await mkdir(container);

        await expect(create(fixture, { container: first.container, id: OTHER_ID })).rejects.toMatchObject(refused("container_foreign"));

        await rm(container, { recursive: true });
        await mkdir(path.join(fixture.parent, "elsewhere"));
        await symlink(path.join(fixture.parent, "elsewhere"), container);

        await expect(create(fixture, { container: first.container, id: OTHER_ID })).rejects.toMatchObject(refused("container_foreign"));
        expect(existsSync(path.join(fixture.parent, "elsewhere", OTHER_ID))).toBe(false);

        await rm(container);
        await writeFile(container, "a file");

        await expect(create(fixture, { container: first.container, id: OTHER_ID })).rejects.toMatchObject(refused("container_foreign"));
    });

    it("makes a new container when the recorded one is gone, and reports its new identity", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);

        // Moved aside, not removed: a folder made at the same path after a removal can be given the old inode number back.
        await rename(containerPath(fixture.folder), path.join(fixture.parent, "recorded-aside"));
        git(fixture.folder, "worktree", "prune");

        const again = await created(fixture, { container: first.container, ownBranch: `neore/${ID}` });

        expect(again.container).not.toStrictEqual(first.container);
        expect(existsSync(again.path)).toBe(true);
    });

    it("never writes where the id would reach outside the container", async () => {
        const fixture = await makeRepo();

        await expect(createWorktree({ folderPath: fixture.folder, id: "../repo", live: 0 }, roomy)).rejects.toMatchObject(refused("invalid_id"));
        expect(await inspectWorktree({ container: { dev: "1", ino: "1" }, folderPath: fixture.folder, id: "../x" })).toStrictEqual({ reason: "invalid_id", status: "unreadable" });
    });
});

describe("what is unsaved", () => {
    it("reads a fresh worktree as clean, and a commit that is on no remote as nothing to lose", async () => {
        const { request, root } = await setup();

        expect(await inspectWorktree(request)).toStrictEqual({ status: "clean" });

        await writeFile(path.join(root, "work.txt"), "committed\n");
        git(root, "add", "work.txt");
        git(root, "commit", "-q", "-m", "work");

        expect(await inspectWorktree(request)).toStrictEqual({ status: "clean" });
    });

    it("counts a tracked change, a staged file, a rename, an untracked file and a non-empty ignored file", async () => {
        const { request, root } = await setup();

        await writeFile(path.join(root, "a.txt"), "changed\n");
        await writeFile(path.join(root, "staged.txt"), "staged\n");
        git(root, "add", "staged.txt");
        git(root, "mv", "src/b.txt", "src/c.txt");
        await writeFile(path.join(root, "note.txt"), "untracked\n");
        await writeFile(path.join(root, ".gitignore"), ".env\n*.db\n");
        git(root, "add", ".gitignore");
        await writeFile(path.join(root, ".env"), "TOKEN=1\n");
        await writeFile(path.join(root, "local.db"), "12345");

        expect(await inspectWorktree(request)).toStrictEqual({ deleted: 0, hidden: 0, ignoredBytes: 13, ignoredFiles: 2, inProgress: false, repositories: 0, status: "unsaved", tracked: 4, unreachable: false, untracked: 1 });
    });

    it.each([
        ["a tracked change", async (root: string) => await writeFile(path.join(root, "a.txt"), "changed\n"), { tracked: 1 }],
        ["an untracked file", async (root: string) => await writeFile(path.join(root, "new.txt"), "x"), { untracked: 1 }],
        ["an untracked empty file", async (root: string) => await writeFile(path.join(root, "empty.txt"), ""), { untracked: 1 }],
    ])("keeps a worktree with %s, and removes nothing", async (_name, change, expected) => {
        const { fixture, request, root } = await setup();

        await change(root);
        const result = await removeWorktree(request);

        expect(result).toMatchObject({ inspection: { status: "unsaved", ...expected }, status: "kept" });
        expect(existsSync(root)).toBe(true);
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).toContain(root);
    });

    it("keeps a worktree with a non-empty ignored file, such as a .env, which git itself would delete", async () => {
        const { request, root } = await setup();

        await writeFile(path.join(root, ".gitignore"), ".env\n");
        git(root, "add", ".gitignore");
        git(root, "commit", "-q", "-m", "ignore");
        await writeFile(path.join(root, ".env"), "TOKEN=1\n");

        expect(await removeWorktree(request)).toMatchObject({ inspection: { ignoredBytes: 8, ignoredFiles: 1, status: "unsaved" }, status: "kept" });
        expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("TOKEN=1\n");
    });

    it("lets an empty ignored file and a stash made elsewhere go", async () => {
        const { fixture, request, root } = await setup();

        await writeFile(path.join(root, ".gitignore"), "empty.log\n");
        git(root, "add", ".gitignore");
        git(root, "commit", "-q", "-m", "ignore");
        await writeFile(path.join(root, "empty.log"), "");
        await writeFile(path.join(fixture.folder, "a.txt"), "stashed\n");
        git(fixture.folder, "stash", "-q");

        expect(await inspectWorktree(request)).toStrictEqual({ status: "clean" });
        expect(await removeWorktree(request)).toStrictEqual({ status: "removed" });
    });

    it("keeps a worktree in the middle of a merge, a cherry-pick or a rebase", async () => {
        const { fixture, request, root } = await setup();

        await writeFile(path.join(root, "a.txt"), "mine\n");
        git(root, "commit", "-q", "-am", "mine");
        git(fixture.folder, "checkout", "-q", "-b", "theirs", "main");
        await writeFile(path.join(fixture.folder, "a.txt"), "theirs\n");
        git(fixture.folder, "commit", "-q", "-am", "theirs");
        git(fixture.folder, "checkout", "-q", "main");

        expect(() => git(root, "merge", "--no-edit", "theirs")).toThrow();
        // The conflict is a tracked change too; the merge state alone is what the next line pins.
        git(root, "checkout", "--theirs", "a.txt");
        git(root, "add", "a.txt");

        const merging = await inspectWorktree(request);

        expect(merging).toMatchObject({ inProgress: true, status: "unsaved" });
        expect(await removeWorktree(request)).toMatchObject({ status: "kept" });
        expect(existsSync(root)).toBe(true);

        git(root, "merge", "--abort");
        expect(() => git(root, "cherry-pick", "theirs")).toThrow();
        git(root, "checkout", "--theirs", "a.txt");
        git(root, "add", "a.txt");
        expect(await inspectWorktree(request)).toMatchObject({ inProgress: true, status: "unsaved" });
    });

    it("keeps a worktree in the middle of a rebase", async () => {
        const { fixture, request, root } = await setup();

        await writeFile(path.join(root, "a.txt"), "mine\n");
        git(root, "commit", "-q", "-am", "mine");
        await writeFile(path.join(fixture.folder, "a.txt"), "theirs\n");
        git(fixture.folder, "commit", "-q", "-am", "theirs");

        expect(() => git(root, "rebase", "main")).toThrow();
        git(root, "checkout", "--theirs", "a.txt");
        git(root, "add", "a.txt");

        expect(await inspectWorktree(request)).toMatchObject({ inProgress: true, status: "unsaved" });
        expect(await removeWorktree(request)).toMatchObject({ status: "kept" });
        expect(existsSync(root)).toBe(true);
    });

    it("reads a status that is cut off, or git failing, as unreadable and never as clean", async () => {
        const { request, root } = await setup();

        await writeFile(path.join(root, "new.txt"), "x");

        expect(await inspectWorktree(request, { limits: { outputBytes: 4 } })).toStrictEqual({ reason: "git_failed", status: "unreadable" });
        expect(await removeWorktree(request, { limits: { outputBytes: 4 } })).toMatchObject({ status: "kept" });

        const broken: Git = async (args, options) => (args.includes("status") ? { code: 128, stdout: "" } : await runGitCommand(args, options));

        expect(await inspectWorktree(request, { git: broken })).toStrictEqual({ reason: "git_failed", status: "unreadable" });
        expect(existsSync(root)).toBe(true);
    });

    it("counts an ignored folder that git did not open as holding something, since it cannot be seen to be empty", async () => {
        const { request } = await setup();
        const withFolder: Git = async (args, options) => {
            const result = await runGitCommand(args, options);

            return args.includes("status") ? { ...result, stdout: `${result.stdout}! src/\0` } : result;
        };

        expect(await inspectWorktree(request, { git: withFolder })).toMatchObject({ ignoredFiles: 1, status: "unsaved" });
    });

    it("reads a repository whose config has changed since the worktree was made as unreadable", async () => {
        const { fixture, request } = await setup();

        git(fixture.folder, "config", "core.hooksPath", "/elsewhere/hooks");

        expect(await inspectWorktree(request)).toStrictEqual({ reason: "settings_refused", status: "unreadable" });
    });

    it("refuses a folder that is not a linked worktree of this repository, or a container that was swapped", async () => {
        const { fixture, request, root } = await setup();
        const other = await makeRepo();

        // A folder of the right name that is a repository of its own: not linked to this one.
        await rm(root, { force: true, recursive: true });
        await mkdir(root);
        git(root, "init", "-q", "-b", "main");

        expect(await inspectWorktree(request)).toStrictEqual({ reason: "not_a_worktree", status: "unreadable" });
        expect(await removeWorktree(request)).toMatchObject({ status: "kept" });
        expect(existsSync(root)).toBe(true);

        // A worktree of a different repository: its common directory is not this one's.
        await rm(root, { force: true, recursive: true });
        git(other.folder, "worktree", "add", "-q", "-b", "x", root);

        expect(await inspectWorktree(request)).toStrictEqual({ reason: "not_a_worktree", status: "unreadable" });

        // The worktree itself a link to a real worktree elsewhere.
        await rm(root, { force: true, recursive: true });
        await symlink(path.join(other.parent, "x"), root);

        expect(await inspectWorktree(request)).toStrictEqual({ reason: "not_a_worktree", status: "unreadable" });
        expect(await inspectWorktree({ ...request, container: { dev: "0", ino: "0" } })).toStrictEqual({ reason: "container_foreign", status: "unreadable" });
        expect(existsSync(fixture.folder)).toBe(true);
    });
});

describe("what git does not report", () => {
    it("keeps a worktree whose HEAD is detached on a commit no branch holds, and lets one go whose commit a branch holds", async () => {
        const { fixture, request, root } = await setup();

        git(root, "checkout", "-q", "--detach");
        await writeFile(path.join(root, "kept.txt"), "work\n");
        git(root, "add", "kept.txt");
        git(root, "commit", "-q", "-m", "only here");

        expect(await removeWorktree(request)).toMatchObject({ inspection: { status: "unsaved", unreachable: true }, status: "kept" });
        expect(existsSync(root)).toBe(true);

        // A ref of the worktree's own goes with it, so it does not hold the commit.
        git(root, "update-ref", "refs/worktree/mine", "HEAD");

        expect(await inspectWorktree(request)).toMatchObject({ status: "unsaved", unreachable: true });

        git(fixture.folder, "branch", "saved", git(root, "rev-parse", "HEAD").trim());

        expect(await removeWorktree(request)).toStrictEqual({ status: "removed" });
    });

    it.each([
        ["skip-worktree", "--skip-worktree"],
        ["assume-unchanged", "--assume-unchanged"],
    ])("keeps a worktree with an edit to a file marked %s, which git status never reports", async (_name, flag) => {
        const { request, root } = await setup();

        git(root, "update-index", flag, "a.txt");
        await writeFile(path.join(root, "a.txt"), "edited\n");

        expect(git(root, "status", "--porcelain")).toBe("");
        expect(await removeWorktree(request)).toMatchObject({ inspection: { hidden: 1, status: "unsaved" }, status: "kept" });
        expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("edited\n");
    });

    it("keeps a worktree with files in the folder of a submodule that was never set up, and lets an empty one go", async () => {
        const fixture = await makeRepo();
        const head = git(fixture.folder, "rev-parse", "HEAD").trim();

        git(fixture.folder, "update-index", "--add", "--cacheinfo", `160000,${head},vendored`);
        git(fixture.folder, "commit", "-q", "-m", "gitlink");

        const result = await created(fixture);
        const request = requestOf(fixture, result.container);

        expect(await inspectWorktree(request)).toStrictEqual({ status: "clean" });

        await writeFile(path.join(result.path, "vendored", "notes.txt"), "mine\n");

        expect(await removeWorktree(request)).toMatchObject({ inspection: { hidden: 1, status: "unsaved" }, status: "kept" });
        expect(readFileSync(path.join(result.path, "vendored", "notes.txt"), "utf8")).toBe("mine\n");
    });

    it("runs no program from a nested repository's own config when it reads the worktree", async () => {
        const { fixture, request, root } = await setup();
        const marker = path.join(fixture.parent, "filter-ran");
        const nested = path.join(root, "sub");

        await mkdir(nested);
        git(nested, "init", "-q", "-b", "main");
        git(nested, "config", "user.name", "Test");
        git(nested, "config", "user.email", "test@example.com");
        await writeFile(path.join(nested, ".gitattributes"), "* filter=x\n");
        await writeFile(path.join(nested, "f.txt"), "one\n");
        git(nested, "add", "-A");
        git(nested, "commit", "-q", "-m", "nested");
        git(nested, "config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
        git(root, "add", "sub");
        await rm(marker, { force: true });
        await writeFile(path.join(nested, "f.txt"), "two\n");

        expect(await inspectWorktree(request)).toMatchObject({ status: "unsaved" });
        expect(existsSync(marker)).toBe(false);
    });
});

describe("a worktree that was deleted by hand", () => {
    it("is made again on its own branch, and a stale registration of another worktree is left alone", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);
        const second = await created(fixture, { container: first.container, id: OTHER_ID, live: 1 });

        await writeFile(path.join(first.path, "work.txt"), "saved\n");
        git(first.path, "add", "work.txt");
        git(first.path, "commit", "-q", "-m", "work");
        await rm(first.path, { force: true, recursive: true });
        await rm(second.path, { force: true, recursive: true });

        const again = await created(fixture, { container: first.container, ownBranch: first.branch });

        expect(again.branch).toBe(first.branch);
        expect(readFileSync(path.join(again.path, "work.txt"), "utf8")).toBe("saved\n");
        // The other worktree's folder is gone too, as if its drive were away: its registration stays.
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).toContain(second.path);
    });

    it("answers a removal of a folder that is gone as missing, and drops only its registration", async () => {
        const fixture = await makeRepo();
        const first = await created(fixture);
        const second = await created(fixture, { container: first.container, id: OTHER_ID, live: 1 });

        await rm(first.path, { force: true, recursive: true });
        await rm(second.path, { force: true, recursive: true });

        expect(await removeWorktree(requestOf(fixture, first.container))).toStrictEqual({ status: "missing" });
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).not.toContain(first.path);
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).toContain(second.path);
    });

    it("keeps this thread's own branch even when a lower-numbered name is free again", async () => {
        const fixture = await makeRepo();

        git(fixture.folder, "branch", `neore/${ID}`);

        const first = await created(fixture);

        expect(first.branch).toBe(`neore/${ID}-2`);
        await writeFile(path.join(first.path, "work.txt"), "saved\n");
        git(first.path, "add", "work.txt");
        git(first.path, "commit", "-q", "-m", "work");
        expect(await removeWorktree(requestOf(fixture, first.container))).toStrictEqual({ status: "removed" });
        git(fixture.folder, "branch", "-D", `neore/${ID}`);

        const again = await created(fixture, { container: first.container, ownBranch: first.branch });

        expect(again.branch).toBe(`neore/${ID}-2`);
        expect(readFileSync(path.join(again.path, "work.txt"), "utf8")).toBe("saved\n");
    });
});

describe(removeWorktree, () => {
    it("removes a clean worktree without --force, keeps its branch, and runs no hook", async () => {
        const fixture = await makeRepo();
        const result = await created(fixture);
        const marker = path.join(fixture.parent, "marker");
        const runs: ReadonlyArray<string>[] = [];
        const recording: Git = async (args, options) => {
            runs.push(args);

            return await runGitCommand(args, options);
        };

        for (const name of ["reference-transaction", "post-checkout"]) {
            const hook = path.join(fixture.folder, ".git", "hooks", name);

            // eslint-disable-next-line no-await-in-loop -- two small files
            await writeFile(hook, `#!/bin/sh\necho ${name} >> "${marker}"\n`);
            // eslint-disable-next-line no-await-in-loop -- two small files
            await chmod(hook, 0o755);
        }

        expect(await removeWorktree(requestOf(fixture, result.container), { git: recording })).toStrictEqual({ status: "removed" });
        expect(existsSync(result.path)).toBe(false);
        expect(existsSync(marker)).toBe(false);
        expect(git(fixture.folder, "branch", "--list", `neore/${ID}`)).toContain(ID);
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).not.toContain(result.path);
        expect(runs.some((args) => args.includes("remove"))).toBe(true);
        expect(runs.flat()).not.toContain("--force");
        expect(runs.flat()).not.toContain("-f");
        // The container stays: whether it goes is the registry's call (`removeRegistered`), which knows whether another worktree is left.
        expect(lstatSync(containerPath(fixture.folder)).isDirectory()).toBe(true);
    });

    describe("taking the container away", () => {
        it("removes it when it is empty and still the one the registry recorded, and the repository's next worktree is then made again", async () => {
            const fixture = await makeRepo();
            const first = await created(fixture);

            expect(await removeWorktree(requestOf(fixture, first.container))).toStrictEqual({ status: "removed" });
            await dropEmptyContainer(fixture.folder, first.container);
            expect(existsSync(containerPath(fixture.folder))).toBe(false);

            // The registry is empty now: nothing names the container, and it must not be there to refuse the new one.
            const again = await created(fixture, { ownBranch: first.branch });

            expect(again.branch).toBe(first.branch);
            expect(existsSync(again.path)).toBe(true);
        });

        it("leaves it with anything in it, another worktree included, and when it is not the folder that was recorded", async () => {
            const fixture = await makeRepo();
            const first = await created(fixture);
            const second = await created(fixture, { container: first.container, id: OTHER_ID, live: 1 });

            await dropEmptyContainer(fixture.folder, first.container);
            expect(lstatSync(containerPath(fixture.folder)).isDirectory()).toBe(true);

            expect(await removeWorktree(requestOf(fixture, first.container))).toStrictEqual({ status: "removed" });
            expect(await removeWorktree(requestOf(fixture, second.container, OTHER_ID))).toStrictEqual({ status: "removed" });

            // Empty now, but another folder's identity: not this app's to remove.
            await dropEmptyContainer(fixture.folder, { dev: first.container.dev, ino: `${first.container.ino}0` });
            expect(lstatSync(containerPath(fixture.folder)).isDirectory()).toBe(true);

            const note = path.join(containerPath(fixture.folder), "note.txt");

            await writeFile(note, "not ours\n");
            await dropEmptyContainer(fixture.folder, first.container);
            expect(readFileSync(note, "utf8")).toBe("not ours\n");
        });
    });

    it("answers a folder that is already gone, and drops git's registration of it", async () => {
        const fixture = await makeRepo();
        const result = await created(fixture);

        await rm(result.path, { force: true, recursive: true });

        expect(await removeWorktree(requestOf(fixture, result.container))).toStrictEqual({ status: "missing" });
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).not.toContain(result.path);
        expect(git(fixture.folder, "branch", "--list", `neore/${ID}`)).toContain(ID);
    });

    it("answers a container that is gone as missing, and leaves the repository alone", async () => {
        const fixture = await makeRepo();
        const result = await created(fixture);

        await rm(containerPath(fixture.folder), { force: true, recursive: true });

        expect(await removeWorktree(requestOf(fixture, result.container))).toStrictEqual({ status: "missing" });
        expect(readFileSync(path.join(fixture.folder, "a.txt"), "utf8")).toBe("one\n");
    });

    it("leaves the folder and says so when git refuses to remove it", async () => {
        const fixture = await makeRepo();
        const result = await created(fixture);

        git(fixture.folder, "worktree", "lock", result.path);

        await expect(removeWorktree(requestOf(fixture, result.container))).rejects.toMatchObject(refused("remove_failed"));
        expect(existsSync(result.path)).toBe(true);
    });
});

describe("folders that a tool makes again", () => {
    const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# a cache\n";
    const isRoot = process.getuid?.() === 0;

    /** A worktree whose committed `.gitignore` names installed packages, caches and secrets. */
    const ignoring = async () => {
        const made = await setup();

        await writeFile(path.join(made.root, ".gitignore"), "node_modules\nNode_Modules\ncache/\ndist/\n.env\n");
        git(made.root, "add", ".gitignore");
        git(made.root, "commit", "-q", "-m", "ignore");

        return made;
    };

    const put = async (root: string, name: string, text: string): Promise<void> => {
        await mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await writeFile(path.join(root, name), text);
    };

    it("do not keep a worktree, and what their links lead to stays", async () => {
        const { fixture, request, root } = await ignoring();
        const store = path.join(fixture.parent, "store");

        await put(store, "left-pad/index.js", "stored\n");
        await put(root, "node_modules/.modules.yaml", "x\n");
        // A package may bring a file of this name: it goes with the folder it was installed into.
        await put(root, "node_modules/some-package/.env", "EXAMPLE=1\n");
        await symlink(path.join(store, "left-pad"), path.join(root, "node_modules", "left-pad"));
        await symlink(path.join(store, "left-pad", "index.js"), path.join(root, "node_modules", "index.js"));
        await put(root, "src/node_modules/b/index.js", "x\n");
        await put(root, "cache/CACHEDIR.TAG", TAG);
        await put(root, "cache/debug/app.o", "x\n");
        // A folder that no rule names, which holds only such a folder, as a change of the branch leaves one.
        await put(root, "old/node_modules/c/index.js", "x\n");
        // A tool that ignores its own folder from the inside.
        await put(root, ".venv/.gitignore", "*\n");
        await put(root, ".venv/CACHEDIR.TAG", TAG);
        await put(root, ".venv/bin/python", "x\n");

        expect(await inspectWorktree(request)).toStrictEqual({ status: "clean" });
        expect(await removeWorktree(request)).toStrictEqual({ status: "removed" });
        expect(existsSync(root)).toBe(false);
        expect(git(fixture.folder, "worktree", "list", "--porcelain")).not.toContain(root);
        expect(readFileSync(path.join(store, "left-pad", "index.js"), "utf8")).toBe("stored\n");
    });

    it.each<[string, (root: string, parent: string) => Promise<void>, Record<string, number>]>([
        ["a .env beside them", async (root) => await put(root, ".env", "TOKEN=1\n"), { ignoredFiles: 1 }],
        ["a build folder with no tag", async (root) => await put(root, "dist/app.js", "x"), { ignoredFiles: 1 }],
        ["a tag that does not say so", async (root) => await put(root, "cache/CACHEDIR.TAG", "Signature: 0\n"), { ignoredFiles: 1 }],
        [
            "a tag that is a link",
            async (root, parent) => {
                await put(parent, "tag", TAG);
                await mkdir(path.join(root, "cache"));
                await symlink(path.join(parent, "tag"), path.join(root, "cache", "CACHEDIR.TAG"));
            },
            { ignoredFiles: 1 },
        ],
        ["a tag that is a folder", async (root) => await put(root, "cache/CACHEDIR.TAG/x", TAG), { ignoredFiles: 1 }],
        [
            "a node_modules that is a link",
            async (root, parent) => {
                await put(parent, "shared/x.js", "x");
                await symlink(path.join(parent, "shared"), path.join(root, "src", "node_modules"));
            },
            { ignoredFiles: 1 },
        ],
        ["a name in another letter case", async (root) => await put(root, "src/Node_Modules/x.js", "x"), { ignoredFiles: 1 }],
        [
            "a repository in the installed packages",
            async (root) => {
                await put(root, "node_modules/fork/mine.js", "x");
                await writeFile(path.join(root, "node_modules", "fork", ".git"), "gitdir: elsewhere\n");
            },
            { repositories: 1 },
        ],
        [
            "installed packages that hold a tracked file",
            async (root) => {
                await put(root, "src/node_modules/patched/tracked.js", "x");
                git(root, "add", "-f", "src/node_modules/patched/tracked.js");
                git(root, "commit", "-q", "-m", "patched");
                await put(root, "src/node_modules/patched/mine.js", "x");
            },
            { ignoredFiles: 1 },
        ],
        [
            "a repository without a working tree in the installed packages",
            async (root) => {
                await put(root, "node_modules/backup.git/HEAD", "ref: refs/heads/main\n");
                await put(root, "node_modules/backup.git/objects/ab/cd", "x");
                await mkdir(path.join(root, "node_modules", "backup.git", "refs"));
            },
            { repositories: 1 },
        ],
        [
            // Git says nothing of it, and would delete its commits.
            "a repository in a tracked folder",
            async (root) => {
                git(path.join(root, "src"), "init", "-q");
            },
            { repositories: 1 },
        ],
        [
            "packages that no rule ignores, but for each file in them",
            async (root) => {
                await writeFile(path.join(root, ".gitignore"), "*.js\n");
                git(root, "commit", "-q", "-am", "ignore scripts");
            },
            { ignoredFiles: 1 },
        ],
        [
            "packages that git does not ignore",
            async (root) => {
                await writeFile(path.join(root, ".gitignore"), "");
                git(root, "commit", "-q", "-am", "ignore nothing");
            },
            { untracked: 1 },
        ],
    ])("keep it with %s, and lose nothing", async (_name, change, expected) => {
        const { fixture, request, root } = await ignoring();

        await put(root, "node_modules/a/index.js", "x\n");
        await change(root, fixture.parent);

        expect(await removeWorktree(request)).toMatchObject({ inspection: { ignoredFiles: 0, repositories: 0, tracked: 0, untracked: 0, ...expected }, status: "kept" });
        expect(readFileSync(path.join(root, "node_modules", "a", "index.js"), "utf8")).toBe("x\n");
    });

    it("are not looked through without an end, nor on Windows when git would delete through their links", async () => {
        const { request, root } = await ignoring();

        await put(root, "node_modules/a/index.js", "x\n");
        await symlink(path.join(root, "src"), path.join(root, "node_modules", "b"));

        expect(await inspectWorktree(request, { limits: { entries: 3 } })).toStrictEqual({ reason: "too_many_entries", status: "unreadable" });
        expect(await inspectWorktree(request, { platform: "win32" })).toStrictEqual({ reason: "links_on_windows", status: "unreadable" });
        expect(await inspectWorktree(request)).toStrictEqual({ status: "clean" });
    });

    it.skipIf(isRoot || process.platform === "win32").each([
        ["cache/locked", 0o555],
        ["notes", 0o000],
    ])("and any other folder keep it while git could not read or delete them: %s", async (name, mode) => {
        const { request, root } = await ignoring();

        await put(root, "cache/CACHEDIR.TAG", TAG);
        await put(root, `${name}/x`, "x\n");
        await chmod(path.join(root, name), mode);

        try {
            expect(await removeWorktree(request)).toStrictEqual({ inspection: { reason: "folder_locked", status: "unreadable" }, status: "kept" });
        } finally {
            await chmod(path.join(root, name), 0o755);
        }
    });

    it.skipIf(process.platform === "win32")("stay while a program works in the worktree, in a folder whose name lsof writes in its own way", async () => {
        const parent = await folderOf("worktree-tab\t");
        const fixture = { folder: path.join(parent, "repo"), parent };

        await mkdir(fixture.folder);
        git(fixture.folder, "init", "-q", "-b", "main");
        git(fixture.folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "first");

        const made = await created(fixture);
        const program = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('up')"], { cwd: made.path });

        try {
            await once(program.stdout, "data");

            // Linux names the folder as it is; on macOS it cannot be told apart, which keeps it too.
            expect(await removeWorktree(requestOf(fixture, made.container))).toMatchObject({ status: process.platform === "linux" ? "in_use" : "kept" });
            expect(existsSync(made.path)).toBe(true);
        } finally {
            program.stdin.end();
            await once(program, "exit");
        }
    });

    it.skipIf(process.platform === "win32")("stay while a program works in the worktree", async () => {
        const { request, root } = await ignoring();

        await put(root, "node_modules/caf\u{E9}/index.js", "x\n");

        const program = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('up')"], { cwd: path.join(root, "node_modules", "caf\u{E9}") });

        try {
            await once(program.stdout, "data");

            expect(await removeWorktree(request)).toStrictEqual({ status: "in_use" });
            expect(existsSync(path.join(root, "node_modules", "caf\u{E9}", "index.js"))).toBe(true);
        } finally {
            program.stdin.end();
            await once(program, "exit");
        }

        expect(await removeWorktree(request)).toStrictEqual({ status: "removed" });
    });
});

describe("a removal that git does not finish", () => {
    /** Git, but for the removal: that one deletes a file, and then ends as `end` says. */
    const halfway =
        (root: string, end: () => Promise<GitResult>): Git =>
        async (args, options) => {
            if (!args.includes("remove")) {
                return await runGitCommand(args, options);
            }

            await rm(path.join(root, "a.txt"));

            return await end();
        };

    it("is written down before git begins, and says what is left, whether git gave up or was stopped", async () => {
        const { fixture, request, root } = await setup();
        const record = path.join(fixture.folder, ".git", "worktrees", ID);
        const onBegin = vi.fn(() => {
            expect(existsSync(path.join(root, "a.txt"))).toBe(true);
        });
        const stopped = halfway(root, async () => {
            throw new Error(TIMED_OUT);
        });

        expect(await removeWorktree({ ...request, onBegin }, { git: stopped })).toStrictEqual({ status: "stopped" });
        expect(onBegin).toHaveBeenCalledOnce();
        expect(await settleRemoval(request)).toBe("leftovers");

        git(root, "checkout", "--", "a.txt");

        // Git drops its record of a worktree that it could delete only a part of.
        const gaveUp = halfway(root, async () => {
            await rm(record, { recursive: true });

            return { code: 255, stdout: "" };
        });

        expect(await removeWorktree(request, { git: gaveUp })).toStrictEqual({ status: "stopped" });
        expect(await settleRemoval(request)).toBe("leftovers");
        expect(existsSync(path.join(root, "src", "b.txt"))).toBe(true);
    });

    it("is stopped, not refused, when something outside the app ended git after it began to delete", async () => {
        const { request, root } = await setup();
        // Killed by the system, with its signal reported: git deleted a file and has not yet dropped its record.
        const killed = halfway(root, async () => {
            return { code: 1, signal: "SIGKILL", stdout: "" };
        });

        expect(await removeWorktree(request, { git: killed })).toStrictEqual({ status: "stopped" });

        git(root, "checkout", "--", "a.txt");

        // The same death with no signal reported: only the folder shows that git had begun.
        const unreported = halfway(root, async () => {
            return { code: 1, stdout: "" };
        });

        expect(await removeWorktree(request, { git: unreported })).toStrictEqual({ status: "stopped" });
        expect(await settleRemoval(request)).toBe("leftovers");
    });

    it("is stopped when git was ended by a signal, even if nothing was deleted and its record is still there", async () => {
        const { request } = await setup();
        const killed: Git = async (args, options) => (args.includes("remove") ? { code: 1, signal: "SIGKILL", stdout: "" } : await runGitCommand(args, options));

        expect(await removeWorktree(request, { git: killed })).toStrictEqual({ status: "stopped" });
    });

    it("is refused, with the mark to be taken back, when git refuses after a tracked file was edited", async () => {
        const { request, root } = await setup();
        const edited: Git = async (args, options) => {
            if (!args.includes("remove")) {
                return await runGitCommand(args, options);
            }

            await writeFile(path.join(root, "a.txt"), "edited meanwhile\n");

            return { code: 128, stdout: "" };
        };

        await expect(removeWorktree(request, { git: edited })).rejects.toMatchObject(refused("remove_failed"));
        expect(await settleRemoval(request)).toBe("whole");
    });

    it("tells a tracked file that was edited from one that is gone", async () => {
        const { request, root } = await setup();

        await writeFile(path.join(root, "a.txt"), "edited\n");

        expect(await inspectWorktree(request)).toMatchObject({ deleted: 0, status: "unsaved", tracked: 1 });
        expect(await settleRemoval(request)).toBe("whole");

        await rm(path.join(root, "a.txt"));

        expect(await inspectWorktree(request)).toMatchObject({ deleted: 1, status: "unsaved", tracked: 1 });
        expect(await settleRemoval(request)).toBe("leftovers");
    });

    it("is not settled while git cannot say what is there", async () => {
        const { request } = await setup();
        const silent: Git = async (args, options) => (args.includes("--deleted") ? { code: 128, stdout: "" } : await runGitCommand(args, options));

        expect(await settleRemoval(request, { git: silent })).toBe("waiting");
    });

    it("is refused, with the mark to be taken back, when git changed nothing", async () => {
        const { request } = await setup();
        const declined: Git = async (args, options) => args.includes("remove") ? { code: 128, stdout: "" } : await runGitCommand(args, options);

        await expect(removeWorktree(request, { git: declined })).rejects.toMatchObject(refused("remove_failed"));
    });

    it("is refused when git could not be run at all, and left marked when it may have begun", async () => {
        const { request, root } = await setup();
        const failing = (before: () => Promise<void>): Git =>
            async (args, options) => {
                if (!args.includes("remove")) {
                    return await runGitCommand(args, options);
                }

                await before();

                throw new Error("spawn EACCES");
            };

        // Nothing was deleted: the failure is a refusal, so the mark goes back.
        await expect(removeWorktree(request, { git: failing(async () => {}) })).rejects.toMatchObject(refused("remove_failed"));

        // A file was deleted first: the failure keeps its own word, which the registry does not take the mark back for.
        await expect(
            removeWorktree(request, {
                git: failing(async () => {
                    await rm(path.join(root, "a.txt"));
                }),
            }),
        ).rejects.toMatchObject(refused("git_failed"));

        // Git that is not there changed nothing either.
        const missing: Git = async (args, options) => {
            if (args.includes("remove")) {
                throw new Error(GIT_MISSING);
            }

            return await runGitCommand(args, options);
        };

        git(root, "checkout", "--", "a.txt");
        await expect(removeWorktree(request, { git: missing })).rejects.toMatchObject(refused("git_missing"));
    });
});

describe("whether a worktree's folder can be renamed, where nobody tells which programs work in it", () => {
    it("is found out by doing it, and it is back under its name", async () => {
        const { root } = await setup();
        const moves: string[][] = [];

        await expect(
            canBeRenamed(root, async (from, to) => {
                moves.push([String(from), String(to)]);
                await rename(from, to);
            }),
        ).resolves.toBe(true);
        expect(moves).toEqual([
            [root, `${root}.undo`],
            [`${root}.undo`, root],
        ]);
        expect(existsSync(path.join(root, ".git"))).toBe(true);
    });

    it("is a no where the system refuses it, and nothing has moved", async () => {
        const { root } = await setup();
        const move = vi.fn().mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }));

        await expect(canBeRenamed(root, move)).resolves.toBe(false);
        expect(move).toHaveBeenCalledOnce();
        expect(existsSync(root)).toBe(true);
    });

    it("leaves a folder that can be found again when its name cannot be given back", async () => {
        const { request, root } = await setup();
        const move = vi.fn(rename).mockImplementationOnce(rename).mockRejectedValueOnce(new Error("busy"));

        await expect(canBeRenamed(root, move)).rejects.toThrow("busy");
        expect(existsSync(root)).toBe(false);
        await bringBack(request);
        expect(existsSync(path.join(root, ".git"))).toBe(true);
    });
});
