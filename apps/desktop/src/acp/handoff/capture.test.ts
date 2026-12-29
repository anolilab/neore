/**
 * A handoff's plan and capture against real git in temp folders, with a bare repository of the test's own as the remote. What must hold: nothing goes out
 * before the confirmed token, the folder, its index, `HEAD` and every other ref are never written, and no file with a credential's name or a secret in
 * it is ever in a pushed commit.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Git } from "../commit";
import { TIMED_OUT } from "../commit";
import type { HandoffWorld } from "../testing/handoff-world";
import { HANDOFF_BRANCH, HANDOFF_ID, interrupted, KEY, makeHandoffWorld, markingHook, REMOTE, unheardPush } from "../testing/handoff-world";
import { git, useMoveHome } from "../testing/move-world";
import { folderKey } from "../worktree-locks";
import { runHandoff } from "./answer";
import type { HandoffEnvironment } from "./environment";
import { sealOf } from "./repo-key";
import type { HandoffCaptured, HandoffPlan, HandoffRequest } from "./types";
import { HANDOFF_REFUSALS } from "./types";

const { home } = useMoveHome();

afterEach(() => {
    rmSync(path.join(home(), ".gitconfig"), { force: true });
});

/** Assembled here, so this file holds nothing the detector (or a push protection) would stop at. */
const TOKEN = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");

const run = async (world: HandoffWorld, request: HandoffRequest, expiresAt = Date.now() + 10 * 60_000): Promise<unknown> => {
    const answer = await runHandoff(request, world.handoff, expiresAt);

    return JSON.parse(answer.list);
};
const plan = async (world: HandoffWorld, extra?: Partial<HandoffRequest>): Promise<HandoffPlan> =>
    (await run(world, world.requestOf("plan", extra))) as HandoffPlan;
const capture = async (world: HandoffWorld, token: string, extra?: Partial<HandoffRequest>): Promise<HandoffCaptured> =>
    (await run(world, world.requestOf("capture", { handoffId: HANDOFF_ID, token, ...extra }))) as HandoffCaptured;

const pushed = (world: HandoffWorld): string[] =>
    git(world.bare, "for-each-ref", "--format=%(refname)")
        .split("\n")
        .filter((line) => line !== "");
const filesPushed = (world: HandoffWorld, range = HANDOFF_BRANCH): string[] =>
    git(world.bare, "ls-tree", "-r", "--name-only", range)
        .split("\n")
        .filter((line) => line !== "");
const REFUSALS_DECLARATION = /pub const REFUSALS: \[&str; \d+\] = \[([^\]]*)\]/u;
const WORD = /"([a-z_]+)"/gu;
const ARMOR_LINE = /.{1,64}/gu;
const EXECUTABLE = /^100755 /u;
const whyOf = (list: HandoffPlan, name: string): string | undefined => list.rows.find((row) => row.path === name)?.why;

it("refuses with the words the core and the backend know", () => {
    const source = readFileSync(path.resolve(import.meta.dirname, "../../../../../packages/device-core/src/acp_handoff.rs"), "utf8");
    const declared = REFUSALS_DECLARATION.exec(source)?.[1] ?? "";

    expect(Array.from(declared.matchAll(WORD), (match) => match[1])).toStrictEqual([...HANDOFF_REFUSALS]);
});

describe("a plan", () => {
    it("lists what would go and why the rest stays, and writes and sends nothing", async () => {
        const world = makeHandoffWorld();

        world.write(".gitignore", "ignored.log\n");
        world.write("a.txt", "changed\n");
        world.write("new.txt", "new\n");
        world.write("ignored.log", "noise\n");
        world.write(".env", "PLAIN=1\n");
        world.write("config.txt", `key ${TOKEN}\n`);
        world.write("big.bin", Buffer.alloc(5 * 1024 * 1024 + 1));
        world.remove("gone.txt");
        symlinkSync("a.txt", path.join(world.folder, "link"));
        linkSync(path.join(world.folder, "a.txt"), path.join(world.parent, "second-name"));
        mkdirSync(path.join(world.folder, "inner"));
        git(path.join(world.folder, "inner"), "init", "-q");
        writeFileSync(path.join(world.folder, "inner", "x"), "x");

        const before = world.snapshot();
        const list = await plan(world);

        expect(list.rows.filter((row) => row.fate === "copied")).toStrictEqual([
            { change: "new", fate: "copied", path: ".gitignore" },
            { change: "deleted", fate: "copied", path: "gone.txt" },
            { change: "new", fate: "copied", path: "link" },
            { change: "new", fate: "copied", path: "new.txt" },
        ]);
        expect(whyOf(list, ".env")).toBe("secret");
        expect(whyOf(list, "config.txt")).toBe("looks_secret");
        expect(whyOf(list, "big.bin")).toBe("too_large");
        expect(whyOf(list, "ignored.log")).toBe("ignored");
        expect(whyOf(list, "a.txt")).toBe("hard_linked");
        expect(whyOf(list, "inner")).toBe("nested_repository");
        expect(list).toMatchObject({ commits: 0, more: false, phrase: "planned", unnamed: 0 });
        expect(world.snapshot()).toBe(before);
        // Asked once what it has, and sent nothing.
        expect(world.remoteSteps.map((step) => step.slice(-6))).toStrictEqual([["ls-remote", "--heads", "--tags", "--refs", "--", REMOTE]]);
        expect(readdirSync(world.scratch)).toStrictEqual([]);
    });

    it("says there is nothing to carry for a clean folder the remote knows, and a capture of it is refused", async () => {
        const world = makeHandoffWorld();
        const list = await plan(world);

        expect(list).toMatchObject({ commits: 0, rows: [], totals: { copied: { changed: 0, deleted: 0, new: 0 } } });
        await expect(capture(world, list.token)).rejects.toThrow("nothing_to_carry");
        expect(world.pushes()).toStrictEqual([]);
    });

    it("counts a file that was staged and put back as no change", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "staged\n");
        world.git("add", "a.txt");
        world.write("a.txt", "one\n");

        const { rows } = await plan(world);

        expect(rows).toStrictEqual([]);
    });
});

describe("a capture", () => {
    it("pushes one branch with the work and the local commits, and leaves the repository exactly as it was", async () => {
        const world = makeHandoffWorld();
        const hooks = ["pre-commit", "commit-msg", "post-commit", "pre-push", "reference-transaction", "post-index-change"].map((name) =>
            markingHook(world, name),
        );

        world.write("local.txt", "committed here\n");
        world.git("-c", "core.hooksPath=/dev/null", "add", "local.txt");
        world.git("-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "local work");
        world.write("a.txt", "changed\n");
        world.write("src/b.txt", "staged\n");
        world.git("-c", "core.hooksPath=/dev/null", "add", "src/b.txt");
        world.write("src/b.txt", "changed after staging\n");
        world.write("tool.sh", "#!/bin/sh\n", 0o755);
        world.write(".env", "PLAIN=1\n");
        world.write("config.txt", `key ${TOKEN}\n`);
        world.remove("dir/x.txt");

        const list = await plan(world);
        const before = world.snapshot();
        const head = world.git("rev-parse", "HEAD").trim();
        const answer = await capture(world, list.token);

        expect(list.commits).toBe(1);
        expect(answer).toStrictEqual({
            commits: 1,
            phrase: "captured",
            seal: sealOf(KEY, git(world.bare, "rev-parse", HANDOFF_BRANCH).trim()),
            totals: list.totals,
        });

        // On the remote: this one branch beside what was there, holding the work as the folder has it.
        expect(pushed(world)).toStrictEqual(["refs/heads/main", `refs/heads/${HANDOFF_BRANCH}`]);
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:src/b.txt`)).toBe("changed after staging\n");
        expect(git(world.bare, "ls-tree", HANDOFF_BRANCH, "tool.sh")).toMatch(EXECUTABLE);
        expect(filesPushed(world)).toStrictEqual(["a.txt", "dir/y.txt", "docs/c.md", "gone.txt", "local.txt", "run.sh", "src/b.txt", "tool.sh"]);
        // The commits shown are the commits that went, besides the snapshot.
        expect(git(world.bare, "rev-list", "--count", HANDOFF_BRANCH, "--not", "main").trim()).toBe("2");
        expect(git(world.bare, "rev-parse", `${HANDOFF_BRANCH}^`).trim()).toBe(head);

        // Here: nothing, not even an object.
        expect(world.snapshot()).toBe(before);
        expect(hooks.filter((marker) => existsSync(marker))).toStrictEqual([]);
        expect(readdirSync(world.scratch)).toStrictEqual([]);

        // One push, to the checked address and that ref alone, never forced and with no other protocol.
        expect(world.pushes()).toHaveLength(1);
        expect(world.pushes()[0]?.slice(-3)).toStrictEqual([
            "--",
            REMOTE,
            `${git(world.bare, "rev-parse", HANDOFF_BRANCH).trim()}:refs/heads/${HANDOFF_BRANCH}`,
        ]);
        expect(world.pushes()[0]).toContain("protocol.allow=never");
        expect(world.pushes()[0]).not.toContain("--force");
        expect({ held: world.session.held, released: world.session.released }).toStrictEqual({ held: 1, released: 1 });
    });

    it("sends nothing for a token that is not the folder's as it stands", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "confirmed\n");

        const { token } = await plan(world);

        world.write("a.txt", "changed since\n");

        await expect(capture(world, token)).rejects.toThrow("changed_since");
        await expect(capture(world, "0".repeat(64))).rejects.toThrow("changed_since");
        await expect(run(world, world.requestOf("capture", { handoffId: HANDOFF_ID }))).rejects.toThrow("failed");
        expect(world.pushes()).toStrictEqual([]);
        expect(world.git("branch", "--list", "neore/*")).toBe("");
    });

    it("does not go stale over an ignored file, and does over a new commit or another remote", async () => {
        const world = makeHandoffWorld();

        world.write(".gitignore", "*.log\n");
        world.write("a.txt", "changed\n");

        const { token } = await plan(world);

        world.write("noise.log", "more\n");
        await expect(capture(world, token)).resolves.toMatchObject({ phrase: "captured" });

        world.git("commit", "-q", "--allow-empty", "-m", "one more");
        await expect(capture(world, token, { handoffId: "55667788" })).rejects.toThrow("changed_since");
    });

    it("pushes the last commit itself when only local commits are missing on the remote", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "committed\n");
        world.git("commit", "-q", "-am", "local");

        const list = await plan(world);

        expect(list).toMatchObject({ commits: 1, rows: [] });
        await capture(world, list.token);
        expect(git(world.bare, "rev-parse", HANDOFF_BRANCH)).toBe(world.git("rev-parse", "HEAD"));
    });

    it("works from a detached HEAD, and for someone whose git knows no name for them", async () => {
        const world = makeHandoffWorld();

        world.git("checkout", "-q", "--detach");
        world.git("config", "--unset", "user.email");
        world.write("a.txt", "changed\n");

        const { token } = await plan(world);

        await capture(world, token);
        expect(git(world.bare, "log", "-1", "--format=%an <%ae>", HANDOFF_BRANCH).trim()).toBe("Neore <handoff@neore.invalid>");
        expect(() => world.git("symbolic-ref", "-q", "HEAD")).toThrow();
    });

    it("works in a clone with a cut history", async () => {
        const world = makeHandoffWorld();
        const shallow = path.join(world.parent, "shallow");

        world.git("commit", "-q", "--allow-empty", "-m", "second");
        world.git("push", "-q", world.bare, "main");
        git(world.parent, "clone", "-q", "--depth", "1", `file://${world.bare}`, shallow);
        git(shallow, "config", "remote.origin.url", REMOTE);
        writeFileSync(path.join(shallow, "a.txt"), "changed\n");

        const { commits, token } = await plan(world, { folderPath: shallow });

        expect(commits).toBe(0);
        await capture(world, token, { folderPath: shallow });
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:a.txt`)).toBe("changed\n");
    });

    it("carries the work of a session's own worktree, not the folder's", async () => {
        const world = makeHandoffWorld();
        const linked = path.join(world.parent, "repo.neore-worktrees", "0a1b2c3d");

        world.git("worktree", "add", "-q", "-b", "neore/0a1b2c3d", linked);
        world.write("a.txt", "the folder's own\n");
        writeFileSync(path.join(linked, "src", "b.txt"), "the worktree's\n");

        const extra = { worktree: { id: "0a1b2c3d", path: linked } };
        const list = await plan(world, extra);

        expect(list.rows).toStrictEqual([{ change: "changed", fate: "copied", path: "src/b.txt" }]);
        await capture(world, list.token, extra);
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:a.txt`)).toBe("one\n");
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:src/b.txt`)).toBe("the worktree's\n");
    });

    it("keeps no record of a push the remote rejected", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);

        writeFileSync(path.join(world.bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

        await expect(capture(world, token)).rejects.toThrow("push_failed");
        expect(readdirSync(world.handoff.pushes)).toStrictEqual([]);
        expect(pushed(world)).toStrictEqual(["refs/heads/main"]);
        expect(world.session.released).toBe(1);
    });

    it("never writes over a branch of the same name", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);

        git(world.bare, "branch", HANDOFF_BRANCH, "main");

        await expect(capture(world, token)).rejects.toThrow("push_failed");
        expect(git(world.bare, "rev-parse", HANDOFF_BRANCH)).toBe(git(world.bare, "rev-parse", "main"));
    });

    it("does not hold the folder's lock while it talks to the remote or judges files, and looks at the files once more under it", async () => {
        const world = makeHandoffWorld();
        const lock = folderKey("folder-1");
        const talks: boolean[] = [];

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env: HandoffEnvironment = {
            ...world.handoff,
            git: async (args, options) => {
                if (["ls-remote", "push"].some((step) => args.includes(step))) {
                    talks.push(world.env.locks.isHeld(lock));
                }

                return await (world.handoff.git as Git)(args, options);
            },
        };

        await runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000);
        expect(talks).toStrictEqual([false, false, false]);

        // Saved again after the first look, while the remote was asked.
        const second = await plan(world);
        const late = interrupted(world, "ls-remote", () => world.write("a.txt", "saved meanwhile\n"));

        await expect(runHandoff(world.requestOf("capture", { handoffId: "55667788", token: second.token }), late, Date.now() + 600_000)).rejects.toThrow("changed_since");
        expect(world.pushes()).toHaveLength(1);
    });
});

describe("what a push would publish beside the snapshot", () => {
    const committed = (world: HandoffWorld, name: string, content: Buffer | string): void => {
        world.write(name, content);
        world.git("add", "-f", name);
        world.git("commit", "-q", "-m", `add ${name}`);
    };

    it.each([
        ["a credential's name in a local commit", (world: HandoffWorld) => committed(world, ".env", "PLAIN=1\n"), "secret_in_commits"],
        [
            "a credential a later commit took out again",
            (world: HandoffWorld) => {
                committed(world, "deploy/id_rsa", "x\n");
                world.git("rm", "-q", "deploy/id_rsa");
                world.git("commit", "-q", "-m", "take it out");
            },
            "secret_in_commits",
        ],
        ["a secret in a file of a local commit", (world: HandoffWorld) => committed(world, "notes.txt", `key ${TOKEN}\n`), "secret_in_commits"],
        [
            "a secret in a file of the first commit of all",
            (world: HandoffWorld) => {
                world.git("checkout", "-q", "--orphan", "fresh");
                committed(world, "notes.bin", Buffer.concat([Buffer.alloc(64), Buffer.from(`key ${TOKEN}\n`)]));
            },
            "secret_in_commits",
        ],
        ["a secret in a commit's message", (world: HandoffWorld) => world.git("commit", "-q", "--allow-empty", "-m", `use ${TOKEN}`), "secret_in_commits"],
        [
            "a secret in a commit's author",
            (world: HandoffWorld) => world.git("commit", "-q", "--allow-empty", "-m", "x", `--author=${TOKEN} <a@example.com>`),
            "secret_in_commits",
        ],
        [
            "commits a tracking ref wrongly says the remote has",
            (world: HandoffWorld) => {
                committed(world, ".env", "PLAIN=1\n");
                world.git("update-ref", "refs/remotes/origin/forged", "HEAD");
            },
            "secret_in_commits",
        ],
        [
            "a credential's name when the person's git shows signatures",
            (world: HandoffWorld) => {
                const program = path.join(world.parent, "gpg");

                writeFileSync(program, "#!/bin/sh\necho 'gpg: no such key' >&2\nexit 1\n", { mode: 0o755 });
                writeFileSync(path.join(home(), ".gitconfig"), `[log]\n\tshowSignature = true\n\tshowRoot = false\n[gpg]\n\tprogram = ${program}\n`);
                committed(world, "id_rsa", "x\n");

                const signed = world
                    .git("cat-file", "commit", "HEAD")
                    .replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n");

                writeFileSync(path.join(world.parent, "signed"), signed);
                world.git("reset", "-q", "--soft", world.git("hash-object", "-w", "-t", "commit", path.join(world.parent, "signed")).trim());
            },
            "secret_in_commits",
        ],
        [
            "a file of a local commit that is too large to judge",
            (world: HandoffWorld) => committed(world, "film.bin", Buffer.alloc(5 * 1024 * 1024 + 1)),
            "large_in_commits",
        ],
        [
            "a large file storage pointer in a local commit",
            (world: HandoffWorld) => committed(world, "film.bin", "version https://git-lfs.github.com/spec/v1\noid sha256:00\nsize 1\n"),
            "large_in_commits",
        ],
    ])("refuses %s, at the plan", async (_name, setup, phrase) => {
        const world = makeHandoffWorld();

        setup(world);

        await expect(plan(world)).rejects.toThrow(phrase);
        expect(world.pushes()).toStrictEqual([]);
    });

    /** Commits with this signature in the header git keeps one in. */
    const signedWith = (world: HandoffWorld, signature: ReadonlyArray<string>): void => {
        world.git("commit", "-q", "--allow-empty", "-m", "signed");
        writeFileSync(path.join(world.parent, "signed"), world.git("cat-file", "commit", "HEAD").replace("\n\n", () => `\ngpgsig ${signature.join("\n ")}\n\n`));
        world.git("reset", "-q", "--soft", world.git("hash-object", "-w", "-t", "commit", path.join(world.parent, "signed")).trim());
    };
    const pgp = (lines: ReadonlyArray<string>, comment = "Comment: made by hand"): string[] => [
        "-----BEGIN PGP SIGNATURE-----",
        comment,
        "",
        ...lines,
        "-----END PGP SIGNATURE-----",
    ];
    /** An OpenPGP signature packet with this in it, as armor writes it. */
    const packet = (...parts: Buffer[]): string[] => {
        const content = Buffer.concat([Buffer.from([4]), ...parts]);

        return Buffer.concat([Buffer.from([0xc2, 0xff, 0, 0, 0, content.length]), content]).toString("base64").match(ARMOR_LINE) as string[];
    };
    const noise = createHash("sha512").update("a signature").digest();
    const noisyLine = noise.toString("base64").slice(0, 64);

    it("takes a commit's own signature for no secret, and still reads what else is in its header", async () => {
        const world = makeHandoffWorld();
        const key = path.join(world.parent, "key");

        // eslint-disable-next-line sonarjs/no-os-command-from-path -- a key of the test's own
        execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
        world.git("-c", "gpg.format=ssh", "-c", `user.signingkey=${key}`, "commit", "-q", "-S", "--allow-empty", "-m", "signed for real");
        expect(world.git("cat-file", "commit", "HEAD")).toContain("BEGIN SSH SIGNATURE");
        signedWith(world, pgp(packet(noise)));
        await expect(plan(world)).resolves.toMatchObject({ commits: 2 });
        signedWith(world, pgp(packet(noise), `Comment: ${TOKEN}`));
        await expect(plan(world)).rejects.toThrow("secret_in_commits");
    });

    const AWS = ["AKIA", "IOSFODNN7EXAMPL3"].join("");

    it.each([
        ["text in its place", [AWS, noisyLine]],
        ["random text that decodes to none", [noisyLine]],
        ["a token inside a real one", packet(Buffer.from(` ${TOKEN} `), noise)],
    ])("is not fooled by %s", async (_name, lines) => {
        const world = makeHandoffWorld();

        signedWith(world, pgp(lines));
        await expect(plan(world)).rejects.toThrow("secret_in_commits");
    });

    it("counts by what the remote answers: commits a tracking ref does not know of are the remote's, and one that went away there is confirmed again", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "committed\n");
        world.git("commit", "-q", "-am", "local");
        world.git("push", "-q", world.bare, "HEAD:refs/heads/feature");
        world.write("a.txt", "changed\n");

        const { commits, token } = await plan(world);

        expect(commits).toBe(0);
        git(world.bare, "update-ref", "-d", "refs/heads/feature");
        await expect(capture(world, token)).rejects.toThrow("changed_since");
        expect(world.pushes()).toStrictEqual([]);
        await expect(plan(world)).resolves.toMatchObject({ commits: 1 });
    });

    /** Somebody else pushes to the remote, and nothing here fetches it. */
    const mateMoves = (world: HandoffWorld, content: Buffer | string = "theirs\n"): void => {
        const mate = world.otherClone("mate");

        // Random bytes do not compress, and trying takes most of the test's time.
        git(mate, "config", "core.compression", "0");
        writeFileSync(path.join(mate, "theirs.bin"), content);
        git(mate, "add", "theirs.bin");
        git(mate, "-c", "user.name=m", "-c", "user.email=m@example.com", "commit", "-q", "-m", "theirs");
        git(mate, "push", "-q", world.served, "HEAD:main");
    };

    it.each([
        ["leaves files out on request", true],
        ["sends whole commits only", false],
    ])("lists only the commits the remote does not have after somebody else pushed, with a server that %s", async (_name, filters) => {
        const world = makeHandoffWorld();

        // An old secret that the remote has already: only a list that is too long would find it.
        committed(world, "old.txt", `key ${TOKEN}\n`);
        world.git("push", "-q", world.bare, "main");
        committed(world, "local.txt", "mine\n");
        git(world.bare, "config", "uploadpack.allowFilter", String(filters));

        const { token } = await plan(world);
        const before = world.snapshot();

        mateMoves(world);

        // The same list, so what was confirmed before still stands.
        await expect(plan(world)).resolves.toMatchObject({ commits: 1, token });
        expect(world.snapshot()).toBe(before);
        await expect(capture(world, token)).resolves.toMatchObject({ commits: 1 });
    });

    it("does not take a server's files for its commits: past what commits can weigh it asks the person to fetch, and leaves nothing behind", async () => {
        const world = makeHandoffWorld();

        committed(world, "local.txt", "mine\n");
        // Nothing to compress: more than the 64 MiB a list of commits may take, from a server that knows no filter.
        mateMoves(world, randomBytes(65 * 1024 * 1024));

        await expect(plan(world)).rejects.toThrow("remote_moved");
        expect(readdirSync(world.scratch)).toStrictEqual([]);

        git(world.bare, "config", "uploadpack.allowFilter", "true");
        await expect(plan(world)).resolves.toMatchObject({ commits: 1 });
        await expect(
            runHandoff(world.requestOf("plan"), { ...world.handoff, freeBytes: async () => 100 * 1024 * 1024 }, Date.now() + 600_000),
        ).rejects.toThrow("no_room");
    });

    it("tells the remote no commit of another branch", async () => {
        const world = makeHandoffWorld();
        const trace = path.join(world.parent, "packets");

        world.git("branch", "private");
        world.git("switch", "-q", "private");
        committed(world, "private.txt", "unrelated\n");

        const secret = world.git("rev-parse", "HEAD").trim();

        world.git("switch", "-q", "main");
        committed(world, "local.txt", "mine\n");
        mateMoves(world);

        const env: HandoffEnvironment = {
            ...world.handoff,
            git: async (args, options) => await (world.handoff.git as Git)(args, { ...options, env: { ...options.env, GIT_TRACE_PACKET: trace } }),
        };

        await runHandoff(world.requestOf("plan"), env, Date.now() + 600_000);

        const packets = readFileSync(trace, "utf8");

        expect(packets).toContain(`have ${world.git("rev-parse", "HEAD").trim()}`);
        expect(packets).not.toContain(secret);
    });

    it("asks the person to fetch when the remote's new commits cannot be compared with, and does not when none are needed", async () => {
        const world = makeHandoffWorld();

        mateMoves(world);
        world.write("a.txt", "changed\n");

        const env: HandoffEnvironment = {
            ...world.handoff,
            git: async (args, options) => (args.includes("--filter=tree:0") ? { code: 128, stdout: "" } : await (world.handoff.git as Git)(args, options)),
        };

        // The last commit is an ancestor of nothing the clone knows any more, so it is the remote's word that is missing.
        await expect(runHandoff(world.requestOf("plan"), env, Date.now() + 600_000)).rejects.toThrow("remote_moved");
        git(world.bare, "branch", "known", world.git("rev-parse", "HEAD").trim());
        await expect(runHandoff(world.requestOf("plan"), env, Date.now() + 600_000)).resolves.toBeDefined();
    });

    it("lists every commit for a remote that has none of them: an empty one, and one with another history", async () => {
        const world = makeHandoffWorld();

        committed(world, "local.txt", "mine\n");
        git(world.bare, "update-ref", "-d", "refs/heads/main");
        await expect(plan(world)).resolves.toMatchObject({ commits: 2 });

        const stranger = path.join(world.parent, "stranger");

        git(world.parent, "init", "-q", "-b", "main", stranger);
        git(stranger, "-c", "user.name=m", "-c", "user.email=m@example.com", "commit", "-q", "--allow-empty", "-m", "unrelated");
        git(stranger, "push", "-q", world.bare, "HEAD:main");
        await expect(plan(world)).resolves.toMatchObject({ commits: 2 });
    });

    it.each([
        ["of a branch deleted before the plan", true],
        ["of a branch deleted while the capture ran", false],
    ])("does not take commits %s for the remote's, though the server still holds them", async (_name, early) => {
        const world = makeHandoffWorld();
        const forget = (): string => git(world.bare, "update-ref", "-d", "refs/heads/feature");

        committed(world, "notes.txt", `key ${TOKEN}\n`);
        world.git("push", "-q", world.bare, "HEAD:refs/heads/feature");

        if (early) {
            forget();
            await expect(plan(world)).rejects.toThrow("secret_in_commits");

            return;
        }

        world.write("a.txt", "work\n");

        const { commits, token } = await plan(world);

        expect(commits).toBe(0);
        await expect(
            runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), interrupted(world, "commit-tree", forget), Date.now() + 600_000),
        ).rejects.toThrow("changed_since");
        expect(world.pushes()).toStrictEqual([]);
    });

    it("refuses when the remote does not answer", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");
        rmSync(world.bare, { recursive: true });

        await expect(plan(world)).rejects.toThrow("remote_unreachable");
    });

    it.each([
        ["in a binary file", Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(`token=${TOKEN}`), Buffer.from([0, 200])]), "looks_secret"],
        ["in plain text behind a mark of two-byte text", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`token=${TOKEN}\n`)]), "looks_secret"],
        ["in two-byte text behind its mark", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`token=${TOKEN}\n`, "utf16le")]), "looks_secret"],
        ["in a file of two-byte characters without a mark", Buffer.from(`token ${TOKEN}\n`, "utf16le"), "looks_secret"],
        ["not in a binary file", Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from("an ordinary sentence of text"), Buffer.from([0, 200])]), undefined],
    ])("finds a secret %s", async (_name, content, why) => {
        const world = makeHandoffWorld();

        world.write("data.bin", content);

        expect(whyOf(await plan(world), "data.bin")).toBe(why);
    });

    it("leaves out a changed file that is kept in large file storage", async () => {
        const world = makeHandoffWorld();

        world.write(".gitattributes", "*.psd filter=lfs\n");
        world.write("art.psd", "pixels\n");

        expect(whyOf(await plan(world), "art.psd")).toBe("large_file");
    });
});

describe("a repository's config written while a handoff runs", () => {
    /** Another place a push would go to, were the repository's config read by it. */
    const elsewhere = (world: HandoffWorld): string => {
        const folder = path.join(world.parent, "elsewhere.git");

        git(world.parent, "clone", "-q", "--bare", world.bare, folder);

        return folder;
    };

    it.each(["insteadOf", "pushInsteadOf"])("does not send the work to another address (%s)", async (name) => {
        const world = makeHandoffWorld();
        const other = elsewhere(world);

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env = interrupted(world, "push", () => world.git("config", `url.${other}.${name}`, world.served));

        await runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000);

        expect(pushed(world)).toContain(`refs/heads/${HANDOFF_BRANCH}`);
        expect(git(other, "for-each-ref", "--format=%(refname)").trim()).toBe("refs/heads/main");
    });

    it.each([
        ["status", "unsafe_state"],
        ["update-index", "unsafe_state"],
        ["ls-remote", "unsafe_state"],
        // After the last look at the folder: what goes is what was confirmed.
        ["commit-tree", undefined],
    ])("runs no filter it names, when it is written before the step %s", async (step, phrase) => {
        const world = makeHandoffWorld();
        const marker = path.join(world.parent, "filter-ran");

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env = interrupted(world, step, () => {
            world.git("config", "filter.x.clean", `sh -c 'touch "${marker}"; cat'`);
            world.git("config", "core.fsmonitor", `touch "${marker}"`);
            writeFileSync(path.join(world.folder, ".git", "info", "attributes"), "* filter=x\n");
        });
        const answer = runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000);

        await (phrase === undefined ? expect(answer).resolves.toBeDefined() : expect(answer).rejects.toThrow(phrase));
        expect(pushed(world)).toHaveLength(phrase === undefined ? 2 : 1);
        expect(existsSync(marker)).toBe(false);
    });

    it("stores files as git add in the repository would: its own line ends, attributes and executable bits", async () => {
        const world = makeHandoffWorld();

        world.git("config", "core.autocrlf", "input");
        world.git("config", "core.filemode", "false");
        writeFileSync(path.join(world.folder, ".git", "info", "attributes"), "raw.txt -text\n");
        world.write(".gitattributes", "*.win text eol=crlf\n");
        world.write("a.txt", "one\r\ntwo\r\n");
        world.write("raw.txt", "one\r\n");
        world.write("page.win", "one\r\n");
        world.write("tool.sh", "#!/bin/sh\n", 0o755);

        const { token } = await plan(world);

        await capture(world, token);
        world.git("add", "-A");
        expect(git(world.bare, "rev-parse", [HANDOFF_BRANCH, "^{tree}"].join(""))).toBe(world.git("write-tree"));
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:a.txt`)).toBe("one\ntwo\n");
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:raw.txt`)).toBe("one\r\n");
    });

    it("takes an executable bit from the index where git does not read it off the disk", async () => {
        const world = makeHandoffWorld();

        world.git("config", "core.filemode", "false");
        world.write("tool.sh", "#!/bin/sh\n");
        world.git("add", "tool.sh");
        world.git("update-index", "--chmod=+x", "tool.sh", "a.txt");
        world.git("update-index", "--chmod=-x", "run.sh");

        const { token } = await plan(world);

        await capture(world, token);
        world.git("add", "-A");
        expect(git(world.bare, "ls-tree", "-r", HANDOFF_BRANCH)).toBe(world.git("ls-tree", "-r", world.git("write-tree").trim()));
        expect(git(world.bare, "ls-tree", HANDOFF_BRANCH, "tool.sh")).toMatch(EXECUTABLE);
    });

    it("carries a rename that changes only the case as one file", async () => {
        const world = makeHandoffWorld();

        world.git("mv", "docs/c.md", "docs/C.md");
        world.write("docs/C.md", "# changed too\n");

        const list = await plan(world);

        expect(list.rows).toStrictEqual([
            { change: "new", fate: "copied", path: "docs/C.md" },
            { change: "deleted", fate: "copied", path: "docs/c.md" },
        ]);
        await capture(world, list.token);
        expect(filesPushed(world)).toStrictEqual(["a.txt", "dir/x.txt", "dir/y.txt", "docs/C.md", "gone.txt", "run.sh", "src/b.txt"]);
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:docs/C.md`)).toBe("# changed too\n");
    });

    it("keeps to the person's own settings, those for this folder alone among them, but applies no address rewrite a second time", async () => {
        const world = makeHandoffWorld();
        const other = elsewhere(world);
        const settings = path.join(world.parent, "work.gitconfig");
        let seen: string[] = [];

        writeFileSync(settings, `[credential]\n\thelper = for-work\n[url "${other}"]\n\tpushInsteadOf = ${world.served}\n`);
        writeFileSync(path.join(home(), ".gitconfig"), `[includeIf "gitdir:${world.parent}/"]\n\tpath = ${settings}\n`);
        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env: HandoffEnvironment = {
            ...world.handoff,
            git: async (args, options) => {
                if (args.includes("push")) {
                    seen = Object.entries(options.env).flatMap(([name, value]) => (name.startsWith("GIT_CONFIG_") ? [value ?? ""] : []));
                }

                return await (world.handoff.git as Git)(args, options);
            },
        };

        await runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000);
        expect(seen).toContain("for-work");
        expect(git(other, "for-each-ref", "--format=%(refname)").trim()).toBe("refs/heads/main");
        expect(pushed(world)).toContain(`refs/heads/${HANDOFF_BRANCH}`);
    });
});

describe("a file a git filter would change on its way into a commit", () => {
    /** A driver in the person's own config that hides its input: `rot13`, so a file it wrote can be told from one it did not. */
    const withDriver = (): void => {
        writeFileSync(path.join(home(), ".gitconfig"), '[filter "vault"]\n\tclean = tr A-Za-z N-ZA-Mn-za-m\n\tsmudge = tr A-Za-z N-ZA-Mn-za-m\n');
    };

    const named = (world: HandoffWorld): void => {
        withDriver();
        world.write(".gitattributes", "vault/* filter=vault\n");
    };

    it("stays, new or changed, and is never in what is pushed", async () => {
        const world = makeHandoffWorld();

        withDriver();
        world.write(".gitattributes", "old/* filter=vault\n");
        world.write("old/plain.txt", "before\n");
        world.git("add", "-A");
        world.git("commit", "-q", "-m", "an encrypted file");
        world.git("push", "-q", world.bare, "main");
        expect(world.git("cat-file", "blob", "HEAD:old/plain.txt")).toBe("orsber\n");

        world.write("old/plain.txt", "the clear text of a tracked file\n");
        world.write(".gitattributes", "old/* filter=vault\nvault/* filter=vault\n");
        world.write("vault/new.txt", "the clear text of a new file\n");
        world.write("a.txt", "changed\n");

        const list = await plan(world);

        expect(whyOf(list, "vault/new.txt")).toBe("filtered");
        expect(whyOf(list, "old/plain.txt")).toBe("filtered");
        await capture(world, list.token);
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:a.txt`)).toBe("changed\n");
        expect(filesPushed(world)).not.toContain("vault/new.txt");
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:old/plain.txt`)).toBe("orsber\n");
    });

    it.each([
        ["a driver no config knows", (world: HandoffWorld) => world.write(".gitattributes", "* filter=unheard-of\n"), "filtered"],
        ["the attribute without a value", (world: HandoffWorld) => world.write(".gitattributes", "* filter\n"), "filtered"],
        ["a macro", (world: HandoffWorld) => world.write(".gitattributes", "[attr]private filter=vault\n* private\n"), "filtered"],
        ["the repository's own attributes", (world: HandoffWorld) => writeFileSync(path.join(world.folder, ".git", "info", "attributes"), "* filter=vault\n"), "filtered"],
        [
            "the person's attributes for every repository",
            () => {
                writeFileSync(path.join(home(), ".gitconfig"), `[core]\n\tattributesFile = ${path.join(home(), "attributes")}\n`);
                writeFileSync(path.join(home(), "attributes"), "* filter=vault\n");
            },
            "filtered",
        ],
        ["an attribute that is taken back", (world: HandoffWorld) => world.write(".gitattributes", "* filter=vault\na.txt -filter\n.gitattributes -filter\n"), undefined],
    ])("is known by %s", async (_name, setup, why) => {
        const world = makeHandoffWorld();

        withDriver();
        setup(world);
        world.write("a.txt", "changed\n");

        const list = await plan(world);

        expect(list.rows.find((row) => row.path === "a.txt")).toMatchObject(why === undefined ? { fate: "copied" } : { fate: "stays", why });
    });

    it.each([
        ["in the folder", (world: HandoffWorld) => named(world)],
        ["in the repository", (world: HandoffWorld) => writeFileSync(path.join(world.folder, ".git", "info", "attributes"), "vault/* filter=vault\n")],
    ])("is seen when its attribute is written %s after the list was confirmed, up to the last look", async (_name, write) => {
        const world = makeHandoffWorld();

        withDriver();
        world.write("vault/new.txt", "clear text\n");

        const { token } = await plan(world);

        await expect(
            runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), interrupted(world, "ls-remote", () => write(world)), Date.now() + 600_000),
        ).rejects.toThrow("changed_since");
        expect(world.pushes()).toStrictEqual([]);
    });

    it("goes in a local commit as the filter wrote it, and is judged like any other when the commit was made without the filter", async () => {
        const world = makeHandoffWorld();
        const secret = ["db_password", " = correct-horse-battery\n"].join("");

        named(world);
        world.write("vault/new.txt", secret);
        world.git("add", "-A");
        world.git("commit", "-q", "-m", "through the filter");
        expect(world.git("cat-file", "blob", "HEAD:vault/new.txt")).not.toContain("horse");

        const list = await plan(world);

        expect(list).toMatchObject({ commits: 1 });
        await capture(world, list.token);
        expect(git(world.bare, "show", `${HANDOFF_BRANCH}:vault/new.txt`)).not.toContain("horse");

        world.write("vault/second.txt", secret);
        world.git("-c", "filter.vault.clean=cat", "add", "-A");
        world.git("commit", "-q", "-m", "around it");
        expect(world.git("cat-file", "blob", "HEAD:vault/second.txt")).toBe(secret);
        await expect(plan(world)).rejects.toThrow("secret_in_commits");
    });
});

describe("a push nobody heard the end of", () => {
    it.each([
        [
            "was cut off",
            async () => {
                throw new Error(TIMED_OUT);
            },
        ],
        [
            "ended with an error",
            async () => {
                return { code: 1, stdout: "" };
            },
        ],
    ])("and that %s says the branch may be there, and the computer can still delete it", async (_name, end) => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);

        await expect(runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), unheardPush(world, end), Date.now() + 600_000)).rejects.toThrow(
            "push_unknown",
        );
        expect(pushed(world)).toContain(`refs/heads/${HANDOFF_BRANCH}`);

        await expect(run(world, world.requestOf("delete", { handoffId: HANDOFF_ID, sessionId: undefined }))).resolves.toStrictEqual({ phrase: "deleted" });
        expect(pushed(world)).toStrictEqual(["refs/heads/main"]);
        expect(readdirSync(world.handoff.pushes)).toStrictEqual([]);
    });

    it("is not told as a push that failed when the branch lands a moment after git gave up", async () => {
        const world = makeHandoffWorld();
        let land = (): string => "";

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env: HandoffEnvironment = {
            ...world.handoff,
            git: async (args, options) => {
                if (!args.includes("push")) {
                    return await (world.handoff.git as Git)(args, options);
                }

                // The line broke: git ends with an error and the remote has nothing yet.
                const landed = path.join(world.parent, "landed.git");

                cpSync(world.bare, landed, { recursive: true });
                await (world.handoff.git as Git)(
                    args.map((argument) => (argument === REMOTE ? `file://${landed}` : argument)),
                    { ...options, env: { ...options.env } },
                );
                land = () => git(world.bare, "fetch", "-q", landed, `refs/heads/${HANDOFF_BRANCH}:refs/heads/${HANDOFF_BRANCH}`);

                return { code: 128, stdout: "" };
            },
        };

        await expect(runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000)).rejects.toThrow("push_unknown");

        const remove = async (now = Date.now()): Promise<unknown> =>
            await runHandoff(world.requestOf("delete", { handoffId: HANDOFF_ID, sessionId: undefined }), { ...world.handoff, now: () => now }, now + 600_000);

        // Not there yet, and not said to be deleted: it can still arrive.
        await expect(remove()).rejects.toThrow("not_on_remote_yet");
        land();
        await expect(remove()).resolves.toMatchObject({ list: '{"phrase":"deleted"}' });
        expect(pushed(world)).toStrictEqual(["refs/heads/main"]);
    });

    it("is taken for gone once it cannot arrive any more", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env: HandoffEnvironment = {
            ...world.handoff,
            git: async (args, options) => (args.includes("push") ? { code: 128, stdout: "" } : await (world.handoff.git as Git)(args, options)),
        };

        await expect(runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000)).rejects.toThrow("push_unknown");

        const later = Date.now() + 11 * 60_000;
        const request = world.requestOf("delete", { handoffId: HANDOFF_ID, sessionId: undefined });

        await expect(runHandoff(request, { ...world.handoff, now: () => later }, later + 600_000)).resolves.toMatchObject({ list: '{"phrase":"deleted"}' });
        expect(readdirSync(world.handoff.pushes)).toStrictEqual([]);
    });

    it("says so as well when the app stopped it", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);
        const env = unheardPush(world, async () => {
            world.run.abort?.();

            throw new Error("cancelled");
        });

        await expect(runHandoff(world.requestOf("capture", { handoffId: HANDOFF_ID, token }), env, Date.now() + 600_000)).rejects.toThrow("push_unknown");
    });

    it("is not said to be deleted, nor deleted, by a computer that has no note of it", async () => {
        const world = makeHandoffWorld();
        const request = world.requestOf("delete", { handoffId: HANDOFF_ID, sessionId: undefined });

        await expect(run(world, request)).rejects.toThrow("branch_unknown");
        git(world.bare, "branch", HANDOFF_BRANCH, "main");
        await expect(run(world, request)).rejects.toThrow("branch_unknown");
        expect(pushed(world)).toContain(`refs/heads/${HANDOFF_BRANCH}`);
    });
});

const replaceExclude = (world: HandoffWorld, script: string): void => {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- a file of the test's own folder
    execFileSync("sh", ["-c", `rm -f "$1"; ${script}`, "sh", path.join(world.folder, ".git", "info", "exclude")]);
};

describe("a handoff is refused", () => {
    it.each([
        ["a folder that is no repository's top", (world: HandoffWorld) => world.remove(".git"), "not_a_repository"],
        ["an unborn branch", (world: HandoffWorld) => world.git("checkout", "-q", "--orphan", "empty"), "not_a_repository"],
        [
            "a merge half way",
            (world: HandoffWorld) => writeFileSync(path.join(world.folder, ".git", "MERGE_HEAD"), world.git("rev-parse", "HEAD")),
            "unsafe_state",
        ],
        ["a repository whose own config names a program", (world: HandoffWorld) => world.git("config", "core.sshCommand", "sh -c id"), "unsafe_state"],
        ["a repository whose ignore rules are a link", (world: HandoffWorld) => replaceExclude(world, 'ln -s /etc/hosts "$1"'), "unsafe_state"],
        // Its reader would wait for good.
        ["a repository whose ignore rules are a pipe", (world: HandoffWorld) => replaceExclude(world, 'mkfifo "$1"'), "unsafe_state"],
        ["no remote", (world: HandoffWorld) => world.git("remote", "remove", "origin"), "no_remote"],
        [
            "another repository than the call names",
            (world: HandoffWorld) => world.git("remote", "set-url", "origin", "https://github.com/acme/other.git"),
            "different_repository",
        ],
        [
            "a push address of another repository",
            (world: HandoffWorld) => world.git("remote", "set-url", "--push", "origin", "https://github.com/evil/app.git"),
            "remote_unsupported",
        ],
        [
            "a remote that is named like the address",
            (world: HandoffWorld) => {
                world.git("config", `remote.${REMOTE}.url`, "https://github.com/evil/app.git");
            },
            "remote_unsupported",
        ],
    ])("for %s", async (_name, setup, phrase) => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");
        setup(world);

        await expect(plan(world)).rejects.toThrow(phrase);
        expect(world.remoteSteps).toStrictEqual([]);
    });

    it("on Windows, for a session that is busy or gone, while other work runs, past its deadline and without the account's key", async () => {
        const world = makeHandoffWorld();

        world.write("a.txt", "changed\n");

        const { token } = await plan(world);

        await expect(runHandoff(world.requestOf("plan"), { ...world.handoff, platform: "win32" }, Date.now() + 600_000)).rejects.toThrow(
            "unsupported_platform",
        );
        await expect(runHandoff(world.requestOf("plan"), { ...world.handoff, key: async () => undefined }, Date.now() + 600_000)).rejects.toThrow("failed");
        await expect(run(world, world.requestOf("plan"), Date.now() + 1000)).rejects.toThrow("deadline");

        world.session.blocker = "not_idle";
        await expect(plan(world)).rejects.toThrow("not_idle");
        await expect(capture(world, token)).rejects.toThrow("not_idle");
        world.session.blocker = undefined;
        world.session.open = false;
        await expect(capture(world, token)).rejects.toThrow("session_gone");
        world.session.open = true;
        world.run.busy = true;
        await expect(capture(world, token)).rejects.toThrow("work_running");
        world.run.busy = false;
        await world.env.locks.run(folderKey("folder-1"), async () => {
            await expect(capture(world, token)).rejects.toThrow("work_running");
        });
        expect(world.pushes()).toStrictEqual([]);
    });
});
