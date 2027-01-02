/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * The coding-agent part of the account export and erasure. The export pages (`next` until none) so a long history
 * is complete and no page holds more than a bounded amount; erasure reaches the host streams, their event chunks
 * and the sessions of the user it is run for, and no one else's.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { erasePersistentStreamsForUser } from "../chat/gdpr";
import { tokenRow } from "../../test/gateway-token-fixtures";
import schema from "../schema";
import { collectAcpSessionPages, collectAcpSessionsForExport, collectGatewayTokensForExport, deleteUserAcpSessions } from "./gdpr";

const A = "user-a";
const B = "user-b";

type Harness = ReturnType<typeof lunoraTest>;
type Cursor = { page?: string; phase: "events" | "sessions"; seq?: number };
type Page = { events: { event: Record<string, any>; seq: number; threadId: string; turnId: string }[]; next?: Cursor; sessions: Record<string, any>[] };

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const insertDevice = async (userId: string) =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("devices", { createdAt: 0, encryptedSecret: "x", name: "Laptop", platform: "linux", userId }),
    )) as string;

const insertSession = async (userId: string, deviceId: string, index: number) =>
    await harness.run(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { runner: "host", status: "active", title: `T${String(index)}`, userId });

        await ctx.db.insert("acpSessions", {
            agentKey: "claude",
            agentLabel: "Claude Code",
            createdAt: index,
            deviceId,
            folderId: "f",
            folderLabel: "neore",
            hostSessionId: `h${String(index)}`,
            status: "idle",
            threadId,
            updatedAt: index,
            userId,
        });

        return threadId as string;
    });

/** A host stream with `count` chunks: a prompt, then text chunks with a tool event after every `every`th one. */
const insertTurn = async (userId: string, threadId: string, turnId: string, count: number, every = 2) =>
    await harness.run(async (ctx: any) => {
        const streamId = await ctx.db.insert("persistentStreams", {
            expiresAt: 0,
            hostTurnId: turnId,
            messageId: "m",
            producer: "host",
            status: "done",
            streamingConfig: { contentType: "text", model: "host" },
            threadId,
            userId,
        });

        await ctx.db.insert("persistentChunks", { event: { kind: "turn_start", text: "" }, seq: 0, streamId, text: "" });

        for (let seq = 1; seq < count; seq += 1) {
            await ctx.db.insert(
                "persistentChunks",
                seq % every === 0
                    ? { event: { id: `tool${String(seq)}`, kind: "tool", status: "completed", title: "Read file", toolKind: "read" }, seq, streamId, text: "" }
                    : { seq, streamId, text: "words" },
            );
        }

        return streamId as string;
    });

const collectPage = async (userId: string, cursor?: Cursor): Promise<Page> =>
    (await harness.run(async (ctx: any) => await ctx.runQuery(collectAcpSessionsForExport, { userId, ...(cursor && { cursor }) }))) as Page;

/** The workflow's loop: pages until there is no `next`. */
const collectAll = async (userId: string) => {
    const pages: Page[] = [];
    let cursor: Cursor | undefined;

    for (let round = 0; round < 200; round += 1) {
        const page = await collectPage(userId, cursor);

        pages.push(page);

        if (!page.next) {
            return pages;
        }

        cursor = page.next;
    }

    throw new Error("the export did not end");
};

describe("the export of coding-agent sessions and events", () => {
    it("cuts a page by bytes when the sessions carry heavy agent state, and loses none of them", async () => {
        const device = await insertDevice(A);
        // Multi-byte names: three bytes a character, so the byte budget is what cuts the pages.
        const choices = Array.from({ length: 100 }, (_unused, index) => {
            return { name: `choice ${String(index)} ${"漢".repeat(40)}`, value: `v${String(index)}` };
        });
        const agentState = { configOptions: [{ category: "model", choices, currentValue: "v0", id: "model", name: "Model" }] };

        for (let index = 0; index < 100; index += 1) {
            const threadId = await insertSession(A, device, index);

            await harness.run(async (ctx: any) => {
                const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

                await ctx.db.patch("acpSessions", row._id, { agentState });
            });
        }

        const pages = await collectAll(A);
        const sessions = pages.flatMap((page) => page.sessions);

        expect(pages.length).toBeGreaterThan(1);
        expect(sessions).toHaveLength(100);
        expect(new Set(sessions.map((session) => session.threadId)).size).toBe(100);

        // Each page holds the budget plus at most one more row, so no page nears the step's limit.
        for (const page of pages) {
            expect(new TextEncoder().encode(JSON.stringify(page.sessions)).length).toBeLessThan(400_000 + 20_000);
        }
    });

    it("keeps every session exactly once when one a page already exported is deleted before the next page", async () => {
        const device = await insertDevice(A);
        const choices = Array.from({ length: 100 }, (_unused, index) => {
            return { name: `choice ${String(index)} ${"漢".repeat(40)}`, value: `v${String(index)}` };
        });
        const agentState = { configOptions: [{ category: "model", choices, currentValue: "v0", id: "model", name: "Model" }] };
        const threads: string[] = [];

        for (let index = 0; index < 100; index += 1) {
            const threadId = await insertSession(A, device, index);

            threads.push(threadId);
            await harness.run(async (ctx: any) => {
                const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

                await ctx.db.patch("acpSessions", row._id, { agentState });
            });
        }

        const first = await collectPage(A);
        const sessions = [...first.sessions];

        expect(first.next).toBeDefined();

        // A session the first page already exported goes away while the export is still paging.
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId: threads[0] } });

            await ctx.db.delete("acpSessions", row._id);
        });

        for (let cursor = first.next; cursor !== undefined;) {
            const page: Page = await collectPage(A, cursor);

            sessions.push(...page.sessions);
            cursor = page.next;
        }

        const exported = sessions.map((session) => session.threadId);

        expect(new Set(exported).size).toBe(exported.length);
        expect(exported).toEqual(expect.arrayContaining(threads.slice(1)));
    });

    it("resumes after the session a page ends on when that session is deleted, and skips none of the rest", async () => {
        const device = await insertDevice(A);
        // Twenty options with long names and values: a row is about 10 KB, so a page is cut by bytes before its row limit.
        const configOptions = Array.from({ length: 20 }, (_unused, index) => {
            return {
                category: "model",
                choices: [{ name: "n", value: "v" }],
                currentValue: "v".repeat(120),
                id: `opt${String(index)}`.padEnd(120, "i"),
                name: "n".repeat(200),
            };
        });
        const threads: string[] = [];

        for (let index = 0; index < 100; index += 1) {
            const threadId = await insertSession(A, device, index);

            threads.push(threadId);
            await harness.run(async (ctx: any) => {
                const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

                await ctx.db.patch("acpSessions", row._id, { agentState: { configOptions } });
            });
        }

        const first = await collectPage(A);
        const sessions = [...first.sessions];

        // The page was cut by bytes, so the next page resumes inside it: after its last session.
        expect(first.sessions.length).toBeLessThan(50);
        expect(first.next).toBeDefined();

        const anchor = first.sessions.at(-1)?.threadId as string;

        // The session the next page resumes after goes away while the export is still paging.
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId: anchor } });

            await ctx.db.delete("acpSessions", row._id);
        });

        for (let cursor = first.next; cursor !== undefined;) {
            const page: Page = await collectPage(A, cursor);

            sessions.push(...page.sessions);
            cursor = page.next;
        }

        // Every session is exported once: the deleted one was exported already, and none that is left is skipped.
        const exported = sessions.map((session) => session.threadId);

        expect(exported).toHaveLength(100);
        expect(new Set(exported)).toEqual(new Set(threads));
    });

    it("exports a legacy mode and model state's current value, without the choices it offered", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, {
                agentState: {
                    models: { available: [{ id: "m1", name: "M1" }], current: "m1" },
                    modes: {
                        available: [
                            { id: "ask", name: "Ask" },
                            { id: "code", name: "Code" },
                        ],
                        current: "code",
                    },
                },
            });
        });

        const pages = await collectAll(A);
        const [first] = pages.flatMap((page) => page.sessions);

        // The mode the session ran in is kept; its list of modes, like a list of models, is not exported.
        expect(first?.agentState).toEqual({ models: { current: "m1" }, modes: { current: "code" } });
    });

    it("exports the agent's usage and each option's current value, without the choices it offered", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, {
                agentState: {
                    configOptions: [
                        {
                            category: "model",
                            choices: [
                                { name: "Deep", value: "deep" },
                                { name: "Fast", value: "fast" },
                            ],
                            currentValue: "deep",
                            id: "model",
                            name: "Model",
                        },
                    ],
                    models: { available: [{ id: "m1", name: "M1" }], current: "m1" },
                    usage: { size: 200_000, used: 12_345 },
                },
            });
        });

        const pages = await collectAll(A);
        const [first] = pages.flatMap((page) => page.sessions);

        expect(first).toMatchObject({
            agentState: {
                configOptions: [{ category: "model", currentValue: "deep", id: "model", name: "Model" }],
                usage: { size: 200_000, used: 12_345 },
            },
        });
        // The legacy model's current value is kept; its list of models is not.
        expect(first?.agentState?.models).toEqual({ current: "m1" });
        expect(JSON.stringify(first)).not.toContain("Fast");
    });

    it("includes the last option change the person made on a session", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, { optionResult: { at: 5, callId: "c1", optionId: "model", outcome: "confirmed", valueId: "deep" } });
        });

        const pages = await collectAll(A);
        const [first] = pages.flatMap((page) => page.sessions);

        expect(first).toMatchObject({ optionResult: { outcome: "confirmed", valueId: "deep" } });
    });

    it("includes the thread's worktree: its id, branch, state and the fixed phrase of a failure, and nothing else of it", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, {
                worktreeBranch: "neore/0a1b2c3d",
                worktreeId: "0a1b2c3d",
                worktreeReason: "worktrees are off for that folder",
                worktreeState: "failed",
            });
        });

        const pages = await collectAll(A);
        const [first] = pages.flatMap((page) => page.sessions);

        expect(first).toMatchObject({
            worktreeBranch: "neore/0a1b2c3d",
            worktreeId: "0a1b2c3d",
            worktreeReason: "worktrees are off for that folder",
            worktreeState: "failed",
        });
    });

    it("includes which blocks of a turn's diff the person undid", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);
        const recorded = { fileCount: 1, status: "recorded" };

        await harness.run(async (ctx: any) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.insert("acpCheckpoints", {
                before: recorded,
                capturedAt: 1,
                checkpointId: "ckpt_1",
                messageId: "m1",
                sessionId: session._id,
                state: "ready",
                threadId,
                turnId: "turn-1",
                undoneBlocks: ["c".repeat(64)],
                userId: A,
            });
        });

        const pages = await collectAll(A);
        const [first] = pages.flatMap((page) => page.sessions);

        expect(first).toMatchObject({ checkpoints: [{ undoneBlocks: ["c".repeat(64)] }] });
    });

    it("includes the agent's usage report with the time it was observed, which dates its values", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, { agentState: { usage: { size: 200_000, used: 12_345 } }, agentStateAt: 1_700_000_000_000 });
        });

        const pages = await collectAll(A);
        const [first] = pages.flatMap((page) => page.sessions);

        expect(first).toMatchObject({ agentState: { usage: { size: 200_000, used: 12_345 } }, agentStateAt: 1_700_000_000_000 });
    });

    it("is complete past one page of sessions, and carries no other user's", async () => {
        const device = await insertDevice(A);
        const other = await insertDevice(B);

        for (let index = 0; index < 1100; index += 1) {
            await insertSession(A, device, index);
        }

        await insertSession(B, other, 0);

        const pages = await collectAll(A);
        const sessions = pages.flatMap((page) => page.sessions);

        expect(pages.length).toBeGreaterThan(2);
        expect(sessions).toHaveLength(1100);
        expect(new Set(sessions.map((session) => session.threadId)).size).toBe(1100);
        expect(sessions[0]).not.toHaveProperty("deviceId");
        expect(sessions[0]).not.toHaveProperty("folderId");
    });

    it("pages a user's tool and permission events across streams, each exactly once and in order", async () => {
        const device = await insertDevice(A);
        const threadA = await insertSession(A, device, 0);
        const threadB = await insertSession(A, device, 1);
        const otherThread = await insertSession(B, await insertDevice(B), 0);

        // 3 streams of ~700 chunks: far past one scan budget, so the walk has to resume inside a stream.
        await insertTurn(A, threadA, "t1", 700);
        await insertTurn(A, threadA, "t2", 700);
        await insertTurn(A, threadB, "t3", 700);
        await insertTurn(B, otherThread, "other", 700);

        const pages = await collectAll(A);
        const events = pages.flatMap((page) => page.events);
        const perTurn = (turnId: string) => events.filter((entry) => entry.turnId === turnId);

        expect(pages.filter((page) => page.events.length > 0).length).toBeGreaterThan(1);

        // 699 chunks after the prompt: tool events and text.
        for (const turnId of ["t1", "t2", "t3"]) {
            const seqs = perTurn(turnId).map((entry) => entry.seq);

            expect(seqs).toHaveLength(699);
            expect(seqs).toEqual(seqs.toSorted((left, right) => left - right));
            expect(new Set(seqs).size).toBe(seqs.length);
        }

        expect(perTurn("other")).toHaveLength(0);
        // The agent's text is exported as streamed; the prompt is the user's message and is not repeated here.
        expect(events.filter((entry) => entry.turnId === "t1").map((entry) => entry.event.kind)).toEqual(
            Array.from({ length: 699 }, (_, index) => ((index + 1) % 2 === 0 ? "tool" : "text")),
        );
        expect(perTurn("t1")[0]?.threadId).toBe(threadA);
        expect(perTurn("t3")[0]?.threadId).toBe(threadB);
    });

    it("bounds a page by the bytes of the events it returns, and still makes progress on a huge one", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const streamId = await ctx.db.insert("persistentStreams", {
                expiresAt: 0,
                hostTurnId: "big",
                messageId: "m",
                producer: "host",
                status: "done",
                streamingConfig: { contentType: "text", model: "host" },
                threadId,
                userId: A,
            });

            for (let seq = 0; seq < 120; seq += 1) {
                await ctx.db.insert("persistentChunks", {
                    event: { command: "x".repeat(9000), kind: "permission_request", options: [], requestId: `r${String(seq)}`, tool: "shell" },
                    seq,
                    streamId,
                    text: "",
                });
            }
        });

        const pages = await collectAll(A);
        const events = pages.flatMap((page) => page.events);

        expect(events).toHaveLength(120);
        expect(pages.length).toBeGreaterThan(2);

        for (const page of pages) {
            expect(JSON.stringify(page.events).length).toBeLessThan(500_000);
        }
    });

    it("keeps the agent's text and reasoning, which a cut or missing saved reply no longer holds, and skips empty chunks", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const streamId = await ctx.db.insert("persistentStreams", {
                expiresAt: 0,
                hostTurnId: "cut",
                messageId: "m",
                producer: "host",
                status: "done",
                streamingConfig: { contentType: "text", model: "host" },
                threadId,
                userId: A,
            });

            await ctx.db.insert("persistentChunks", { event: { kind: "turn_start", text: "" }, seq: 0, streamId, text: "" });
            await ctx.db.insert("persistentChunks", { reasoning: "thinking", seq: 1, streamId, text: "" });
            await ctx.db.insert("persistentChunks", { seq: 2, streamId, text: "" });
            await ctx.db.insert("persistentChunks", { seq: 3, streamId, text: "the answer" });
        });

        const pages = await collectAll(A);
        const seen = pages.flatMap((page) => page.events).map(({ event, seq }) => [seq, event.kind, event.text]);

        expect(seen).toEqual([
            [1, "reasoning", "thinking"],
            [3, "text", "the answer"],
        ]);
    });

    it("is one empty page for a user with no agent history", async () => {
        const pages = await collectAll(A);

        expect(pages.flatMap((page) => [...page.sessions, ...page.events])).toEqual([]);
    });

    it("exports a session's usage without the command list the agent advertised", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, {
                agentState: {
                    availableCommands: [{ description: "Review the change", name: "review" }],
                    usage: { size: 200_000, used: 12_000 },
                },
            });
        });

        const page = await collectPage(A);
        const exported = page.sessions.find((session) => session.threadId === threadId);

        expect(exported?.agentState).toBeDefined();
        expect(exported?.agentState).not.toHaveProperty("availableCommands");
        expect(exported?.agentState?.usage).toEqual({ size: 200_000, used: 12_000 });
    });
});

describe("the guidance a session was handed", () => {
    it("is left out of the export, as the agent's command list is, and goes with the session on erasure", async () => {
        const device = await insertDevice(A);
        const threadId = await insertSession(A, device, 0);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpSessions.findFirst({ where: { threadId } });

            await ctx.db.patch("acpSessions", row._id, { contextCheckedAt: 1, contextDigest: "digest", contextSentAt: 1, contextStamp: "stamp" });
        });

        const page = await collectPage(A);
        const exported = page.sessions.find((session) => session.threadId === threadId);

        expect(exported).toBeDefined();

        for (const field of ["contextCheckedAt", "contextDigest", "contextSentAt", "contextStamp"]) {
            expect(exported).not.toHaveProperty(field);
        }

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserAcpSessions, { userId: A }));

        const remaining = (await harness.run(async (ctx: any) => await ctx.db.acpSessions.findMany({ where: { userId: A } }))) as { page: unknown[] };

        expect(remaining.page).toHaveLength(0);
    });
});

describe("erasing a user's coding-agent data", () => {
    it("removes their host streams, every event chunk and their sessions, and no one else's", async () => {
        const device = await insertDevice(A);
        const other = await insertDevice(B);
        const threadA = await insertSession(A, device, 0);
        const threadB = await insertSession(B, other, 0);
        const streamA = await insertTurn(A, threadA, "t1", 600);
        const streamB = await insertTurn(B, threadB, "t2", 5);

        for (let round = 0; round < 50; round += 1) {
            const { hasMore } = (await harness.run(async (ctx: any) => await erasePersistentStreamsForUser(ctx, A))) as { hasMore: boolean };

            if (!hasMore) {
                break;
            }
        }

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserAcpSessions, { userId: A }));

        const count = async (table: string, where: Record<string, unknown>) =>
            (await harness.run(async (ctx: any) => {
                const { page } = await ctx.db[table].findMany({ where });

                return page.length;
            })) as number;

        expect(await count("persistentStreams", { userId: A })).toBe(0);
        expect(await count("persistentChunks", { streamId: streamA })).toBe(0);
        expect(await count("acpSessions", { userId: A })).toBe(0);
        expect(await count("persistentStreams", { userId: B })).toBe(1);
        expect(await count("persistentChunks", { streamId: streamB })).toBe(5);
        expect(await count("acpSessions", { userId: B })).toBe(1);
    });
});

describe("reading the whole export page by page", () => {
    it("asks for each page with the cursor the last one named, and returns them as one history", async () => {
        const asked: unknown[] = [];
        const pages: Page[] = [
            { events: [], next: { phase: "events" }, sessions: [{ threadId: "t1" }] },
            {
                events: [{ event: { kind: "text", text: "a" }, seq: 1, threadId: "t1", turnId: "x" }],
                next: { page: "p", phase: "events", seq: 1 },
                sessions: [],
            },
            { events: [{ event: { kind: "text", text: "b" }, seq: 2, threadId: "t1", turnId: "x" }], sessions: [] },
        ];

        const all = await collectAcpSessionPages(async (cursor) => {
            asked.push(cursor);

            return pages.shift() as Page;
        }, 1_000_000);

        expect(asked).toEqual([undefined, { phase: "events" }, { page: "p", phase: "events", seq: 1 }]);
        expect(all.sessions).toEqual([{ threadId: "t1" }]);
        expect((all.events as { seq: number }[]).map((entry) => entry.seq)).toEqual([1, 2]);
    });

    it("fails with PAYLOAD_TOO_LARGE once the pages outgrow the export's limit", async () => {
        const page = (): Page => {
            return {
                events: [{ event: { kind: "text", text: "x".repeat(500) }, seq: 1, threadId: "t", turnId: "x" }],
                next: { phase: "events" },
                sessions: [],
            };
        };

        await expect(collectAcpSessionPages(async () => page(), 1000)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    });
});

describe("the gateway token ledger of host sessions", () => {
    const seedLedger = async (userId: string, count: number, over: Record<string, unknown> = {}) => {
        const deviceId = await insertDevice(userId);
        const threadId = await insertSession(userId, deviceId, 1);

        await harness.run(async (ctx: any) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert(
                    "acpGatewayTokens",
                    tokenRow({ deviceId, keyHash: `${userId}-${String(index)}`, organizationId: "org-1", threadId, userId, ...over }),
                );
            }
        });
    };

    const ledgerOf = async (userId: string) =>
        (await harness.run(async (ctx: any) => await ctx.db.acpGatewayTokens.findMany({ where: { userId } }))) as { page: { keyHash: string }[] };

    it("goes with the account, a page at a time, and no one else's does", async () => {
        await seedLedger(A, 205);
        await seedLedger(B, 3);

        const erase = async () => (await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserAcpSessions, { userId: A }))) as { hasMore: boolean };

        expect((await erase()).hasMore).toBe(true);
        expect((await ledgerOf(A)).page.length).toBeLessThan(205);

        while ((await erase()).hasMore) {
            // each page is bounded; the workflow repeats it
        }

        expect((await ledgerOf(A)).page).toEqual([]);
        expect((await ledgerOf(B)).page).toHaveLength(3);
    });

    it("is exported by its own read with the time, the budget and where it ended, and never a hash", async () => {
        await seedLedger(A, 2, { revokedAt: 5, state: "revoked" });
        await seedLedger(B, 1);

        const answer = (await harness.run(async (ctx: any) => await ctx.runQuery(collectGatewayTokensForExport, { userId: A }))) as {
            rows: Record<string, unknown>[];
            truncated: boolean;
        };

        expect(answer.truncated).toBe(false);
        expect(answer.rows).toHaveLength(2);
        expect(answer.rows[0]).toMatchObject({ budget: 1, organizationId: "org-1", revokedAt: 5, state: "revoked" });
        expect(Object.keys(answer.rows[0] ?? {})).not.toContain("keyHash");
        expect(JSON.stringify(answer.rows)).not.toContain(`${A}-`);
    });

    it("says it was cut when a member holds more rows than one export reads", async () => {
        await seedLedger(A, 1001);

        const answer = (await harness.run(async (ctx: any) => await ctx.runQuery(collectGatewayTokensForExport, { userId: A }))) as {
            rows: unknown[];
            truncated: boolean;
        };

        expect(answer.rows).toHaveLength(1000);
        expect(answer.truncated).toBe(true);
    });
});
