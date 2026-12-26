/** When a running turn's agent counts as silent, read through what the web and the phone poll (`getStreamText`): the age of the newest stored event. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getStreamText } from "../../chat/streaming/persistent/library";
import schema from "../../schema";
import { HOST_SILENT_AFTER_MS } from "./constants";

const START = 10_000_000_000;
const MINUTE = 60_000;

type Row = Record<string, unknown>;

let harness: ReturnType<typeof lunoraTest>;
let streamId: string;
let deviceId: string;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => await harness.run(work as never);

beforeEach(async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { model: "m", status: "running", title: "t", userId: "u1" });

        deviceId = await ctx.db.insert("devices", { createdAt: 0, name: "Laptop", platform: "linux", userId: "u1" });
        await ctx.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude",
            createdAt: 0,
            deviceId,
            folderId: "f1",
            folderLabel: "neore",
            hostSessionId: "s1",
            status: "busy",
            threadId,
            updatedAt: 0,
            userId: "u1",
        });
        streamId = await ctx.db.insert("persistentStreams", {
            expiresAt: START + HOST_SILENT_AFTER_MS,
            hostState: "running",
            hostTurnId: "t1",
            messageId: "m1",
            producer: "host",
            runSeq: 1,
            status: "streaming",
            streamingConfig: { contentType: "text", model: "host" },
            threadId,
            userId: "u1",
        });
    });
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

/** What the agent reports at the start of the turn, and then nothing. */
const say = async (...events: Row[]) =>
    await run(async (ctx) => {
        for (const [seq, event] of events.entries()) {
            await ctx.db.insert("persistentChunks", { event, seq, streamId, text: "" });
        }
    });

/** The minutes the chat shows after `minutes` on a computer whose app was heard of just now, or `heardAgo` earlier. */
const silentAfter = async (minutes: number, heardAgo = 0): Promise<number | undefined> => {
    vi.setSystemTime(START + minutes * MINUTE);
    await run(async (ctx) => await ctx.db.patch("devices", deviceId, { lastSeenAt: Date.now() - heardAgo }));

    const body = (await run(async (ctx) => await ctx.runQuery(getStreamText, { streamId }))) as { hostActivity?: { silentMinutes?: number } };

    return body.hostActivity?.silentMinutes;
};

const TOOL = { id: "a", kind: "tool", title: "Run a", toolKind: "execute" };
const CHILD = { id: "c", kind: "child_tool", spawnId: "s", title: "Run c", toolKind: "execute" };

describe("an agent that goes silent in a running turn", () => {
    it("is told with the minutes since its last sign, from ten minutes on, and no more once it moves", async () => {
        await say({ kind: "turn_start", text: "" });

        await expect(silentAfter(9)).resolves.toBeUndefined();
        await expect(silentAfter(10)).resolves.toBe(10);
        await expect(silentAfter(75)).resolves.toBe(75);

        await run(async (ctx) => await ctx.db.insert("persistentChunks", { reasoning: "Hm.", seq: 1, streamId, text: "" }));

        await expect(silentAfter(76)).resolves.toBeUndefined();
    });

    it("keeps the plan and the calls beside it", async () => {
        await say({ ...TOOL, status: "completed" });
        vi.setSystemTime(START + 10 * MINUTE);
        await run(async (ctx) => await ctx.db.patch("devices", deviceId, { lastSeenAt: Date.now() }));

        await expect(run(async (ctx) => await ctx.runQuery(getStreamText, { streamId }))).resolves.toMatchObject({
            hostActivity: { silentMinutes: 10, tools: [{ id: "a", status: "completed" }] },
        });
    });

    it.each([
        ["a call runs", [{ ...TOOL, status: "in_progress" }]],
        ["a call waits to run", [{ ...TOOL, status: "pending" }]],
        ["a call of its child runs", [{ ...CHILD, status: "in_progress" }]],
        ["it waits for the linked server", [{ kind: "linked_server", waiting: true }]],
    ] as [string, Row[]][])("is not silent while %s", async (_case, events) => {
        await say(...events);

        await expect(silentAfter(60)).resolves.toBeUndefined();
    });

    it.each([
        [
            "the call ended",
            [
                { ...TOOL, status: "in_progress" },
                { ...TOOL, status: "failed" },
            ],
        ],
        [
            "the child ended with a call open",
            [
                { ...CHILD, status: "in_progress" },
                { kind: "child_end", spawnId: "s", status: "completed" },
            ],
        ],
        [
            "the server answered",
            [
                { kind: "linked_server", waiting: true },
                { kind: "linked_server", waiting: false },
            ],
        ],
    ] as [string, Row[]][])("is silent again once %s", async (_case, events) => {
        await say(...events);

        await expect(silentAfter(60)).resolves.toBe(60);
    });

    it.each([
        ["it waits for a permission", { hostPendingPermissions: ["r1"] }, undefined],
        ["it waits for the answer to a question", { hostQuestionSlots: [{ asked: 0 }] }, undefined],
        ["its question was answered", { hostQuestionSlots: [{ asked: 0, ended: 1 }] }, 60],
        ["the computer has only taken the message", { hostState: "received" }, undefined],
        ["the turn has ended", { status: "done" }, undefined],
    ])("reads the turn's own state: %s", async (_case, stream, minutes) => {
        await say({ kind: "turn_start", text: "" });
        await run(async (ctx) => await ctx.db.patch("persistentStreams", streamId, stream));

        await expect(silentAfter(60)).resolves.toBe(minutes);
    });

    it("is not told of a computer that is offline, which has words of its own", async () => {
        await say({ kind: "turn_start", text: "" });

        await expect(silentAfter(60, 5 * MINUTE)).resolves.toBeUndefined();
    });
});
