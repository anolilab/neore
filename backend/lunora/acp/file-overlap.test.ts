/**
 * Two of a person's chats changing the same file in the same folder of one computer (`lib/file-overlap.ts`): which ends of a turn warn both chats, which
 * stay silent, and what the owner is shown. Turns are sent and ended as the app and the computer do, and the job each end queues is then run by hand;
 * only the clock is moved.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hostFixtures } from "../../test/acp-host-fixtures";
import type { Device, Row } from "../../test/acp-host-fixtures";
import { signedIn } from "../../test/signed-in";

const registry = vi.hoisted(() => new Map<string, unknown>());

/** What a test makes throw: the comparison itself (through the hash it takes of each path), or the queueing of its job. */
const broken = vi.hoisted(() => {
    return { compare: false, queue: false };
});

vi.mock("../lib/crypto", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/crypto")>();

    return {
        ...original,
        sha256Hex: async (text: string) => {
            if (broken.compare && text.endsWith(".ts")) {
                throw new Error("no hash");
            }

            return await original.sha256Hex(text);
        },
    };
});

vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/shard-scheduler")>();

    return {
        ...original,
        runAfterOnShard: async (...args: Parameters<typeof original.runAfterOnShard>) => {
            if (broken.queue) {
                throw new Error("no scheduler");
            }

            return await original.runAfterOnShard(...args);
        },
    };
});

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { recordChangedFiles } = await import("./file-overlap");
const { getHostSession } = await import("./functions");
const { applyHostEvents } = await import("./ingest");
const { finishHostTurn } = await import("./lib/finish");
const { OVERLAP_CLOSE_MS, OVERLAP_SHOWN_MS } = await import("./lib/file-overlap");
const { liveHostStream } = await import("./lib/waiting-requests");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_projects", await import("../agent/projects"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let device: Device;

const { insertUser, openSession, pairedDevice, rows, run, sendText } = hostFixtures({ harness: () => harness, ownerId: () => ownerId });

const chat = async (hostSessionId: string, on: Device = device): Promise<string> => await openSession(on, hostSessionId);

const send = async (threadId: string): Promise<void> => {
    expect(await sendText(threadId)).toMatchObject({ outcome: "sent" });
    // The computer took the prompt: a few unclaimed commands are all it may have waiting.
    const calls = await rows("deviceCalls", { status: "pending" });

    for (const call of calls) {
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call["_id"], { status: "completed" }));
    }
};

const ran = new Set<string>();

/** Runs the comparisons that ends of turns queued, and no other job: the harness would run every timeout with them. */
const compare = async (): Promise<void> => {
    for (const job of harness.scheduler.list()) {
        if (job.functionPath !== "acp_file_overlap:recordChangedFiles" || ran.has(job.id)) {
            continue;
        }

        ran.add(job.id);
        await run(async (ctx) => await ctx.runMutation(recordChangedFiles, job.args));
    }
};

/** Ends the chat's running turn, as the computer's `turn_end` with a summary of `paths` does. */
const endUncompared = async (threadId: string, paths: string[]): Promise<void> => {
    await run(async (ctx) => {
        const stream = await liveHostStream(ctx, threadId as never);
        const files = paths.map((path) => {
            return { added: 1, path, removed: 0 };
        });

        await finishHostTurn(ctx, stream as never, { reason: "finished", ...(files.length > 0 && { changes: { files } }) }, Date.now());
    });
};

const end = async (threadId: string, paths: string[]): Promise<void> => {
    await endUncompared(threadId, paths);
    await compare();
};

const turn = async (threadId: string, ...paths: string[]): Promise<void> => {
    await send(threadId);
    await end(threadId, paths);
};

/** Moves the clock, with the computer still heard of: a send to one that went quiet is refused. */
const later = async (ms: number): Promise<void> => {
    vi.setSystemTime(Date.now() + ms);
    await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { lastSeenAt: Date.now() }));
};

const overlapsOf = async (threadId: string, userId = ownerId): Promise<{ files: string[]; isLocked?: true; threadId: string; title?: string }[]> => {
    const view = (await signedIn(harness, userId).query(getHostSession as never, { threadId } as never)) as { fileOverlaps?: never[] } | null;

    return view?.fileOverlaps ?? [];
};

const patchSession = async (threadId: string, fields: Row): Promise<void> => {
    const [session] = await rows("acpSessions", { threadId });

    await run(async (ctx) => await ctx.db.patch("acpSessions", session?.["_id"], fields));
};

const patchThread = async (threadId: string, fields: Row): Promise<void> => {
    await run(async (ctx) => await ctx.db.patch("threads", threadId, fields));
};

beforeEach(async () => {
    broken.compare = false;
    broken.queue = false;
    ran.clear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
    device = await pairedDevice(ownerId);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("the warning for two chats that changed the same file", () => {
    it("is raised in both chats, names only the shared files and links the other", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await turn(first, "src/a.ts", "src/only-first.ts");
        expect(await overlapsOf(first)).toEqual([]);

        await later(60_000);
        await turn(second, "src/a.ts", "src/only-second.ts");

        expect(await overlapsOf(second)).toMatchObject([{ files: ["src/a.ts"], threadId: first, title: "Claude Code · neore" }]);
        expect(await overlapsOf(first)).toMatchObject([{ files: ["src/a.ts"], threadId: second }]);
    });

    it("adds a later shared file to the files already named for that chat", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await turn(first, "a.ts", "b.ts");
        await turn(second, "a.ts");
        await turn(second, "b.ts");

        const [warning] = await overlapsOf(first);

        expect(warning?.files.toSorted((a, b) => a.localeCompare(b))).toEqual(["a.ts", "b.ts"]);
    });

    it("counts a change made while the other chat's turn ran, however long that turn took", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await send(second);
        await turn(first, "a.ts");
        await later(3 * OVERLAP_CLOSE_MS);
        await end(second, ["a.ts"]);

        expect(await overlapsOf(first)).toHaveLength(1);
    });

    it("stays silent for changes that were not close in time, unless the other chat is working", async () => {
        const idle = await chat("s1");
        const working = await chat("s2");
        const third = await chat("s3");

        await turn(idle, "a.ts");
        await turn(working, "b.ts");
        await send(working);
        await later(OVERLAP_CLOSE_MS + 60_000);
        await turn(third, "a.ts", "b.ts");

        expect(await overlapsOf(idle)).toEqual([]);
        expect(await overlapsOf(third)).toMatchObject([{ files: ["b.ts"], threadId: working }]);
    });

    it("is shown for a while and then no more", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await turn(first, "a.ts");
        await turn(second, "a.ts");

        expect(await overlapsOf(first)).toHaveLength(1);

        await later(OVERLAP_SHOWN_MS + 1);

        expect(await overlapsOf(first)).toEqual([]);

        // The stored warning goes with the chat's next change.
        await turn(first, "b.ts");

        const [session] = await rows("acpSessions", { threadId: first });

        expect(session).not.toHaveProperty("fileOverlaps");
    });

    it("stays silent for a chat in a worktree, and warns for one that fell back to the folder", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await patchSession(second, { worktreeId: "0a1b2c3d", worktreeState: "active" });
        await turn(first, "a.ts");
        await turn(second, "a.ts");

        expect(await overlapsOf(first)).toEqual([]);

        await patchSession(second, { worktreeState: "failed" });
        await turn(second, "a.ts");

        expect(await overlapsOf(first)).toHaveLength(1);
    });

    it("stays silent across folders and across computers", async () => {
        const elsewhere = await pairedDevice(ownerId);
        const first = await chat("s1");
        const otherComputer = await chat("s2", elsewhere);
        const otherFolder = await chat("s3");

        await patchSession(otherFolder, { folderId: "f2" });
        await turn(first, "a.ts");
        await turn(otherComputer, "a.ts");
        await turn(otherFolder, "a.ts");

        expect(await overlapsOf(first)).toEqual([]);
        expect(await overlapsOf(otherComputer)).toEqual([]);
        expect(await overlapsOf(otherFolder)).toEqual([]);

        const sameFolder = await chat("s4");

        await later(1000);
        await turn(first, "a.ts");
        await turn(sameFolder, "a.ts");
        await turn(first, "a.ts");

        expect(await overlapsOf(first)).toMatchObject([{ threadId: sameFolder }]);
    });

    it("ends the turn and still finds the newest chats when more sessions changed files than one turn reads", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await turn(first, "a.ts");

        const [mine] = await rows("acpSessions", { threadId: first });
        // A copy of the first chat's session as it was before any change of its own was recorded.
        const session = Object.fromEntries(Object.entries(mine as Row).filter(([key]) => !["_creationTime", "_id", "changedAt", "changedFiles"].includes(key)));

        await run(async (ctx) => {
            for (let index = 0; index < 60; index += 1) {
                await ctx.db.insert("acpSessions", { ...session, changedAt: Date.now() - 60_000, hostSessionId: `old-${String(index)}` });
            }
        });
        await turn(second, "a.ts");

        expect(await overlapsOf(second)).toMatchObject([{ files: ["a.ts"], threadId: first }]);
        expect(await run(async (ctx) => await liveHostStream(ctx, second as never))).toBeNull();
    });

    it("never counts another person's chat", async () => {
        const first = await chat("s1");
        const second = await chat("s2");
        const stranger = await insertUser();
        const [mine] = await rows("acpSessions", { threadId: first });

        await turn(first, "a.ts");
        // The same folder of the same computer, as another account's rows would name it.
        await run(async (ctx) => await ctx.db.patch("acpSessions", mine?.["_id"], { userId: stranger }));
        await turn(second, "a.ts");

        expect(await overlapsOf(second)).toEqual([]);
        expect(await overlapsOf(second, stranger)).toEqual([]);

        const mineToo = await chat("s3");

        await turn(mineToo, "a.ts");

        expect(await overlapsOf(mineToo)).toMatchObject([{ threadId: second }]);
    });

    it("stays silent when a chat takes a file over from one that changed it before the chat existed, until the first changes it again", async () => {
        const first = await chat("s1");

        await turn(first, "a.ts");
        await later(20 * 60_000);

        const second = await chat("s2");

        await turn(second, "a.ts");

        expect(await overlapsOf(first)).toEqual([]);
        expect(await overlapsOf(second)).toEqual([]);

        await turn(first, "a.ts");

        expect(await overlapsOf(first)).toMatchObject([{ threadId: second }]);
        expect(await overlapsOf(second)).toMatchObject([{ threadId: first }]);
    });

    it("warns a new chat about a file changed before it existed while the earlier chat still works", async () => {
        const first = await chat("s1");

        await turn(first, "a.ts");
        await send(first);
        await later(20 * 60_000);

        const second = await chat("s2");

        await turn(second, "a.ts");

        expect(await overlapsOf(second)).toMatchObject([{ threadId: first }]);
    });

    it("finds a live chat behind more trashed ones than it warns about", async () => {
        const live = await chat("s1");
        const mine = await chat("s0");
        const trashed: string[] = [];

        await turn(live, "a.ts");

        for (let index = 0; index < 5; index += 1) {
            const threadId = await chat(`gone-${String(index)}`);

            await later(1000);
            await turn(threadId, "a.ts");
            trashed.push(threadId);
        }

        for (const threadId of trashed) {
            await patchThread(threadId, { deleted: true });
        }

        await later(1000);
        await turn(mine, "a.ts");

        expect(await overlapsOf(mine)).toMatchObject([{ threadId: live }]);
    });

    it("neither records nor names a temporary chat", async () => {
        const temporary = await chat("s1");
        const first = await chat("s2");
        const second = await chat("s3");

        await patchThread(temporary, { isTemporary: true });
        await turn(temporary, "a.ts");
        await turn(first, "a.ts");

        expect(await overlapsOf(first)).toEqual([]);

        await turn(second, "a.ts");

        expect(await overlapsOf(second)).toMatchObject([{ threadId: first }]);

        await patchThread(first, { isTemporary: true });

        expect(await overlapsOf(second)).toEqual([]);
    });

    it("takes the files from the computer's own turn_end post", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await turn(first, "src/a.ts");
        await send(second);

        const stream = await run(async (ctx) => await liveHostStream(ctx, second as never));

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [
                        { kind: "turn_start", text: "x" },
                        { kind: "turn_end", reason: "finished", summary: { files: [{ added: 1, path: "src/a.ts", removed: 0 }] } },
                    ],
                    firstSeq: 0,
                    sessionId: "s2",
                    threadId: second,
                    turnId: stream?.hostTurnId,
                }),
        );
        await compare();

        expect(await overlapsOf(second)).toMatchObject([{ files: ["src/a.ts"], threadId: first }]);
    });

    it("never costs a turn its reply: not when comparing its files throws, nor when the job cannot be queued", async () => {
        const first = await chat("s1");
        const ended = async (): Promise<void> => {
            const replies = await rows("messages", { threadId: first });

            expect(replies.filter((message) => (message["message"] as Row)["role"] === "assistant")).not.toHaveLength(0);
            expect(await run(async (ctx) => await liveHostStream(ctx, first as never))).toBeNull();
        };

        await send(first);
        broken.compare = true;
        await endUncompared(first, ["a.ts"]);

        await ended();
        await expect(compare()).rejects.toThrow("no hash");

        broken.compare = false;
        broken.queue = true;
        await send(first);
        await endUncompared(first, ["a.ts"]);

        await ended();
    });

    it("does not name a locked chat, drops a deleted one, and shows nothing inside a locked one", async () => {
        const first = await chat("s1");
        const second = await chat("s2");

        await turn(first, "a.ts");
        await turn(second, "a.ts");
        await patchThread(first, { lockedAt: Date.now() });

        const [warning] = await overlapsOf(second);

        expect(warning).toMatchObject({ isLocked: true, threadId: first });
        expect(warning).not.toHaveProperty("title");
        expect(await overlapsOf(first)).toEqual([]);

        await patchThread(first, { deleted: true });

        expect(await overlapsOf(second)).toEqual([]);
    });
});
