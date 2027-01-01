/** Several commits from one set of changes, on a real repository: a plan, then one `commitAndPush` for each commit of it. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Git, GitResult } from "./commit";
import {
    COMMIT_FAILED,
    commitAndPush,
    DETACHED,
    LOCAL_COMMITS,
    MERGE_IN_PROGRESS,
    NOTHING_TO_COMMIT,
    OTHER_STAGED,
    planCommit,
    planDetailOf,
    runGitCommand,
    STAGE_FAILED,
    TREE_CHANGED,
} from "./commit";

const REMOTE = "https://github.com/acme/app.git";
const TOKEN = /^[0-9a-f]{32}$/u;
const folders: string[] = [];
let home = "";

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "series-home-"));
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

const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

const write = async (folder: string, name: string, text: string | Uint8Array): Promise<void> => {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), text);
};

/** A repository on branch `feature`, its one commit on the remote, holding `a.txt`, `b.txt`, `old.txt` and `image.bin`. */
const makeRepo = async (): Promise<string> => {
    const made = await mkdtemp(path.join(tmpdir(), "series-"));
    const folder = await realpath(made);

    folders.push(folder);
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.name", "Test");
    git(folder, "config", "user.email", "test@example.com");
    git(folder, "config", "commit.gpgsign", "false");
    await write(folder, "a.txt", "one\n");
    await write(folder, "b.txt", "two\n");
    await write(folder, "old.txt", "a file that will get a new name\nwith a second line\n");
    await write(folder, "image.bin", new Uint8Array([0, 1, 2, 3, 255]));
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "first");
    git(folder, "remote", "add", "origin", REMOTE);
    git(folder, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(folder, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(folder, "checkout", "-q", "-b", "feature");

    return folder;
};

/** The real git for every step but the push, which is answered here: nothing leaves the machine. */
const noPush: Git = async (args, options): Promise<GitResult> => (args.includes("push") ? { code: 0, stdout: "" } : await runGitCommand(args, options));

const at = (folderPath: string, paths: string[]) => {
    return { expiresAt: Date.now() + 120_000, folderPath, paths };
};

const plan = async (folder: string, paths: string[]) => await planCommit(at(folder, paths), noPush);

const commit = async (folder: string, planToken: string, message: string, paths: string[]) =>
    await commitAndPush({ ...at(folder, paths), message, planToken }, noPush);

const subjects = (folder: string): string[] => git(folder, "log", "--format=%s", "main..HEAD").split("\n").filter(Boolean).toReversed();
const filesOf = (folder: string, revision: string): string[] =>
    git(folder, "show", "--no-renames", "--name-status", "--format=", revision).split("\n").filter(Boolean);

const hook = async (folder: string, name: string, script: string): Promise<void> => {
    await writeFile(path.join(folder, ".git", "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
};

describe.skipIf(process.platform === "win32")("several commits from one set of changes", () => {
    it("reads one state for each path by index, then makes the commits in order, each with only its files", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "new/c.txt", "three\n");
        await rm(path.join(folder, "b.txt"));
        await write(folder, "image.bin", new Uint8Array([9, 0, 8]));
        git(folder, "mv", "old.txt", "renamed.txt");

        const paths = ["a.txt", "new/c.txt", "b.txt", "image.bin", "old.txt", "renamed.txt", "gone-again.txt"];
        const planned = await plan(folder, paths);

        expect(planned.states).toStrictEqual(["M", "A", "D", "M", "", "R4", ""]);
        expect(planned.token).toMatch(TOKEN);
        expect(planDetailOf(planned)).toBe(`plan\t${planned.token}\tM,A,D,M,,R4,`);

        await commit(folder, planned.token, "feat: a and c", ["a.txt", "new/c.txt"]);
        await commit(folder, planned.token, "refactor: rename", ["old.txt", "renamed.txt"]);
        await commit(folder, planned.token, "chore: drop b, new image", ["b.txt", "image.bin"]);

        expect(subjects(folder)).toStrictEqual(["feat: a and c", "refactor: rename", "chore: drop b, new image"]);
        expect(filesOf(folder, "HEAD~2")).toStrictEqual(["M\ta.txt", "A\tnew/c.txt"]);
        expect(filesOf(folder, "HEAD~1")).toStrictEqual(["D\told.txt", "A\trenamed.txt"]);
        expect(filesOf(folder, "HEAD")).toStrictEqual(["D\tb.txt", "M\timage.bin"]);
        expect(git(folder, "status", "--porcelain")).toBe("");
    });

    it("leaves a file that is in no commit uncommitted, staged or not", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");
        await write(folder, "c.txt", "three\n");
        git(folder, "add", "b.txt");

        const { token } = await plan(folder, ["a.txt", "b.txt", "c.txt"]);

        await commit(folder, token, "feat: a", ["a.txt"]);

        expect(filesOf(folder, "HEAD")).toStrictEqual(["M\ta.txt"]);
        expect(git(folder, "status", "--porcelain")).toBe("M  b.txt\n?? c.txt\n");
    });

    it("takes files already staged for a later commit without letting an earlier one hold them", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");
        git(folder, "add", "b.txt");

        const { token } = await plan(folder, ["a.txt", "b.txt"]);

        await commit(folder, token, "feat: a", ["a.txt"]);
        await commit(folder, token, "feat: b", ["b.txt"]);

        expect(filesOf(folder, "HEAD~1")).toStrictEqual(["M\ta.txt"]);
        expect(filesOf(folder, "HEAD")).toStrictEqual(["M\tb.txt"]);
    });

    it("marks a file staged in part, and refuses a plan over another staged file", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one staged\n");
        git(folder, "add", "a.txt");
        await write(folder, "a.txt", "one changed again\n");
        await write(folder, "b.txt", "two changed\n");

        await expect(plan(folder, ["a.txt", "b.txt"])).resolves.toMatchObject({ states: ["P", "M"] });
        await expect(plan(folder, ["b.txt"])).rejects.toThrow(OTHER_STAGED);
    });

    it("makes the commits of the others while a file staged in part waits uncommitted", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one staged\n");
        git(folder, "add", "a.txt");
        await write(folder, "a.txt", "one changed again\n");
        await write(folder, "b.txt", "two changed\n");

        const { token } = await plan(folder, ["a.txt", "b.txt"]);

        await commit(folder, token, "feat: b", ["b.txt"]);

        expect(git(folder, "status", "--porcelain")).toBe("MM a.txt\n");
    });

    it.each([
        ["a file of a later commit changed", async (folder: string) => await write(folder, "b.txt", "two changed again\n")],
        ["a file of this commit changed", async (folder: string) => await write(folder, "a.txt", "one changed again\n")],
        ["a file appeared", async (folder: string) => await write(folder, "surprise.txt", "new\n")],
        ["a file went back", async (folder: string) => git(folder, "checkout", "--", "b.txt")],
        ["a file was staged", async (folder: string) => git(folder, "add", "b.txt")],
        ["the branch was changed", async (folder: string) => git(folder, "checkout", "-q", "-b", "other")],
    ])("commits nothing when, since the plan, %s", async (_name, change) => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");

        const { token } = await plan(folder, ["a.txt", "b.txt"]);

        await change(folder);

        await expect(commit(folder, token, "feat: a", ["a.txt"])).rejects.toThrow(TREE_CHANGED);
        expect(git(folder, "rev-list", "--count", "main..HEAD").trim()).toBe("0");
    });

    it("tells an untracked file's bytes and a link's target apart, which status does not", async () => {
        const folder = await makeRepo();

        await write(folder, "c.txt", "three\n");
        await symlink("a.txt", path.join(folder, "link"));

        const first = await plan(folder, ["c.txt", "link"]);

        await write(folder, "c.txt", "3\n");

        await expect(commit(folder, first.token, "feat: c", ["c.txt"])).rejects.toThrow(TREE_CHANGED);

        const second = await plan(folder, ["c.txt", "link"]);

        await rm(path.join(folder, "link"));
        await symlink("b.txt", path.join(folder, "link"));

        await expect(commit(folder, second.token, "feat: c", ["c.txt"])).rejects.toThrow(TREE_CHANGED);
    });

    it("stops at a hook that refuses the second of three, keeps the first, and ends the plan", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");
        await write(folder, "c.txt", "three\n");
        await hook(folder, "commit-msg", 'grep -q "feat: b" "$1" && exit 1\nexit 0');

        const { token } = await plan(folder, ["a.txt", "b.txt", "c.txt"]);

        await commit(folder, token, "feat: a", ["a.txt"]);

        await expect(commit(folder, token, "feat: b", ["b.txt"])).rejects.toThrow(COMMIT_FAILED);
        await expect(commit(folder, token, "feat: c", ["c.txt"])).rejects.toThrow(TREE_CHANGED);

        expect(subjects(folder)).toStrictEqual(["feat: a"]);
        expect(git(folder, "status", "--porcelain")).toBe(" M b.txt\n?? c.txt\n");
        expect(await readFile(path.join(folder, "b.txt"), "utf8")).toBe("two changed\n");
    });

    it("stops when a hook of one commit rewrites a file of a later one", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");
        await hook(folder, "post-commit", 'echo "formatted" > b.txt');

        const { token } = await plan(folder, ["a.txt", "b.txt"]);

        await commit(folder, token, "feat: a", ["a.txt"]);

        await expect(commit(folder, token, "feat: b", ["b.txt"])).rejects.toThrow(TREE_CHANGED);
        expect(subjects(folder)).toStrictEqual(["feat: a"]);
    });

    it("goes on after a push that left no tracking branch, but not over a commit that is on no remote", async () => {
        const folder = await makeRepo();

        // Fetched from one address and pushed to another: nothing records the pushed commit as on a remote.
        git(folder, "remote", "set-url", "--push", "origin", "https://github.com/acme/fork.git");
        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");

        const { token } = await plan(folder, ["a.txt", "b.txt"]);

        await commit(folder, token, "feat: a", ["a.txt"]);
        await commit(folder, token, "feat: b", ["b.txt"]);

        expect(subjects(folder)).toStrictEqual(["feat: a", "feat: b"]);

        await write(folder, "c.txt", "three\n");
        await expect(plan(folder, ["c.txt"])).rejects.toThrow(LOCAL_COMMITS);
    });

    it("refuses a plan with nothing to commit, on no branch, and a token it does not hold", async () => {
        const folder = await makeRepo();

        await expect(plan(folder, ["a.txt"])).rejects.toThrow(NOTHING_TO_COMMIT);
        await write(folder, "a.txt", "one changed\n");
        await expect(commit(folder, "0".repeat(32), "feat: a", ["a.txt"])).rejects.toThrow(TREE_CHANGED);

        git(folder, "checkout", "-q", "--detach");
        await expect(plan(folder, ["a.txt"])).rejects.toThrow(DETACHED);
    });

    it("takes no file the plan did not name", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");

        const { token } = await plan(folder, ["a.txt"]);

        await expect(commit(folder, token, "feat: b", ["b.txt"])).rejects.toThrow(TREE_CHANGED);
        expect(subjects(folder)).toStrictEqual([]);
    });

    it("reports a rename's old path where something new stands there, and commits both", async () => {
        const folder = await makeRepo();

        git(folder, "mv", "old.txt", "renamed.txt");
        await write(folder, "old.txt", "written afresh\n");

        const { states, token } = await plan(folder, ["old.txt", "renamed.txt"]);

        expect(states).toStrictEqual(["A", "R0"]);
        await commit(folder, token, "refactor: move", ["old.txt", "renamed.txt"]);

        expect(filesOf(folder, "HEAD")).toStrictEqual(["M\told.txt", "A\trenamed.txt"]);
        expect(git(folder, "status", "--porcelain")).toBe("");
    });

    it("reports an edited copy source beside its copy, for a person whose git detects copies", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(home, ".gitconfig"), "[status]\n\trenames = copies\n");

        try {
            await write(folder, "copy.txt", "a file that will get a new name\nwith a second line\n");
            await write(folder, "old.txt", "a file that will get a new name\nwith a second line\nand a third\n");
            git(folder, "add", "copy.txt", "old.txt");

            await expect(plan(folder, ["old.txt", "copy.txt"])).resolves.toMatchObject({ states: ["M", "R0"] });
        } finally {
            await rm(path.join(home, ".gitconfig"), { force: true });
        }
    });

    it("shows and commits the deletion git pairs with a file added by intent", async () => {
        const folder = await makeRepo();

        await rename(path.join(folder, "old.txt"), path.join(folder, "renamed.txt"));
        git(folder, "add", "-N", "renamed.txt");

        const { states, token } = await plan(folder, ["old.txt", "renamed.txt"]);

        expect(states).toStrictEqual(["", "R0"]);
        await commit(folder, token, "refactor: move", ["old.txt", "renamed.txt"]);

        expect(filesOf(folder, "HEAD")).toStrictEqual(["D\told.txt", "A\trenamed.txt"]);
        expect(git(folder, "status", "--porcelain")).toBe("");
    });

    it("reads a deleted file whose folder is now a file as gone", async () => {
        const folder = await makeRepo();

        await write(folder, "dir/inner.txt", "inner\n");
        git(folder, "add", "-A");
        git(folder, "commit", "-q", "-m", "second");
        git(folder, "update-ref", "refs/remotes/origin/feature", "HEAD");
        await rm(path.join(folder, "dir"), { recursive: true });
        await write(folder, "dir", "now a file\n");

        const { states, token } = await plan(folder, ["dir/inner.txt", "dir"]);

        expect(states).toStrictEqual(["D", "A"]);
        await commit(folder, token, "refactor: flatten", ["dir/inner.txt", "dir"]);
        expect(filesOf(folder, "HEAD")).toStrictEqual(["A\tdir", "D\tdir/inner.txt"]);
    });

    // Root reads a file whatever its mode.
    it.skipIf(process.getuid?.() === 0)("refuses a file it cannot read with a fixed phrase, never the system's words", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await chmod(path.join(folder, "a.txt"), 0o000);

        try {
            // The whole message: the system's own names the file by its path on this computer.
            await expect(plan(folder, ["a.txt"])).rejects.toThrow(new Error(STAGE_FAILED));
        } finally {
            await chmod(path.join(folder, "a.txt"), 0o644);
        }
    });

    it("goes on after a hook that formats the files and adds them again, whether or not they were staged before", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");
        await write(folder, "c.txt", "three\n");
        git(folder, "add", "b.txt");
        await hook(folder, "pre-commit", 'for f in $(git diff --cached --name-only); do echo formatted >> "$f"; git add "$f"; done');

        const { token } = await plan(folder, ["a.txt", "b.txt", "c.txt"]);

        await commit(folder, token, "feat: a and b", ["a.txt", "b.txt"]);
        expect(git(folder, "status", "--porcelain")).toBe("?? c.txt\n");

        await commit(folder, token, "feat: c", ["c.txt"]);
        expect(git(folder, "status", "--porcelain")).toBe("");
        expect(git(folder, "show", "HEAD~1:b.txt")).toBe("two changed\nformatted\n");
    });

    it("keeps what was staged while the commit ran", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await hook(folder, "post-commit", 'echo "staged since" > a.txt\nenv -u GIT_INDEX_FILE git add a.txt');

        const { token } = await plan(folder, ["a.txt"]);

        await commit(folder, token, "feat: a", ["a.txt"]);

        expect(git(folder, "show", ":a.txt")).toBe("staged since\n");
    });

    it("offers no plan while a merge is under way", async () => {
        const folder = await makeRepo();

        git(folder, "checkout", "-q", "-b", "other");
        await write(folder, "b.txt", "from the other branch\n");
        git(folder, "commit", "-q", "-am", "other");
        git(folder, "update-ref", "refs/remotes/origin/other", "HEAD");
        git(folder, "checkout", "-q", "feature");
        git(folder, "merge", "-q", "--no-ff", "--no-commit", "other");

        await expect(plan(folder, ["b.txt"])).rejects.toThrow(MERGE_IN_PROGRESS);
    });

    it("commits nothing once the tip or the push address moved, though the files did not", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");

        const first = await plan(folder, ["a.txt"]);

        // A commit already on a remote: only the tip tells it from the one the plan read.
        git(folder, "commit", "-q", "--allow-empty", "-m", "elsewhere");
        git(folder, "update-ref", "refs/remotes/origin/feature", "HEAD");
        await expect(commit(folder, first.token, "feat: a", ["a.txt"])).rejects.toThrow(TREE_CHANGED);

        const second = await plan(folder, ["a.txt"]);

        git(folder, "remote", "set-url", "--push", "origin", "https://github.com/acme/other.git");
        await expect(commit(folder, second.token, "feat: a", ["a.txt"])).rejects.toThrow(TREE_CHANGED);
    });

    it("commits nothing in another folder than the one the plan read, even one that stands the same", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");

        const copy = `${folder}-copy`;

        folders.push(copy);
        await cp(folder, copy, { preserveTimestamps: true, recursive: true });

        const { token } = await plan(folder, ["a.txt"]);

        await expect(commit(copy, token, "feat: a", ["a.txt"])).rejects.toThrow(TREE_CHANGED);
        expect(git(copy, "rev-list", "--count", "main..HEAD").trim()).toBe("0");
    });

    /** The real git, with something done right before the first step whose arguments hold `step`: what a person does while a commit runs. */
    const meanwhile = (step: string, act: () => Promise<void>): Git => {
        let isDone = false;

        return async (args, options) => {
            if (!isDone && args.includes(step)) {
                isDone = true;
                await act();
            }

            return await noPush(args, options);
        };
    };

    const commitWhile = async (folder: string, planToken: string, paths: string[], runGit: Git) =>
        await commitAndPush({ ...at(folder, paths), message: "feat: a", planToken }, runGit);

    it("commits what was shown when a file is saved after it was checked and before git commits", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "as shown\n");

        const { token } = await plan(folder, ["a.txt"]);

        await commitWhile(
            folder,
            token,
            ["a.txt"],
            meanwhile("commit", async () => await write(folder, "a.txt", "saved since\n")),
        );

        expect(git(folder, "show", "HEAD:a.txt")).toBe("as shown\n");
        expect(await readFile(path.join(folder, "a.txt"), "utf8")).toBe("saved since\n");
        expect(git(folder, "status", "--porcelain")).toBe(" M a.txt\n");
    });

    it("commits nothing when a file is saved after the comparison and before git stages it", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "as shown\n");

        const { token } = await plan(folder, ["a.txt"]);
        const saving = meanwhile("add", async () => await write(folder, "a.txt", "saved since\n"));

        await expect(commitWhile(folder, token, ["a.txt"], saving)).rejects.toThrow(TREE_CHANGED);
        expect(git(folder, "rev-list", "--count", "main..HEAD").trim()).toBe("0");
        expect(git(folder, "status", "--porcelain")).toBe(" M a.txt\n");
    });

    it("commits nothing when a staged file is staged anew after the comparison", async () => {
        const folder = await makeRepo();

        await write(folder, "b.txt", "as shown\n");
        git(folder, "add", "b.txt");

        const { token } = await plan(folder, ["b.txt"]);
        // Between the commit's status read and its read of the index entries (the second `ls-files`; the first is the comparison's), where
        // nothing else would tell: the working copy still holds what was shown.
        let listings = 0;
        const restaging: Git = async (args, options) => {
            listings += args.includes("ls-files") && args.includes("--stage") ? 1 : 0;

            if (listings === 2) {
                listings += 1;
                await write(folder, "b.txt", "staged since\n");
                git(folder, "add", "b.txt");
                await write(folder, "b.txt", "as shown\n");
            }

            return await noPush(args, options);
        };

        await expect(commitWhile(folder, token, ["b.txt"], restaging)).rejects.toThrow(TREE_CHANGED);
        expect(git(folder, "rev-list", "--count", "main..HEAD").trim()).toBe("0");
    });

    it("signs a commit of a plan as any other", async () => {
        const folder = await makeRepo();
        const signer = path.join(home, "signer");

        // Stands in for the person's signing program: git asks it for a detached signature and reads the status line.
        await writeFile(
            signer,
            '#!/bin/sh\ncat > /dev/null\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\nstand-in\\n-----END PGP SIGNATURE-----\\n"\nprintf "\\n[GNUPG:] SIG_CREATED D 1 8 00 1 X\\n" >&2\n',
            { mode: 0o755 },
        );
        await writeFile(path.join(home, ".gitconfig"), `[gpg]\n\tprogram = ${signer}\n[user]\n\tsigningkey = test\n`);
        git(folder, "config", "commit.gpgsign", "true");

        try {
            await write(folder, "a.txt", "one changed\n");

            const { token } = await plan(folder, ["a.txt"]);

            await commit(folder, token, "feat: a", ["a.txt"]);

            expect(git(folder, "cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
        } finally {
            await rm(path.join(home, ".gitconfig"), { force: true });
        }
    });

    it("lets nothing be staged between the read and the write of the index after a commit", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");

        const { token } = await plan(folder, ["a.txt"]);
        let staging = "";

        await commitWhile(
            folder,
            token,
            ["a.txt"],
            meanwhile("reset", async () => {
                await write(folder, "a.txt", "staged since\n");

                try {
                    git(folder, "add", "a.txt");
                } catch (error) {
                    staging = String(error);
                }
            }),
        );

        // The person's `git add` is told the index is busy, rather than having what it staged taken out again.
        expect(staging).toContain("index.lock");
        expect(existsSync(path.join(folder, ".git", "index.lock"))).toBe(false);
    });

    it("names a file added by intent as new", async () => {
        const folder = await makeRepo();

        await write(folder, "c.txt", "three\n");
        git(folder, "add", "-N", "c.txt");

        await expect(plan(folder, ["c.txt"])).resolves.toMatchObject({ states: ["A"] });
    });

    it("concludes no merge that began after the plan, even one that changed no file", async () => {
        const folder = await makeRepo();

        git(folder, "checkout", "-q", "-b", "other");
        git(folder, "commit", "-q", "--allow-empty", "-m", "other");
        git(folder, "update-ref", "refs/remotes/origin/other", "HEAD");
        git(folder, "checkout", "-q", "feature");
        await write(folder, "a.txt", "one changed\n");

        const { token } = await plan(folder, ["a.txt"]);

        git(folder, "merge", "-q", "--no-ff", "--no-commit", "-s", "ours", "other");

        await expect(commit(folder, token, "feat: a", ["a.txt"])).rejects.toThrow(MERGE_IN_PROGRESS);
        expect(git(folder, "rev-list", "--count", "main..HEAD").trim()).toBe("0");
    });
});
