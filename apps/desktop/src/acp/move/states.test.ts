/**
 * What a move does with each state a folder can be in, against real git in temp folders: for each row the worktree must hold byte for byte and mode for
 * mode what the folder holds (or, for a file that stays, what the last commit does), and the folder, its index, its refs (but the new branch) and its objects
 * must be exactly as they were. The file steps are the plain-`fs` stand-in of the core's (`testing/move-core.ts`); the real writer has its own tests in Rust.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { MoveWorld } from "../testing/move-world";
import { git, hasBranch, makeMoveWorld, useMoveHome } from "../testing/move-world";
import type { MovePlan } from "./types";

useMoveHome();

/** What a path in the worktree must be. */
interface Want {
    absent?: true;
    bytes?: Buffer;
    dir?: true;
    link?: string;
    mode?: number;
    text?: string;
}

interface Row {
    name: string;
    /** What the plan says. */
    plan?: (plan: MovePlan) => void;
    /** `false` where the platform cannot make the state. */
    runs?: boolean;
    /** Makes the folder's state (and may commit). */
    setup: (world: MoveWorld) => void;
    want: Record<string, Want>;
}

// eslint-disable-next-line no-bitwise -- permission bits are masked out of the mode
const permissionsOf = (found: ReturnType<typeof lstatSync> | undefined): number => Number(found?.mode ?? 0) & 0o777;

const commit = (world: MoveWorld, message = "more"): void => {
    world.git("add", "-A");
    world.git("commit", "-q", "-m", message);
};

const row = (plan: MovePlan, text: string): MovePlan["rows"][number] | undefined => plan.rows.find((candidate) => candidate.path === text);

const lookAt = (target: string): ReturnType<typeof lstatSync> | undefined => {
    try {
        return lstatSync(target);
    } catch {
        return undefined;
    }
};

/** What is in the worktree at `target`, held to what the row wants of a file. */
const expectFile = (relative: string, target: string, found: ReturnType<typeof lstatSync> | undefined, wanted: Want): void => {
    expect(found?.isFile(), `${relative} is a file`).toBe(true);

    if (wanted.text !== undefined) {
        expect(readFileSync(target, "utf8"), relative).toBe(wanted.text);
    }

    if (wanted.bytes !== undefined) {
        expect(readFileSync(target).equals(wanted.bytes), `${relative} byte for byte`).toBe(true);
    }

    if (wanted.mode !== undefined) {
        expect(permissionsOf(found), `${relative} mode`).toBe(wanted.mode);
    }
};

const check = (world: MoveWorld, want: Record<string, Want>): void => {
    for (const [relative, wanted] of Object.entries(want)) {
        const target = path.join(world.worktreeAt(), relative);
        const found = lookAt(target);

        if (wanted.absent === true) {
            expect(found, `${relative} is absent`).toBeUndefined();
        } else if (wanted.link !== undefined) {
            expect(found?.isSymbolicLink(), `${relative} is a link`).toBe(true);
            expect(readlinkSync(target), relative).toBe(wanted.link);
        } else if (wanted.dir === true) {
            expect(found?.isDirectory(), `${relative} is a folder`).toBe(true);
        } else {
            expectFile(relative, target, found, wanted);
        }
    }
};

const rows: Row[] = [
    { name: "changed", plan: (plan) => expect(row(plan, "a.txt")).toEqual({ change: "changed", fate: "copied", path: "a.txt" }), setup: (world) => world.write("a.txt", "ONE\n"), want: { "a.txt": { text: "ONE\n" } } },
    {
        name: "staged",
        setup: (world) => {
            world.write("src/b.txt", "TWO\n");
            world.git("add", "src/b.txt");
        },
        want: { "src/b.txt": { text: "TWO\n" } },
    },
    {
        name: "staged, then changed again",
        setup: (world) => {
            world.write("src/b.txt", "first\n");
            world.git("add", "src/b.txt");
            world.write("src/b.txt", "second\n");
        },
        want: { "src/b.txt": { text: "second\n" } },
    },
    {
        name: "staged, then deleted",
        plan: (plan) => expect(plan.rows).toEqual([]),
        setup: (world) => {
            world.write("n.txt", "new\n");
            world.git("add", "n.txt");
            world.remove("n.txt");
        },
        want: { "n.txt": { absent: true } },
    },
    { name: "deleted", plan: (plan) => expect(row(plan, "gone.txt")).toEqual({ change: "deleted", fate: "copied", path: "gone.txt" }), setup: (world) => world.remove("gone.txt"), want: { "a.txt": { text: "one\n" }, "gone.txt": { absent: true } } },
    {
        name: "renamed",
        setup: (world) => world.git("mv", "a.txt", "moved.txt"),
        want: { "a.txt": { absent: true }, "moved.txt": { text: "one\n" } },
    },
    {
        name: "mode change",
        setup: (world) => {
            chmodSync(path.join(world.folder, "a.txt"), 0o755);
        },
        want: { "a.txt": { mode: 0o755, text: "one\n" } },
    },
    {
        name: "a link, changed, and a new one",
        setup: (world) => {
            symlinkSync("a.txt", path.join(world.folder, "lnk"));
            commit(world);
            world.remove("lnk");
            symlinkSync("src/b.txt", path.join(world.folder, "lnk"));
            symlinkSync("docs/c.md", path.join(world.folder, "newlink"));
        },
        want: { lnk: { link: "src/b.txt" }, newlink: { link: "docs/c.md" } },
    },
    {
        name: "a dangling link",
        setup: (world) => symlinkSync("/nowhere/at/all", path.join(world.folder, "dangling")),
        want: { dangling: { link: "/nowhere/at/all" } },
    },
    {
        name: "a folder replaced by a link",
        setup: (world) => {
            world.remove("dir");
            symlinkSync("src", path.join(world.folder, "dir"));
        },
        want: { dir: { link: "src" } },
    },
    {
        name: "a file replaced by a folder",
        setup: (world) => {
            world.remove("a.txt");
            world.write("a.txt/inner.txt", "inner\n");
        },
        want: { "a.txt": { dir: true }, "a.txt/inner.txt": { text: "inner\n" } },
    },
    {
        name: "a folder replaced by a file",
        setup: (world) => {
            world.remove("dir");
            world.write("dir", "now a file\n");
        },
        want: { dir: { text: "now a file\n" }, "dir/x.txt": { absent: true } },
    },
    {
        name: "untracked files in new folders",
        setup: (world) => world.write("n1/n2/n3/f.txt", "deep\n"),
        want: { "n1/n2/n3/f.txt": { text: "deep\n" } },
    },
    {
        name: "names with spaces, a newline, quotes and non-ASCII",
        setup: (world) => {
            world.write("with space.txt", "1");
            world.write("line\nbreak.txt", "2");
            world.write("q\"uote'.txt", "3");
            world.write("ünï©ødé.txt", "4");
            world.write("-dash.txt", "5");
            world.write("a b/c d.txt", "6");
        },
        want: { "-dash.txt": { text: "5" }, "a b/c d.txt": { text: "6" }, "line\nbreak.txt": { text: "2" }, "q\"uote'.txt": { text: "3" }, "ünï©ødé.txt": { text: "4" }, "with space.txt": { text: "1" } },
    },
    {
        name: "a name that is not UTF-8",
        plan: (plan) => {
            expect(plan.unnamed).toBe(1);
            expect(plan.totals.stays.new).toBe(1);
            expect(plan.rows.map((each) => each.path)).toEqual(["fine.txt"]);
        },
        // MacOS makes no file with such a name. By platform, so CI never skips it.
        runs: process.platform !== "darwin",
        setup: (world) => {
            writeFileSync(Buffer.concat([Buffer.from(`${world.folder}/bad`), Buffer.from([0xff, 0xfe]), Buffer.from(".txt")]), "x");
            world.write("fine.txt", "fine\n");
        },
        want: { "fine.txt": { text: "fine\n" } },
    },
    {
        name: "core.autocrlf true",
        setup: (world) => {
            world.git("config", "core.autocrlf", "true");
            world.write("a.txt", "ONE\r\nTWO\r\n");
        },
        want: { "a.txt": { bytes: Buffer.from("ONE\r\nTWO\r\n") } },
    },
    {
        name: "core.autocrlf input with .gitattributes",
        setup: (world) => {
            world.write(".gitattributes", "*.txt text eol=crlf\n");
            commit(world);
            world.git("config", "core.autocrlf", "input");
            world.write("a.txt", "ONE\r\nTWO\n");
        },
        want: { "a.txt": { bytes: Buffer.from("ONE\r\nTWO\n") } },
    },
    {
        name: "core.safecrlf true",
        setup: (world) => {
            world.git("config", "core.autocrlf", "true");
            world.git("config", "core.safecrlf", "true");
            world.write("a.txt", "x\r\ny\nz\r\n");
        },
        want: { "a.txt": { bytes: Buffer.from("x\r\ny\nz\r\n") } },
    },
    {
        name: "ident",
        setup: (world) => {
            world.write(".gitattributes", "*.id ident\n");
            world.write("t.id", "$Id$\n");
            commit(world);
            world.write("t.id", "changed $Id: 0123456789abcdef$ edit\n");
        },
        want: { "t.id": { text: "changed $Id: 0123456789abcdef$ edit\n" } },
    },
    {
        name: "intent-to-add",
        setup: (world) => {
            world.write("new.txt", "added later\n");
            world.git("add", "-N", "new.txt");
        },
        want: { "new.txt": { text: "added later\n" } },
    },
    {
        name: "a force-added ignored file, and an ignored one",
        plan: (plan) => expect(row(plan, "y.log")).toEqual({ change: "new", fate: "stays", path: "y.log", why: "ignored" }),
        setup: (world) => {
            world.write(".gitignore", "*.log\n");
            world.write("x.log", "tracked\n");
            world.git("add", "-A");
            world.git("add", "-f", "x.log");
            world.git("commit", "-q", "-m", "ignore");
            world.write("x.log", "tracked and changed\n");
            world.write("y.log", "ignored\n");
        },
        want: { "x.log": { text: "tracked and changed\n" }, "y.log": { absent: true } },
    },
    {
        name: "assume-unchanged",
        plan: (plan) => expect(row(plan, "a.txt")).toEqual({ change: "changed", fate: "stays", path: "a.txt", why: "hidden" }),
        setup: (world) => {
            world.git("update-index", "--assume-unchanged", "a.txt");
            world.write("a.txt", "edited behind git's back\n");
        },
        want: { "a.txt": { text: "one\n" } },
    },
    {
        name: "skip-worktree",
        plan: (plan) => expect(row(plan, "src/b.txt")?.why).toBe("hidden"),
        setup: (world) => {
            world.git("update-index", "--skip-worktree", "src/b.txt");
            world.write("src/b.txt", "edited behind git's back\n");
        },
        want: { "src/b.txt": { text: "two\n" } },
    },
    {
        name: "a nested repository, with a commit and without",
        plan: (plan) => {
            expect(row(plan, "nested1")?.why).toBe("nested_repository");
            expect(row(plan, "nested2")?.why).toBe("nested_repository");
        },
        setup: (world) => {
            for (const name of ["nested1", "nested2"]) {
                mkdirSync(path.join(world.folder, name));
                git(path.join(world.folder, name), "init", "-q", "-b", "main");
                world.write(`${name}/f.txt`, "inner\n");
            }

            git(path.join(world.folder, "nested2"), "-c", "user.name=T", "-c", "user.email=t@example.com", "add", "-A");
            git(path.join(world.folder, "nested2"), "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "inner");
        },
        want: { nested1: { absent: true }, nested2: { absent: true } },
    },
    {
        name: "a submodule",
        setup: (world) => {
            const source = path.join(world.parent, "subsrc");

            mkdirSync(source);
            git(source, "init", "-q", "-b", "main");
            writeFileSync(path.join(source, "s.txt"), "s\n");
            git(source, "add", "-A");
            git(source, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "sub");
            world.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
            commit(world, "add the submodule");
            world.write("sub/untracked.txt", "inside the submodule\n");
            world.write("sub/s.txt", "changed inside\n");
            world.write("outside.txt", "outside\n");
        },
        want: { "outside.txt": { text: "outside\n" }, "sub/untracked.txt": { absent: true } },
    },
    {
        name: "a file readable by its owner only",
        setup: (world) => world.write("private.txt", "mine\n", 0o600),
        want: { "private.txt": { mode: 0o600, text: "mine\n" } },
    },
    {
        name: "credential files: ignored, untracked and tracked",
        plan: (plan) => {
            expect(row(plan, ".npmrc")).toEqual({ change: "changed", fate: "stays", path: ".npmrc", why: "secret" });
            expect(row(plan, "deploy/.env")?.why).toBe("secret");
            expect(row(plan, ".env")?.why).toBe("secret");
            expect(JSON.stringify(plan)).not.toContain("authToken");
        },
        setup: (world) => {
            world.write(".gitignore", "/.env\n");
            world.write(".npmrc", "registry=a\n");
            commit(world);
            world.write(".env", "TOKEN=1\n");
            world.write("deploy/.env", "TOKEN=2\n");
            world.write(".npmrc", "//registry:_authToken=secret\n");
            world.write("keys/server.pem", "pem\n");
            world.write("plain.txt", "plain\n");
        },
        want: { ".env": { absent: true }, ".npmrc": { text: "registry=a\n" }, "deploy/.env": { absent: true }, "keys/server.pem": { absent: true }, "plain.txt": { text: "plain\n" } },
    },
    {
        name: "a credential file git is told not to report, edited",
        plan: (plan) => {
            expect(row(plan, ".npmrc")).toEqual({ change: "changed", fate: "stays", path: ".npmrc", why: "secret" });
            expect(JSON.stringify(plan)).not.toContain("authToken");
        },
        setup: (world) => {
            world.write(".npmrc", "registry=a\n");
            commit(world);
            world.git("update-index", "--skip-worktree", ".npmrc");
            world.write(".npmrc", "//registry:_authToken=secret\n");
            world.write("plain.txt", "plain\n");
        },
        want: { ".npmrc": { text: "registry=a\n" }, "plain.txt": { text: "plain\n" } },
    },
    {
        name: "a hard link",
        plan: (plan) => {
            expect(row(plan, "a.txt")?.why).toBe("hard_linked");
            expect(row(plan, "hard.txt")?.why).toBe("hard_linked");
        },
        setup: (world) => {
            linkSync(path.join(world.folder, "a.txt"), path.join(world.folder, "hard.txt"));
            world.write("a.txt", "changed through the link\n");
            world.write("other.txt", "other\n");
        },
        want: { "a.txt": { text: "one\n" }, "hard.txt": { absent: true }, "other.txt": { text: "other\n" } },
    },
    {
        name: "a pipe",
        setup: (world) => {
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- a system tool, run in a temp folder of the test
            execFileSync("mkfifo", [path.join(world.folder, "pipe")]);
            world.write("beside.txt", "beside\n");
        },
        want: { "beside.txt": { text: "beside\n" }, pipe: { absent: true } },
    },
    {
        name: "no change at all",
        plan: (plan) => {
            expect(plan.rows).toEqual([]);
            expect(plan.totals).toEqual({ copied: { changed: 0, deleted: 0, new: 0 }, stays: { changed: 0, deleted: 0, new: 0 } });
        },
        setup: () => undefined,
        want: { "a.txt": { text: "one\n" }, "run.sh": { mode: 0o755 } },
    },
];

describe("what the worktree holds after a move, for each state of the folder", () => {
    it.each(rows.filter((each) => each.runs !== false).map((each) => [each.name, each] as const))("%s", async (_name, each) => {
        const world = makeMoveWorld();

        each.setup(world);

        const before = world.snapshot();
        const plan = await world.plan();

        each.plan?.(plan);

        // What the core's signed document holds every row to: a copied path is no credential name, and a stay is called `secret` exactly when it is one.
        for (const entry of plan.rows) {
            expect(world.env.isSecret(entry.path), `${entry.path} is judged as the core judges it`).toBe(entry.fate === "stays" && entry.why === "secret");
        }

        const ready = await world.apply(plan);

        expect(ready.phrase).toBe("ready");
        expect(ready.totals).toEqual(plan.totals);
        expect(hasBranch(world, ready.branch)).toBe(true);
        expect(world.core.registered.map((entry) => entry.branch)).toEqual([ready.branch]);
        check(world, each.want);
        // The folder keeps everything: its files, index, refs (but the new branch) and objects.
        expect(world.snapshot()).toBe(before);
        expect(world.session.held).toBe(1);
        expect(world.session.released).toBe(1);
        expect(world.run.ended).toBe(world.run.began);
        // Nothing but the worktree's own `.git` file and the tree is left in the container.
        expect(readdirSync(path.join(world.parent, "repo.neore-worktrees"))).toEqual(["0a1b2c3d"]);
    });
});
