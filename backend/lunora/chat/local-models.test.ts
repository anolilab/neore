/**
 * `saveLocalTurnHandler` against the real schema: the turn lands as two rows
 * in one `order`, only the caller's own local endpoint qualifies, and another
 * user's thread is refused.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listActivePathPage } from "../agent/branches";
import { createTemporaryThread } from "../agent/threads";
import schema from "../schema";
import { guestTextPart } from "./lib/attached-text";
import { saveLocalTurnHandler } from "./local-models";

// The harness cannot run a generated `internal` reference (it has no `kind`), so the one the temporary
// path uses reads the real function from `hooks`, set below. A static import inside the factory would
// deadlock: `agent/threads` imports `_generated/internal`.
const hooks = vi.hoisted(() => {
    return { createTemporaryThread: undefined as unknown };
});

vi.mock("../_generated/internal", async (importOriginal) => {
    const original = await importOriginal<typeof import("../_generated/internal")>();

    return {
        ...original,
        internal: {
            ...original.internal,
            agent: {
                ...original.internal.agent,
                threads: {
                    ...original.internal.agent.threads,
                    get createTemporaryThread() {
                        return hooks.createTemporaryThread;
                    },
                },
            },
        },
    };
});

// `aiUserPreferences` is audited, and its trigger writes the `.global()`
// `documentHistory` table the harness cannot store. Auditing is not under test.
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

hooks.createTemporaryThread = createTemporaryThread;

type Harness = ReturnType<typeof lunoraTest>;

const HIDDEN_CHARACTERS = /[\u{E0000}-\u{E007F}\u{202E}]/u;
const NOT_FOUND_RE = /not found or disabled/u;
const FOREIGN_THREAD_RE = /another user's thread/u;
const NOT_A_PROMPT_RE = /take a prompt of this thread/u;
const WORKER_THREAD_RE = /worker's thread/u;

const OWNER = "owner-user";
const MODEL = "custom:ollama/llama3.2:3b";

let harness: Harness;

const seedEndpoint = async (userId: string, type: string) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("aiUserPreferences", {
                customAIProviders: {
                    ollama: {
                        enabled: true,
                        encryptedKey: "",
                        endpoint: ["http", "//localhost:11434/v1"].join(":"),
                        models: [{ id: "llama3.2:3b" }],
                        name: "Ollama",
                        type,
                    },
                },
                userId,
            }),
    );

const save = async (userId: string, args: Record<string, unknown>) =>
    await harness.run(
        async (ctx: any) => await saveLocalTurnHandler(ctx, userId, { model: MODEL, outcome: "complete", prompt: "hi", reply: "hello", ...args } as never),
    );

const rowsOf = async (threadId: string) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db
                .query("messages")
                .withIndex("threadId_status_tool_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect(),
    );

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe(saveLocalTurnHandler, () => {
    it("creates a thread and saves the prompt and reply as one turn", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const result = await save(OWNER, { prompt: "Explain CSP in one line" });
        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", result.threadId));
        const saved = await rowsOf(result.threadId);
        const rows = saved.toSorted((a: any, b: any) => a.stepOrder - b.stepOrder);

        expect(thread).toMatchObject({ model: MODEL, tags: ["chat", "local"], title: "Explain CSP in one line", userId: OWNER });
        expect(rows.map((row: any) => [row.message.role, row.order, row.stepOrder])).toStrictEqual([
            ["user", 0, 0],
            ["assistant", 0, 1],
        ]);
        expect(rows[1]).toMatchObject({ provider: "local-browser", text: "hello" });
        expect(rows[1].usage).toBeUndefined();
    });

    it("saves the prompt without tag or bidi characters, and refuses one that was only those", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const result = await save(OWNER, { prompt: "Explain CSP\u{E0069}\u{E0067}\u{202E}" });
        const rows = await rowsOf(result.threadId);
        const user = rows.find((row: any) => row.message.role === "user");

        expect(JSON.stringify(user.message)).not.toMatch(HIDDEN_CHARACTERS);
        expect(user.text).toBe("Explain CSP");
        await expect(save(OWNER, { prompt: "\u{E0069}\u{E0067}" })).rejects.toThrow("The prompt is empty");
    });

    it("appends the next turn to an existing thread", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, {});

        await save(OWNER, { prompt: "again", threadId: first.threadId });

        const saved = await rowsOf(first.threadId);
        const orders = saved.map((row: any) => row.order as number).toSorted((a: number, b: number) => a - b);

        expect(orders).toStrictEqual([0, 0, 1, 1]);
    });

    it("leaves a switched thread's stored model alone, so paths before the switch keep their cloud model", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, {});
        const agent = { kind: "model", model: "openai/gpt-4.1-mini" };

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", first.threadId, { activeAgent: agent, model: "google/gemini-2.5-flash-lite" }));
        await save(OWNER, { prompt: "again", threadId: first.threadId });

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", first.threadId));

        expect(thread).toMatchObject({ activeAgent: agent, model: "google/gemini-2.5-flash-lite" });
    });

    it("refuses a server-side endpoint, so the client cannot write replies under it", async () => {
        await seedEndpoint(OWNER, "openai");

        await expect(save(OWNER, {})).rejects.toThrow(NOT_FOUND_RE);
    });

    it("refuses another user's thread", async () => {
        await seedEndpoint(OWNER, "local-browser");
        await seedEndpoint("intruder", "local-browser");

        const { threadId } = await save(OWNER, {});

        await expect(save("intruder", { threadId })).rejects.toThrow(FOREIGN_THREAD_RE);
    });

    it("refuses a worker's thread, which takes a turn only through a dispatch", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const { threadId } = await save(OWNER, {});
        const lead = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Lead", userId: OWNER }));

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("subAgentRuns", {
                    childThreadId: threadId,
                    createdAt: 1,
                    depth: 1,
                    mode: "worker",
                    parentThreadId: lead,
                    status: "succeeded",
                    task: "work",
                    updatedAt: 1,
                    userId: OWNER,
                }),
        );

        await expect(save(OWNER, { prompt: "again", threadId })).rejects.toThrow(WORKER_THREAD_RE);
        expect(await rowsOf(threadId)).toHaveLength(2);
    });
});

describe("images on a local prompt", () => {
    const seedFile = async (id: string, mediaType: string, userId = OWNER) => {
        const fileId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("chatFiles", { filename: id, hash: id, lastTouchedAt: 1, mediaType, refcount: 0, storageId: `agent-files/${id}` }),
        );

        await harness.run(async (ctx: any) => await ctx.db.insert("chatFileAccess", { createdAt: 1, fileId, userId }));

        return fileId as string;
    };
    const promptOf = async (id: string) => {
        const row = await harness.run(async (ctx: any) => await ctx.db.get("messages", id));

        return { content: row.message.content, fileIds: row.fileIds };
    };
    const imagePart = (id: string) => {
        return { image: `storage:agent-files/${id}`, mediaType: "image/png", type: "image" };
    };

    it("saves them on the prompt, alone or after its text, and an edit keeps them", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const fileId = await seedFile("cat", "image/png");
        const alone = await save(OWNER, { fileIds: [fileId], prompt: "" });
        const first = await save(OWNER, { fileIds: [fileId, fileId], prompt: "What is this?" });
        const edited = await save(OWNER, {
            branch: { kind: "edit", messageId: first.userMessageId },
            prompt: "And this?",
            threadId: first.threadId,
        });

        expect(await promptOf(alone.userMessageId)).toStrictEqual({ content: [imagePart("cat")], fileIds: [fileId] });
        expect(await promptOf(first.userMessageId)).toStrictEqual({ content: [{ text: "What is this?", type: "text" }, imagePart("cat")], fileIds: [fileId] });
        expect(await promptOf(edited.userMessageId)).toStrictEqual({ content: [imagePart("cat"), { text: "And this?", type: "text" }], fileIds: [fileId] });
    });

    it("refuses a file that is not an image, and another user's image, before a chat is made", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const document = await seedFile("notes", "application/pdf");
        const foreign = await seedFile("theirs", "image/png", "someone-else");

        await expect(save(OWNER, { fileIds: [document] })).rejects.toThrow("Image not found");
        await expect(save(OWNER, { fileIds: [foreign] })).rejects.toThrow("Image not found");
        expect(await harness.run(async (ctx: any) => await ctx.db.query("threads").collect())).toHaveLength(0);
    });
});

describe("regenerate and edit on the local path", () => {
    /** The displayed path, oldest first, with the switcher position of each row that has siblings. */
    const activePath = async (threadId: string) => {
        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));
        const page: any = await harness.run(async (ctx: any) => await listActivePathPage(ctx, thread, { cursor: null, numItems: 50 }));
        const rows = [...page.page].toSorted((a: any, b: any) => a.order - b.order || a.stepOrder - b.stepOrder);

        return rows.map((row: any) => {
            const branch = page.branches.get(row._id);

            return { branch: branch ? `${branch.index + 1}/${branch.count}` : undefined, role: row.message.role, text: row.text };
        });
    };

    it("saves a regenerate as a sibling reply to the same prompt, shown as 2/2", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });
        const regenerated = await save(OWNER, {
            branch: { kind: "regenerate", messageId: first.userMessageId },
            prompt: "hi",
            reply: "second answer",
            threadId: first.threadId,
        });

        // No duplicate prompt: the regenerate answers the existing one.
        expect(regenerated.userMessageId).toBe(first.userMessageId);
        expect(await rowsOf(first.threadId)).toHaveLength(3);
        expect(await activePath(first.threadId)).toStrictEqual([
            { branch: undefined, role: "user", text: "hi" },
            { branch: "2/2", role: "assistant", text: "second answer" },
        ]);
    });

    it("continues the next turn from the regenerated reply, not the old one", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });

        await save(OWNER, { branch: { kind: "regenerate", messageId: first.userMessageId }, prompt: "hi", reply: "second answer", threadId: first.threadId });
        await save(OWNER, { prompt: "and then?", reply: "more", threadId: first.threadId });

        const path = await activePath(first.threadId);

        expect(path.map((row) => row.text)).toStrictEqual(["hi", "second answer", "and then?", "more"]);
    });

    it("saves an edit as a sibling prompt with its own reply, the original kept", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });
        const edited = await save(OWNER, {
            branch: { kind: "edit", messageId: first.userMessageId },
            prompt: "hello instead",
            reply: "edited answer",
            threadId: first.threadId,
        });

        expect(edited.userMessageId).not.toBe(first.userMessageId);
        expect(await rowsOf(first.threadId)).toHaveLength(4);
        expect(await activePath(first.threadId)).toStrictEqual([
            { branch: "2/2", role: "user", text: "hello instead" },
            { branch: undefined, role: "assistant", text: "edited answer" },
        ]);
    });

    it("keeps what was attached to the prompt it edits", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });
        const document = { text: "[Document: prices.pdf]\n\nRooms cost 90 euros", type: "text" };
        const image = { image: "storage:agent-files/room", mediaType: "image/png", type: "image" };

        const fileId = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("chatFiles", {
                filename: "room.png",
                hash: "h",
                lastTouchedAt: 0,
                mediaType: "image/png",
                refcount: 1,
                storageId: "agent-files/room",
            });

            await ctx.db.patch("messages", first.userMessageId, {
                fileIds: [id],
                message: { content: [document, { text: "hi", type: "text" }, image], role: "user" },
            });

            return id;
        });

        const edited = await save(OWNER, {
            branch: { kind: "edit", messageId: first.userMessageId },
            prompt: "reworded",
            reply: "ok",
            threadId: first.threadId,
        });
        const row = await harness.run(async (ctx: any) => await ctx.db.get("messages", edited.userMessageId));

        expect(row.message.content).toStrictEqual([document, image, { text: "reworded", type: "text" }]);
        expect(row.fileIds).toStrictEqual([fileId]);
    });

    it("stamps a new chat as holding its owner's words, and marks it for good when a session not the owner's writes a turn, a regenerate too", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });
        const threadOf = async () => await harness.run(async (ctx: any) => await ctx.db.get("threads", first.threadId));
        const { holdsOnlyOwnersWords } = await import("../agent/others-words");

        expect(holdsOnlyOwnersWords(await threadOf())).toBe(true);

        await harness.run(
            async (ctx: any) =>
                await saveLocalTurnHandler(
                    ctx,
                    OWNER,
                    {
                        branch: { kind: "regenerate", messageId: first.userMessageId },
                        model: MODEL,
                        outcome: "complete",
                        prompt: "",
                        reply: "an admin's reply",
                        threadId: first.threadId,
                    } as never,
                    { sessionMarks: { impersonated: true } },
                ),
        );

        expect(holdsOnlyOwnersWords(await threadOf())).toBe(false);
    });

    it("saves marked a prompt the owner did not type, and an edit of it keeps the mark", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const fromLink = await save(OWNER, { draftFrom: "promptLink", prompt: "hi", reply: "first answer" });
        const byAdmin = await harness.run(
            async (ctx: any) =>
                await saveLocalTurnHandler(ctx, OWNER, { model: MODEL, outcome: "complete", prompt: "hi", reply: "ok" } as never, {
                    sessionMarks: { impersonated: true },
                }),
        );
        const edited = await save(OWNER, {
            branch: { kind: "edit", messageId: fromLink.userMessageId },
            prompt: "reworded",
            reply: "ok",
            threadId: fromLink.threadId,
        });
        const contentOf = async (id: string) => {
            const row = await harness.run(async (ctx: any) => await ctx.db.get("messages", id));

            return row.message.content;
        };
        const marked = (text: string, notTyped: unknown) => [{ providerOptions: { neore: { notTyped } }, text, type: "text" }];

        expect(await contentOf(fromLink.userMessageId)).toStrictEqual(marked("hi", { draft: "promptLink" }));
        expect(await contentOf(byAdmin.userMessageId)).toStrictEqual(marked("hi", { impersonated: true }));
        expect(await contentOf(edited.userMessageId)).toStrictEqual(marked("reworded", { draft: "promptLink" }));
    });

    it("keeps the guest mark and the note's id on an edit of a guest's note the owner sent on", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });

        await harness.run(
            async (ctx: any) =>
                await ctx.db.patch("messages", first.userMessageId, { message: { content: [guestTextPart("a guest's words", "note-1")], role: "user" } }),
        );

        const edited = await save(OWNER, {
            branch: { kind: "edit", messageId: first.userMessageId },
            prompt: "reworded",
            reply: "ok",
            threadId: first.threadId,
        });
        const row = await harness.run(async (ctx: any) => await ctx.db.get("messages", edited.userMessageId));

        expect(row.message.content).toStrictEqual([guestTextPart("reworded", "note-1")]);
    });

    it.each([
        ["a new turn", undefined],
        ["a regenerate", "regenerate"],
        ["an edit", "edit"],
    ] as const)("ends the goal the thread was working toward on %s", async (_name, kind) => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });
        const goalId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threadGoals", {
                    config: { model: "m" },
                    costMicrodollars: 0,
                    createdAt: 1,
                    maxCostMicrodollars: 1,
                    maxRounds: 5,
                    promptMessageId: first.userMessageId,
                    round: 1,
                    startMessageId: first.userMessageId,
                    status: "active",
                    text: "Ship it",
                    threadId: first.threadId,
                    updatedAt: 1,
                    userId: OWNER,
                    verdicts: [],
                }),
        );

        await save(OWNER, { ...(kind && { branch: { kind, messageId: first.userMessageId } }), prompt: "hi again", threadId: first.threadId });

        expect(await harness.run(async (ctx: any) => await ctx.db.get("threadGoals", goalId))).toMatchObject({ status: "stopped", stopReason: "superseded" });
    });

    it("gives the thread back when it ends a goal that was mid-review", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, { prompt: "hi", reply: "first answer" });

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", first.threadId, { status: "running" });
            await ctx.db.insert("threadGoals", {
                config: { model: "m" },
                costMicrodollars: 0,
                createdAt: 1,
                maxCostMicrodollars: 1,
                maxRounds: 5,
                promptMessageId: first.userMessageId,
                round: 0,
                startMessageId: first.userMessageId,
                status: "active",
                text: "Ship it",
                threadId: first.threadId,
                updatedAt: 1,
                userId: OWNER,
                verdicts: [],
            });
        });
        await save(OWNER, { prompt: "hi again", threadId: first.threadId });

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", first.threadId));

        expect(thread.status).toBe("active");
    });

    it("refuses a branch whose target is not a prompt of the thread", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const first = await save(OWNER, {});

        await expect(save(OWNER, { branch: { kind: "regenerate", messageId: first.assistantMessageId }, threadId: first.threadId })).rejects.toThrow(
            NOT_A_PROMPT_RE,
        );
    });
});

describe("temporary new chats on the local path", () => {
    const temporaryRowsOf = async (threadId: string) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("temporaryThreads")
                    .withIndex("by_thread", (q: any) => q.eq("threadId", threadId))
                    .collect(),
        );

    const withStoredRetention = async (userId: string, temporaryChatRetentionHours: number) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { temporaryChatRetentionHours, userId }));

    it("creates the thread as temporary with the stored retention", async () => {
        await seedEndpoint(OWNER, "local-browser");
        await withStoredRetention(OWNER, 48);

        const before = Date.now();
        const { threadId } = await save(OWNER, { temporary: true });
        const [record] = await temporaryRowsOf(threadId);
        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

        expect(record).toMatchObject({ retentionHours: 48, threadId, userId: OWNER });
        expect(record.expiresAt).toBeGreaterThanOrEqual(before + 48 * 3_600_000);
        expect(record.expiresAt).toBeLessThanOrEqual(Date.now() + 48 * 3_600_000);
        expect(thread).toMatchObject({ isTemporary: true });
    });

    it("prefers an explicit retention over the stored one", async () => {
        await seedEndpoint(OWNER, "local-browser");
        await withStoredRetention(OWNER, 48);

        const { threadId } = await save(OWNER, { retentionHours: 72, temporary: true });

        expect(await temporaryRowsOf(threadId)).toMatchObject([{ retentionHours: 72 }]);
    });

    it("falls back to a day when the stored retention is out of range", async () => {
        await seedEndpoint(OWNER, "local-browser");
        await withStoredRetention(OWNER, 500);

        const { threadId } = await save(OWNER, { temporary: true });

        expect(await temporaryRowsOf(threadId)).toMatchObject([{ retentionHours: 24 }]);
    });

    it("writes no temporary record for a plain new chat or a turn into an existing thread", async () => {
        await seedEndpoint(OWNER, "local-browser");

        const plain = await save(OWNER, {});
        const existing = await save(OWNER, { prompt: "again", temporary: true, threadId: plain.threadId });

        expect(await temporaryRowsOf(plain.threadId)).toStrictEqual([]);
        expect(await temporaryRowsOf(existing.threadId)).toStrictEqual([]);
    });
});
