/**
 * What the review of the move found, one test for each: what the token covers, what is listed as staying, what an undo may remove, and the
 * stops a plan and an apply share. Real git in temp folders; the file steps are the plain-`fs` stand-in of the core's (`testing/move-core.ts`).
 */
/* eslint-disable unicorn/no-await-expression-member, unicorn/max-nested-calls -- the assertions read a plan or an answer in one line */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { MoveWorld } from "../testing/move-world";
import { git, hermeticGit, makeMoveWorld, noTrace, useMoveHome } from "../testing/move-world";
import { bringBack, createWorktree, removeWorktree, undoCreatedWorktree } from "../worktree";
import { worktreeKey } from "../worktree-locks";
import { runMove } from "./answer";
import { MOVE_LIST_MAX_BYTES } from "./plan";
import type { MovePlan } from "./types";

const { home } = useMoveHome();

const NOTHING = { branches: "", folder: false, listed: 1, registered: 0 };
const rowOf = (plan: MovePlan, text: string): MovePlan["rows"][number] | undefined => plan.rows.find((candidate) => candidate.path === text);
const isRoot = process.getuid?.() === 0;

const commit = (world: MoveWorld, message = "more"): void => {
    world.git("add", "-A");
    world.git("commit", "-q", "-m", message);
};

/** The error of an apply, as the refusal word. */
const phraseOf = async (world: MoveWorld, plan: Pick<MovePlan, "token">, options?: Parameters<MoveWorld["apply"]>[1]): Promise<unknown> => {
    try {
        await world.apply(plan, options);
    } catch (error) {
        return (error as { phrase?: string }).phrase;
    }

    return "ready";
};

describe("what the token covers", () => {
    it("is the same whatever an ignored file does, and an ignored file that grows does not refuse the move", async () => {
        const world = makeMoveWorld();

        world.write(".gitignore", "*.log\n");
        commit(world);
        world.write("build.log", "one\n");
        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        world.write("build.log", "one\nand a good deal more\n");
        world.write("another.log", "a new ignored file\n");

        const later = await world.plan();

        expect(later.token).toBe(plan.token);
        expect((await world.apply(plan)).phrase).toBe("ready");
    });

    it("does not look at an ignored name on disk, and counts every one while it keeps the first thousand", async () => {
        const world = makeMoveWorld();

        world.write(".gitignore", "*.log\n");
        commit(world);

        for (let index = 0; index < 1100; index += 1) {
            world.write(`logs/${String(index).padStart(4, "0")}.log`, "x\n");
        }

        const plan = await world.plan();

        expect(plan.totals.stays.new).toBe(1100);
        expect(plan.more).toBe(true);
        expect(plan.rows.length).toBeLessThanOrEqual(200);
    });

    it("holds a file that stays to its name, its change and its reason, and not to how it looks", async () => {
        const world = makeMoveWorld();

        world.write(".env", "one\n");

        const plan = await world.plan();

        world.write(".env", "two, and longer\n");

        expect((await world.plan()).token).toBe(plan.token);
        expect((await world.apply(plan)).phrase).toBe("ready");
    });

    it("still holds a copied file to how it looks", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        world.write("a.txt", "one changed again\n");

        expect(await phraseOf(world, plan)).toBe("changed_since");
    });
});

describe("a path git is told to hide", () => {
    it("stays without being judged as a copy, so a staged one over the size limit does not refuse the move", async () => {
        const world = makeMoveWorld();

        world.write("big.bin", "small\n");
        commit(world);
        world.write("big.bin", "staged\n");
        world.git("add", "big.bin");
        world.git("update-index", "--assume-unchanged", "big.bin");
        truncateSync(path.join(world.folder, "big.bin"), 101 * 1024 * 1024);

        const plan = await world.plan();

        expect(rowOf(plan, "big.bin")).toMatchObject({ fate: "stays", why: "hidden" });
    });
});

const addSubmodule = (world: MoveWorld): string => {
    const source = path.join(world.parent, "subsrc");

    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    writeFileSync(path.join(source, "s.txt"), "s\n");
    git(source, "add", "-A");
    git(source, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "sub");
    world.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
    commit(world, "add the submodule");

    return path.join(world.folder, "sub");
};

describe("a submodule", () => {
    it("is listed as staying, whatever is done inside it, and nothing inside it is listed or copied", async () => {
        const world = makeMoveWorld();
        const inside = addSubmodule(world);
        const clean = await world.plan();

        expect(rowOf(clean, "sub")).toEqual({ change: "changed", fate: "stays", path: "sub", why: "submodule" });

        // Edited, untracked, and a new commit inside: the same row, once, and the token does not move.
        writeFileSync(path.join(inside, "s.txt"), "changed inside\n");
        writeFileSync(path.join(inside, "untracked.txt"), "untracked inside\n");
        git(inside, "add", "-A");
        git(inside, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "inside");
        writeFileSync(path.join(inside, "more.txt"), "more\n");
        world.write("outside.txt", "outside\n");

        const plan = await world.plan();

        expect(plan.rows.filter((each) => each.path === "sub" || each.path.startsWith("sub/"))).toEqual([{ change: "changed", fate: "stays", path: "sub", why: "submodule" }]);
        expect(rowOf(plan, "outside.txt")?.fate).toBe("copied");

        const ready = await world.apply(plan);

        expect(ready.phrase).toBe("ready");
        expect(readdirSync(path.join(world.worktreeAt(), "sub"))).toEqual([]);
    });

    it("is not listed when its folder is empty (never set up)", async () => {
        const world = makeMoveWorld();

        addSubmodule(world);
        rmSync(path.join(world.folder, "sub"), { force: true, recursive: true });
        mkdirSync(path.join(world.folder, "sub"));

        expect(rowOf(await world.plan(), "sub")).toBeUndefined();
    });
});

describe("a stash, hidden paths and unreadable folders", () => {
    it("plans a folder whose git prints the stash count (status.showStash)", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "stashed\n");
        world.git("stash", "push", "-q");
        // The repository's own config may not hold it: the person's does.
        writeFileSync(path.join(home(), ".gitconfig"), "[status]\n\tshowStash = true\n");
        world.write("src/b.txt", "two changed\n");

        try {
            expect(world.git("status", "--porcelain=v2", "-z")).toContain("# stash");

            const plan = await world.plan();

            expect(rowOf(plan, "src/b.txt")?.fate).toBe("copied");
            expect((await world.apply(plan)).phrase).toBe("ready");
        } finally {
            writeFileSync(path.join(home(), ".gitconfig"), "");
        }
    });

    it("lists every hidden path as staying, opens none of them, and leaves out the holes of a sparse checkout", async () => {
        const world = makeMoveWorld();

        world.git("update-index", "--assume-unchanged", "a.txt", "src/b.txt");
        world.git("update-index", "--skip-worktree", "docs/c.md", "dir/x.txt");
        // Edited, left alone, a pipe where a file was (hashing it would wait for ever), and a hole.
        world.write("a.txt", "edited behind git's back\n");
        rmSync(path.join(world.folder, "src/b.txt"));
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- `mkfifo` of the system, in a temp folder of the test
        execFileSync("mkfifo", [path.join(world.folder, "src/b.txt")]);
        rmSync(path.join(world.folder, "dir/x.txt"));

        const plan = await world.plan();

        expect(rowOf(plan, "a.txt")).toEqual({ change: "changed", fate: "stays", path: "a.txt", why: "hidden" });
        expect(rowOf(plan, "src/b.txt")).toEqual({ change: "changed", fate: "stays", path: "src/b.txt", why: "hidden" });
        expect(rowOf(plan, "docs/c.md")).toEqual({ change: "changed", fate: "stays", path: "docs/c.md", why: "hidden" });
        expect(rowOf(plan, "dir/x.txt")).toBeUndefined();
    });

    it.skipIf(isRoot)("refuses a folder git could not read, and names no file of it", async () => {
        const world = makeMoveWorld();

        world.write("blocked/f.txt", "x\n");
        chmodSync(path.join(world.folder, "blocked"), 0o000);

        try {
            await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));
        } finally {
            chmodSync(path.join(world.folder, "blocked"), 0o755);
        }
    });

    it("answers too_many_changes for a listing that went over the output limit", async () => {
        const world = makeMoveWorld();

        world.env.git = async (args, options) => (args.includes("status") ? { code: 1, overflow: true, stdout: "" } : await hermeticGit(args, options));

        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "too_many_changes" }));
    });
});

describe("names and listings that differ in bytes", () => {
    it("keeps a leading U+FEFF as part of a name", async () => {
        const world = makeMoveWorld();

        world.write("\u{FEFF}bom.txt", "x\n");

        expect((await world.plan()).rows.map((each) => each.path)).toEqual(["\u{FEFF}bom.txt"]);
    });

    it("lists a path that is staged and assume-unchanged as hidden and never copies it", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "staged\n");
        world.git("add", "a.txt");
        world.git("update-index", "--assume-unchanged", "a.txt");

        const plan = await world.plan();

        expect(rowOf(plan, "a.txt")).toEqual({ change: "changed", fate: "stays", path: "a.txt", why: "hidden" });

        await world.apply(plan);
        expect(readFileSync(path.join(world.worktreeAt(), "a.txt"), "utf8")).toBe("one\n");
    });

    it("asks git about a non-ASCII name by its own bytes when it looks for a filter", async () => {
        const world = makeMoveWorld();

        writeFileSync(path.join(home(), ".gitconfig"), '[filter "up"]\n\tclean = tr a-z A-Z\n\tsmudge = cat\n\trequired = true\n');
        world.write(".gitattributes", "\u{E9}.txt filter=up\n");
        world.write("\u{E9}.txt", "abc\n");
        commit(world);
        world.write("a.txt", "one changed\n");

        try {
            await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));
        } finally {
            writeFileSync(path.join(home(), ".gitconfig"), "");
        }
    });

    it("keeps the whole document within its byte bound, whichever of `true` or `false` the last field holds", async () => {
        const world = makeMoveWorld();
        const name = (index: number): string => `${String(index).padStart(3, "0")}${"n".repeat(110)}`;

        for (let index = 0; index < 100; index += 1) {
            world.write(name(index), "x\n");
        }

        const base = await world.plan();

        expect(base.more).toBe(false);

        // The last file is named so that the whole plan is exactly one byte over the bound with `more: false` and exactly on it with `more: true`.
        const rowBytes = Buffer.byteLength(JSON.stringify({ change: "new", fate: "copied", path: "" })) + 1;
        const length = MOVE_LIST_MAX_BYTES + 1 - Buffer.byteLength(JSON.stringify(base)) - rowBytes;
        const long = Array.from({ length }, (_unused, index) => ((index + 1) % 100 === 0 ? "/" : "e")).join("");

        expect(length).toBeGreaterThan(10);
        expect(length).toBeLessThan(1000);
        world.write(long, "x\n");

        const plan = await world.plan();

        expect(Buffer.byteLength(JSON.stringify(plan))).toBeLessThanOrEqual(MOVE_LIST_MAX_BYTES);
        expect(plan.more).toBe(true);
    });
});

describe("a filter from the person's own git config", () => {
    const lossy = (world: MoveWorld): void => {
        writeFileSync(path.join(home(), ".gitconfig"), '[filter "up"]\n\tclean = tr a-z A-Z\n\tsmudge = cat\n\trequired = true\n');
        world.write(".gitattributes", "*.up filter=up\n");
        world.write("f.up", "abc\n");
        commit(world);
    };

    it("refuses a folder where a tracked path names a filter other than git-lfs's", async () => {
        const world = makeMoveWorld();

        lossy(world);
        world.write("f.up", "zzz\n");

        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));
    });

    it("keeps a worktree it would undo, and runs no filter there, when a tracked path names a filter by then", async () => {
        const world = makeMoveWorld();
        const ran = path.join(world.parent, "ran");

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        // Defined as the copy fails, after the plan's and the apply's own checks, which would have refused it.
        world.core.hooks.beforeCopy = (relativePath) => {
            if (relativePath !== "src/b.txt") {
                return;
            }

            writeFileSync(path.join(home(), ".gitconfig"), `[filter "mark"]\n\tclean = touch ${ran}; cat\n`);
            writeFileSync(path.join(world.folder, ".git", "info", "attributes"), "*.txt filter=mark\n");

            throw new Error("io");
        };

        await expect(world.apply(plan)).rejects.toMatchObject({ phrase: "copy_failed" });
        expect(existsSync(ran)).toBe(false);
        // The undo could not judge the folder: it stays, registered, with what was copied.
        expect(world.core.registered).toHaveLength(1);
        expect(existsSync(world.worktreeAt())).toBe(true);
        writeFileSync(path.join(home(), ".gitconfig"), "");
    });

    it("plans a folder where the filter is defined and no tracked path uses it, and one with git-lfs's own", async () => {
        const world = makeMoveWorld();

        writeFileSync(path.join(home(), ".gitconfig"), '[filter "up"]\n\tclean = tr a-z A-Z\n[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
        world.write("a.txt", "one changed\n");

        expect((await world.plan()).rows.map((each) => each.path)).toEqual(["a.txt"]);
        writeFileSync(path.join(home(), ".gitconfig"), "");
    });
});

describe("what is sure to fail is named in the plan", () => {
    it("names a link whose target is not UTF-8, and a file this account cannot read, as staying", async () => {
        const world = makeMoveWorld();

        symlinkSync(Buffer.from([0x74, 0xff, 0xfe]), path.join(world.folder, "odd-link"));
        symlinkSync("a.txt", path.join(world.folder, "good-link"));

        if (!isRoot) {
            world.write("unreadable.txt", "x\n", 0o000);
        }

        const plan = await world.plan();

        expect(rowOf(plan, "odd-link")).toEqual({ change: "new", fate: "stays", path: "odd-link", why: "not_a_file" });
        expect(rowOf(plan, "good-link")?.fate).toBe("copied");

        if (!isRoot) {
            expect(rowOf(plan, "unreadable.txt")).toEqual({ change: "new", fate: "stays", path: "unreadable.txt", why: "not_a_file" });
        }

        expect((await world.apply(plan)).phrase).toBe("ready");
    });

    it("refuses a folder replaced by a file where a tracked credential stays below it", async () => {
        const world = makeMoveWorld();

        world.write("cfg/.env", "secret\n");
        world.write("cfg/other.txt", "o\n");
        world.git("add", "-f", "cfg/.env");
        commit(world);
        rmSync(path.join(world.folder, "cfg"), { force: true, recursive: true });
        world.write("cfg", "now a file\n");

        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));
    });

    it("lists what stays and matters first, the copied files next and the ignored ones last", async () => {
        const world = makeMoveWorld();

        world.write(".gitignore", "*.log\n");
        commit(world);

        for (let index = 0; index < 250; index += 1) {
            world.write(`z/${String(index).padStart(3, "0")}.txt`, "x\n");
        }

        world.write("a.log", "ignored\n");
        world.write("zz/.env", "secret\n");

        const plan = await world.plan();

        expect(plan.rows[0]).toEqual({ change: "new", fate: "stays", path: "zz/.env", why: "secret" });
        expect(plan.rows[1]?.fate).toBe("copied");
        expect(plan.more).toBe(true);
        expect(plan.rows.some((each) => each.why === "ignored")).toBe(false);
        expect(plan.totals.stays.new).toBe(2);
    });
});

describe("an undo only removes what the call made and wrote", () => {
    /** A copy hook: when the last file is about to be copied, `before` happens and the copy fails. */
    const failAt = (last: string, before: () => void) => (relative: string): void => {
        if (relative !== last) {
            return;
        }

        before();
        throw new Error("io");
    };

    it("keeps the worktree, registered, when a file was saved into it during the copy, and answers the original reason", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => writeFileSync(path.join(world.worktreeAt(), "mine.txt"), "my work\n"));

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(readFileSync(path.join(world.worktreeAt(), "mine.txt"), "utf8")).toBe("my work\n");
        expect(world.core.registered).toHaveLength(1);
        expect(world.git("branch", "--list", "neore/*").trim()).not.toBe("");
        expect(world.session.released).toBe(world.session.held);
        expect(world.run.ended).toBe(world.run.began);
    });

    it("keeps it when a copied file was edited there", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => writeFileSync(path.join(world.worktreeAt(), "a.txt"), "edited in the worktree\n"));

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(readFileSync(path.join(world.worktreeAt(), "a.txt"), "utf8")).toBe("edited in the worktree\n");
        expect(world.core.registered).toHaveLength(1);
    });

    it("keeps it when a commit was made there, or the branch moved, or something is staged", async () => {
        for (const act of ["commit", "stage", "branch"] as const) {
            const world = makeMoveWorld();

            world.write("a.txt", "one changed\n");
            world.write("src/b.txt", "two changed\n");

            // eslint-disable-next-line no-await-in-loop -- one world for each act
            const plan = await world.plan();

            world.core.hooks.beforeCopy = failAt("src/b.txt", () => {
                const tree = world.worktreeAt();

                if (act === "commit") {
                    git(tree, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "mine");
                } else if (act === "stage") {
                    git(tree, "add", "a.txt");
                } else {
                    git(tree, "checkout", "-q", "--detach");
                }
            });

            // eslint-disable-next-line no-await-in-loop -- one world for each act
            expect(await phraseOf(world, plan), act).toBe("copy_failed");
            expect(existsSync(world.worktreeAt()), act).toBe(true);
            expect(world.core.registered, act).toHaveLength(1);
        }
    });

    it("removes everything when all that is there is what the call copied and removed, whatever file was in flight", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");
        world.remove("gone.txt");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => undefined);

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it("keeps the worktree when a file was installed and the core then failed, since the path is not one the call recorded", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        world.core.hooks.failAfterInstall = "io";

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(existsSync(world.worktreeAt())).toBe(true);
        expect(world.core.registered).toHaveLength(1);
    });

    it("keeps the worktree when a person put an ignored file in it, and when git was told to hide a path there", async () => {
        for (const act of ["ignored", "hidden"] as const) {
            const world = makeMoveWorld();

            world.write("a.txt", "one changed\n");
            world.write("src/b.txt", "two changed\n");

            // eslint-disable-next-line no-await-in-loop -- one world for each act
            const plan = await world.plan();

            world.core.hooks.beforeCopy = failAt("src/b.txt", () => {
                const tree = world.worktreeAt();

                if (act === "ignored") {
                    writeFileSync(path.join(world.folder, ".git", "info", "exclude"), "*.cache\n");
                    writeFileSync(path.join(tree, "mine.cache"), "my cache\n");
                } else {
                    git(tree, "update-index", "--assume-unchanged", "docs/c.md");
                }
            });

            // eslint-disable-next-line no-await-in-loop -- one world for each act
            expect(await phraseOf(world, plan), act).toBe("copy_failed");
            expect(existsSync(world.worktreeAt()), act).toBe(true);
            expect(world.core.registered, act).toHaveLength(1);

            if (act === "ignored") {
                expect(readFileSync(path.join(world.worktreeAt(), "mine.cache"), "utf8")).toBe("my cache\n");
            }
        }
    });

    it("puts a tracked file back as the commit has it, and removes what the call made, a folder that took a file's place included", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("run.sh", "#!/bin/sh\necho changed\n", 0o755);
        world.remove("gone.txt");
        world.remove("docs");
        world.write("docs", "now a file\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => undefined);

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it("refuses a copy whose source is not the file the plan saw", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = () => {
            world.write("a.txt", "swapped for a longer text\n");
        };

        expect(await phraseOf(world, plan)).toBe("changed_since");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it.each([
        ["a file the call wrote", "a.txt", "status"],
        ["a new file", "late.txt", "status"],
        ["an ignored file", "late.cache", "status"],
        ["a new file, once the folder was judged", "late.txt", "after"],
    ])("never deletes %s that is saved at the worktree's path while it is judged", async (_name, file, when) => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");
        writeFileSync(path.join(world.folder, ".git", "info", "exclude"), "*.cache\n");

        const plan = await world.plan();
        const save = (): void => {
            // As an editor does that makes the folder again to save into it.
            mkdirSync(world.worktreeAt(), { recursive: true });
            writeFileSync(path.join(world.worktreeAt(), file), "saved late\n");
        };

        world.env.git = async (args, options) => {
            const judging = args.includes("status") && options.cwd?.endsWith(".undo") === true;

            if (judging && when === "status") {
                save();
            }

            const result = await hermeticGit(args, options);

            if (judging && when === "after") {
                save();
            }

            return result;
        };
        world.core.hooks.beforeCopy = failAt("src/b.txt", () => undefined);

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(readFileSync(path.join(world.worktreeAt(), file), "utf8")).toBe("saved late\n");
        expect(world.core.registered).toHaveLength(1);
    });

    it.each([
        ["a new file", "late.txt"],
        ["a new file in a folder", "src/late.txt"],
        ["an edit of a file of the commit", "docs/c.md"],
    ])("stops at %s that a program inside the folder saves once it was judged", async (_name, file) => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.env.git = async (args, options) => {
            const result = await hermeticGit(args, options);

            // Its working folder followed the rename.
            if (args.includes("status") && options.cwd?.endsWith(".undo") === true) {
                writeFileSync(path.join(options.cwd, file), "saved from inside\n");
            }

            return result;
        };
        world.core.hooks.beforeCopy = failAt("src/b.txt", () => undefined);

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(readFileSync(path.join(world.worktreeAt(), file), "utf8")).toBe("saved from inside\n");
        // What the removal had taken by then is back: the only difference from the commit is the saved file.
        expect(git(world.worktreeAt(), "status", "--porcelain", "--untracked-files=all").trim()).toMatch(new RegExp(String.raw`^(\?\?|M) ${file}$`, "u"));
        expect(world.core.registered).toHaveLength(1);
    });

    it("keeps the worktree when a file was put in a submodule's folder, and removes it when that is empty", async () => {
        for (const fill of [true, false]) {
            const world = makeMoveWorld();

            addSubmodule(world);
            world.write("src/b.txt", "two changed\n");

            // eslint-disable-next-line no-await-in-loop -- one world for each case
            const plan = await world.plan();

            world.core.hooks.beforeCopy = failAt("src/b.txt", () => {
                if (fill) {
                    writeFileSync(path.join(world.worktreeAt(), "sub", "mine.txt"), "my work\n");
                }
            });

            // eslint-disable-next-line no-await-in-loop -- one world for each case
            expect(await phraseOf(world, plan)).toBe("copy_failed");
            expect(existsSync(path.join(world.worktreeAt(), "sub", "mine.txt"))).toBe(fill);
            expect(world.core.registered).toHaveLength(fill ? 1 : 0);
        }
    });

    it.each([
        ["a repository made in a tracked folder", (tree: string) => git(path.join(tree, "docs"), "init", "-q"), "docs/.git"],
        ["a pipe", (tree: string) =>
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- the system's own, run in a temp folder of the test
            execFileSync("mkfifo", [path.join(tree, "pipe")]), "pipe"],
        ["an empty folder", (tree: string) => mkdirSync(path.join(tree, "mine")), "mine"],
    ])("keeps %s, which git's status does not report", async (_name, make, kept) => {
        const world = makeMoveWorld();

        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => {
            make(world.worktreeAt());
        });

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(existsSync(path.join(world.worktreeAt(), kept))).toBe(true);
        expect(world.core.registered).toHaveLength(1);
    });

    it.each([
        ["a file", (at: string) => writeFileSync(at, "my notes\n")],
        ["a link", (at: string) => symlinkSync("docs/c.md", at)],
    ])("keeps %s that took a submodule's place", async (_name, make) => {
        const world = makeMoveWorld();

        addSubmodule(world);
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => {
            const at = path.join(world.worktreeAt(), "sub");

            rmSync(at, { recursive: true });
            make(at);
        });

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(lstatSync(path.join(world.worktreeAt(), "sub")).isDirectory()).toBe(false);
        expect(world.core.registered).toHaveLength(1);
    });

    it("leaves nothing when a copy failed after the folders of its file were made", async () => {
        const world = makeMoveWorld();

        world.write("fresh/deep/new.txt", "new\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("fresh/deep/new.txt", () => mkdirSync(path.join(world.worktreeAt(), "fresh", "deep"), { recursive: true }));

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    // MacOS makes no file with such a name. By platform, so CI never skips it.
    it.skipIf(process.platform === "darwin")("leaves nothing of a repository that tracks a name that is not UTF-8", async () => {
        const world = makeMoveWorld();
        const name = Buffer.from("caf\u{E9}.txt", "latin1");

        writeFileSync(Buffer.concat([Buffer.from(`${world.folder}/`), name]), "coffee\n");
        commit(world);
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => undefined);

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    describe("a folder that an undo the app stopped in left under its other name", () => {
        const dependencies = { freeBytes: async () => 100 * 1024 ** 3, git: hermeticGit, limits: { minFreeBytes: 0 } };
        const setAside = async (world: MoveWorld) => {
            const result = await createWorktree({ folderPath: world.folder, id: "0a1b2c3d", live: 0 }, dependencies);

            if (result.status !== "created") {
                throw new Error("not created");
            }

            // Stopped in the middle of the removal: one file is gone already, and one is somebody's.
            writeFileSync(path.join(result.path, "mine.txt"), "my work\n");
            rmSync(path.join(result.path, "a.txt"));
            renameSync(result.path, `${result.path}.undo`);

            return { container: result.container, folderPath: world.folder, id: result.id, path: result.path };
        };

        it("is found by a removal, whole again, and kept for what it holds", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);

            expect((await removeWorktree(request, dependencies)).status).toBe("kept");
            expect(git(request.path, "status", "--porcelain").trim()).toBe("?? mine.txt");
        });

        it("is found again when a file stands where the commit has a folder, which git cannot check out around", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);

            rmSync(path.join(`${request.path}.undo`, "docs"), { recursive: true });
            writeFileSync(path.join(`${request.path}.undo`, "docs"), "now a file\n");
            await bringBack(request, dependencies);

            expect(readFileSync(path.join(request.path, "mine.txt"), "utf8")).toBe("my work\n");
            expect(readFileSync(path.join(request.path, "docs"), "utf8")).toBe("now a file\n");
        });

        it("is cleared away when the app stopped with only the empty folder left", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);

            rmSync(`${request.path}.undo`, { recursive: true });
            mkdirSync(`${request.path}.undo`);

            expect((await removeWorktree(request, dependencies)).status).toBe("missing");
            expect(existsSync(`${request.path}.undo`)).toBe(false);
        });

        it("runs no filter that the repository's own config names", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);
            const ran = path.join(world.parent, "ran");

            world.git("config", "filter.mark.smudge", `touch ${ran}; cat`);
            writeFileSync(path.join(world.folder, ".git", "info", "attributes"), "*.txt filter=mark\n");
            await bringBack(request, dependencies);

            expect(existsSync(ran)).toBe(false);
            expect(readFileSync(path.join(request.path, "mine.txt"), "utf8")).toBe("my work\n");
        });

        it("is told of, and neither folder is touched, when something is at its path too", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);

            mkdirSync(request.path);

            await expect(removeWorktree(request, dependencies)).rejects.toThrow("ending in .undo");
            expect(readFileSync(path.join(`${request.path}.undo`, "mine.txt"), "utf8")).toBe("my work\n");
        });

        it("is not renamed in a container that is not the recorded one", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);

            await expect(bringBack({ ...request, container: { ...request.container, ino: "1" } }, dependencies)).rejects.toMatchObject({ reason: "container_foreign" });
            expect(existsSync(`${request.path}.undo`)).toBe(true);
        });

        it.skipIf(isRoot)("is refused in the app's own words when the container cannot be read", async () => {
            const world = makeMoveWorld();
            const request = await setAside(world);
            const container = path.dirname(request.path);

            chmodSync(container, 0o000);

            try {
                await expect(bringBack(request, dependencies)).rejects.toMatchObject({ reason: "git_failed" });
            } finally {
                chmodSync(container, 0o755);
            }
        });
    });

    it("puts the folder back under its own name when it holds somebody's work", async () => {
        const world = makeMoveWorld();

        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = failAt("src/b.txt", () => writeFileSync(path.join(world.worktreeAt(), "mine.txt"), "my work\n"));

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(existsSync(`${world.worktreeAt()}.undo`)).toBe(false);
        expect(git(world.worktreeAt(), "status", "--porcelain").trim()).toBe("?? mine.txt");
    });

    it("runs inside the worktree's lock", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();
        const held: boolean[] = [];

        world.env.git = async (args, options) => {
            if ((args.includes("status") || args.includes("remove")) && (options.cwd === `${world.worktreeAt()}.undo` || args.includes("remove"))) {
                held.push(world.env.locks.isHeld(worktreeKey("folder-1", "0a1b2c3d")));
            }

            return await hermeticGit(args, options);
        };
        world.core.hooks.beforeCopy = failAt("src/b.txt", () => undefined);

        expect(await phraseOf(world, plan)).toBe("copy_failed");
        expect(held.length).toBeGreaterThan(1);
        expect(held.every(Boolean)).toBe(true);
    });

    it("does not remove a worktree in a container that is not the one it made it in", async () => {
        const world = makeMoveWorld();
        const result = await createWorktree({ folderPath: world.folder, id: "0a1b2c3d", live: 0 }, { freeBytes: async () => 100 * 1024 ** 3, git: hermeticGit, limits: { minFreeBytes: 0 } });

        expect(result.status).toBe("created");

        if (result.status !== "created") {
            return;
        }

        const container = path.join(world.parent, "repo.neore-worktrees");

        expect(lstatSync(result.path).isDirectory()).toBe(true);
        rmSync(path.join(world.parent, "moved-aside"), { force: true, recursive: true });
        renameSync(container, path.join(world.parent, "moved-aside"));
        mkdirSync(container);
        mkdirSync(path.join(container, "0a1b2c3d"));
        writeFileSync(path.join(container, "0a1b2c3d", "theirs.txt"), "not ours");

        expect(await undoCreatedWorktree(result, world.folder, async () => true, { freeBytes: async () => 100 * 1024 ** 3, git: hermeticGit })).toBe(false);
        expect(readFileSync(path.join(container, "0a1b2c3d", "theirs.txt"), "utf8")).toBe("not ours");
    });
});

describe("what an apply holds itself to", () => {
    it("refuses a worktree that was made at another commit than the listed one", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();
        const listed = world.git("rev-parse", "HEAD").trim();

        let reads = 0;

        // Another program commits between the listing and the checkout, and takes it back before the last look.
        world.env.git = async (args, options) => {
            if (args.includes("HEAD^{commit}") && options.cwd === world.folder) {
                reads += 1;

                if (reads === 2) {
                    world.git("commit", "-q", "--allow-empty", "-m", "elsewhere");
                }
            }

            const result = await hermeticGit(args, options);

            if (args.includes("worktree") && args.includes("add")) {
                world.git("reset", "-q", "--soft", listed);
            }

            return result;
        };

        expect(await phraseOf(world, plan)).toBe("changed_since");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it("answers work_running at once while the worktree's lock is held", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();
        let release = (): void => {};
        const held = world.env.locks.run(
            worktreeKey("folder-1", "0a1b2c3d"),
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );

        expect(await phraseOf(world, plan)).toBe("work_running");
        expect(world.session.released).toBe(world.session.held);
        release();
        await held;
    });
});

describe("the stops a plan and an apply share", () => {
    it("keeps a margin of thirty seconds before the call's deadline, so the undo and the answer still fit", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        expect(await phraseOf(world, plan, { expiresAt: Date.now() + 20_000 })).toBe("deadline");
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it("ends a plan at the call's deadline, when the app stops the run, and when the session has closed", async () => {
        const world = makeMoveWorld();

        await expect(world.plan({ expiresAt: Date.now() + 20_000 })).rejects.toEqual(expect.objectContaining({ phrase: "deadline" }));

        world.env.git = async (args, options) => {
            world.run.abort?.();

            return await hermeticGit(args, options);
        };
        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "failed" }));
        world.env.git = hermeticGit;

        world.session.open = false;
        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "session_gone" }));
        expect(world.run.ended).toBe(world.run.began);
    });

    it("answers work_running to a plan while another call runs in the folder", async () => {
        const world = makeMoveWorld();

        world.run.busy = true;
        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "work_running" }));
    });

    it("does not answer ready for a session that closed during the copy, and undoes it", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        // The last file is copied, then the session ends: the copy itself went well.
        world.core.hooks.beforeCopy = (relative) => {
            if (relative === "src/b.txt") {
                world.session.open = false;
            }
        };

        expect(await phraseOf(world, plan)).toBe("session_gone");
        expect(noTrace(world)).toEqual(NOTHING);
    });
});

describe("hooks, and what is said of an unknown failure", () => {
    it("runs no hook of a global config, whatever event it names", async () => {
        const world = makeMoveWorld();
        const marker = path.join(world.parent, "hook-ran");

        writeFileSync(path.join(home(), ".gitconfig"), `[hook "x"]\n\tevent = post-checkout\n\tevent = reference-transaction\n\tcommand = touch ${marker}\n`);
        world.write("a.txt", "one changed\n");

        try {
            const plan = await world.plan();

            expect((await world.apply(plan)).phrase).toBe("ready");
            expect(existsSync(marker)).toBe(false);
        } finally {
            writeFileSync(path.join(home(), ".gitconfig"), "");
        }
    });

    it("logs an unknown error by its class and the step only", async () => {
        const world = makeMoveWorld();
        const lines: string[] = [];

        world.env.log = (line) => {
            lines.push(line);
        };
        world.env.isSecret = () => {
            throw new RangeError("/home/someone/secret path and git said no");
        };
        world.write("a.txt", "one changed\n");

        await expect(runMove(world.request("plan"), world.env, Date.now() + 600_000)).rejects.toEqual(expect.objectContaining({ phrase: "failed" }));
        expect(lines).toEqual(["acp_move plan: RangeError"]);
    });
});
