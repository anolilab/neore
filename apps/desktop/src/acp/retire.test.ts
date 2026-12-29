/**
 * Retiring one chat of a run, on real repositories with the real commit, inspection and removal: only the sessions, the core's rule and the network are stood
 * in for. Every way it can stop is a row: what is left on the disk, and what the computer answers.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { RetireAnswer, RetireEnvironment } from "./retire";
import { KeptChats, retireWorktree } from "./retire";
import { RETIRE_REASONS } from "./retire-reasons";
import type { AcpWorktree } from "./types";
import { createWorktree } from "./worktree";
import { worktreeKey, WorktreeLocks } from "./worktree-locks";
import { WorktreeReports } from "./worktree-reports";
import type { SweepOptions } from "./worktree-sweep";
import { WorktreeSweep } from "./worktree-sweep";

const RUN = "11111111-2222-4333-8444-555555555555";
const ID = "0a1b2c3d";
const BRANCH = `neore/${ID}`;
const KEPT_ID = "0a1b2c3e";
const COMMIT = /^[\da-f]{40}$/u;
const REQUEST = { folderId: "f1", keptThreadId: "kept", runId: RUN, threadId: "gone", worktreeId: ID };
const QUOTED = /"([a-z_]+)"/gu;
const CORE_REASONS = /pub const [A-Z_]+: &str = "([a-z_]+)";/gu;
const LISTED = /pub const REASONS[^[]*\[&str; \d+\] = \[(.*?)\];/su;

let home = "";
const roots: string[] = [];

const git = (cwd: string, ...args: string[]): string => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
};

beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), "retire-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
    vi.stubEnv("GIT_TERMINAL_PROMPT", "0");
});

afterEach(async () => {
    const made = [...roots];

    roots.length = 0;
    await Promise.all(made.map(async (root) => await rm(root, { force: true, recursive: true })));
});

afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(home, { force: true, recursive: true });
});

/** A repository with two worktrees made as the app makes them: the one that goes, with work in it, and the kept one. */
const world = async (options: Partial<SweepOptions> = {}) => {
    const base = await mkdtemp(path.join(tmpdir(), "retire-"));
    const parent = await realpath(base);
    const folder = path.join(parent, "repo");

    roots.push(parent);
    await mkdir(folder);
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.name", "Test");
    git(folder, "config", "user.email", "test@example.com");
    git(folder, "config", "commit.gpgsign", "false");
    await writeFile(path.join(folder, ".gitignore"), ".env\nnode_modules\n");
    await writeFile(path.join(folder, "a.txt"), "one\n");
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "first");

    const registry: AcpWorktree[] = [];
    const make = async (id: string, threadId: string): Promise<string> => {
        const [first] = registry;
        const made = await createWorktree(
            { ...(first !== undefined && { container: { dev: first.containerDev, ino: first.containerIno } }), folderPath: folder, id, live: 0 },
            { freeBytes: async () => 100 * 1024 ** 3 },
        );

        if (made.status !== "created") {
            throw new Error(made.reason);
        }

        registry.push({
            branch: made.branch,
            containerDev: made.container.dev,
            containerIno: made.container.ino,
            createdAt: 1,
            folderId: "f1",
            id,
            path: made.path,
            runId: RUN,
            threadId,
        });

        return made.path;
    };
    const kept = await make(KEPT_ID, "kept");
    const worktree = await make(ID, "gone");

    await writeFile(path.join(kept, "kept.txt"), "not committed\n");
    await writeFile(path.join(worktree, "a.txt"), "changed\n");
    await writeFile(path.join(worktree, "new.txt"), "new\n");

    const state = { live: true, pairingOver: false, refusal: null as string | null };
    const steps: string[] = [];
    const reported: unknown[] = [];
    const locks = new WorktreeLocks();
    const sweep = new WorktreeSweep({
        core: () => {
            return {
                acpView: () =>
                    JSON.stringify({
                        agents: [],
                        consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: folder }],
                        envNames: [],
                        worktrees: registry,
                    }),
                acpWorktreeRemoving: (_folderId: string, id: string, isRemoving: boolean, branch?: string, commit?: string) => {
                    const known = registry.find((entry) => entry.id === id);

                    if (known !== undefined) {
                        known.removing = isRemoving;
                        known.work = isRemoving && branch !== undefined && commit !== undefined ? { branch, commit } : undefined;
                    }

                    return known !== undefined;
                },
                acpWorktreeUnregister: (_folderId: string, id: string) => {
                    registry.splice(
                        registry.findIndex((entry) => entry.id === id),
                        1,
                    );

                    return true;
                },
                signWorktreeState: (payload: string) => {
                    const { outcomes } = JSON.parse(payload) as { outcomes?: unknown[] };

                    reported.push(...(outcomes ?? []));

                    return "signed";
                },
            };
        },
        deviceId: () => "dev1",
        endpoint: new URL("https://backend.test/hosts/worktree-state"),
        fetch: vi.fn(async () => Response.json({ recorded: true })) as unknown as typeof fetch,
        inUse: () => state.live,
        keeps: { add: async () => {}, has: async () => false, prune: async () => {} },
        locks,
        reports: new WorktreeReports(path.join(parent, "reports.json")),
        ...options,
    });
    const controller = new AbortController();
    const env: RetireEnvironment = {
        closeSessions: async () => {
            steps.push("close");
            state.live = false;

            return true;
        },
        core: { acpRetireRefusal: () => state.refusal },
        isPairingOver: () => state.pairingOver,
        signal: controller.signal,
        sweep,
    };
    const keptChats = new KeptChats();
    const retire = async (over: Partial<RetireEnvironment> = {}, request = REQUEST, expiresAt = Date.now() + 5 * 60_000): Promise<RetireAnswer> =>
        await retireWorktree(request, { ...env, ...over }, keptChats, expiresAt);
    const filesOn = (branch: string): string[] => git(folder, "ls-tree", "--name-only", branch).trim().split("\n");

    return { controller, env, filesOn, folder, kept, keptChats, locks, registry, reported, retire, state, steps, sweep, worktree };
};

/** The kept chat's worktree is as it was, whatever became of the other one. */
const expectKeptUntouched = async ({ kept, registry }: { kept: string; registry: AcpWorktree[] }): Promise<void> => {
    await expect(readFile(path.join(kept, "kept.txt"), "utf8")).resolves.toBe("not committed\n");
    expect(git(kept, "status", "--porcelain").trim()).toBe("?? kept.txt");
    expect(registry.find(({ id }) => id === KEPT_ID)?.removing).toBeUndefined();
};

describe(retireWorktree, () => {
    it("ends the agent, commits the work to its own branch, removes the folder, and says where the work is", async () => {
        const here = await world();
        const answer = await here.retire();

        expect(answer).toStrictEqual({ branch: BRANCH, commit: expect.stringMatching(COMMIT), phrase: "removed" });
        expect(existsSync(here.worktree)).toBe(false);
        expect(git(here.folder, "rev-parse", BRANCH).trim()).toBe(answer.commit);
        expect(here.filesOn(BRANCH)).toStrictEqual([".gitignore", "a.txt", "new.txt"]);
        expect(git(here.folder, "show", `${BRANCH}:a.txt`)).toBe("changed\n");
        // Nothing reached the folder's own branch.
        expect(here.filesOn("main")).toStrictEqual([".gitignore", "a.txt"]);
        expect(here.registry.map(({ id }) => id)).toStrictEqual([KEPT_ID]);
        // The report says it too, for an answer that is lost.
        expect(here.reported).toStrictEqual([{ branch: BRANCH, commit: answer.commit, id: ID, state: "removed" }]);
        await expectKeptUntouched(here);
    });

    it("makes no commit when the agent has committed everything, also on a branch of its own, which it names", async () => {
        const here = await world();

        git(here.worktree, "switch", "-q", "-c", "feature/mine");
        git(here.worktree, "add", "-A");
        git(here.worktree, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "its own");

        const tip = git(here.worktree, "rev-parse", "HEAD").trim();

        await expect(here.retire()).resolves.toStrictEqual({ branch: "feature/mine", commit: tip, phrase: "removed" });
        expect(existsSync(here.worktree)).toBe(false);
    });

    it("names a branch with the spaces Unicode has as it is, also at its end", async () => {
        const here = await world();
        const branch = "feature/全角\u{3000}x\u{3000}";

        git(here.worktree, "add", "-A");
        git(here.worktree, "commit", "-q", "-m", "all of it");
        git(here.worktree, "switch", "-q", "-c", branch);

        await expect(here.retire()).resolves.toStrictEqual({ branch, commit: git(here.folder, "rev-parse", branch).trim(), phrase: "removed" });
        expect(here.reported).toMatchObject([{ branch }]);
    });

    it("tells the removal after a restart when nothing answered it, with where the work is", async () => {
        const offline = vi.fn(async () => {
            throw new TypeError("offline");
        }) as unknown as typeof fetch;
        const here = await world({ fetch: offline });
        const answer = await here.retire();
        const reports = new WorktreeReports(path.join(path.dirname(here.folder), "reports.json"));

        expect(answer).toMatchObject({ branch: BRANCH, phrase: "removed" });
        await expect(reports.waiting(Date.now())).resolves.toMatchObject([{ branch: BRANCH, commit: answer.commit, deviceId: "dev1", id: ID }]);
    });

    it("goes when a commit was amended: the log of its branch holds the one before", async () => {
        const here = await world();

        git(here.worktree, "add", "-A");
        git(here.worktree, "commit", "-q", "-m", "first try");
        git(here.worktree, "commit", "-q", "--amend", "-m", "second try");

        await expect(here.retire()).resolves.toMatchObject({ branch: BRANCH, phrase: "removed" });
    });

    it("goes when what was staged is deleted again and nothing is left to commit", async () => {
        const here = await world();

        git(here.worktree, "add", "-A");
        await rm(path.join(here.worktree, "new.txt"));
        await writeFile(path.join(here.worktree, "a.txt"), "one\n");

        await expect(here.retire()).resolves.toStrictEqual({ branch: BRANCH, commit: git(here.folder, "rev-parse", "main").trim(), phrase: "removed" });
    });

    it("removes installed packages with the folder", async () => {
        const here = await world();

        await mkdir(path.join(here.worktree, "node_modules", "left-pad"), { recursive: true });
        await writeFile(path.join(here.worktree, "node_modules", "left-pad", "index.js"), "module.exports = 1\n");

        await expect(here.retire()).resolves.toMatchObject({ phrase: "removed" });
        expect(here.filesOn(BRANCH)).not.toContain("node_modules");
    });

    describe("keeps the folder, and says why", () => {
        it.each<[string, string, (here: Awaited<ReturnType<typeof world>>) => Promise<unknown>]>([
            ["a file git ignores is left, such as a .env", "ignored_files", async ({ worktree }) => await writeFile(path.join(worktree, ".env"), "A=1\n")],
            [
                "the repository's own hook refuses the commit",
                "commit_refused",
                async ({ folder }) => {
                    const hook = path.join(folder, ".git", "hooks", "pre-commit");

                    await mkdir(path.dirname(hook), { recursive: true });
                    await writeFile(hook, "#!/bin/sh\nexit 1\n");
                    await chmod(hook, 0o755);
                },
            ],
            ["the agent left uncommitted work on another branch", "elsewhere", async ({ worktree }) => git(worktree, "switch", "-q", "-c", "other")],
            ["the agent left it on no branch", "detached", async ({ worktree }) => git(worktree, "switch", "-q", "--detach")],
            [
                "a merge is in progress",
                "in_progress",
                async ({ worktree }) => await writeFile(path.join(git(worktree, "rev-parse", "--absolute-git-dir").trim(), "MERGE_HEAD"), "0\n"),
            ],
            [
                "the agent pointed its .git somewhere else",
                "unreadable",
                async ({ folder, worktree }) => await writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(folder, ".git")}\n`),
            ],
            [
                "the agent changed the repository's settings to run a program",
                "unreadable",
                async ({ folder }) => git(folder, "config", "core.fsmonitor", "./evil"),
            ],
            [
                "the agent made a repository of its own in its packages",
                "own_repository",
                async ({ worktree }) => {
                    await mkdir(path.join(worktree, "node_modules", "own"), { recursive: true });
                    git(path.join(worktree, "node_modules", "own"), "init", "-q");
                },
            ],
            [
                "the agent made a repository of its own that has no commit yet",
                "own_repository",
                async ({ worktree }) => {
                    await mkdir(path.join(worktree, "own"));
                    git(path.join(worktree, "own"), "init", "-q");
                },
            ],
            [
                "a file is hidden from git",
                "hidden_files",
                async ({ worktree }) => {
                    git(worktree, "update-index", "--skip-worktree", ".gitignore");
                    await writeFile(path.join(worktree, ".gitignore"), "a password of this computer\n");
                },
            ],
        ])("when %s", async (_case, reason, make) => {
            const here = await world();

            await make(here);

            await expect(here.retire()).resolves.toMatchObject({ phrase: "stayed", reason });
            await expect(readFile(path.join(here.worktree, "a.txt"), "utf8")).resolves.toBe("changed\n");
            await expect(readFile(path.join(here.worktree, "new.txt"), "utf8")).resolves.toBe("new\n");
            expect(here.registry).toHaveLength(2);
            await expectKeptUntouched(here);
        });

        it("when it holds a commit that was made on no branch: it is named, and a branch on it lets the folder go", async () => {
            const here = await world();

            git(here.worktree, "switch", "-q", "--detach");
            git(here.worktree, "commit", "-q", "--allow-empty", "-m", "first try");
            git(here.worktree, "commit", "-q", "--amend", "--allow-empty", "-m", "tried something");

            const loose = git(here.worktree, "rev-parse", "HEAD").trim();

            git(here.worktree, "switch", "-q", BRANCH);

            await expect(here.retire()).resolves.toStrictEqual({ commit: loose, phrase: "stayed", reason: "loose_commits" });
            expect(existsSync(here.worktree)).toBe(true);

            git(here.folder, "branch", "saved", loose);
            await expect(here.retire()).resolves.toMatchObject({ branch: BRANCH, phrase: "removed" });
        });

        it("never commits what is hidden from git, however often it is asked", async () => {
            const here = await world();

            git(here.worktree, "update-index", "--skip-worktree", ".gitignore");
            await writeFile(path.join(here.worktree, ".gitignore"), "a password of this computer\n");

            const hook = path.join(here.folder, ".git", "hooks", "pre-commit");

            await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
            await expect(here.retire()).resolves.toMatchObject({ reason: "commit_refused" });
            await rm(hook);
            await expect(here.retire()).resolves.toMatchObject({ reason: "hidden_files" });
            await expect(here.retire()).resolves.toMatchObject({ reason: "hidden_files" });
            expect(git(here.folder, "show", `${BRANCH}:.gitignore`)).toBe(".env\nnode_modules\n");
            await expect(readFile(path.join(here.worktree, ".gitignore"), "utf8")).resolves.toBe("a password of this computer\n");
        });

        it("when it was moved away: it is not called removed, and git still knows of it", async () => {
            const here = await world();
            const elsewhere = path.join(path.dirname(here.folder), "moved");

            await rename(here.worktree, elsewhere);

            await expect(here.retire()).resolves.toStrictEqual({ phrase: "stayed", reason: "not_there" });
            expect(here.registry.map(({ id }) => id)).toContain(ID);
            expect(here.reported).toStrictEqual([]);
            await rename(elsewhere, here.worktree);
            expect(git(here.worktree, "status", "--porcelain").trim().split("\n")).toHaveLength(2);
            // Back where it was, it goes like any other.
            await expect(here.retire()).resolves.toMatchObject({ phrase: "removed" });
        });

        it("commits what it can before a .env keeps the folder, and says where", async () => {
            const here = await world();

            await writeFile(path.join(here.worktree, ".env"), "A=1\n");

            const answer = await here.retire();

            expect(answer).toStrictEqual({ branch: BRANCH, commit: git(here.folder, "rev-parse", BRANCH).trim(), phrase: "stayed", reason: "ignored_files" });
            expect(here.filesOn(BRANCH)).toStrictEqual([".gitignore", "a.txt", "new.txt"]);
        });

        it.skipIf(process.platform === "win32")("when a program the agent started still works in it", async () => {
            const here = await world();
            const program = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: here.worktree, stdio: "ignore" });

            try {
                await expect(here.retire()).resolves.toMatchObject({ branch: BRANCH, phrase: "stayed", reason: "in_use" });
                expect(existsSync(here.worktree)).toBe(true);
            } finally {
                program.kill("SIGKILL");
            }
        });

        it.each([
            ["a new file", "late.txt", "unsaved"],
            ["an ignored one", ".env", "ignored_files"],
        ])("when %s appears between the commit and the removal", async (_case, name, reason) => {
            const late = { folder: "" };
            const { headOf } = await import("./worktree-save");
            const here = await world({
                head: async (request) => {
                    const head = await headOf(request);

                    await writeFile(path.join(late.folder, name), "late\n");

                    return head;
                },
            });

            late.folder = here.worktree;

            await expect(here.retire()).resolves.toMatchObject({ phrase: "stayed", reason });
            await expect(readFile(path.join(here.worktree, name), "utf8")).resolves.toBe("late\n");
        });

        it.skipIf(process.platform === "win32")("commits a link as a link, and never what it leads to", async () => {
            const here = await world();
            const outside = path.join(home, "outside.txt");

            await writeFile(outside, "secret\n");
            await symlink(outside, path.join(here.worktree, "link"));

            await expect(here.retire()).resolves.toMatchObject({ phrase: "removed" });
            expect(git(here.folder, "cat-file", "-p", `${BRANCH}:link`)).toBe(outside);
            await expect(readFile(outside, "utf8")).resolves.toBe("secret\n");
        });

        it.skipIf(process.platform === "win32")("does not wait for a pipe the agent left, and loses nothing", async () => {
            const here = await world();

            // eslint-disable-next-line sonarjs/no-os-command-from-path -- the system's own `mkfifo`, in a temp folder of the test
            execFileSync("mkfifo", [path.join(here.worktree, "pipe")]);

            const answer = await here.retire();

            expect(here.filesOn(BRANCH)).toStrictEqual([".gitignore", "a.txt", "new.txt"]);
            expect(answer.phrase === "removed" || existsSync(here.worktree)).toBe(true);
        });
    });

    describe("does nothing at all", () => {
        const expectUntouched = async (here: Awaited<ReturnType<typeof world>>): Promise<void> => {
            expect(git(here.worktree, "status", "--porcelain").trim().split("\n")).toHaveLength(2);
            expect(here.filesOn(BRANCH)).toStrictEqual([".gitignore", "a.txt"]);
            await expectKeptUntouched(here);
        };

        it.each(["kept_chat", "not_enabled", "not_of_run", "other_chat"])("when the core's registry says %s, not even end the agent", async (refusal) => {
            const here = await world();

            here.state.refusal = refusal;

            await expect(here.retire()).resolves.toStrictEqual({ phrase: "stayed", reason: refusal });
            expect(here.steps).toStrictEqual([]);
            await expectUntouched(here);
        });

        it("when the pairing it was made under is over", async () => {
            const here = await world();

            here.state.pairingOver = true;

            await expect(here.retire()).resolves.toStrictEqual({ phrase: "stayed", reason: "pairing_changed" });
            expect(here.steps).toStrictEqual([]);
            await expectUntouched(here);
        });

        it("when its time is over by the time it has the worktree's lock: the person may be at work there again", async () => {
            const here = await world();
            let opened = (): void => {};
            const start = here.locks.run(
                worktreeKey("f1", ID),
                async () =>
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                    await new Promise<void>((resolve) => {
                        opened = resolve;
                    }),
            );
            const expiresAt = Date.now() + 60_000;
            const answer = here.retire({}, REQUEST, expiresAt);

            await vi.waitFor(() => expect(opened).toHaveLength(1));
            vi.useFakeTimers({ now: expiresAt, toFake: ["Date"] });
            opened();
            await start;

            await expect(answer).resolves.toStrictEqual({ phrase: "stayed", reason: "too_late" });
            vi.useRealTimers();
            expect(here.steps).toStrictEqual([]);
            await expectUntouched(here);
        });

        it("when the agent does not end", async () => {
            const here = await world();

            await expect(here.retire({ closeSessions: async () => false })).resolves.toStrictEqual({ phrase: "stayed", reason: "agent_running" });
            await expectUntouched(here);
        });

        it("when a commit from the chat is running in it", async () => {
            const here = await world({ inUse: () => true });

            await expect(here.retire()).resolves.toStrictEqual({ phrase: "stayed", reason: "agent_running" });
            await expectUntouched(here);
        });

        it("for a worktree that is not registered", async () => {
            const here = await world();

            await expect(here.retire({}, { ...REQUEST, worktreeId: "ffffffff" })).resolves.toStrictEqual({ phrase: "stayed", reason: "not_registered" });
            await expectUntouched(here);
        });

        it("and says one word, never an error's own text", async () => {
            const here = await world();
            const log = vi.fn();
            const answer = await here.retire({
                closeSessions: async () => {
                    throw new Error(`EACCES ${here.worktree}`);
                },
                log,
            });

            expect(answer).toStrictEqual({ phrase: "stayed", reason: "failed" });
            expect(log.mock.calls.flat().join(" ")).not.toContain(here.worktree);
            await expectUntouched(here);
        });
    });

    it("asks the core again after the commit: a folder whose switch went off meanwhile keeps its worktree, with the work on its branch", async () => {
        const { headOf } = await import("./worktree-save");
        const later = { off: () => {} };
        const here = await world({
            head: async (request) => {
                later.off();

                return await headOf(request);
            },
        });

        later.off = () => {
            here.state.refusal = "not_enabled";
        };

        await expect(here.retire()).resolves.toMatchObject({ branch: BRANCH, commit: expect.stringMatching(COMMIT), phrase: "stayed", reason: "not_enabled" });
        expect(existsSync(here.worktree)).toBe(true);
    });

    it("asks once more right before git deletes, after the folder was looked through", async () => {
        const here = await world();
        const asked = vi.fn(() => (asked.mock.calls.length > 3 ? "not_enabled" : null));

        await expect(here.retire({ core: { acpRetireRefusal: asked } })).resolves.toMatchObject({ branch: BRANCH, phrase: "stayed", reason: "not_enabled" });
        expect(asked).toHaveBeenCalledTimes(4);
        expect(existsSync(here.worktree)).toBe(true);
        expect(here.registry.find(({ id }) => id === ID)?.removing).toBeUndefined();
    });

    it("removes nothing once the app quits after the commit", async () => {
        const { headOf } = await import("./worktree-save");
        const quit = { now: () => {} };
        const here = await world({
            head: async (request) => {
                quit.now();

                return await headOf(request);
            },
        });

        quit.now = () => here.controller.abort();

        await expect(here.retire()).resolves.toMatchObject({ phrase: "stayed" });
        expect(existsSync(here.worktree)).toBe(true);
        expect(here.filesOn(BRANCH)).toContain("new.txt");
    });

    describe("asked again after it was cut off", () => {
        it("goes on after the commit, without a second one", async () => {
            const here = await world();

            here.state.live = false;
            git(here.worktree, "add", "-A");
            git(here.worktree, "commit", "-q", "-m", "made before the app went down");

            const tip = git(here.worktree, "rev-parse", "HEAD").trim();

            await expect(here.retire()).resolves.toStrictEqual({ branch: BRANCH, commit: tip, phrase: "removed" });
        });

        it.each([
            ["where the work is, as it was written down before git began", { branch: "feature/mine", commit: "0123456789abcdef0123456789abcdef01234567" }],
            ["no branch when nobody wrote it down", undefined],
        ])("goes on once the folder is gone and only the registry still names it, and says %s", async (_case, work) => {
            const here = await world();

            git(here.worktree, "add", "-A");
            git(here.worktree, "commit", "-q", "-m", "all of it");
            Object.assign(here.registry.find(({ id }) => id === ID) as AcpWorktree, { removing: true, work });
            git(here.folder, "worktree", "remove", here.worktree);

            await expect(here.retire()).resolves.toStrictEqual({ ...work, phrase: "removed" });
            expect(here.reported).toStrictEqual([{ id: ID, state: "removed", ...work }]);
            expect(here.registry.map(({ id }) => id)).toStrictEqual([KEPT_ID]);
        });

        it("commits none of the deletions of a removal that stopped halfway, and says so", async () => {
            const here = await world();

            git(here.worktree, "add", "-A");
            git(here.worktree, "commit", "-q", "-m", "all of it");
            (here.registry.find(({ id }) => id === ID) as AcpWorktree).removing = true;
            await rm(path.join(here.worktree, "a.txt"));

            await expect(here.retire()).resolves.toMatchObject({ phrase: "stayed", reason: "half_removed" });
            expect(here.filesOn(BRANCH)).toContain("a.txt");
        });
    });

    describe("two at once", () => {
        it("does it once for the same choice, and says of the second that nothing is registered any more", async () => {
            const here = await world();
            const answers = await Promise.all([here.retire(), here.retire()]);

            expect(answers).toStrictEqual([
                { branch: BRANCH, commit: expect.stringMatching(COMMIT), phrase: "removed" },
                { phrase: "stayed", reason: "not_registered" },
            ]);
            expect(git(here.folder, "rev-list", "--count", `main..${BRANCH}`).trim()).toBe("1");
        });

        it("refuses to give up the chat another device keeps while that is under way, and takes a new choice afterwards", async () => {
            const here = await world();
            const other = { ...REQUEST, keptThreadId: "gone", threadId: "kept", worktreeId: KEPT_ID };
            const [first, second] = await Promise.all([here.retire(), here.retire({}, other)]);

            expect(first).toMatchObject({ phrase: "removed" });
            expect(second).toStrictEqual({ phrase: "stayed", reason: "other_kept" });
            await expectKeptUntouched(here);
            expect(here.keptChats.hold(RUN, "gone")).toBeTypeOf("function");
        });

        it("waits for a start that holds the worktree, and ends the agent it opened", async () => {
            const here = await world();
            let opened = (): void => {};
            const start = here.locks.run(
                worktreeKey("f1", ID),
                async () =>
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                    await new Promise<void>((resolve) => {
                        opened = resolve;
                    }),
            );
            const answer = here.retire();

            await vi.waitFor(() => expect(opened).toHaveLength(1));
            expect(here.steps).toStrictEqual([]);
            opened();
            await start;

            await expect(answer).resolves.toMatchObject({ phrase: "removed" });
            expect(here.steps).toStrictEqual(["close"]);
        });
    });
});

it("answers only words the core signs", () => {
    const rust = readFileSync(path.resolve(import.meta.dirname, "../../../../packages/device-core/src/acp_retire.rs"), "utf8");
    const named = Array.from(rust.matchAll(CORE_REASONS), ([, word]) => word);
    const listed = Array.from((LISTED.exec(rust)?.[1] ?? "").matchAll(QUOTED), ([, word]) => word);

    expect([...named, ...listed]).toStrictEqual([...RETIRE_REASONS]);
});
