/** Several commits from one set of changes, on a real repository: a plan, then one `commitAndPush` for each commit of it. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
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

    /** Commits what is there and records it as on the remote, so the next plan starts from it. */
    const publish = (folder: string): void => {
        git(folder, "add", "-A");
        git(folder, "commit", "-q", "-m", "published");
        git(folder, "update-ref", "refs/remotes/origin/feature", "HEAD");
    };

    const ahead = (folder: string): string => git(folder, "rev-list", "--count", "main..HEAD").trim();

    /** A repository with `a.txt` and `b.txt` changed, and a git whose listing of the index entries after `add` is `answer`. */
    const brokenListing = async (answer: (listed: GitResult) => GitResult) => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");

        const { token } = await plan(folder, ["a.txt", "b.txt"]);
        let isStaged = false;
        const runGit: Git = async (args, options) => {
            const result = await noPush(args, options);

            if (isStaged && args.includes("ls-files")) {
                isStaged = false;

                return answer(result);
            }

            isStaged ||= args.includes("add");

            return result;
        };

        return { folder, runGit, token };
    };

    it("commits nothing when git fails to list the staged files", async () => {
        const { folder, runGit, token } = await brokenListing(() => {
            return { code: 1, stdout: "" };
        });

        await expect(commitWhile(folder, token, ["a.txt", "b.txt"], runGit)).rejects.toThrow(STAGE_FAILED);
        expect(ahead(folder)).toBe("0");
        expect(git(folder, "status", "--porcelain")).toBe(" M a.txt\n M b.txt\n");
    });

    it("takes a file with no staged entry for a removal only when it is gone", async () => {
        const { folder, runGit, token } = await brokenListing((listed) => {
            return { ...listed, stdout: listed.stdout.split("\0").slice(1).join("\0") };
        });

        await expect(commitWhile(folder, token, ["a.txt", "b.txt"], runGit)).rejects.toThrow(TREE_CHANGED);
        expect(ahead(folder)).toBe("0");
    });

    it("commits the removal from git of a file that stays on disk", async () => {
        const folder = await makeRepo();

        git(folder, "rm", "-q", "--cached", "a.txt");
        await writeFile(path.join(folder, ".git", "info", "exclude"), "a.txt\n");

        const { states, token } = await plan(folder, ["a.txt"]);

        expect(states).toStrictEqual(["D"]);
        await commit(folder, token, "chore: untrack a", ["a.txt"]);

        expect(filesOf(folder, "HEAD")).toStrictEqual(["D\ta.txt"]);
        expect(await readFile(path.join(folder, "a.txt"), "utf8")).toBe("one\n");
    });

    it("sees a save of the same size made in the second the index was written, after a commit", async () => {
        const folder = await makeRepo();
        const second = 1_700_000_000;

        // Without `ctime`, which no test can set, the file's stat is the one the index holds: git has to read it, and does so only for an old enough index.
        await writeFile(path.join(home, ".gitconfig"), "[core]\n\ttrustctime = false\n");

        try {
            await utimes(path.join(folder, "b.txt"), second, second);
            git(folder, "update-index", "--refresh");
            await write(folder, "a.txt", "one changed\n");
            await hook(folder, "post-commit", `echo TWO > b.txt\ntouch -d @${second} b.txt .git/index`);

            const { token } = await plan(folder, ["a.txt"]);

            await commit(folder, token, "feat: a", ["a.txt"]);

            expect(git(folder, "-c", "core.trustctime=false", "status", "--porcelain")).toBe(" M b.txt\n");
        } finally {
            await rm(path.join(home, ".gitconfig"), { force: true });
        }
    });

    it("commits from an index that keeps what git is told to skip, and what it knows of each file", async () => {
        const folder = await makeRepo();

        await write(folder, "local.cfg", "shared\n");
        publish(folder);
        git(folder, "update-index", "--skip-worktree", "local.cfg");
        await write(folder, "local.cfg", "a secret of this computer\n");
        await write(folder, "a.txt", "one changed\n");
        await hook(folder, "pre-commit", "git add -u");

        const { token } = await plan(folder, ["a.txt"]);
        let known = "";
        // The index as `git commit` is handed it: git reads every file again before a hook runs, so a hook cannot tell.
        const looking: Git = async (args, options) => {
            if (args.includes("commit")) {
                // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
                known = execFileSync("git", ["ls-files", "--debug", "--", "b.txt"], { cwd: folder, encoding: "utf8", env: options.env });
            }

            return await noPush(args, options);
        };

        await commitWhile(folder, token, ["a.txt"], looking);

        expect(known).toContain("size: 4\t");
        expect(filesOf(folder, "HEAD")).toStrictEqual(["M\ta.txt"]);
        expect(git(folder, "show", "HEAD:local.cfg")).toBe("shared\n");
    });

    it("makes one commit where the untracked files of the folder are too many to list", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");

        // As a listing of a large untracked folder ends: cut at the output cap.
        const crowded: Git = async (args, options) =>
            args.includes("status") && args.includes("--untracked-files=all") && !args.includes("--")
                ? { code: 1, overflow: true, stdout: "" }
                : await noPush(args, options);

        await commitAndPush({ ...at(folder, ["a.txt"]), message: "feat: a" }, crowded);

        expect(filesOf(folder, "HEAD")).toStrictEqual(["M\ta.txt"]);
    });

    it("plans and commits in a folder whose untracked files list to more than a megabyte", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");
        await write(folder, "b.txt", "two changed\n");
        // As an un-ignored build folder leaves them: deep names, so that the listing alone is over the 1 MiB that a step may print.
        const deep = path.join(folder, "build", "a".repeat(200), "b".repeat(200), "c".repeat(200));

        await mkdir(deep, { recursive: true });
        await Promise.all(Array.from({ length: 2000 }, async (_, index) => await writeFile(path.join(deep, `${String(index).padStart(5, "0")}${"x".repeat(200)}`), "")));

        const { states, token } = await plan(folder, ["a.txt", "b.txt"]);

        expect(states).toStrictEqual(["M", "M"]);

        await commit(folder, token, "feat: a", ["a.txt"]);
        await commit(folder, token, "feat: b", ["b.txt"]);

        expect(subjects(folder)).toStrictEqual(["feat: a", "feat: b"]);
    });

    it("commits nothing when only what git staged changes before it is read", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\nand one more line\n");

        const { token } = await plan(folder, ["a.txt"]);
        // Part of the change, as unstaging a hunk leaves it: the file itself stays as it was shown.
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
        const part = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: folder, encoding: "utf8", input: "one changed\n" }).trim();
        const unstaging: Git = async (args, options) => {
            const result = await noPush(args, options);

            if (args.includes("add")) {
                git(folder, "update-index", "--cacheinfo", `100644,${part},a.txt`);
            }

            return result;
        };

        await expect(commitWhile(folder, token, ["a.txt"], unstaging)).rejects.toThrow(TREE_CHANGED);
        expect(ahead(folder)).toBe("0");
        expect(await readFile(path.join(folder, "a.txt"), "utf8")).toBe("one changed\nand one more line\n");
    });

    it("compares what it staged as git does: through line endings, a filter, a link and a mode", async () => {
        const folder = await makeRepo();

        await writeFile(path.join(home, ".gitconfig"), '[filter "upper"]\n\tclean = tr a-z A-Z\n');

        try {
            await write(folder, ".gitattributes", "*.txt text\n*.up filter=upper\n");
            publish(folder);
            await write(folder, "a.txt", "one\r\nchanged\r\n");
            await write(folder, "shout.up", "quiet\n");
            await symlink("a.txt", path.join(folder, "link"));
            await write(folder, "run.sh", "exit 0\n");
            await chmod(path.join(folder, "run.sh"), 0o755);

            const paths = ["a.txt", "shout.up", "link", "run.sh"];
            const { token } = await plan(folder, paths);

            await commit(folder, token, "feat: all", paths);

            expect(git(folder, "show", "HEAD:a.txt")).toBe("one\nchanged\n");
            expect(git(folder, "show", "HEAD:shout.up")).toBe("QUIET\n");
        } finally {
            await rm(path.join(home, ".gitconfig"), { force: true });
        }
    });

    it("commits nothing over a commit made while it was being prepared", async () => {
        const folder = await makeRepo();

        await write(folder, "a.txt", "one changed\n");

        const { token } = await plan(folder, ["a.txt"]);
        const elsewhere = meanwhile("update-index", async () => {
            await write(folder, "d.txt", "from a terminal\n");
            git(folder, "add", "d.txt");
            git(folder, "commit", "-q", "-m", "elsewhere", "--", "d.txt");
        });

        await expect(commitWhile(folder, token, ["a.txt"], elsewhere)).rejects.toThrow(LOCAL_COMMITS);
        expect(subjects(folder)).toStrictEqual(["elsewhere"]);
        expect(git(folder, "show", "HEAD:d.txt")).toBe("from a terminal\n");
        expect(git(folder, "status", "--porcelain")).toBe(" M a.txt\n");
    });

    it("offers no path of a folder that took a file's place, and makes no commit of one", async () => {
        const folder = await makeRepo();

        await write(folder, "dir", "a file\n");
        publish(folder);
        await rm(path.join(folder, "dir"));
        await write(folder, "dir/i.txt", "now in a folder\n");
        await write(folder, "a.txt", "one changed\n");

        await expect(plan(folder, ["dir", "dir/i.txt", "a.txt"])).resolves.toMatchObject({ states: ["", "", "M"] });
        await expect(plan(folder, ["dir/i.txt", "a.txt"])).resolves.toMatchObject({ states: ["", "M"] });
        await expect(commitAndPush({ ...at(folder, ["dir/i.txt"]), message: "feat: i" }, noPush)).rejects.toThrow(STAGE_FAILED);
        expect(ahead(folder)).toBe("1");
        expect(git(folder, "status", "--porcelain", "--untracked-files=all")).toBe(" M a.txt\n D dir\n?? dir/i.txt\n");
    });

    it("commits a file that took a folder's place only together with what it replaced", async () => {
        const folder = await makeRepo();
        const paths = ["dir", "dir/i.txt"];

        await write(folder, "dir/i.txt", "in a folder\n");
        publish(folder);
        await rm(path.join(folder, "dir"), { recursive: true });
        await write(folder, "dir", "now a file, and nothing like it\n");

        await expect(plan(folder, ["dir"])).rejects.toThrow(NOTHING_TO_COMMIT);

        const split = await plan(folder, paths);

        expect(split.states).toStrictEqual(["A", "D"]);
        await expect(commit(folder, split.token, "feat: dir", ["dir"])).rejects.toThrow(STAGE_FAILED);
        expect(ahead(folder)).toBe("1");
        expect(git(folder, "status", "--porcelain")).toBe(" D dir/i.txt\n?? dir\n");

        const together = await plan(folder, paths);

        await commit(folder, together.token, "refactor: dir", paths);

        expect(filesOf(folder, "HEAD")).toStrictEqual(["A\tdir", "D\tdir/i.txt"]);
        expect(git(folder, "status", "--porcelain")).toBe("");
    });

    it("removes the index lock it holds when the app quits, and no lock after", async () => {
        const folder = await makeRepo();
        const lock = path.join(folder, ".git", "index.lock");
        const before = process.listeners("exit");

        await write(folder, "a.txt", "one changed\n");

        const { token } = await plan(folder, ["a.txt"]);
        let wasLeft: boolean | undefined;
        const quitting: Git = async (args, options) => {
            if (!args.includes("reset")) {
                return await noPush(args, options);
            }

            const added = process.listeners("exit").filter((one) => !before.includes(one));

            for (const listener of added) {
                listener(0);
            }

            wasLeft = existsSync(lock);

            // A process that quit runs no further step.
            return { code: 1, stdout: "" };
        };

        await commitWhile(folder, token, ["a.txt"], quitting);

        expect(wasLeft).toBe(false);
        expect(process.listeners("exit")).toStrictEqual(before);
    });
});
