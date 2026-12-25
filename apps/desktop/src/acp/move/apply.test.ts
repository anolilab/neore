/**
 * A move that cannot be finished leaves nothing, and one that is cut off leaves a worktree the rest of the app can use. Real git in temp folders; the file steps
 * are the plain-`fs` stand-in of the core's (`testing/move-core.ts`).
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { Git } from "../commit";
import type { MoveWorld } from "../testing/move-world";
import { hermeticGit, makeMoveWorld, noTrace, useMoveHome } from "../testing/move-world";
import { createWorktree } from "../worktree";
import { folderKey } from "../worktree-locks";
import { resolveStartFolder } from "../worktree-start";
import { runMove } from "./answer";
import type { MoveRefusal } from "./types";
import { MOVE_REFUSALS, MoveRefused } from "./types";

useMoveHome();

const REFUSAL_LIST = /pub const REFUSALS: \[&str; \d+\] = \[([^\]]*)\]/u;
const TOKEN = /^[0-9a-f]{64}$/u;
const NOTHING = { branches: "", folder: false, listed: 1, registered: 0 };

/** What a refused move says, and the rest of the world as it must then be: no folder, no registration, no branch and a container later worktrees can use. */
const refused = async (world: MoveWorld, plan: { token: string }, phrase: MoveRefusal, id = "0a1b2c3d"): Promise<void> => {
    await expect(world.apply(plan, { id })).rejects.toEqual(expect.objectContaining({ phrase }));
    expect(noTrace(world, id)).toEqual(NOTHING);
    expect(world.session.released).toBe(world.session.held);
    expect(world.run.ended).toBe(world.run.began);
};

/** A later move in the same folder works: the container the failed one left is one a worktree can be made in. */
const laterMoveWorks = async (world: MoveWorld): Promise<void> => {
    world.core.clearHooks();

    const plan = await world.plan();
    const ready = await world.apply(plan, { id: "1a2b3c4d" });

    expect(ready.phrase).toBe("ready");
    expect(readdirSync(path.join(world.parent, "repo.neore-worktrees"))).toEqual(["1a2b3c4d"]);
};

describe("a move whose folder changes under it", () => {
    it("is refused when a file changed between the plan and the apply", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        world.write("a.txt", "one changed again\n");
        await refused(world, plan, "changed_since");
        await laterMoveWorks(world);
        expect(world.core.registered).toHaveLength(1);
    });

    it("is refused for a file that appeared, one that went, a mode that changed and a link planted since the plan", async () => {
        for (const change of [
            (world: MoveWorld) => world.write("late.txt", "late\n"),
            (world: MoveWorld) => world.remove("a.txt"),
            (world: MoveWorld) => world.write("run.sh", "#!/bin/sh\n", 0o700),
            (world: MoveWorld) => symlinkSync("/etc", path.join(world.folder, "src-link")),
            (world: MoveWorld) => {
                world.remove("src");
                symlinkSync(world.parent, path.join(world.folder, "src"));
            },
        ]) {
            const world = makeMoveWorld();

            world.write("a.txt", "one changed\n");

            // eslint-disable-next-line no-await-in-loop -- one folder at a time
            const plan = await world.plan();

            change(world);
            // eslint-disable-next-line no-await-in-loop -- one folder at a time
            await refused(world, plan, "changed_since");
            expect(world.core.registered).toHaveLength(0);
        }
    });

    it("is refused when a file is saved while the copies are made", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = (relative) => {
            if (relative === "src/b.txt") {
                // `a.txt` is copied already: the state the copies are of is gone.
                world.write("a.txt", "saved meanwhile\n");
            }
        };

        await refused(world, plan, "changed_since");
        await laterMoveWorks(world);
        expect(world.core.registered).toHaveLength(1);
    });

    it("is refused when the token does not cover a file the plan left out of its rows", async () => {
        const world = makeMoveWorld();

        for (let index = 0; index < 250; index += 1) {
            world.write(`many/f${String(index).padStart(3, "0")}.txt`, "x\n");
        }

        const plan = await world.plan();

        expect(plan.rows).toHaveLength(200);
        expect(plan.more).toBe(true);
        expect(plan.totals.copied.new).toBe(250);

        world.write("many/f249.txt", "changed after the plan\n");
        await refused(world, plan, "changed_since");
        expect(world.core.registered).toHaveLength(0);
    });
});

describe("each step that fails leaves no folder, no registration and no branch", () => {
    it.each([
        ["the checkout", "git_failed"],
        ["the registration (switch off)", "worktree_failed"],
        ["the registration (too many)", "too_many_worktrees"],
        ["the registration (another thread's)", "worktree_taken"],
        ["a copy", "copy_failed"],
        ["a copy of a file that changed", "changed_since"],
        ["a file too large for a copy", "too_many_changes"],
    ] as const)("%s", async (step, phrase) => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("new/n.txt", "new\n");

        const plan = await world.plan();

        if (step === "the checkout") {
            const failing: Git = async (args, options) => (args.includes("add") && args.includes("worktree") ? { code: 1, stdout: "" } : await hermeticGit(args, options));

            world.env.git = failing;
        } else if (step.startsWith("the registration (switch")) {
            world.core.hooks.failRegister = "worktrees are off for that folder";
        } else if (step.includes("too many")) {
            world.core.hooks.failRegister = "too many worktrees; remove one first";
        } else if (step.includes("another thread")) {
            world.core.hooks.failRegister = "that worktree belongs to another thread";
        } else if (step === "a copy") {
            world.core.hooks.failCopy = "io";
        } else if (step.includes("changed")) {
            world.core.hooks.failCopy = "changed";
        } else {
            world.core.hooks.failCopy = "too_large";
        }

        await refused(world, plan, phrase);

        world.env.git = hermeticGit;
        await laterMoveWorks(world);
        expect(world.core.registered).toHaveLength(1);
    });

    it("gives a file that was renamed only in case its new name, and undoes that as well", async () => {
        const world = makeMoveWorld();

        world.git("mv", "docs/c.md", "docs/C.md");
        world.write("docs/C.md", "# changed too\n");
        world.write("zz.txt", "last\n");

        const plan = await world.plan();

        expect(plan.rows).toEqual([
            { change: "new", fate: "copied", path: "docs/C.md" },
            { change: "deleted", fate: "copied", path: "docs/c.md" },
            { change: "new", fate: "copied", path: "zz.txt" },
        ]);

        world.core.hooks.beforeCopy = (name) => {
            world.core.hooks.failCopy = name === "zz.txt" ? "io" : undefined;
        };
        await refused(world, plan, "copy_failed");
        world.core.clearHooks();
        await world.apply(plan);

        const renamedIn = path.join(world.worktreeAt(), "docs");

        expect(readdirSync(renamedIn)).toEqual(["C.md"]);
        expect(readFileSync(path.join(renamedIn, "C.md"), "utf8")).toBe("# changed too\n");
    });

    it("undoes a copy that stopped half way: the files already copied go with the folder", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = (relative) => {
            if (relative === "src/b.txt") {
                throw new Error("io");
            }
        };

        await refused(world, plan, "copy_failed");
        expect(world.core.copies).toBe(1);
        expect(readdirSync(world.parent)).not.toContain("repo.neore-worktrees");
    });

    it("refuses a link planted in the worktree, writes nothing through it and keeps what it did not write", async () => {
        const world = makeMoveWorld();
        const outside = path.join(world.parent, "outside");

        mkdirSync(outside);
        writeFileSync(path.join(outside, "keep.txt"), "untouched");
        world.write("docs/new.txt", "new\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = () => {
            rmSync(path.join(world.worktreeAt(), "docs"), { force: true, recursive: true });
            symlinkSync(outside, path.join(world.worktreeAt(), "docs"));
        };

        await expect(world.apply(plan)).rejects.toEqual(expect.objectContaining({ phrase: "copy_failed" }));
        expect(readdirSync(outside)).toEqual(["keep.txt"]);
        expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("untouched");
        // The link is somebody else's: the worktree stays, registered, for the person to find.
        const planted = lstatSync(path.join(world.worktreeAt(), "docs"));

        expect(planted.isSymbolicLink()).toBe(true);
        expect(world.core.registered).toHaveLength(1);
    });

    it("keeps a worktree whose copy is not what the source was, registered and listed", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();

        world.core.hooks.corrupt = true;

        await expect(world.apply(plan)).rejects.toEqual(expect.objectContaining({ phrase: "copy_failed" }));
        expect(world.core.registered).toHaveLength(1);
        expect(world.session.released).toBe(world.session.held);
        expect(world.run.ended).toBe(world.run.began);
    });

    it("refuses a link planted in the folder while the copies are made", async () => {
        const world = makeMoveWorld();
        const outside = path.join(world.parent, "outside");

        mkdirSync(outside);
        writeFileSync(path.join(outside, "new.txt"), "from outside");
        world.write("src/new.txt", "new\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = () => {
            rmSync(path.join(world.folder, "src"), { force: true, recursive: true });
            symlinkSync(outside, path.join(world.folder, "src"));
        };

        await refused(world, plan, "copy_failed");
        expect(readFileSync(path.join(outside, "new.txt"), "utf8")).toBe("from outside");
    });

    it("never takes away a worktree it did not make: a second move into the same id leaves the first as it is", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        const plan = await world.plan();
        const first = await world.apply(plan);
        const again = await world.plan();

        await expect(world.apply(again)).rejects.toEqual(expect.objectContaining({ phrase: "worktree_taken" }));
        const kept = readFileSync(path.join(world.worktreeAt(), "a.txt"), "utf8");
        const branches = world.core.registered.map((entry) => entry.branch);

        expect(kept).toBe("one changed\n");
        expect(branches).toEqual([first.branch]);
        const listed = world.git("branch", "--list", first.branch);

        expect(listed.trim()).not.toBe("");
    });
});

describe("a move the app stopped in", () => {
    it("leaves a registered worktree that a later move and a later start of the same thread both work with", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");

        // What `apply` has done when the app is killed: the worktree is made and recorded, and not a byte is copied.
        const made = await createWorktree({ folderPath: world.folder, id: "0a1b2c3d", live: 0 }, { freeBytes: async () => 1e12, git: hermeticGit, limits: { minFreeBytes: 0 } });

        if (made.status !== "created") {
            throw new Error("the fixture could not make the worktree");
        }

        world.core.acpWorktreeRegister(JSON.stringify({ branch: made.branch, containerDev: made.container.dev, containerIno: made.container.ino, folderId: "folder-1", id: "0a1b2c3d", threadId: "thread-1" }));

        const plan = await world.plan();
        const ready = await world.apply(plan, { id: "1a2b3c4d" });

        expect(ready.phrase).toBe("ready");
        expect(world.core.registered.map((entry) => entry.id).toSorted((first, second) => first.localeCompare(second))).toEqual(["0a1b2c3d", "1a2b3c4d"]);

        const started = await resolveStartFolder({ agentKey: "agent", folderId: "folder-1", folderPath: world.folder, threadId: "thread-1", worktree: { id: "0a1b2c3d" } }, world.core);

        expect(started).toEqual({ branch: made.branch, folder: made.path, kind: "worktree" });
    });
});

describe("a move that is not allowed now", () => {
    it.each(MOVE_REFUSALS.filter((phrase) => ["not_idle", "other_chat_running", "session_gone", "work_running"].includes(phrase)))("answers %s while the session says so", async (phrase) => {
        const world = makeMoveWorld();
        const plan = await world.plan();

        world.session.blocker = phrase;

        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase }));
        await expect(world.apply(plan)).rejects.toEqual(expect.objectContaining({ phrase }));
        expect(world.session.held).toBe(0);
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it("answers work_running while a commit, a restore, a clone or another move runs in the folder, or the folder's lock is held", async () => {
        const world = makeMoveWorld();
        const plan = await world.plan();

        world.run.busy = true;
        await refused(world, plan, "work_running");
        world.run.busy = false;

        let finish!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's TypeScript library does not have it yet
        const gate = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const holding = world.env.locks.run(folderKey("folder-1"), async () => {
            await gate;
        });

        await refused(world, plan, "work_running");
        finish();
        await holding;
        await laterMoveWorks(world);
        expect(world.run.busy).toBe(false);
    });

    it("answers no_thread for a session without a thread, and unsupported_platform where there is no writer", async () => {
        const world = makeMoveWorld();
        const plan = await world.plan();

        world.session.thread = undefined;
        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "no_thread" }));
        await expect(world.apply(plan)).rejects.toEqual(expect.objectContaining({ phrase: "no_thread" }));
        expect(noTrace(world)).toEqual(NOTHING);

        world.session.thread = "thread-1";
        world.env.platform = "win32";
        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsupported_platform" }));
        await expect(world.apply(plan)).rejects.toEqual(expect.objectContaining({ phrase: "unsupported_platform" }));
    });

    it("answers deadline for a call that has expired, and stops between two files when the deadline passes", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        await expect(world.apply(plan, { expiresAt: Date.now() - 1 })).rejects.toEqual(expect.objectContaining({ phrase: "deadline" }));
        expect(noTrace(world)).toEqual(NOTHING);

        let clock = Date.now();

        world.env.now = () => clock;
        world.core.hooks.beforeCopy = () => {
            clock += 60 * 60_000;
        };

        await expect(world.apply(plan, { expiresAt: clock + 10 * 60_000 })).rejects.toEqual(expect.objectContaining({ phrase: "deadline" }));
        expect(noTrace(world)).toEqual(NOTHING);
    });

    it("answers failed, and undoes everything, when the app stops the run (the folder's approval went, an unpair)", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "one changed\n");
        world.write("src/b.txt", "two changed\n");

        const plan = await world.plan();

        world.core.hooks.beforeCopy = () => world.run.abort?.();
        await refused(world, plan, "failed");
        expect(world.core.registered).toHaveLength(0);
    });
});

describe("a folder a move does not carry", () => {
    it("is refused over 5,000 files, over 1 GiB, and for one file over 100 MiB", async () => {
        const many = makeMoveWorld();

        for (let index = 0; index <= 5000; index += 1) {
            writeFileSync(path.join(many.folder, `f${String(index)}.txt`), "x");
        }

        await expect(many.plan()).rejects.toEqual(expect.objectContaining({ phrase: "too_many_changes" }));

        const big = makeMoveWorld();

        writeFileSync(path.join(big.folder, "big.bin"), "");
        truncateSync(path.join(big.folder, "big.bin"), 100 * 1024 * 1024 + 1);
        await expect(big.plan()).rejects.toEqual(expect.objectContaining({ phrase: "too_many_changes" }));

        const heavy = makeMoveWorld();

        for (let index = 0; index < 11; index += 1) {
            writeFileSync(path.join(heavy.folder, `part${String(index)}.bin`), "");
            truncateSync(path.join(heavy.folder, `part${String(index)}.bin`), 100 * 1024 * 1024);
        }

        await expect(heavy.plan()).rejects.toEqual(expect.objectContaining({ phrase: "too_many_changes" }));
    });

    it.each(["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer", "info/sparse-checkout"])("is refused with %s in the repository", async (name) => {
        const world = makeMoveWorld();
        const target = path.join(world.folder, ".git", name);

        mkdirSync(path.dirname(target), { recursive: true });

        if (name.includes("-") && !name.startsWith("info")) {
            mkdirSync(target);
        } else {
            writeFileSync(target, "x");
        }

        await expect(world.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));
    });

    it("is refused in a real merge conflict, a repository whose own settings run programs, and a folder that is no repository or has no commit", async () => {
        const conflict = makeMoveWorld();

        conflict.git("checkout", "-q", "-b", "other");
        conflict.write("a.txt", "other\n");
        conflict.git("commit", "-q", "-am", "other");
        conflict.git("checkout", "-q", "main");
        conflict.write("a.txt", "main\n");
        conflict.git("commit", "-q", "-am", "main");
        expect(() => conflict.git("merge", "other")).toThrow();
        await expect(conflict.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));

        const hooks = makeMoveWorld();

        hooks.git("config", "core.hooksPath", "elsewhere");
        await expect(hooks.plan()).rejects.toEqual(expect.objectContaining({ phrase: "unsafe_state" }));

        const none = makeMoveWorld();

        rmSync(path.join(none.folder, ".git"), { force: true, recursive: true });
        await expect(none.plan()).rejects.toEqual(expect.objectContaining({ phrase: "not_a_repository" }));

        const empty = makeMoveWorld();

        rmSync(path.join(empty.folder, ".git"), { force: true, recursive: true });
        empty.git("init", "-q", "-b", "main");
        await expect(empty.plan()).rejects.toEqual(expect.objectContaining({ phrase: "not_a_repository" }));
    });
});

describe("the answers", () => {
    it("lists at most 200 rows and 16 KiB, what stays and matters first and then the copied files, and says what it left out; the totals count every file", async () => {
        const world = makeMoveWorld();

        for (let index = 0; index < 120; index += 1) {
            world.write(`${"d".repeat(60)}/${String(index).padStart(3, "0")}-${"n".repeat(60)}.txt`, "x\n");
        }

        world.write(".env", "x");

        const plan = await world.plan();

        expect(Buffer.byteLength(JSON.stringify(plan))).toBeLessThanOrEqual(16 * 1024);
        expect(plan.more).toBe(true);
        expect(plan.rows.length).toBeLessThan(120);
        expect(plan.rows[0]).toEqual({ change: "new", fate: "stays", path: ".env", why: "secret" });
        expect(plan.rows.slice(1).every((each) => each.fate === "copied")).toBe(true);
        expect(plan.totals.copied.new).toBe(120);
        expect(plan.totals.stays.new).toBe(1);
        expect(plan.token).toMatch(TOKEN);
    });

    it("carries the terminals and whether the folder has approved hooks, and the same token for the same folder", async () => {
        const world = makeMoveWorld();

        world.write("a.txt", "changed\n");
        world.session.terminals = 2;
        world.session.hooks = true;

        const first = await world.plan();
        const second = await world.plan();

        expect(first).toEqual(second);
        expect([first.terminals, first.hooks]).toEqual([2, true]);
    });

    it("keeps an apply's answer (`keep`) and not a plan's, and turns anything unknown into `failed`", async () => {
        const world = makeMoveWorld();
        const planned = await runMove(world.request("plan"), world.env, Date.now() + 60_000);

        expect(planned.keep).toBeUndefined();

        const { token } = JSON.parse(planned.list) as { token: string };
        const applied = await runMove(world.request("apply", { token, worktree: { id: "0a1b2c3d", prefix: "team/" } }), world.env, Date.now() + 60_000);

        expect(applied.keep).toBe(true);
        expect(JSON.parse(applied.list)).toEqual({ branch: "team/0a1b2c3d", phrase: "ready", totals: expect.any(Object) });

        world.env.core.acpView = () => {
            throw new Error("/home/me/secret/path exploded");
        };

        let failure: unknown;

        try {
            await runMove(world.request("apply", { token, worktree: { id: "2a2b2c2d" } }), world.env, Date.now() + 60_000);
        } catch (error) {
            failure = error;
        }

        expect(failure).toBeInstanceOf(MoveRefused);
        expect((failure as Error).message).not.toContain("secret");
    });

    it("names the refusals the core lists, and the document limits it signs", () => {
        const source = path.join(import.meta.dirname, "../../../../../packages/device-core/src/acp_move.rs");
        const rust = readFileSync(source, "utf8");
        const listed = REFUSAL_LIST.exec(rust)?.[1] ?? "";
        const words = listed
            .split(",")
            .map((word) => word.trim().replaceAll('"', ""))
            .filter((word) => word !== "");

        expect(words).toEqual([...MOVE_REFUSALS]);
        expect(rust).toContain("pub const LIST_MAX_PATHS: usize = 200;");
        expect(rust).toContain("pub const LIST_MAX_BYTES: usize = 16 * 1024;");
    });
});
