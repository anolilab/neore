/**
 * The setup script of a new worktree: what runs only after the person's approval of exactly that text, what the script is given (with real
 * `bash` processes started the way agents are), and what ends it (with a stub process).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { agentSpawner } from "../process";
import { stubProcess } from "../testing/stub-process";
import { SetupApprovals } from "./approvals";
import { runSetupScript, SETUP_OUTPUT_KEEP_BYTES, SETUP_TIMEOUT_MS } from "./run";
import { MAX_SETUP_BYTES, readSetupScript } from "./script";
import type { SetupStart, WorktreeSetupOptions } from "./worktree-setup";
import { approvedFolderOf, SETUP_NOTES, WorktreeSetup } from "./worktree-setup";

let root = "";
let folder = "";
let worktree = "";

beforeEach(async () => {
    const made = await mkdtemp(path.join(tmpdir(), "worktree-setup-"));

    root = await realpath(made);
    folder = path.join(root, "repo");
    worktree = path.join(root, "repo.neore-worktrees", "0a1b2c3d");
    await mkdir(folder, { recursive: true });
    await mkdir(worktree, { recursive: true });
});

afterEach(async () => {
    await rm(root, { force: true, recursive: true });
});

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

const writeSetup = async (where: string, script: string): Promise<void> => {
    await mkdir(path.join(where, ".neore"), { recursive: true });
    await writeFile(path.join(where, ".neore", "setup"), script);
};

/** As `CloneRuns`: a signal per run, and the ids that are registered now. */
const runs = () => {
    const running = new Map<string, AbortController>();

    return {
        begin: vi.fn((id: string, _folder?: string) => {
            const controller = new AbortController();

            running.set(id, controller);

            return controller.signal;
        }),
        cancel: (id: string) => running.get(id)?.abort(),
        end: (id: string) => {
            running.delete(id);
        },
        running,
    };
};

const setupWith = (overrides: Partial<WorktreeSetupOptions> = {}) => {
    const approvals = new SetupApprovals(path.join(root, "approvals.json"));
    const registry = runs();
    const spawn = vi.fn(agentSpawner());
    const setup = new WorktreeSetup({
        approvals,
        awaited: () => false,
        environment: async () => { return { NEORE: "1", NEORE_SETUP: "fresh", PATH: "/usr/bin:/bin" }; },
        logDirectory: path.join(root, "logs"),
        runs: registry,
        spawn,
        ...overrides,
    });

    return { approvals, registry, setup, spawn };
};

/** Writes the script into both checkouts and approves it for the folder. */
const approved = async (script: string, overrides: Partial<WorktreeSetupOptions> = {}) => {
    const made = setupWith(overrides);

    await writeSetup(folder, script);
    await writeSetup(worktree, script);
    await made.setup.approve(folder, hashOf(script));

    return made;
};

const paired = (): boolean => true;

const endOf = async (start: SetupStart | undefined): Promise<string | undefined> => {
    if (start === undefined || !("ended" in start)) {
        throw new Error(`expected a run, got ${JSON.stringify(start)}`);
    }

    return await start.ended;
};

describe.skipIf(process.platform === "win32")("the setup script of a new worktree", () => {
    it("does nothing for a checkout without one", async () => {
        const { setup, spawn } = setupWith();

        expect(await setup.begin("s1", folder, worktree, paired)).toBeUndefined();
        expect(spawn).not.toHaveBeenCalled();
    });

    it("never runs a script nobody approved, and says where to approve it", async () => {
        const { setup, spawn } = setupWith();

        await writeSetup(worktree, "touch ran\n");

        expect(await setup.begin("s1", folder, worktree, paired)).toEqual({ note: SETUP_NOTES.notApproved });
        expect(spawn).not.toHaveBeenCalled();
        expect(existsSync(path.join(worktree, "ran"))).toBe(false);
    });

    it("runs the approved script in the worktree with only the environment it is given, and keeps its output outside the worktree", async () => {
        vi.stubEnv("SETUP_TEST_SECRET", "not for scripts");

        // A shell's variables, not this file's.
        // eslint-disable-next-line no-template-curly-in-string -- `${BASH_SOURCE[0]}` is read by bash
        const script = 'echo "cwd=$(pwd) zero=$0 source=${BASH_SOURCE[0]}"\necho "env=$NEORE$NEORE_SETUP secret=$SETUP_TEST_SECRET" >&2\ntouch ran\n';
        const { registry, setup } = await approved(script);
        const start = await setup.begin("s1", folder, worktree, paired);

        expect(start).toMatchObject({ hold: true });
        // Registered with the worktree as its folder: a quit asks first and no removal takes the folder away.
        expect(registry.begin).toHaveBeenCalledExactlyOnceWith("setup:s1", worktree);
        expect(await endOf(start)).toBeUndefined();
        expect(registry.running.size).toBe(0);
        expect(existsSync(path.join(worktree, "ran"))).toBe(true);
        expect(existsSync(path.join(folder, "ran"))).toBe(false);

        const left = await readdir(worktree);

        expect(left).toHaveLength(2);
        expect(left).toEqual(expect.arrayContaining([".neore", "ran"]));

        const view = await setup.view(folder);

        expect(view.last?.output).toContain(`cwd=${worktree} zero=./.neore/setup source=./.neore/setup`);
        expect(view.last?.output).toContain("env=1fresh secret=\n");
        expect(view.last?.result).toContain("ran to the end");

        vi.unstubAllEnvs();
    });

    it("does not run a version that differs from the approved one, and offers that version for approval", async () => {
        const { setup, spawn } = await approved("echo one\n");

        await writeSetup(worktree, "touch ran\n");

        expect(await setup.begin("s1", folder, worktree, paired)).toEqual({ note: SETUP_NOTES.changed });
        expect(spawn).not.toHaveBeenCalled();

        const view = await setup.view(folder);

        expect(view).toMatchObject({ state: "approved", worktree: { approved: false, hash: hashOf("touch ran\n"), script: "touch ran\n" } });

        await setup.approve(folder, hashOf("touch ran\n"));

        expect(await endOf(await setup.begin("s2", folder, worktree, paired))).toBeUndefined();
        expect(existsSync(path.join(worktree, "ran"))).toBe(true);
    });

    it("approves only the text that was shown", async () => {
        const { approvals, setup } = setupWith();

        await writeSetup(folder, "echo now\n");

        await expect(setup.approve(folder, hashOf("echo before\n"))).rejects.toThrow("review it again");
        expect(approvals.get(folder)).toBeUndefined();
        expect(await setup.view(folder)).toMatchObject({ approved: false, hash: hashOf("echo now\n"), script: "echo now\n", state: "unapproved" });
    });

    it("gives a failure's exit code and nothing else", async () => {
        const { setup } = await approved("echo /private/path\nexit 3\n");
        const note = await endOf(await setup.begin("s1", folder, worktree, paired));

        expect(note).toContain("failed with exit code 3");
        expect(note).not.toContain("/private/path");
        expect(note).not.toContain(root);
    });

    it.each([
        ["a Stop of its thread", async (setup: WorktreeSetup) => setup.stop("s1")],
        ["taking the approval back", async (setup: WorktreeSetup) => await setup.revoke(folder)],
    ])("is killed at once by %s", async (_name, end) => {
        const { child, spawn } = stubProcess();
        const { registry, setup } = await approved("sleep 30\n", { spawn });
        const start = await setup.begin("s1", folder, worktree, paired);

        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        await end(setup);

        expect(child.killNow).toHaveBeenCalled();
        expect(await endOf(start)).toBe(SETUP_NOTES.stopped);
        expect(registry.running.size).toBe(0);
    });

    it("does not start when it was stopped before it could", async () => {
        const registry = runs();
        const { setup, spawn } = await approved("touch ran\n", {
            environment: async () => {
                registry.cancel("setup:s1");

                return { PATH: "/usr/bin:/bin" };
            },
            runs: registry,
        });

        expect(await endOf(await setup.begin("s1", folder, worktree, paired))).toBe(SETUP_NOTES.stopped);
        expect(spawn).not.toHaveBeenCalled();
    });

    it("runs a script that only calls itself when it is run as a file, as with bash in the cloud", async () => {
        // eslint-disable-next-line no-template-curly-in-string -- `${BASH_SOURCE[0]}` is read by bash
        const { setup } = await approved('main() { touch ran; }\nif [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main; fi\n');

        expect(await endOf(await setup.begin("s1", folder, worktree, paired))).toBeUndefined();
        expect(existsSync(path.join(worktree, "ran"))).toBe(true);
    });

    it("has started the script by the time the start goes on, also when the agent is not held", async () => {
        const { child, spawn } = stubProcess();
        const { setup } = await approved("sleep 30\n", { spawn });

        setup.setHold(folder, false);

        const start = await setup.begin("s1", folder, worktree, paired);

        expect(spawn).toHaveBeenCalledOnce();
        child.killNow();
        await endOf(start);
    });

    it("keeps a Stop that came before its start was known, for ten minutes", async () => {
        const { setup, spawn } = await approved("touch ran\n");

        setup.stop("s1");
        setup.stop("late");
        setup.starting("s1", "t1");

        expect(await endOf(await setup.begin("s1", folder, worktree, paired))).toBe(SETUP_NOTES.stopped);
        expect(spawn).not.toHaveBeenCalled();
        expect(setup.wasStopped("s1")).toBe(true);

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 11 * 60_000);
        setup.starting("late", "t2");
        vi.useRealTimers();

        expect(setup.wasStopped("late")).toBe(false);
    });

    it("takes the Stop mark off the one session a later message was sent to", () => {
        const { setup } = setupWith();

        setup.starting("s1", "t1");
        setup.starting("s2", "t1");
        setup.stop("s2", "turn-1");
        setup.stop("early", "turn-1");
        setup.wanted("s2", "turn-2");
        setup.wanted("early", "turn-2");
        setup.starting("early", "t2");

        expect(setup.wasStopped("s2")).toBe(false);
        expect(setup.wasStopped("early")).toBe(false);
        expect(setup.wasStopped("s1")).toBe(true);
    });

    it.each([
        ["after its start", (setup: WorktreeSetup) => {
            setup.starting("s1", "t1");
            setup.stop("s1", "turn-1");
            setup.stop("s1", "turn-2");
            setup.wanted("s1", "turn-1");
        }],
        ["before its start", (setup: WorktreeSetup) => {
            setup.stop("s1", "turn-1");
            setup.stop("s1", "turn-2");
            setup.wanted("s1", "turn-1");
            setup.starting("s1", "t1");
        }],
        ["before its start, its message after it", (setup: WorktreeSetup) => {
            setup.stop("s1", "turn-1");
            setup.starting("s1", "t1");
            setup.wanted("s1", "turn-1");
        }],
    ])("keeps the mark of a Stop that came %s when the message it named arrives late", (_name, deliver) => {
        const { setup } = setupWith();

        deliver(setup);
        expect(setup.wasStopped("s1")).toBe(true);

        setup.wanted("s1", "turn-3");
        expect(setup.wasStopped("s1")).toBe(false);
    });

    it("leaves another session of the thread, and its script, alone while a message waits for it", async () => {
        const { child, spawn } = stubProcess();
        const { setup } = await approved("sleep 30\n", { awaited: (sessionId) => sessionId === "s2", spawn });

        setup.starting("s1", "t1");
        setup.starting("s2", "t1");

        const start = await setup.begin("s2", folder, worktree, paired);

        setup.stop("s1", "turn-1");
        expect(setup.wasStopped("s1")).toBe(true);
        expect(setup.wasStopped("s2")).toBe(false);
        expect(child.killNow).not.toHaveBeenCalled();

        // A Stop that names it holds, whatever waits.
        setup.stop("s2", "turn-2");
        expect(setup.wasStopped("s2")).toBe(true);
        expect(await endOf(start)).toBe(SETUP_NOTES.stopped);
    });

    it("is stopped by a Stop of any session of the thread, not only the one whose start runs it", async () => {
        const { child, spawn } = stubProcess();
        const { setup } = await approved("sleep 30\n", { spawn });

        setup.starting("s1", "t1");
        setup.setHold(folder, false);

        const start = await setup.begin("s1", folder, worktree, paired);

        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        // A switch or `/clear`: the thread's next session, whose start makes nothing.
        setup.starting("s2", "t1");
        setup.stop("other");
        expect(child.killNow).not.toHaveBeenCalled();

        setup.stop("s2");

        expect(child.killNow).toHaveBeenCalled();
        expect(await endOf(start)).toBe(SETUP_NOTES.stopped);
    });

    it("takes a Stop that overtook a start as a Stop of its thread", async () => {
        const { child, spawn } = stubProcess();
        const { setup } = await approved("sleep 30\n", { spawn });

        setup.starting("s1", "t1");
        setup.setHold(folder, false);

        const start = await setup.begin("s1", folder, worktree, paired);

        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        setup.stop("s2");
        expect(child.killNow).not.toHaveBeenCalled();

        setup.starting("s2", "t1");

        expect(child.killNow).toHaveBeenCalled();
        expect(setup.wasStopped("s1")).toBe(true);
        expect(await endOf(start)).toBe(SETUP_NOTES.stopped);
    });

    it("registers no run for a pairing that went while the script was read", async () => {
        const { registry, setup, spawn } = await approved("touch ran\n");

        expect(await setup.begin("s1", folder, worktree, () => false)).toEqual({ note: SETUP_NOTES.notStarted });
        expect(registry.begin).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
    });

    it("does not run for a start that was stopped while its worktree was being made", async () => {
        const { setup, spawn } = await approved("touch ran\n");

        setup.starting("s1", "t1");
        setup.stop("s1");

        const start = await setup.begin("s1", folder, worktree, paired);

        expect(setup.wasStopped("s1")).toBe(true);
        expect(start).toMatchObject({ hold: true });
        expect(await endOf(start)).toBe(SETUP_NOTES.stopped);
        expect(spawn).not.toHaveBeenCalled();
    });

    it("leaves no log behind once the approval is taken back, also for a run that was under way", async () => {
        const { child, spawn } = stubProcess();
        const { setup } = await approved("sleep 30\n", { spawn });
        const start = await setup.begin("s1", folder, worktree, paired);

        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        child.stdout.write("half done\n");
        await setup.revoke(folder);
        await endOf(start);

        expect(existsSync(path.join(root, "logs")) ? await readdir(path.join(root, "logs")) : []).toEqual([]);

        const view = await setup.view(folder);

        expect(view.last).toBeUndefined();
    });

    it("drops the approval of a folder no agent is approved for any more, and keeps the others", async () => {
        const { approvals, setup } = await approved("true\n");

        approvals.approve("/code/kept", "hash");
        await setup.keepOnly(new Set(["/code/kept"]));

        expect(approvals.get(folder)).toBeUndefined();
        expect(approvals.get("/code/kept")).toBeDefined();
    });

    it("looks again right before it runs, and skips a script that changed in between", async () => {
        const { setup, spawn } = await approved("echo one\n", {
            environment: async () => {
                await writeSetup(worktree, "touch ran\n");

                return { PATH: "/usr/bin:/bin" };
            },
        });

        expect(await endOf(await setup.begin("s1", folder, worktree, paired))).toBe(SETUP_NOTES.changed);
        expect(spawn).not.toHaveBeenCalled();
    });

    it("says whether the agent waits, as the person chose for the folder", async () => {
        const { setup } = await approved("true\n");

        setup.setHold(folder, false);

        const start = await setup.begin("s1", folder, worktree, paired);

        expect(start).toMatchObject({ hold: false });
        await endOf(start);
    });

    it("is not run on Windows, and says so only for a checkout that has one", async () => {
        const { setup, spawn } = await approved("touch ran\n", { platform: "win32" });

        expect(await setup.begin("s1", folder, worktree, paired)).toEqual({ note: SETUP_NOTES.windows });
        await rm(path.join(worktree, ".neore"), { recursive: true });
        expect(await setup.begin("s1", folder, worktree, paired)).toBeUndefined();
        expect(spawn).not.toHaveBeenCalled();
    });

    it("never stops a start: what cannot be looked at becomes a note", async () => {
        const approvals = new SetupApprovals(path.join(root, "approvals.json"));

        vi.spyOn(approvals, "get").mockImplementation(() => {
            throw new Error("the disk is gone");
        });
        await writeSetup(worktree, "true\n");

        const { setup } = setupWith({ approvals });

        expect(await setup.begin("s1", folder, worktree, paired)).toEqual({ note: SETUP_NOTES.notStarted });
    });
});

describe("reading a setup script", () => {
    it("takes only a plain text file inside the checkout that reads as it runs", async () => {
        const read = async (content: Buffer | string) => {
            await writeSetup(worktree, "");
            await writeFile(path.join(worktree, ".neore", "setup"), content);

            return await readSetupScript(worktree);
        };

        expect(await readSetupScript(worktree)).toEqual({ state: "none" });
        expect(await read("echo ok\r\n")).toEqual({ hash: hashOf("echo ok\r\n"), state: "ok", text: "echo ok\r\n" });
        expect(await read("echo \u{202E} hidden")).toEqual({ state: "invalid" });
        expect(await read("echo \u{1B}[2K")).toEqual({ state: "invalid" });

        // Nothing that shows as nothing: a zero-width space, a soft hyphen, a byte order mark, a line separator, a filler and a tag character.
        for (const unseen of ["\u{200B}", "\u{AD}", "\u{FEFF}", "\u{2028}", "\u{3164}", "\u{E0061}"]) {
            // eslint-disable-next-line no-await-in-loop -- one file, written and read in turn
            expect(await read(`echo a${unseen}b\n`)).toEqual({ state: "invalid" });
        }

        expect(await read("\u{FEFF}echo ok\n")).toEqual({ state: "invalid" });
        expect(await read(Buffer.from([0xff, 0xfe, 0x00]))).toEqual({ state: "invalid" });
        expect(await read("#".repeat(MAX_SETUP_BYTES + 1))).toEqual({ state: "invalid" });
    });

    // A link needs a privilege on Windows, where setup is not run anyway.
    it.skipIf(process.platform === "win32")("refuses a link, so nothing outside the checkout is shown or run", async () => {
        await writeFile(path.join(root, "outside"), "echo outside\n");
        await mkdir(path.join(worktree, ".neore"));
        await symlink(path.join(root, "outside"), path.join(worktree, ".neore", "setup"));

        expect(await readSetupScript(worktree)).toEqual({ state: "invalid" });
    });
});

describe("the approvals of setup scripts", () => {
    const file = (): string => path.join(root, "approvals.json");

    it("holds the agent for a new approval, keeps the choice for the next one, and survives a restart", () => {
        const approvals = new SetupApprovals(file());

        approvals.setHold("/a", false);
        expect(approvals.get("/a")).toBeUndefined();

        approvals.approve("/a", "one");
        expect(approvals.get("/a")).toEqual({ hash: "one", hold: true });

        approvals.setHold("/a", false);
        approvals.approve("/a", "two");
        expect(new SetupApprovals(file()).get("/a")).toEqual({ hash: "two", hold: false });

        approvals.revoke("/a");
        expect(new SetupApprovals(file()).get("/a")).toBeUndefined();
    });

    it("keeps no more than two hundred folders, dropping the oldest", () => {
        const approvals = new SetupApprovals(file());

        for (let index = 0; index <= 200; index += 1) {
            approvals.approve(`/folder-${String(index)}`, "hash");
        }

        expect(approvals.get("/folder-0")).toBeUndefined();
        expect(approvals.get("/folder-200")).toBeDefined();
    });

    it("approves nothing from a damaged file", async () => {
        await writeFile(file(), "{ not json");

        expect(new SetupApprovals(file()).get("/a")).toBeUndefined();

        await writeFile(file(), JSON.stringify({ approvals: { "/a": "one" }, version: 1 }));

        expect(new SetupApprovals(file()).get("/a")).toBeUndefined();
    });

    it("is looked up by an approved folder's id only", () => {
        const view = { consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: "/code/repo" }] };

        expect(approvedFolderOf(view, "f1")).toBe("/code/repo");
        expect(() => approvedFolderOf(view, "f2")).toThrow("not approved");
    });
});

describe("the time limit of a setup script", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("stops the process and everything it started, politely first", async () => {
        vi.useFakeTimers();

        const { child, spawn } = stubProcess();
        const running = runSetupScript({ cwd: "/code/worktree", env: {}, signal: new AbortController().signal, spawn });

        await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS - 1);
        expect(child.stop).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(child.stop).toHaveBeenCalledOnce();

        const { outcome } = await running;

        expect(outcome).toEqual({ status: "timeout" });
    });

    it("keeps the last of a long output", async () => {
        const { child, exit, spawn } = stubProcess();
        const running = runSetupScript({ cwd: "/code/worktree", env: {}, signal: new AbortController().signal, spawn });

        child.stdout.write(Buffer.alloc(SETUP_OUTPUT_KEEP_BYTES, "a"));
        child.stdout.write("the end");
        exit(0);

        const { outcome, output } = await running;

        expect(outcome).toEqual({ status: "finished" });
        expect(output).toHaveLength(SETUP_OUTPUT_KEEP_BYTES);
        expect(output.subarray(-7).toString("utf8")).toBe("the end");
    });
});
