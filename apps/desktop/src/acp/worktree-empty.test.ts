import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { NOT_A_REPOSITORY } from "./commit";
import { createWorktree } from "./worktree";
import { hasNoCommitOfItsOwn } from "./worktree-empty";

const ID = "0a1b2c3d";
const GIB = 1024 ** 3;
const roots: string[] = [];
let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "empty-home-"));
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
    const made = await mkdtemp(path.join(tmpdir(), "empty-"));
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
const look = async ({ folder, worktree }: { folder: string; worktree: string }) => await hasNoCommitOfItsOwn({ folderPath: folder, worktreePath: worktree });

describe("a worktree with no commit of its own", () => {
    it("is one nothing was committed in, also when the main branch went on", async () => {
        const fixture = await setup();

        await expect(look(fixture)).resolves.toBe(true);
        await commit(fixture.folder, "later");
        await expect(look(fixture)).resolves.toBe(true);
    });

    it("is one that starts from a branch of the person's that is not the main one", async () => {
        const fixture = await setup();

        git(fixture.folder, "checkout", "-q", "-b", "feature");
        await commit(fixture.folder, "theirs");
        git(fixture.worktree, "reset", "-q", "--hard", "feature");

        await expect(look(fixture)).resolves.toBe(true);
    });

    it.each<[string, (fixture: { folder: string; worktree: string }) => Promise<void>]>([
        [
            "was made on its branch",
            async ({ worktree }) => {
                await commit(worktree, "work");
            },
        ],
        [
            "was made on another branch the agent went back from",
            async ({ worktree }) => {
                git(worktree, "checkout", "-q", "-b", "aside");
                await commit(worktree, "work");
                git(worktree, "checkout", "-q", BRANCH);
            },
        ],
        [
            "is in a branch that is not the main one",
            async ({ folder, worktree }) => {
                await commit(worktree, "work");
                git(folder, "checkout", "-q", "-b", "feature");
                git(folder, "merge", "-q", "--ff-only", BRANCH);
            },
        ],
        [
            "was squashed into the main branch, where it is another commit",
            async ({ folder, worktree }) => {
                await commit(worktree, "work");
                git(folder, "merge", "-q", "--squash", BRANCH);
                git(folder, "commit", "-q", "-m", "squashed");
            },
        ],
        [
            "a rebase on no branch made, with a conflict that was solved",
            async ({ folder, worktree }) => {
                await commit(worktree, "work");
                git(folder, "merge", "-q", "--ff-only", BRANCH);
                git(worktree, "checkout", "-q", "--detach", "HEAD~1");
                await writeFile(path.join(worktree, "work"), "another way\n");
                git(worktree, "add", "-A");
                git(worktree, "commit", "-q", "-m", "another way");
                expect(() => git(worktree, "rebase", "-q", BRANCH)).toThrow();
                await writeFile(path.join(worktree, "work"), "both ways\n");
                git(worktree, "add", "-A");
                git(worktree, "rebase", "--continue");
                git(worktree, "checkout", "-q", BRANCH);
            },
        ],
        [
            "was made on no branch, before the agent went back to one",
            async ({ worktree }) => {
                git(worktree, "checkout", "-q", "--detach");
                await commit(worktree, "work");
                git(worktree, "checkout", "-q", BRANCH);
            },
        ],
        [
            "was amended, which left the first of them on no branch",
            async ({ folder, worktree }) => {
                await commit(worktree, "work");
                git(worktree, "commit", "-q", "--amend", "-m", "in other words");
                git(folder, "merge", "-q", "--ff-only", BRANCH);
            },
        ],
    ])("is not one whose commit %s", async (_name, change) => {
        const fixture = await setup();

        await change(fixture);

        await expect(look(fixture)).resolves.toBe(false);
    });

    it("is one whose commits the main branch holds by now", async () => {
        const fixture = await setup();

        await commit(fixture.worktree, "one");
        await commit(fixture.worktree, "two");
        git(fixture.folder, "merge", "-q", "--no-ff", "-m", "take it over", BRANCH);

        await expect(look(fixture)).resolves.toBe(true);
    });

    it("goes by the main branch the remote names, whatever it is called", async () => {
        const fixture = await setup();

        git(fixture.folder, "update-ref", "refs/remotes/origin/trunk", "HEAD");
        git(fixture.folder, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
        await commit(fixture.worktree, "work");
        git(fixture.folder, "merge", "-q", "--ff-only", BRANCH);
        // In `main`, which is not the main branch here.
        await expect(look(fixture)).resolves.toBe(false);

        git(fixture.folder, "update-ref", "refs/remotes/origin/trunk", BRANCH);
        await expect(look(fixture)).resolves.toBe(true);
    });

    it("is not told by its own branch on the remote where git keeps no log", async () => {
        const fixture = await setup();

        git(fixture.folder, "config", "core.logAllRefUpdates", "false");

        const log = git(fixture.worktree, "rev-parse", "--git-path", "logs/HEAD").trim();

        await rm(path.resolve(fixture.worktree, log), { force: true });
        await expect(look(fixture)).resolves.toBe(true);
        await commit(fixture.worktree, "work");
        git(fixture.folder, "update-ref", `refs/remotes/origin/${BRANCH}`, BRANCH);
        await expect(look(fixture)).resolves.toBe(false);
    });

    it("is not said of a folder git does not answer for", async () => {
        const { folder } = await setup();

        await expect(look({ folder, worktree: path.dirname(folder) })).rejects.toThrow(NOT_A_REPOSITORY);
    });
});
