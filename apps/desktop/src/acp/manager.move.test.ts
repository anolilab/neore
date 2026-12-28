/** What a move needs of the session manager (`moveBlocker`, `holdForMove`): when a session may move, and that a turn cannot start in it meanwhile. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionObserver } from "./host-events";
import { AcpManager } from "./manager";
import { spawnAgent } from "./process";
import { CANCEL_ANSWERED_MS, Scratch } from "./testing/harness";

let scratch: Scratch;
let manager: AcpManager;

const observer = (): SessionObserver =>
    ({
        forkHold: async () => "clear",
        permissionRequested: vi.fn(),
        permissionResolved: vi.fn(),
        sessionEnded: vi.fn(),
        sessionOpened: vi.fn(),
        text: vi.fn(),
        thought: vi.fn(),
        tool: vi.fn(),
        turnEnded: vi.fn(),
        turnStarted: vi.fn(),
        turnStartPosted: async () => undefined,
    }) as unknown as SessionObserver;

const start = async (): Promise<string> => {
    const id = await manager.startSession("fake", "Fake", scratch.work);

    await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

    return id;
};

beforeEach(() => {
    scratch = new Scratch();
    manager = new AcpManager({ appVersion: "9.9.9", cancelGraceMs: CANCEL_ANSWERED_MS, observer: observer(), onChange: () => {}, plan: (_key, folder) => scratch.plan({}, folder), spawn: spawnAgent, startupTimeoutMs: 8000 });
});

afterEach(() => {
    manager.killAll();
    scratch.dispose();
});

describe("a session that may move", () => {
    it("is one that is open and idle with nothing queued, and is not one that is gone or unknown", async () => {
        const id = await start();

        expect(manager.moveBlocker(id)).toBeUndefined();
        expect(manager.moveBlocker("nobody")).toBe("session_gone");
        expect(manager.terminalCount(id)).toBe(0);
        expect(manager.threadOf(id)).toBeUndefined();
    });

    it("is not one that takes a turn, and not one while another chat of its folder does", async () => {
        const id = await start();
        const other = await start();

        manager.send(other, "work, please");
        expect(manager.moveBlocker(other)).toBe("not_idle");
        expect(manager.moveBlocker(id)).toBe("other_chat_running");

        manager.cancel(other);
        await expect.poll(() => manager.statusOf(other), { timeout: 8000 }).toBe("idle");
        await expect.poll(() => manager.moveBlocker(id), { timeout: 8000 }).toBeUndefined();
    });
});

describe("a session held for a move", () => {
    it("refuses a prompt typed here and one the backend sends, once, and takes turns again when the hold ends", async () => {
        const id = await start();
        const release = manager.holdForMove(id);

        expect(release).toBeDefined();
        // Held once: a second move, or a second hold, is work running.
        expect(manager.moveBlocker(id)).toBe("work_running");
        expect(manager.holdForMove(id)).toBeUndefined();
        await expect(manager.sendLocal(id, "typed meanwhile")).rejects.toThrow("moved to a worktree");
        expect(() => manager.send(id, "sent meanwhile")).toThrow("moved to a worktree");
        expect(manager.statusOf(id)).toBe("idle");

        release?.();
        release?.();
        expect(manager.moveBlocker(id)).toBeUndefined();
        expect(manager.send(id, "after the move").status).toBe("started");
    });

    it("reads as gone when another session took its id meanwhile", async () => {
        const options = { folderId: "folder-1", sessionId: "web-1", threadId: "thread-1" };

        await manager.startSession("fake", "Fake", scratch.work, options);
        await expect.poll(() => manager.statusOf("web-1"), { timeout: 8000 }).toBe("idle");

        const release = manager.holdForMove("web-1");

        expect(manager.isOpen("web-1")).toBe(true);
        await manager.startSession("fake", "Fake", scratch.work, options);
        await expect.poll(() => manager.statusOf("web-1"), { timeout: 8000 }).toBe("idle");
        expect(manager.isOpen("web-1")).toBe(false);

        release?.();
        expect(manager.isOpen("web-1")).toBe(true);
    });

    it("cannot be held for a session that is busy", async () => {
        const id = await start();

        manager.send(id, "busy");
        expect(manager.holdForMove(id)).toBeUndefined();
        expect(manager.holdForMove("nobody")).toBeUndefined();
    });
});
