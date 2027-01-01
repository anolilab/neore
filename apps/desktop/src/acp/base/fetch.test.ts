/**
 * The fetch before a new worktree, against real git and the built addon. The remote is a bare repository of the test's own: `origin` names it as an ssh
 * address, and the `ssh` of the person's settings is a script that runs git's own server on it, so nothing here can reach the network.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { Git } from "../commit";
import { withLifeline } from "../process";
import { gitReceive } from "../testing/git-receive";
import type { MoveWorld } from "../testing/move-world";
import { git, hermeticGit, makeMoveWorld, useMoveHome } from "../testing/move-world";
import type { CreateRequest } from "../worktree";
import { createWorktree } from "../worktree";
import type { BaseEnvironment, BaseRequest } from "./fetch";
import { fetchBase } from "./fetch";
import type { BaseReason } from "./note";
import { BASE_WAIT_MS, startNote } from "./note";
import { BaseFetches } from "./shared";

const { home } = useMoveHome();

const REMOTE = "git@github.com:acme/app.git";
const PROJECT = [{ branch: "develop", repository: "https://github.com/acme/app" }];
const AHEAD_BEHIND = /^# branch\.ab .*$/mu;
const ASKED_LAST = /git@github\.com git-upload-pack '\/acme\/app\.git'$/u;
const PID = /^\d+$/u;
const NEVER = new AbortController().signal;

interface BaseWorld extends MoveWorld {
    /** The remote's own copy, where a colleague commits. */
    colleague: (branch?: string) => string;
    env: MoveWorld["env"] & { scratch: string };
    marker: string;
    /** Replaces what the remote does with these lines of shell. */
    serve: (script: string) => void;
    /** The script that stands for ssh. */
    ssh: string;
    /** One line for every time the remote was asked: ssh's arguments. */
    talks: () => string[];
}

const makeWorld = (): BaseWorld => {
    const world = makeMoveWorld();
    const bare = path.join(world.parent, "remote.git");
    const bin = path.join(world.parent, "bin");
    // As a shell reads it, on Windows too.
    const ssh = path.join(bin, "ssh").replaceAll("\\", "/");
    const log = path.join(world.parent, "ssh.log").replaceAll("\\", "/");
    const theirs = path.join(world.parent, "theirs");
    const serve = (script: string): void => writeFileSync(ssh, `#!/bin/sh\necho "$@" >> "${log}"\n${script}\n`, { mode: 0o755 });

    mkdirSync(bin);
    git(world.parent, "clone", "-q", "--bare", world.folder, bare);
    git(world.parent, "clone", "-q", bare, theirs);
    git(theirs, "config", "user.name", "Colleague");
    git(theirs, "config", "user.email", "colleague@example.com");
    world.git("remote", "add", "origin", REMOTE);
    world.git("update-ref", "refs/remotes/origin/main", "HEAD");
    serve(`exec git upload-pack "${bare.replaceAll("\\", "/")}"`);
    writeFileSync(path.join(home(), ".gitconfig"), `[core]\n\tsshCommand = ${ssh}\n`);

    return {
        ...world,
        colleague: (branch = "main") => {
            git(theirs, "checkout", "-q", "-B", branch);
            writeFileSync(path.join(theirs, "newer.txt"), `newer on ${branch}\n`);
            git(theirs, "add", "-A");
            git(theirs, "commit", "-q", "--allow-empty", "-m", "newer");
            git(theirs, "push", "-q", "origin", branch);

            return git(theirs, "rev-parse", "HEAD").trim();
        },
        env: { ...world.env, scratch: path.join(world.parent, "data") },
        marker: path.join(world.parent, "ran"),
        serve,
        ssh,
        talks: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    };
};

const fetchIn = async (world: BaseWorld, request: Partial<BaseRequest> = {}, env: Partial<BaseEnvironment> = {}, stop: AbortSignal = NEVER) =>
    await fetchBase({ folderPath: world.folder, startBranches: [], ...request }, { git: world.env.git, scratch: world.env.scratch, store: gitReceive, ...env }, stop);

/** Fetches, and makes the worktree with what came of it, as a start does. */
const startIn = async (world: BaseWorld, request: Partial<BaseRequest & CreateRequest> = {}, env: Partial<BaseEnvironment> = {}) => {
    const baseFetch = await fetchIn(world, request, env);
    const made = await createWorktree(
        { baseFetch, folderPath: world.folder, id: "0a1b2c3d", live: 0, ...request },
        { freeBytes: world.env.freeBytes, git: hermeticGit },
    );

    if (made.status !== "created") {
        throw new Error("no worktree was made");
    }

    return made;
};

const isAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

describe("a new worktree of a folder that is behind", () => {
    it("starts from the newest commit and leaves everything of the person's as it was", async () => {
        const world = makeWorld();

        world.write("a.txt", "in progress\n");
        world.git("stash", "-q");
        world.write("src/b.txt", "in progress\n");
        world.git("add", "src/b.txt");

        const state = () => [
            world.git("status", "--porcelain=v2", "--branch").replace(AHEAD_BEHIND, ""),
            world.git("for-each-ref", "refs/heads", "refs/tags", "refs/stash"),
            world.git("diff", "--cached"),
            readFileSync(path.join(world.folder, ".git", "config"), "utf8"),
            existsSync(path.join(world.folder, ".git", "FETCH_HEAD")),
        ];
        const untouched = state();
        const newer = world.colleague();

        world.colleague("other");
        git(path.join(world.parent, "remote.git"), "tag", "v1", newer);

        const fetched = await fetchIn(world);

        expect(fetched).toStrictEqual({ branch: "main", commit: newer });
        expect(state()).toStrictEqual(untouched);
        // The one ref that moved, and no other branch and no tag of the remote.
        expect(world.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes")).toBe(`refs/remotes/origin/main ${newer}\n`);

        const made = await startIn(world);

        expect(made.base).toBe(newer);
        expect(made.startNote).toBeUndefined();
        // Also where the ref is only in the packed list, as after git's own upkeep.
        world.git("pack-refs", "--all");

        const latest = world.colleague();

        await expect(fetchIn(world)).resolves.toStrictEqual({ branch: "main", commit: latest });

        // What came from the remote does not read as work that was not pushed.
        expect(git(made.path, "rev-list", "--count", "HEAD", "--not", "--remotes").trim()).toBe("0");
    });

    it("fetches the project's branch, also one the folder does not have yet", async () => {
        const world = makeWorld();
        const develop = world.colleague("develop");

        await expect(startIn(world, { startBranches: PROJECT })).resolves.toMatchObject({ base: develop });
        expect(world.git("rev-parse", "refs/remotes/origin/develop").trim()).toBe(develop);
    });

    it("keeps commits that were not pushed, and says when the remote has others", async () => {
        const world = makeWorld();

        world.git("commit", "-q", "--allow-empty", "-m", "not pushed");

        const mine = world.git("rev-parse", "HEAD").trim();
        const ahead = await startIn(world);

        expect(ahead.base).toBe(mine);
        expect(ahead.startNote).toBeUndefined();

        world.colleague();

        const apart = await startIn(world, { container: ahead.container, id: "4e5f6071", live: 1 });

        expect(apart.base).toBe(mine);
        expect(apart.startNote).toContain("the branch here has commits of its own");
        expect(apart.startNote).toContain(mine.slice(0, 10));
    });

    it("does not ask the remote on a branch it was never told of", async () => {
        const world = makeWorld();

        world.git("checkout", "-q", "-b", "mine");
        await expect(fetchIn(world)).resolves.toBeUndefined();
        world.git("checkout", "-q", "--detach");
        await expect(fetchIn(world)).resolves.toBeUndefined();
        expect(world.talks()).toStrictEqual([]);
    });

    it("writes the reflog line a fetch writes, and none where the repository keeps no log", async () => {
        const world = makeWorld();
        const before = world.git("rev-parse", "refs/remotes/origin/main").trim();

        world.colleague();
        await fetchIn(world);
        expect(world.git("reflog", "show", "--format=%gs", "refs/remotes/origin/main").split("\n", 1)[0]).toBe("fetch origin: fast-forward");
        expect(world.git("rev-parse", "refs/remotes/origin/main@{1}").trim()).toBe(before);

        const log = path.join(world.folder, ".git", "logs", "refs", "remotes", "origin", "main");
        const lines = readFileSync(log, "utf8");

        world.git("config", "core.logAllRefUpdates", "false");
        world.colleague();
        await expect(fetchIn(world)).resolves.toHaveProperty("commit");
        expect(readFileSync(log, "utf8")).toBe(lines);
    });

    it("reads the person's wish for no reflog as git does, also for a branch that is new here", async () => {
        const world = makeWorld();
        const logs = path.join(world.folder, ".git", "logs", "refs", "remotes", "origin");
        const develop = world.colleague("develop");

        // The repository's own yes, which `git init` writes, goes before the person's no.
        git(world.folder, "config", "--global", "core.logAllRefUpdates", "off");
        await expect(fetchIn(world, { startBranches: PROJECT })).resolves.toStrictEqual({ branch: "develop", commit: develop });
        expect(existsSync(path.join(logs, "develop"))).toBe(true);

        const other = world.colleague("other");

        world.git("config", "--unset", "core.logAllRefUpdates");
        await expect(fetchIn(world, { startBranches: [{ branch: "other", repository: "https://github.com/acme/app" }] })).resolves.toStrictEqual({ branch: "other", commit: other });
        expect(existsSync(path.join(logs, "other"))).toBe(false);
    });

    it("fetches a branch that a tag has the name of", async () => {
        const world = makeWorld();

        world.git("tag", "main");

        const newer = world.colleague();

        await expect(startIn(world)).resolves.toMatchObject({ base: newer });
    });

    it("takes a folder whose approval spells it another way than git does", async () => {
        const world = makeWorld();
        const newer = world.colleague();

        if (process.platform === "win32") {
            await expect(fetchIn(world, { folderPath: path.toNamespacedPath(world.folder) })).resolves.toStrictEqual({ branch: "main", commit: newer });

            return;
        }

        const shouted = path.join(world.parent, "REPO");

        // A disk that tells the two names apart has no such folder yet.
        if (!existsSync(shouted)) {
            symlinkSync(world.folder, shouted);
        }

        // Read by the rules of Windows, where the two are one folder.
        await expect(fetchIn(world, { folderPath: shouted }, { platform: "win32" })).resolves.toStrictEqual({ branch: "main", commit: newer });
    });

    it("takes what somebody else's fetch wrote meanwhile", async () => {
        const world = makeWorld();
        const first = world.colleague();

        world.git("fetch", "-q", path.join(world.parent, "remote.git"), "main");

        const tree = world.git("rev-parse", [first, "^{tree}"].join("")).trim();
        const other = world.git("commit-tree", "-p", first, "-m", "later", tree).trim();
        const store: typeof gitReceive = async (request) => {
            world.git("update-ref", "refs/remotes/origin/main", other);

            return await gitReceive(request);
        };

        await expect(fetchIn(world, {}, { store })).resolves.toStrictEqual({ branch: "main", commit: other });
    });
});

describe("a fetch that does not work", () => {
    const refused: [string, BaseReason, (world: BaseWorld) => void][] = [
        ["offline", "offline", (world) => world.serve('echo "ssh: connect to host github.com port 22: Network is unreachable" >&2; exit 255')],
        ["a key that is not accepted", "sign_in", (world) => world.serve('echo "git@github.com: Permission denied (publickey)." >&2; exit 255')],
        ["a host key that is not known", "sign_in", (world) => world.serve('echo "Host key verification failed." >&2; exit 255')],
        ["a remote that fails", "failed", (world) => world.serve("exit 1")],
        ["a branch that is gone there", "branch_missing", (world) => git(path.join(world.parent, "remote.git"), "branch", "-m", "main", "trunk")],
        ["no remote", "no_remote", (world) => world.git("remote", "remove", "origin")],
        ["a host that is not on the list", "unsupported", (world) => world.git("remote", "set-url", "origin", "git@git.example.com:acme/app.git")],
        ["a folder", "unsupported", (world) => world.git("remote", "set-url", "origin", path.join(world.parent, "remote.git"))],
        ["a program", "unsupported", (world) => world.git("remote", "set-url", "origin", `ext::sh -c touch% ${world.marker}`)],
    ];

    it.each(refused)("starts from the local commit and says so: %s", async (_name, reason, arrange) => {
        const world = makeWorld();
        const mine = world.git("rev-parse", "HEAD").trim();

        world.colleague();
        arrange(world);
        await expect(fetchIn(world)).resolves.toStrictEqual({ reason });

        const made = await startIn(world);

        expect(made.base).toBe(mine);
        expect(made.startNote).toBe(startNote(reason, mine, world.git("log", "-1", "--format=%cs", mine).trim()));
        expect(existsSync(world.marker)).toBe(false);
    });

    it("leaves nothing of a transfer that was cut off in the repository", async () => {
        const world = makeWorld();
        const stalled = path.join(world.parent, "stalled").replaceAll("\\", "/");
        const over = new AbortController();
        const bare = path.join(world.parent, "remote.git").replaceAll("\\", "/");

        writeFileSync(path.join(world.parent, "theirs", "large.bin"), randomBytes(2 * 1024 * 1024));
        world.colleague();
        const gone = path.join(world.parent, "gone").replaceAll("\\", "/");

        // Hands the first megabyte on as it comes, and then nothing more until it is told that the connection is gone, which ends a real ssh.
        world.serve(
            `git upload-pack "${bare}" | perl -e 'my $n = 0; while ($n < 1000000 and my $r = sysread(STDIN, my $b, 4096)) { syswrite(STDOUT, $b); $n += $r } open(F, ">", $ARGV[0]); close(F); until (-e $ARGV[1]) { select(undef, undef, undef, 0.05) }' "${stalled}" "${gone}"`,
        );

        const objects = (): string[] => readdirSync(path.join(world.folder, ".git", "objects"), { encoding: "utf8", recursive: true }).toSorted((a, b) => a.localeCompare(b));
        const before = objects();
        const fetched = fetchIn(world, {}, { limit: () => over.signal });

        await vi.waitFor(() => expect(existsSync(stalled)).toBe(true), { timeout: 10_000 });
        over.abort();
        await expect(fetched).resolves.toStrictEqual({ reason: "slow" });
        expect(objects()).toStrictEqual(before);
        // Nor of the folder it was fetched into, once git and what it started have gone.
        writeFileSync(gone, "");
        await vi.waitFor(() => expect(readdirSync(world.env.scratch)).toStrictEqual([]), { timeout: 10_000 });
    });

    it("answers at the limit when what it waits for is not git", async () => {
        const world = makeWorld();
        const over = new AbortController();
        const store = async (): Promise<boolean> => {
            over.abort();

            return await new Promise(() => {});
        };

        world.colleague();
        await expect(fetchIn(world, {}, { limit: () => over.signal, store })).resolves.toStrictEqual({ reason: "slow" });
    });

    it.skipIf(process.platform === "win32")("ends git when the app is gone", async () => {
        const { args, command } = withLifeline("/bin/sleep", ["600"]);
        const child = spawn(command, args, { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] });
        const ended = new Promise((resolve) => {
            child.once("exit", resolve);
        });

        // What the system does with it when the app ends, however it ends.
        child.stdio[3]?.destroy();
        await ended;
        expect(child.signalCode).toBe("SIGTERM");
    });

    it.skipIf(process.platform === "win32").each(["slow", "stopped"] as const)("ends git and all it started when it is %s", async (reason) => {
        const world = makeWorld();
        const pids = path.join(world.parent, "pids");
        const over = new AbortController();

        // One that does not listen to the end of its input, and has a child of its own.
        world.serve(`sleep 600 & echo "$$ $!" > "${pids}.new"; mv "${pids}.new" "${pids}"; wait`);

        const fetched = reason === "slow" ? fetchIn(world, {}, { limit: () => over.signal }) : fetchIn(world, {}, {}, over.signal);

        await vi.waitFor(() => expect(existsSync(pids)).toBe(true), { timeout: 10_000 });

        const started = readFileSync(pids, "utf8").trim().split(" ").map(Number);

        expect(started.map((pid) => isAlive(pid))).toStrictEqual([true, true]);
        over.abort();
        await expect(fetched).resolves.toStrictEqual({ reason });
        await vi.waitFor(() => expect(started.map((pid) => isAlive(pid))).toStrictEqual([false, false]));
    });

    it.skipIf(process.platform === "win32")("answers at the limit though a program that left git's group still holds its output", async () => {
        const world = makeWorld();
        const pid = path.join(world.parent, "pid");
        const over = new AbortController();

        world.serve(`exec perl -MPOSIX -e 'fork and wait, exit; POSIX::setsid(); open(F, ">", $ARGV[0]); print F $$; close(F); sleep 600' "${pid}"`);

        const fetched = fetchIn(world, {}, { limit: () => over.signal });

        await vi.waitFor(() => expect(existsSync(pid) && readFileSync(pid, "utf8")).toMatch(PID), { timeout: 10_000 });

        try {
            over.abort();
            await expect(fetched).resolves.toStrictEqual({ reason: "slow" });
        } finally {
            process.kill(Number(readFileSync(pid, "utf8")));
        }
    });

    it("fails where https asks for a sign-in, and starts no helper that could ask the person", async () => {
        const world = makeWorld();
        let asked = 0;
        const server = createServer((_request, response) => {
            asked += 1;
            response.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
        });

        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", resolve);
        });

        const { port } = server.address() as AddressInfo;
        let said = "";
        const local: Git = async (args, options) => {
            const result = await hermeticGit(
                ["-c", "protocol.http.allow=always", ...args.map((argument) => (argument === "https://github.com/acme/app.git" ? `http://127.0.0.1:${String(port)}/app.git` : argument))],
                options,
            );

            said += result.stderr ?? "";

            return result;
        };
        // In a config a backslash begins an escape, so not as Windows spells it.
        const marker = world.marker.replaceAll("\\", "/");

        world.git("remote", "set-url", "origin", "https://github.com/acme/app.git");
        writeFileSync(path.join(home(), ".gitconfig"), `[credential]\n\thelper = "!touch '${marker}';"\n[core]\n\taskPass = "touch '${marker}'"\n`);

        try {
            // The helper does leave its mark where git may ask: without that, a mark that is missing would say nothing.
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
            spawnSync("git", ["credential", "fill"], {
                cwd: world.folder,
                env: { ...process.env, GIT_ASKPASS: "", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
                input: "protocol=https\nhost=github.com\n\n",
            });
            expect(existsSync(world.marker)).toBe(true);
            rmSync(world.marker);

            const fetched = await fetchIn(world, {}, { git: local });

            expect(asked).toBeGreaterThan(0);
            expect(fetched, said).toStrictEqual({ reason: "sign_in" });
            expect(existsSync(world.marker)).toBe(false);
        } finally {
            server.close();
            writeFileSync(path.join(home(), ".gitconfig"), "");
        }
    });

    it("tells ssh to ask nothing and to leave nothing open, whatever the person's own setting says", async () => {
        const world = makeWorld();

        vi.stubEnv("SSH_AUTH_SOCK", path.join(world.parent, "a password manager.sock"));
        writeFileSync(path.join(home(), ".gitconfig"), `[core]\n\tsshCommand = ${world.ssh} -oBatchMode=no -i ~/.ssh/work\n`);

        try {
            await fetchIn(world);

            const [asked = ""] = world.talks();

            expect(asked.indexOf("-oBatchMode=yes")).toBeLessThan(asked.indexOf("-oBatchMode=no"));
            expect(asked).toContain("-oStrictHostKeyChecking=yes");
            expect(asked).toContain("-oControlMaster=no");
            expect(asked).toContain("-oIdentityAgent=none");
            expect(asked).toContain("/.ssh/work");
        } finally {
            writeFileSync(path.join(home(), ".gitconfig"), "");
        }
    });
});

describe("a repository whose config an agent wrote", () => {
    const entries = (marker: string): [string, string][] => {
        const run = `touch '${marker}';`;

        return [
            ["core.sshCommand", run],
            ["remote.origin.uploadpack", run],
            ["remote.origin.vcs", "ext"],
            ["remote.origin.proxy", "http://127.0.0.1:1"],
            ["credential.helper", `!${run}`],
            ["credential.https://github.com.helper", `!${run}`],
            ["core.askPass", run],
            ["core.fsmonitor", run],
            ["core.gitProxy", run],
            ["core.alternateRefsCommand", run],
            ["hook.x.command", `touch '${marker}' #`],
            ["hook.x.event", "reference-transaction"],
            ["protocol.ext.allow", "always"],
            ["http.proxy", "http://127.0.0.1:1"],
            ["http.sslVerify", "false"],
            ["include.path", "/nonexistent"],
            [`url.ext::sh -c touch% ${marker}% .insteadOf`, "git@github.com:"],
        ];
    };

    it("runs nothing of it: a config like that is not fetched under", async () => {
        const world = makeWorld();

        for (const [key, value] of entries(world.marker)) {
            world.git("config", key, value);
            // eslint-disable-next-line no-await-in-loop -- one entry at a time in one repository
            await expect(fetchIn(world), key).resolves.toStrictEqual({ reason: "failed" });
            world.git("config", "--unset-all", key);
        }

        expect(existsSync(world.marker)).toBe(false);
        expect(world.talks()).toStrictEqual([]);
    });

    it("runs nothing of it when it is written right after the check, and none of the repository's hooks", async () => {
        const world = makeWorld();
        const newer = world.colleague();
        const written = entries(world.marker).filter(([name]) => !name.startsWith("url.") && name !== "include.path");
        let isWritten = false;
        const interrupted: Git = async (args, options) => {
            // The first step after the settings were judged.
            if (!isWritten && args.includes("symbolic-ref")) {
                isWritten = true;

                for (const [key, value] of written) {
                    world.git("config", key, value);
                }
            }

            return await hermeticGit(args, options);
        };

        writeFileSync(path.join(world.folder, ".git", "hooks", "reference-transaction"), `#!/bin/sh\ntouch '${world.marker}'\n`, { mode: 0o755 });

        await expect(fetchIn(world, {}, { git: interrupted })).resolves.toStrictEqual({ branch: "main", commit: newer });
        expect(isWritten).toBe(true);
        expect(existsSync(world.marker)).toBe(false);
        // The server's side is asked for by its own name, not the one the repository gives.
        expect(world.talks()).toHaveLength(1);
        expect(world.talks()[0]).toMatch(ASKED_LAST);
    });

    it("does not follow a rewrite of the address to a program", async () => {
        const world = makeWorld();
        const interrupted: Git = async (args, options) => {
            if (args.includes("symbolic-ref")) {
                world.git("config", `url.ext::sh -c touch% ${world.marker}% .insteadOf`, "git@github.com:");
            }

            return await hermeticGit(args, options);
        };

        await expect(fetchIn(world, {}, { git: interrupted })).resolves.toStrictEqual({ reason: "unsupported" });
        expect(existsSync(world.marker)).toBe(false);
    });
});

describe.skipIf(process.platform === "win32")("a repository whose files an agent replaced", () => {
    it("writes nothing through a link in the place of a folder of refs", async () => {
        const world = makeWorld();
        const outside = path.join(world.parent, "outside");
        const request = { startBranches: [{ branch: "x/config", repository: "https://github.com/acme/app" }] };

        mkdirSync(outside);
        world.colleague("x/config");
        symlinkSync(outside, path.join(world.folder, ".git", "refs", "remotes", "origin", "x"));

        await expect(fetchIn(world, request)).resolves.toStrictEqual({ reason: "failed" });
        expect(readdirSync(outside)).toStrictEqual([]);
    });

    it.each(["info/exclude", "info/attributes"])("does not wait for a pipe at %s", async (name) => {
        const world = makeWorld();
        const pipe = path.join(world.folder, ".git", name);

        // eslint-disable-next-line sonarjs/no-os-command-from-path -- a pipe in the test's own folder
        execFileSync("sh", ["-c", 'rm -f "$1"; mkfifo "$1"', "sh", pipe]);

        await expect(fetchIn(world)).resolves.toStrictEqual({ branch: "main", commit: world.git("rev-parse", "HEAD").trim() });
    });
});

describe("starts at the same time in one folder", () => {
    const sharedIn = (world: BaseWorld): BaseFetches =>
        new BaseFetches(async (request, stop) => await fetchBase(request, { git: world.env.git, scratch: world.env.scratch, store: gitReceive }, stop));

    it("share one fetch and start from the same commit", async () => {
        const world = makeWorld();
        const newer = world.colleague();
        const shared = sharedIn(world);
        const request = { folderPath: world.folder, startBranches: [] };

        await expect(Promise.all([shared.run(request, NEVER), shared.run(request, NEVER)])).resolves.toStrictEqual([
            { branch: "main", commit: newer },
            { branch: "main", commit: newer },
        ]);
        expect(world.talks()).toHaveLength(1);

        // Not kept: the next start asks again.
        await shared.run(request, NEVER);
        expect(world.talks()).toHaveLength(2);
    });

    it("go on when one of them is stopped, and end the fetch with the last", async () => {
        const world = makeWorld();
        const go = path.join(world.parent, "go");
        const newer = world.colleague();

        world.serve(`while [ ! -e "${go}" ]; do sleep 0.05; done\nexec git upload-pack "${path.join(world.parent, "remote.git").replaceAll("\\", "/")}"`);

        const shared = sharedIn(world);
        const request = { folderPath: world.folder, startBranches: [] };
        const first = new AbortController();
        const stopped = shared.run(request, first.signal);
        const kept = shared.run(request, NEVER);

        first.abort();
        await expect(stopped).resolves.toStrictEqual({ reason: "stopped" });
        writeFileSync(go, "");
        await expect(kept).resolves.toStrictEqual({ branch: "main", commit: newer });

        const last = new AbortController();
        let ended: AbortSignal | undefined;
        const lone = new BaseFetches(async (_request, stop) => {
            ended = stop;

            return await new Promise(() => {});
        }).run(request, last.signal);

        last.abort();
        await expect(lone).resolves.toStrictEqual({ reason: "stopped" });
        expect(ended?.aborted).toBe(true);
    });

    it("wait fifteen seconds at most, and leave the fetch going for the next one", async () => {
        vi.useFakeTimers();

        try {
            let bring: (result: { branch: string; commit: string }) => void = () => {};
            let ended: AbortSignal | undefined;
            const fetch = vi.fn(async (_request: BaseRequest, stop: AbortSignal) => {
                ended = stop;

                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                return await new Promise<{ branch: string; commit: string }>((resolve) => {
                    bring = resolve;
                });
            });
            const shared = new BaseFetches(fetch);
            const request = { folderPath: "/code/repo", startBranches: [] };
            const first = shared.run(request, NEVER);

            await vi.advanceTimersByTimeAsync(BASE_WAIT_MS);
            await expect(first).resolves.toStrictEqual({ reason: "slow" });
            expect(ended?.aborted).toBe(false);

            // The next chat finds it under way, and its Stop does not end what the first one left going.
            const stop = new AbortController();
            const second = shared.run(request, stop.signal);
            const third = shared.run(request, NEVER);

            stop.abort();
            await expect(second).resolves.toStrictEqual({ reason: "stopped" });
            expect(ended?.aborted).toBe(false);
            bring({ branch: "main", commit: "a" });
            await expect(third).resolves.toStrictEqual({ branch: "main", commit: "a" });
            expect(fetch).toHaveBeenCalledOnce();

            // Once it is over, the one after asks again.
            const fourth = shared.run(request, NEVER);

            bring({ branch: "main", commit: "b" });
            await expect(fourth).resolves.toStrictEqual({ branch: "main", commit: "b" });
            expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});
