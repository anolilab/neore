/**
 * The manager's part of file checkpoints, through a real scripted agent: a session on this computer's own folder records its turns under the root
 * the core named for it, a server's does not, and `rootBusy` / `holdHooks` answer for the sessions of one root.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Checkpoints } from "./checkpoints";
import type { CheckpointEvent, CheckpointRoot } from "./checkpoints/types";
import { HookApprovals } from "./hooks/approvals";
import { HookRunner } from "./hooks/runner";
import type { SessionObserver } from "./ingest";
import { AcpManager } from "./manager";
import { spawnAgent } from "./process";
import { CANCEL_ANSWERED_MS, Scratch } from "./testing/harness";
import { FakeFs } from "./testing/hook-fs";

let scratch: Scratch;
let stateFolder: string;
let released: (() => void) | undefined;
const seen: string[] = [];
const roots: CheckpointRoot[] = [];

const event = (state: "after" | "before"): CheckpointEvent => {
    return { fileCount: 1, id: `ckpt_${"d".repeat(40)}`, kind: "checkpoint", state, status: "recorded" };
};

/** A recorder that can be held in the middle of `before`, as a capture of a large folder is. */
const recorder = (options: { hold?: boolean } = {}): Pick<Checkpoints, "afterTurn" | "beforeTurn" | "turnFiles"> => {
    let gate: Promise<void> = Promise.resolve();

    if (options.hold === true) {
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
        gate = new Promise<void>((resolve) => {
            released = resolve;
        });
    }

    return {
        afterTurn: async (root: CheckpointRoot) => {
            roots.push(root);
            seen.push("after");

            return event("after");
        },
        beforeTurn: async (root: CheckpointRoot) => {
            roots.push(root);
            seen.push("before");
            await gate;

            return event("before");
        },
        turnFiles: async () => undefined,
    };
};

const observed = (): SessionObserver => {
    return {
        checkpoint: (_id, _turn, posted) => {
            seen.push(`posted:${posted.state}`);
        },
        permissionRequested: () => {},
        permissionResolved: () => {},
        sessionEnded: () => {},
        sessionOpened: () => {},
        text: () => {},
        thought: () => {},
        tool: () => {},
        turnEnded: () => {},
        turnStarted: () => {},
    };
};

const make = (options: { checkpoints?: Pick<Checkpoints, "afterTurn" | "beforeTurn" | "turnFiles">; folderIsRemote?: boolean; worktreeId?: string } = {}): AcpManager =>
    new AcpManager({
        appVersion: "9.9.9",
        cancelGraceMs: CANCEL_ANSWERED_MS,
        checkpoints: options.checkpoints,
        folderIsRemote: options.folderIsRemote,
        hooks: { approvals: new HookApprovals(path.join(stateFolder, "approvals.json")), fs: new FakeFs(scratch.work) },
        hostInfo: () => {
            return { folderId: "folder-1", folderLabel: "project", ...(options.worktreeId !== undefined && { worktreeId: options.worktreeId }) };
        },
        observer: observed(),
        onChange: () => {},
        plan: (_key, folder) => scratch.plan({}, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

beforeEach(() => {
    scratch = new Scratch();
    stateFolder = mkdtempSync(path.join(tmpdir(), "neore-checkpoints-state-"));
    seen.length = 0;
    roots.length = 0;
    released = undefined;
});

afterEach(() => {
    released?.();
    scratch.dispose();
    rmSync(stateFolder, { force: true, recursive: true });
});

describe("a manager that records turns", () => {
    it("records a session's turn under the root the core named, posts both states, and takes the turn through the agent", async () => {
        const manager = make({ checkpoints: recorder(), worktreeId: "ab12cd34" });
        const id = await manager.startSession("fake", "Fake", scratch.work);

        manager.send(id, "say hi");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(seen).toEqual(["before", "posted:before", "after", "posted:after"]);
        expect(roots[0]).toEqual({ folderId: "folder-1", path: scratch.work, worktreeId: "ab12cd34" });
        expect(scratch.methods()).toContain("session/prompt");
        manager.killAll();
    });

    it("records nothing for a manager of a server's folders", async () => {
        const manager = make({ checkpoints: recorder(), folderIsRemote: true });
        const id = await manager.startSession("fake", "Fake", scratch.work);

        manager.send(id, "say hi");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(seen).toEqual([]);
        manager.killAll();
    });

    it("says its root is busy while a turn is being recorded, and not before or after", async () => {
        const manager = make({ checkpoints: recorder({ hold: true }) });
        const id = await manager.startSession("fake", "Fake", scratch.work);
        const root = { folderId: "folder-1" };

        expect(manager.rootBusy(root)).toBe(false);

        manager.send(id, "say hi");
        await expect.poll(() => seen.includes("before")).toBe(true);

        expect(manager.rootBusy(root)).toBe(true);
        expect(manager.rootBusy({ folderId: "folder-2" })).toBe(false);
        expect(manager.rootBusy({ folderId: "folder-1", worktreeId: "ab12cd34" })).toBe(false);

        released?.();
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

        expect(manager.rootBusy(root)).toBe(false);
        manager.killAll();
    });

    it("still says its root is busy when no recorder is attached, as when posting is switched off: a restore waits for the turn either way", async () => {
        const manager = make();
        const id = await manager.startSession("fake", "Fake", scratch.work);

        manager.send(id, "say hi");

        expect(manager.rootBusy({ folderId: "folder-1" })).toBe(true);
        await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");
        expect(manager.rootBusy({ folderId: "folder-1" })).toBe(false);
        manager.killAll();
    });

    it("keeps a session busy for a restore from the moment it ends until its agent's process has exited, and keeps it listed meanwhile", async () => {
        const manager = make({ checkpoints: recorder() });
        const id = await manager.startSession("fake", "Fake", scratch.work);
        const root = { folderId: "folder-1" };

        expect(manager.rootBusy(root)).toBe(false);

        // `end()` marks the session ended at once; the process is still stopping.
        const closing = manager.close(id);

        expect(manager.snapshot(id).status).toBe("ended");
        expect(manager.rootBusy(root)).toBe(true);

        manager.remove(id);
        expect(manager.rootBusy(root)).toBe(true);

        await closing;

        expect(manager.rootBusy(root)).toBe(false);
        manager.remove(id);
        expect(() => manager.snapshot(id)).toThrow();
        manager.killAll();
    });

    it("holds the hooks of the root's sessions quiet, and only theirs, until the hold is let go", async () => {
        const hold = vi.spyOn(HookRunner.prototype, "holdForRestore");
        const manager = make({ checkpoints: recorder() });

        await manager.startSession("fake", "Fake", scratch.work);

        manager.holdHooks({ folderId: "elsewhere" })();
        expect(hold).not.toHaveBeenCalled();

        const release = manager.holdHooks({ folderId: "folder-1" });

        expect(hold).toHaveBeenCalledTimes(1);
        release();
        manager.killAll();
        hold.mockRestore();
    });
});
