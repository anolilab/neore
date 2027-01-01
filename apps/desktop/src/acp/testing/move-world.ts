import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, vi } from "vitest";

import type { Git } from "../commit";
import { runGitCommand } from "../commit";
import { applyMove } from "../move/apply";
import type { MoveEnvironment, MoveRun } from "../move/environment";
import { planMove } from "../move/plan";
import type { MovePlan, MoveReady, MoveRefusal, MoveRequest } from "../move/types";
import { WorktreeLocks } from "../worktree-locks";
import { MoveStandIn } from "./move-core";
import { isSecretPath } from "./move-secret";

/** The environment of a fixture step: the temp repository only, and no config of the developer's. */
const fixtureEnvironment = (): NodeJS.ProcessEnv => {
    const kept = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));

    return { ...Object.fromEntries(kept), GIT_CONFIG_GLOBAL: path.join(process.env.HOME ?? "/nonexistent", ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
};

/**
 * The git that makes a test's repository. A commit starts git's maintenance in the background, whose lock can still lie among the objects when the test
 * takes its `snapshot`; it is off here only, so a move that started one would still show.
 */
export const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd, encoding: "utf8", env: fixtureEnvironment() });

/**
 * The git of a plan and an apply in a test: the real one without the system's config (the HOME is the test's own, so its config is the one that applies).
 * A step that swaps `env.git` calls this, never `runGitCommand`.
 */
export const hermeticGit: Git = async (args, options) => await runGitCommand(args, { ...options, env: { ...options.env, GIT_CONFIG_NOSYSTEM: "1" } });

/** What the session manager says in a test: settable, and counting the holds. */
export interface FakeSession {
    blocker: MoveRefusal | undefined;
    held: number;
    hooks: boolean;
    /** Whether the session is still open (`MoveSessions.isOpen`). */
    open: boolean;
    released: number;
    terminals: number;
    thread: string | undefined;
}

export interface MoveWorld {
    apply: (plan: Pick<MovePlan, "token">, options?: { expiresAt?: number; id?: string; prefix?: string }) => Promise<MoveReady>;
    core: MoveStandIn;
    env: MoveEnvironment;
    folder: string;
    git: (...args: string[]) => string;
    parent: string;
    plan: (options?: { expiresAt?: number }) => Promise<MovePlan>;
    remove: (relativePath: string) => void;
    request: (mode: "apply" | "plan", extra?: Partial<MoveRequest>) => MoveRequest;
    /** Whether a commit, a restore, a clone or another move is "running" in the folder, and how many runs began and ended. */
    run: { abort: (() => void) | undefined; began: number; busy: boolean; ended: number };
    session: FakeSession;
    /** Everything the move must leave as it was: the folder's files (bytes, bits, links), its index, refs (but the branches a test lists) and objects. */
    snapshot: () => string;
    worktreeAt: (id?: string) => string;
    write: (relativePath: string, content: Buffer | string, mode?: number) => void;
}

const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** The files below `root`, a name as the bytes it is (a name that is not UTF-8 is still one name), one line each. */
const filesOf = (root: Buffer, relative = Buffer.alloc(0)): string[] => {
    const out: string[] = [];
    const directory = relative.length === 0 ? root : Buffer.concat([root, Buffer.from("/"), relative]);
    const names = readdirSync(directory, { encoding: "buffer" }).toSorted(Buffer.compare);

    for (const name of names) {
        const below = relative.length === 0 ? name : Buffer.concat([relative, Buffer.from("/"), name]);

        if (below.toString("latin1") === ".git") {
            continue;
        }

        const target = Buffer.concat([root, Buffer.from("/"), below]);
        const found = lstatSync(target);
        const shown = below.toString("latin1");

        if (found.isSymbolicLink()) {
            out.push(`${shown} -> ${readlinkSync(target)}`);
        } else if (found.isDirectory()) {
            out.push(`${shown}/`, ...filesOf(root, below));
        } else if (found.isFile()) {
            // eslint-disable-next-line no-bitwise -- permission bits are masked out of the mode
            out.push(`${shown} ${(found.mode & 0o7777).toString(8)} ${sha(readFileSync(target))}`);
        } else {
            out.push(`${shown} other`);
        }
    }

    return out;
};

const made: string[] = [];

/** The tests share one temp HOME so the person's own git config is nowhere in them; the worlds a test made are removed after it. */
export const useMoveHome = (): { home: () => string } => {
    let home = "";

    afterEach(() => {
        const roots = [...made];

        made.length = 0;

        for (const root of roots) {
            // On Windows a program that was just ended can hold its folder for a moment.
            rmSync(root, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 });
        }
    });

    beforeAll(() => {
        home = mkdtempSync(path.join(tmpdir(), "move-home-"));
        vi.stubEnv("HOME", home);
        vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
    });

    afterAll(() => {
        vi.unstubAllEnvs();
        rmSync(home, { force: true, recursive: true });
    });

    return { home: () => home };
};

/** A repository `repo` on `main`, its commit holding a small tree, in a temp folder of its own (the worktrees' container goes beside it). */
export const makeMoveWorld = (): MoveWorld => {
    const base = mkdtempSync(path.join(tmpdir(), "move-"));
    // As the system spells it: on Windows the temp folder's path can hold a short name.
    const parent = realpathSync.native(base);
    const folder = path.join(parent, "repo");

    made.push(parent);
    mkdirSync(folder);

    const run = (...args: string[]): string => git(folder, ...args);
    const put = (relativePath: string, content: Buffer | string, mode?: number): void => {
        const target = path.join(folder, relativePath);

        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);

        if (mode !== undefined) {
            chmodSync(target, mode);
        }
    };

    run("init", "-q", "-b", "main");
    run("config", "user.name", "Test");
    run("config", "user.email", "test@example.com");
    run("config", "commit.gpgsign", "false");
    put("a.txt", "one\n");
    put("src/b.txt", "two\n");
    put("run.sh", "#!/bin/sh\necho hi\n", 0o755);
    put("dir/x.txt", "x\n");
    put("dir/y.txt", "y\n");
    put("gone.txt", "gone\n");
    put("docs/c.md", "# c\n");
    run("add", "-A");
    run("commit", "-q", "-m", "first");

    const core = new MoveStandIn("folder-1", folder);
    const session: FakeSession = { blocker: undefined, held: 0, hooks: false, open: true, released: 0, terminals: 0, thread: "thread-1" };
    const runState: MoveWorld["run"] = { abort: undefined, began: 0, busy: false, ended: 0 };
    const locks = new WorktreeLocks();
    const env: MoveEnvironment = {
        approvedHooks: () => session.hooks,
        core,
        freeBytes: async () => 100 * 1024 ** 3,
        git: hermeticGit,
        isSecret: isSecretPath,
        limits: { minFreeBytes: 0 },
        locks,
        run: (): MoveRun | undefined => {
            if (runState.busy) {
                return undefined;
            }

            const controller = new AbortController();

            runState.began += 1;
            runState.abort = () => {
                controller.abort();
            };

            return {
                end: () => {
                    runState.ended += 1;
                },
                signal: controller.signal,
            };
        },
        sessions: {
            blocker: () => session.blocker,
            hold: () => {
                if (session.blocker !== undefined) {
                    return undefined;
                }

                session.held += 1;

                return () => {
                    session.released += 1;
                };
            },
            isOpen: () => session.open,
            terminals: () => session.terminals,
            threadOf: () => session.thread,
        },
    };
    const request = (mode: "apply" | "plan", extra: Partial<MoveRequest> = {}): MoveRequest => {
        return { agentKey: "agent", folderId: "folder-1", folderPath: folder, mode, sessionId: "session-1", ...extra };
    };
    const worktreeAt = (id = "0a1b2c3d"): string => path.join(parent, "repo.neore-worktrees", id);

    return {
        apply: async (plan, options = {}) =>
            await applyMove(
                request("apply", { token: plan.token, worktree: { id: options.id ?? "0a1b2c3d", ...(options.prefix !== undefined && { prefix: options.prefix }) } }),
                env,
                options.expiresAt ?? Date.now() + 10 * 60_000,
            ),
        core,
        env,
        folder,
        git: run,
        parent,
        plan: async (options = {}) => await planMove(request("plan"), env, options.expiresAt ?? Date.now() + 10 * 60_000),
        remove: (relativePath) => {
            rmSync(path.join(folder, relativePath), { force: true, recursive: true });
        },
        request,
        run: runState,
        session,
        snapshot: () => {
            const references = run("for-each-ref", "--format=%(refname) %(objectname)")
                .split("\n")
                .filter((line) => !line.startsWith("refs/heads/neore/"));
            const objects: string[] = [];
            const walk = (directory: string): void => {
                const items = readdirSync(directory, { withFileTypes: true });

                for (const item of items) {
                    if (item.isDirectory()) {
                        walk(path.join(directory, item.name));
                    } else {
                        objects.push(path.relative(path.join(folder, ".git", "objects"), path.join(directory, item.name)));
                    }
                }
            };

            walk(path.join(folder, ".git", "objects"));

            const status = run("--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all").split("\0");

            const index = sha(readFileSync(path.join(folder, ".git", "index")));
            const sorted = objects.toSorted((first, second) => first.localeCompare(second));

            // One entry a line, so a comparison that fails shows the entries that differ.
            return JSON.stringify({ files: filesOf(Buffer.from(folder)), index, objects: sorted, refs: references, status }, undefined, 1);
        },
        worktreeAt,
        write: put,
    };
};

export const hasBranch = (world: MoveWorld, branch: string): boolean => world.git("branch", "--list", branch).trim() !== "";

/** Everything the failed move must have undone: no folder, no registration, no branch of the move, and git knowing only the repository itself. */
export const noTrace = (world: MoveWorld, id = "0a1b2c3d"): { branches: string; folder: boolean; listed: number; registered: number } => {
    return {
        branches: world.git("branch", "--list", "neore/*").trim(),
        folder: existsSync(world.worktreeAt(id)),
        listed: world.git("worktree", "list", "--porcelain", "-z").split("\0\0").filter((record) => record !== "").length,
        registered: world.core.registered.length,
    };
};
