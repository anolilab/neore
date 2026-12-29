/**
 * The app's lines about a thread (`AcpManager.tellThread`): owed until a session of the thread has said one, so a start that opened no agent
 * or a switch between two does not lose it; bounded; and gone with the thread's sessions.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AcpManager } from "./manager";
import { spawnAgent } from "./process";
import { Scratch } from "./testing/harness";

let scratch: Scratch;
let manager: AcpManager;
let sessions = 0;

beforeEach(() => {
    scratch = new Scratch();
    manager = new AcpManager({ appVersion: "9.9.9", cancelGraceMs: 400, onChange: () => {}, plan: (_key, folder) => scratch.plan({}, folder), spawn: spawnAgent, startupTimeoutMs: 8000 });
});

afterEach(async () => {
    await manager.closeAll();
    scratch.dispose();
});

/** A session of the thread, as a start the backend asked for opens it. */
const startFor = async (threadId: string): Promise<string> => {
    sessions += 1;

    return await manager.startSession("fake", "Fake", scratch.work, { folderId: "folder-1", sessionId: `session-${String(sessions)}`, threadId });
};

/** Runs one turn and returns what the chat shows of its reply. */
const replyOf = async (id: string): Promise<string> => {
    manager.send(id, "go on");
    await expect.poll(() => manager.snapshot(id).status, { timeout: 8000 }).toBe("idle");

    return manager.snapshot(id).turns.at(-1)?.text ?? "";
};

describe("lines about a thread", () => {
    it("are said by the next session when the thread has none, and by no session after that one", async () => {
        manager.tellThread("t1", "setup failed", { isForAgent: true });

        expect(await replyOf(await startFor("t1"))).toContain("setup failed");
        expect(await replyOf(await startFor("t1"))).not.toContain("setup failed");
    });

    it("stay owed when the session that was told ends before it could say them", async () => {
        const first = await startFor("t1");

        manager.tellThread("t1", "setup failed", { isForAgent: true });
        // No turn ran in it: the chat never had the line.
        const second = await startFor("t1");

        expect(manager.statusOf(first)).toBe("ended");
        expect(await replyOf(second)).toContain("setup failed");
    });

    it("are told to the next agent when the first never read them, without a second line in the chat", async () => {
        const told = (): string[] => scratch.log().flatMap((entry) => entry.prompt?.includes("setup failed") === true ? [entry.prompt] : []);

        manager.tellThread("t1", "setup failed", { isForAgent: true });

        const first = await startFor("t1");

        // A command stays first, so the chat shows the line and this agent is not given it.
        manager.send(first, "/compact");
        await expect.poll(() => manager.snapshot(first).status, { timeout: 8000 }).toBe("idle");
        expect(manager.snapshot(first).turns.at(-1)?.text).toContain("setup failed");
        expect(told()).toHaveLength(0);

        expect(await replyOf(await startFor("t1"))).not.toContain("setup failed");
        expect(told()).toEqual(["setup failed\n\ngo on"]);

        await replyOf(await startFor("t1"));
        expect(told()).toHaveLength(1);
    });

    it("are said at once by the thread's session, and by no other thread's", async () => {
        const mine = await startFor("t1");
        const other = await startFor("t2");

        manager.tellThread("t1", "setup failed", { isForAgent: true });

        expect(await replyOf(other)).not.toContain("setup failed");
        expect(await replyOf(mine)).toContain("setup failed");
    });

    it("are kept for a thread only up to four, the newest", async () => {
        for (const number of [1, 2, 3, 4, 5]) {
            manager.tellThread("t1", `line ${String(number)}`, { isForAgent: false });
        }

        const reply = await replyOf(await startFor("t1"));

        expect(reply).not.toContain("line 1");
        expect(reply).toContain("line 2");
        expect(reply).toContain("line 5");
    });

    it("stay owed when a session is ended because another took the chat over", async () => {
        const first = await startFor("t1");

        manager.tellThread("t1", "setup failed", { isForAgent: true });
        await manager.closeIdle(first);

        expect(manager.statusOf(first)).toBe("ended");
        expect(await replyOf(await startFor("t1"))).toContain("setup failed");
    });

    it("go when the person closes the thread's session", async () => {
        const first = await startFor("t1");

        manager.tellThread("t1", "setup failed", { isForAgent: true });
        await manager.close(first);

        expect(await replyOf(await startFor("t1"))).not.toContain("setup failed");
    });
});
