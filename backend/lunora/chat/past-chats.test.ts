/**
 * `searchPastChats` backs the agent's `searchPastChats` tool: the caller's own typed words from their other chats, as
 * title, day and excerpt, never a reply, another person's row, the chat it answers in or a locked chat.
 */
import { lunoraTest } from "@lunora/testing";
import { LunoraError, v } from "lunorash/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../lib/crpc";
import schema from "../schema";
import { WORDS_MARK_VERSION } from "../agent/others-words";
import { typedTextColumn } from "../agent/shared";
import { searchPastChats } from "./past-chats";
import { appWrittenTextPart } from "./lib/attached-text";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "bots_functions", await import("../bots/functions"));
}, 30_000);

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const OWNER = "user-owner";
const OTHER = "user-other";
const SENT_AT = Date.UTC(2026, 2, 4, 23, 30);
const NOW = Date.UTC(2026, 3, 1);

type Hit = { linked?: string; sentAt: number; snippet: string; title: string };
type Result = { hits: Hit[]; preparing?: true; truncated?: true; unavailable?: string };

const insertPrompt = (
    context: any,
    fields: { content?: unknown; createdAt?: number; order?: number; role?: string; text: string; threadId: string; userId?: string },
) => {
    const role = fields.role ?? "user";
    const content = fields.content ?? fields.text;
    const typedText = typedTextColumn({ content, role } as never, fields.text);

    return context.db.insert("messages", {
        createdAt: fields.createdAt ?? SENT_AT,
        message: { content, role },
        ...(typedText !== undefined && { typedText }),
        order: fields.order ?? 0,
        status: "success",
        stepOrder: 0,
        text: fields.text,
        threadId: fields.threadId,
        tool: false,
        userId: fields.userId ?? OWNER,
    });
};

/** A chat its owner started by typing, so it holds their words alone (`wordsMarkVersion`) unless `fields` say otherwise. */
const insertThread = (
    context: any,
    fields: {
        botId?: string;
        externalThreadId?: string;
        isPublic?: boolean;
        lockedAt?: number;
        othersWordsAt?: number;
        tags?: string[];
        title: string;
        userId?: string;
    },
) => context.db.insert("threads", { model: "gpt-4o", status: "active", tags: ["chat"], userId: OWNER, wordsMarkVersion: WORDS_MARK_VERSION, ...fields });

/** An untagged chat (as a branch, side chat or import is created), with one link per entry of `links`, in order. */
const insertUntaggedThread = async (
    context: any,
    title: string,
    parentThreadId?: string,
    options: { createdBy?: string; links?: ("branch" | "comparison" | "side" | undefined)[] } = {},
) => {
    const threadId = await context.db.insert("threads", {
        model: "gpt-4o",
        status: "active",
        title,
        userId: OWNER,
        wordsMarkVersion: WORDS_MARK_VERSION,
        ...(options.createdBy !== undefined && { createdBy: options.createdBy }),
    });

    if (parentThreadId !== undefined) {
        const links = options.links ?? ["branch"];

        for (const [index, branchType] of links.entries()) {
            await context.db.insert("threadRelationships", {
                ...(branchType !== undefined && { branchType }),
                createdAt: index,
                parentThreadId,
                threadId,
                userId: OWNER,
            });
        }
    }

    return threadId;
};

const withMemory = (context: any, memoryEnabled = true) => context.db.insert("userSettings", { memoryEnabled, userId: OWNER });

const searchIn = (harness: ReturnType<typeof lunoraTest>, args: { limit?: number; query: string; threadId: string }) =>
    harness.run(async (context: any) => (await context.runQuery(searchPastChats, { now: NOW, userId: OWNER, ...args })) as Result);

describe("searchPastChats", () => {
    it("says when a title it hands back is of a chat that may hold another person's words, and not for the owner's own", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const own = await insertThread(context, { title: "Own trip" });
                const renamed = await insertThread(context, { othersWordsAt: 1, title: "Renamed by a reader" });

                await insertPrompt(context, { text: "Lisbon on my own", threadId: own });
                await insertPrompt(context, { text: "Porto once shared", threadId: renamed });

                return here;
            });

            expect(await searchIn(harness, { query: "Lisbon", threadId: current })).not.toHaveProperty("othersTitles");
            expect(await searchIn(harness, { query: "Porto", threadId: current })).toMatchObject({ othersTitles: true });
        } finally {
            harness.close();
        }
    });

    it("returns the caller's own typed words from their other private chats, with title, send time and excerpt", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const trip = await insertThread(context, { title: "Trip planning" });
                const locked = await insertThread(context, { lockedAt: 1, title: "Locked" });
                const theirs = await insertThread(context, { title: "Theirs", userId: OTHER });
                const botChat = await insertThread(context, { botId: "bot-1", title: "Bot chat" });
                const branch = await insertThread(context, { title: "Branch of today" });

                await insertPrompt(context, { text: "we booked the Lisbon apartment near Alfama", threadId: trip });
                await insertPrompt(context, { order: 1, role: "assistant", text: "Lisbon replies are not the user's words", threadId: trip });
                await insertPrompt(context, { text: "Lisbon again, asked here", threadId: here });
                // A branch's copy of this chat's prompt: the same words, sent at the same time.
                await insertPrompt(context, { text: "Lisbon again, asked here", threadId: branch });
                await insertPrompt(context, { text: "Lisbon secret in a locked chat", threadId: locked });
                await insertPrompt(context, { text: "Lisbon from someone else", threadId: theirs, userId: OTHER });
                await insertPrompt(context, { text: "Lisbon in another bot's chat", threadId: botChat });

                return here;
            });

            const expected = { hits: [{ sentAt: SENT_AT, snippet: "we booked the Lisbon apartment near Alfama", title: "Trip planning" }] };

            expect(await searchIn(harness, { query: "Lisbon", threadId: current })).toStrictEqual(expected);
            // Every word of the query must be in the prompt, as the index matches.
            expect(await searchIn(harness, { query: "Alfama Lisbon", threadId: current })).toStrictEqual(expected);
            expect(await searchIn(harness, { query: "Alfama zebra", threadId: current })).toStrictEqual({ hits: [] });
        } finally {
            harness.close();
        }
    });

    it("in a bot's chat, reads that bot's chats and the chats with no bot, not another bot's", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const bot = await context.db.insert("bots", {
                    computerEnabled: false,
                    createdAt: 0,
                    instructions: "Be brief.",
                    model: "gpt-4o",
                    name: "Helper",
                    updatedAt: 0,
                    userId: OWNER,
                });
                const here = await insertThread(context, { botId: bot, title: "Today" });

                await insertPrompt(context, {
                    createdAt: SENT_AT + 2,
                    text: "Lisbon with the bot",
                    threadId: await insertThread(context, { botId: bot, title: "Bot" }),
                });
                await insertPrompt(context, {
                    createdAt: SENT_AT + 1,
                    text: "Lisbon without a bot",
                    threadId: await insertThread(context, { title: "Plain" }),
                });
                await insertPrompt(context, {
                    text: "Lisbon with another bot",
                    threadId: await insertThread(context, { botId: "bot-other", title: "Other bot" }),
                });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["Bot", "Plain"]);
        } finally {
            harness.close();
        }
    });

    it("reads only chats a person types into, and their branches: no messenger, sub-agent, worker, task, trigger, eval, pull request or import chat", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const sources: { externalThreadId?: string; tags?: string[]; title: string }[] = [
                    { externalThreadId: "slack:C1:1799999000.000001", title: "Messenger" },
                    { tags: ["sub-agent"], title: "Sub-agent" },
                    { tags: ["sub-agent", "worker"], title: "Worker" },
                    { tags: ["task"], title: "Task" },
                    { tags: ["trigger"], title: "Trigger" },
                    { tags: ["eval"], title: "Eval" },
                    // A pull request chat opens with a message the server writes.
                    { tags: ["chat", "develop"], title: "Pull request" },
                    { tags: ["chat", "kind-added-later"], title: "Unknown kind" },
                ];

                for (const [index, source] of sources.entries()) {
                    await insertPrompt(context, {
                        createdAt: SENT_AT + index,
                        text: `Lisbon from ${source.title}`,
                        threadId: await insertThread(context, source),
                    });
                }

                const plain = await insertThread(context, { title: "Plain" });
                const task = await insertThread(context, { tags: ["task"], title: "Task parent" });

                await insertPrompt(context, { createdAt: SENT_AT + 10, text: "Lisbon typed by the user", threadId: plain });
                await insertPrompt(context, {
                    createdAt: SENT_AT + 11,
                    text: "Lisbon typed in a branch",
                    threadId: await insertUntaggedThread(context, "Branch", plain),
                });
                await insertPrompt(context, {
                    createdAt: SENT_AT + 12,
                    text: "Lisbon copied from a task",
                    threadId: await insertUntaggedThread(context, "Branch of a task", task),
                });
                await insertPrompt(context, { createdAt: SENT_AT + 13, text: "Lisbon imported", threadId: await insertUntaggedThread(context, "Import") });
                // A task run into one of the person's chats saves its instructions there as the app's text.
                await insertPrompt(context, {
                    content: [appWrittenTextPart("Lisbon from a task's instructions")],
                    createdAt: SENT_AT + 14,
                    text: "Lisbon from a task's instructions",
                    threadId: await insertThread(context, { title: "Task run in a chat" }),
                });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["Branch", "Plain"]);
        } finally {
            harness.close();
        }
    });

    it("searches nothing from a sub-agent's or worker's chat, whose result is posted where others may read it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const children = await harness.run(async (context: any) => {
                await withMemory(context);
                await insertPrompt(context, { text: "Lisbon apartment", threadId: await insertThread(context, { title: "Other" }) });

                return [
                    await insertThread(context, { tags: ["sub-agent"], title: "Sub-agent" }),
                    await insertThread(context, { tags: ["sub-agent", "worker"], title: "Worker" }),
                ];
            });

            for (const threadId of children) {
                expect(await searchIn(harness, { query: "Lisbon", threadId })).toStrictEqual({ hits: [], unavailable: "background_run" });
            }
        } finally {
            harness.close();
        }
    });

    it("answers in no chat shared with someone a moment ago", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });

                await insertPrompt(context, { text: "Lisbon apartment", threadId: await insertThread(context, { title: "Other" }) });
                await context.db.insert("threadAccess", {
                    grantedAt: NOW - 1,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId: here,
                    userId: OTHER,
                });

                return here;
            });

            expect(await searchIn(harness, { query: "Lisbon", threadId: current })).toStrictEqual({ hits: [], unavailable: "not_private" });
        } finally {
            harness.close();
        }
    });

    it("reads no copy of a chat that was locked, trashed or deleted after the copy was made", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const open = await insertThread(context, { title: "Open" });
                const locked = await insertThread(context, { title: "Locked later" });
                const trashed = await insertThread(context, { title: "Trashed later" });
                // A branch of a branch: the lock two links up still keeps it out.
                const middle = await insertUntaggedThread(context, "Middle", locked);

                await insertPrompt(context, {
                    createdAt: SENT_AT,
                    text: "Lisbon in a branch of an open chat",
                    threadId: await insertUntaggedThread(context, "Branch of open", open),
                });
                await insertPrompt(context, {
                    createdAt: SENT_AT + 1,
                    text: "Lisbon copied from the locked chat",
                    threadId: await insertUntaggedThread(context, "Branch of locked", locked),
                });
                await insertPrompt(context, {
                    createdAt: SENT_AT + 2,
                    text: "Lisbon two links from the lock",
                    threadId: await insertUntaggedThread(context, "Branch of middle", middle),
                });
                await insertPrompt(context, {
                    createdAt: SENT_AT + 3,
                    text: "Lisbon copied from the trashed chat",
                    threadId: await insertUntaggedThread(context, "Branch of trashed", trashed),
                });

                // Locked and trashed after their branches were made.
                await context.db.patch("threads", locked, { lockedAt: 1 });
                await context.db.patch("threads", trashed, { deleted: true });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title)).toStrictEqual(["Branch of open"]);
        } finally {
            harness.close();
        }
    });

    it("trusts only the server's copy links: a link the owner can write and an import are no source, a branch behind another link is", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const plain = await insertThread(context, { title: "Plain" });
                const rows: [string, Parameters<typeof insertUntaggedThread>[3]][] = [
                    // What the public relationship mutation writes (a comparison), and a link stored with no type.
                    ["Comparison link", { links: ["comparison"] }],
                    ["Untyped link", { links: [undefined] }],
                    // An import linked to a chat, even through a branch link.
                    ["Import", { createdBy: "import:chatgpt", links: ["comparison"] }],
                    ["Import as branch", { createdBy: "import:chatgpt", links: ["branch"] }],
                    // A real branch whose first link is not a copy link.
                    ["Branch behind a comparison", { links: ["comparison", "branch"] }],
                    ["Side chat", { links: ["side"] }],
                ];

                for (const [index, [title, options]] of rows.entries()) {
                    await insertPrompt(context, {
                        createdAt: SENT_AT + index,
                        text: `Lisbon in ${title}`,
                        threadId: await insertUntaggedThread(context, title, plain, options),
                    });
                }

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["Branch behind a comparison", "Side chat"]);
        } finally {
            harness.close();
        }
    });

    it("still judges a direct copy behind chains that spend the shared read budget", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const plain = await insertThread(context, { title: "Plain" });

                // Eight branches, each at the end of a chain of untagged copies deeper than the walk follows: each walk reads
                // eight links and finds no source, the 64 reads of the whole search between them.
                for (let chain = 0; chain < 8; chain += 1) {
                    let parent: string | undefined;

                    for (let level = 0; level < 9; level += 1) {
                        parent = await insertUntaggedThread(context, `Deep ${String(chain)}.${String(level)}`, parent);
                    }

                    await insertPrompt(context, { createdAt: SENT_AT + chain, text: "Lisbon Lisbon Lisbon", threadId: parent! });
                }

                // Ranked after them: a branch of a typed chat, one read away from its source.
                await insertPrompt(context, {
                    createdAt: SENT_AT + 20,
                    text: "Lisbon in a branch of a typed chat, with more words to rank it last",
                    threadId: await insertUntaggedThread(context, "Direct branch", plain),
                });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title)).toStrictEqual(["Direct branch"]);
        } finally {
            harness.close();
        }
    });

    it("walks a deep chat once however many of its prompts match, so a later direct branch is still judged", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const plain = await insertThread(context, { title: "Plain" });
                let deep: string | undefined;

                // One chat at the end of a chain deeper than the walk follows: a walk of it reads eight links and finds no source.
                for (let level = 0; level < 9; level += 1) {
                    deep = await insertUntaggedThread(context, `Deep ${String(level)}`, deep);
                }

                // Ten different prompts in it, each ranked ahead of the branch below.
                for (let index = 0; index < 10; index += 1) {
                    await insertPrompt(context, { createdAt: SENT_AT + index, order: index, text: `Lisbon Lisbon Lisbon ${String(index)}`, threadId: deep! });
                }

                await insertPrompt(context, {
                    createdAt: SENT_AT + 20,
                    text: "Lisbon in a branch of a typed chat, with more words to rank it last",
                    threadId: await insertUntaggedThread(context, "Direct branch", plain),
                });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title)).toStrictEqual(["Direct branch"]);
        } finally {
            harness.close();
        }
    });

    it("keeps a read for a copy whose first twin is an imported chat, which is no source", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const plain = await insertThread(context, { title: "Plain" });
                const words = "Lisbon in a branch of a typed chat, with more words to rank it last";

                for (let chain = 0; chain < 8; chain += 1) {
                    let parent: string | undefined;

                    for (let level = 0; level < 9; level += 1) {
                        parent = await insertUntaggedThread(context, `Deep ${String(chain)}.${String(level)}`, parent);
                    }

                    await insertPrompt(context, { createdAt: SENT_AT + chain, text: "Lisbon Lisbon Lisbon", threadId: parent! });
                }

                await insertPrompt(context, { createdAt: SENT_AT + 20, text: words, threadId: await insertUntaggedThread(context, "Direct branch", plain) });
                // The same words and send time in an imported chat, saved last so it ranks ahead of the branch.
                await insertPrompt(context, {
                    createdAt: SENT_AT + 20,
                    text: words,
                    threadId: await insertUntaggedThread(context, "Imported", plain, { createdBy: "import:chatgpt" }),
                });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title)).toStrictEqual(["Direct branch"]);
        } finally {
            harness.close();
        }
    });

    it("keeps a read for a copy whose first twin is in a chat the search may not list", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const plain = await insertThread(context, { title: "Plain" });
                const words = "Lisbon in a branch of a typed chat, with more words to rank it last";

                // Eight chains that each spend eight reads and find no source.
                for (let chain = 0; chain < 8; chain += 1) {
                    let parent: string | undefined;

                    for (let level = 0; level < 9; level += 1) {
                        parent = await insertUntaggedThread(context, `Deep ${String(chain)}.${String(level)}`, parent);
                    }

                    await insertPrompt(context, { createdAt: SENT_AT + chain, text: "Lisbon Lisbon Lisbon", threadId: parent! });
                }

                await insertPrompt(context, { createdAt: SENT_AT + 20, text: words, threadId: await insertUntaggedThread(context, "Direct branch", plain) });

                // The same words and send time in a trashed branch, saved last so it ranks ahead of the branch: it lists nothing
                // and must claim nothing.
                const trashed = await insertUntaggedThread(context, "Trashed copy", plain);

                await insertPrompt(context, { createdAt: SENT_AT + 20, text: words, threadId: trashed });
                await context.db.patch("threads", trashed, { deleted: true });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            expect(hits.map((hit) => hit.title)).toStrictEqual(["Direct branch"]);
        } finally {
            harness.close();
        }
    });

    it("holds no read for copies it drops: this chat's copies and later branches of a listed chat leave a deep branch its reads", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const listed = await insertThread(context, { title: "Listed" });
                const plain = await insertThread(context, { title: "Plain" });

                await insertPrompt(context, { createdAt: SENT_AT, text: "Lisbon from today", threadId: here });
                await insertPrompt(context, { createdAt: SENT_AT + 1, text: "Lisbon already listed", threadId: listed });

                // Branches holding only copies: of this chat's prompt, and of a prompt another chat already lists.
                for (let index = 0; index < 40; index += 1) {
                    await insertPrompt(context, {
                        createdAt: SENT_AT,
                        text: "Lisbon from today",
                        threadId: await insertUntaggedThread(context, `Copy ${String(index)}`, here),
                    });
                }

                for (let index = 0; index < 22; index += 1) {
                    await insertPrompt(context, {
                        createdAt: SENT_AT + 1,
                        text: "Lisbon already listed",
                        threadId: await insertUntaggedThread(context, `Branch ${String(index)}`, listed),
                    });
                }

                // Three untagged copies from a typed chat: three reads.
                const first = await insertUntaggedThread(context, "Deep 1", plain);
                const second = await insertUntaggedThread(context, "Deep 2", first);

                await insertPrompt(context, {
                    createdAt: SENT_AT + 2,
                    text: "Lisbon deep down",
                    threadId: await insertUntaggedThread(context, "Deep", second),
                });

                return here;
            });

            const { hits } = await searchIn(harness, { query: "Lisbon", threadId: current });

            // The listed prompt comes once, from whichever of its copies ranks first; the deep branch is judged too.
            expect(hits.map((hit) => hit.snippet).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["Lisbon already listed", "Lisbon deep down"]);
        } finally {
            harness.close();
        }
    });

    it("does not call a full window cut short when it gave every hit asked for", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });

                // A common word: more matching prompts than the first index window reads.
                for (let index = 0; index < 120; index += 1) {
                    await insertPrompt(context, {
                        createdAt: SENT_AT + index,
                        text: `common word ${String(index)}`,
                        threadId: await insertThread(context, { title: `Chat ${String(index)}` }),
                    });
                }

                return here;
            });

            const result = await searchIn(harness, { query: "common", threadId: current });

            expect(result.hits).toHaveLength(5);
            expect(result).not.toHaveProperty("truncated");
        } finally {
            harness.close();
        }
    });

    it("caps the hits at 8 whatever the limit asks, and returns 5 by default", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });

                for (let index = 0; index < 12; index += 1) {
                    const thread = await insertThread(context, { title: `Chat ${String(index)}` });

                    await insertPrompt(context, { createdAt: SENT_AT + index, text: `migration step ${String(index)}`, threadId: thread });
                }

                return here;
            });

            const capped = await searchIn(harness, { limit: 50, query: "migration", threadId: current });
            const byDefault = await searchIn(harness, { query: "migration", threadId: current });

            expect(capped.hits).toHaveLength(8);
            expect(byDefault.hits).toHaveLength(5);
        } finally {
            harness.close();
        }
    });

    it("searches nothing while memory is off", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context, false);

                const here = await insertThread(context, { title: "Today" });
                const other = await insertThread(context, { title: "Other" });

                await insertPrompt(context, { text: "Lisbon apartment", threadId: other });

                return here;
            });

            expect(await searchIn(harness, { query: "Lisbon", threadId: current })).toStrictEqual({ hits: [], unavailable: "memory_off" });
        } finally {
            harness.close();
        }
    });

    it("answers in no chat other people can read", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { isPublic: true, title: "Shared" });
                const other = await insertThread(context, { title: "Other" });

                await insertPrompt(context, { text: "Lisbon apartment", threadId: other });

                return here;
            });

            expect(await searchIn(harness, { query: "Lisbon", threadId: current })).toStrictEqual({ hits: [], unavailable: "not_private" });
        } finally {
            harness.close();
        }
    });
});

describe("searchPastChats with a pull request or issue reference", () => {
    const linkPullRequest = (context: any, threadId: string, createdAt = 1) =>
        context.db.insert("pullRequestThreads", {
            createdAt,
            kind: "opened",
            number: 12,
            repository: "octo/hello",
            threadId,
            title: "Stored title",
            url: "https://github.com/octo/hello/pull/12",
            userId: OWNER,
        });
    const linkIssue = (context: any, threadId: string) =>
        context.db.insert("threadIssueLinks", {
            createdAt: 1,
            createdBy: "owner",
            hostOrigin: "https://linear.app",
            key: "eng-12",
            threadId,
            tracker: "linear",
            url: "https://linear.app/acme/issue/ENG-12",
            userId: OWNER,
        });

    it("lists the linked chats first, then the chats whose words match, and no linked one for a query that is more than a reference", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const retries = await insertThread(context, { title: "Retries" });
                const login = await insertThread(context, { title: "Login" });
                const mention = await insertThread(context, { title: "Mention" });
                // The app opens a pull request's chat, and the person goes on in it.
                const review = await insertThread(context, { tags: ["chat", "develop"], title: "Work on octo/hello#12" });

                await insertPrompt(context, { text: "make the upload retry", threadId: retries });
                await insertPrompt(context, { text: "the login loops", threadId: login });
                await insertPrompt(context, { createdAt: SENT_AT + 1, text: "is 12 the one like ENG-12 in octo/hello?", threadId: mention });
                await insertPrompt(context, { text: "Work on this pull request: https://github.com/octo/hello/pull/12", threadId: review });
                await insertPrompt(context, { createdAt: SENT_AT + 2, order: 1, text: "split the parser out", threadId: review });
                await linkPullRequest(context, retries, 1);
                await linkPullRequest(context, review, 2);
                await linkIssue(context, login);

                return here;
            });
            const pulls = [
                { linked: "pull request octo/hello#12", sentAt: SENT_AT + 2, snippet: "split the parser out", title: "Work on octo/hello#12" },
                { linked: "pull request octo/hello#12", sentAt: SENT_AT, snippet: "make the upload retry", title: "Retries" },
            ];
            const mention = { sentAt: SENT_AT + 1, snippet: "is 12 the one like ENG-12 in octo/hello?", title: "Mention" };
            const issue = { linked: "issue ENG-12", sentAt: SENT_AT, snippet: "the login loops", title: "Login" };
            const find = async (query: string, limit?: number) => await searchIn(harness, { ...(limit && { limit }), query, threadId: current });

            expect(await find("#12")).toStrictEqual({ hits: [...pulls, mention] });
            expect(await find("pr 12", 1)).toStrictEqual({ hits: pulls.slice(0, 1) });
            expect(await find("octo/hello#12")).toStrictEqual({ hits: [...pulls, mention] });
            expect(await find("https://github.com/octo/hello/pull/12/files")).toStrictEqual({ hits: pulls });
            expect(await find("eng-12")).toStrictEqual({ hits: [issue, mention] });
            expect(await find("https://linear.app/acme/issue/ENG-12")).toStrictEqual({ hits: [issue] });
            expect(await find("hello 12")).toStrictEqual({ hits: [mention] });
        } finally {
            harness.close();
        }
    });

    it("shows a linked chat once when its own words name the reference too", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const login = await insertThread(context, { title: "Login" });

                await insertPrompt(context, { text: "fix ENG-12", threadId: login });
                await insertPrompt(context, { text: "fix ENG-12", threadId: await insertUntaggedThread(context, "Branch", login) });
                await linkIssue(context, login);

                return here;
            });

            expect(await searchIn(harness, { query: "ENG-12", threadId: current })).toStrictEqual({
                hits: [{ linked: "issue ENG-12", sentAt: SENT_AT, snippet: "fix ENG-12", title: "Login" }],
            });
        } finally {
            harness.close();
        }
    });

    it("lists a linked chat in one place, and a branch of a pull request's chat only by a link of its own", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const retries = await insertThread(context, { title: "Retries" });
                const review = await insertThread(context, { tags: ["chat", "develop"], title: "Work on octo/hello#12" });
                const linkedBranch = await insertUntaggedThread(context, "Linked branch", review);
                const branch = await insertUntaggedThread(context, "Branch", review);

                await insertPrompt(context, { text: "make the upload retry", threadId: retries });
                await insertPrompt(context, { createdAt: SENT_AT + 1, order: 1, text: "is 12 merged?", threadId: retries });

                for (const threadId of [linkedBranch, branch]) {
                    await insertPrompt(context, { text: "Work on this pull request: https://github.com/octo/hello/pull/12", threadId });
                    await insertPrompt(context, { createdAt: SENT_AT + 2, order: 1, text: "try 12 without the cache", threadId });
                }

                await linkPullRequest(context, retries, 1);
                await linkPullRequest(context, review, 2);
                await linkPullRequest(context, linkedBranch, 3);

                return here;
            });
            const { hits } = await searchIn(harness, { query: "#12", threadId: current });

            expect(hits.map(({ snippet, title }) => [title, snippet])).toStrictEqual([
                ["Linked branch", "try 12 without the cache"],
                ["Work on octo/hello#12", ""],
                ["Retries", "make the upload retry"],
            ]);
        } finally {
            harness.close();
        }
    });

    it("keeps every rule of the search for a linked chat, which takes no place from one it may list", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const { current, lent } = await harness.run(async (context: any) => {
                await withMemory(context);

                const here = await insertThread(context, { title: "Today" });
                const shared = await insertThread(context, { title: "Lent" });
                const listed = await insertThread(context, { title: "Listed" });

                await insertPrompt(context, { text: "words of another reader", threadId: listed, userId: OTHER });
                await insertPrompt(context, {
                    content: [appWrittenTextPart("words the app wrote")],
                    order: 1,
                    text: "words the app wrote",
                    threadId: listed,
                });
                await insertPrompt(context, { order: 2, text: "my own words", threadId: listed });
                await linkPullRequest(context, listed, 1);

                const hidden = [
                    here,
                    await insertThread(context, { lockedAt: 1, title: "Locked" }),
                    await insertThread(context, { title: "Theirs", userId: OTHER }),
                    await insertUntaggedThread(context, "Import", undefined, { createdBy: "import:chatgpt" }),
                    await insertThread(context, { tags: ["sub-agent"], title: "Sub-agent" }),
                    await insertThread(context, { externalThreadId: "slack:C1:1", title: "Messenger" }),
                    await insertThread(context, { botId: "bot-1", title: "Another bot's" }),
                    // As many as a search lists for one reference.
                    ...(await Promise.all(
                        Array.from({ length: 10 }, async (_, index) => await insertThread(context, { tags: ["task"], title: `Task ${String(index)}` })),
                    )),
                ];

                for (const field of [{ deleted: true }, { deletingAt: 1 }, { isTemporary: true }]) {
                    hidden.push(
                        await context.db.insert("threads", { model: "gpt-4o", status: "active", tags: ["chat"], title: "Gone", userId: OWNER, ...field }),
                    );
                }

                for (const [index, threadId] of hidden.entries()) {
                    await linkPullRequest(context, threadId, 2 + index);
                }

                await context.db.insert("threadAccess", {
                    grantedAt: 1,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId: shared,
                    userId: OTHER,
                });

                return { current: here, lent: shared };
            });

            // Another reader wrote in "Listed": its title may be theirs, so the run's chat is to be marked.
            expect(await searchIn(harness, { query: "#12", threadId: current })).toStrictEqual({
                hits: [{ linked: "pull request octo/hello#12", sentAt: SENT_AT, snippet: "my own words", title: "Listed" }],
                othersTitles: true,
            });
            expect(await searchIn(harness, { query: "#12", threadId: lent })).toStrictEqual({ hits: [], unavailable: "not_private" });

            await harness.run(async (context: any) => {
                const settings = await context.db.query("userSettings").first();

                await context.db.patch("userSettings", settings._id, { memoryEnabled: false });
            });

            expect(await searchIn(harness, { query: "#12", threadId: current })).toStrictEqual({ hits: [], unavailable: "memory_off" });
        } finally {
            harness.close();
        }
    });
});

describe("searchPastChats while the typed-words index is still being built", () => {
    const key = "agent_messages:typedTextSearch";

    const searchFailingWith = async (error: Error, query = "Lisbon") => {
        const harness = lunoraTest(schema as never);
        const textSearch = registry.get(key);

        registry.set(
            key,
            internalQuery.input({ limit: v.number(), text: v.string(), userId: v.string() }).query(async () => {
                throw error;
            }),
        );

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);
                await context.db.insert("threadIssueLinks", {
                    createdAt: 1,
                    createdBy: "owner",
                    hostOrigin: "https://linear.app",
                    key: "eng-12",
                    threadId: await insertThread(context, { title: "Login" }),
                    tracker: "linear",
                    url: "https://linear.app/acme/issue/ENG-12",
                    userId: OWNER,
                });

                return insertThread(context, { title: "Today" });
            });

            return await searchIn(harness, { query, threadId: current });
        } finally {
            registry.set(key, textSearch);
            harness.close();
        }
    };

    it("answers preparing, with no hits", async () => {
        expect(await searchFailingWith(new LunoraError("SEARCH_INDEX_BUILDING", "search index is still backfilling"))).toStrictEqual({
            hits: [],
            preparing: true,
        });
    });

    it("still lists the chats linked to a reference, one with no words of its person's too", async () => {
        const building = new LunoraError("SEARCH_INDEX_BUILDING", "search index is still backfilling");

        expect(await searchFailingWith(building, "ENG-12")).toMatchObject({
            hits: [{ linked: "issue ENG-12", snippet: "", title: "Login" }],
            preparing: true,
        });
    });

    it("still fails on any other index error", async () => {
        await expect(searchFailingWith(new LunoraError("INTERNAL", "boom"))).rejects.toThrow("boom");
    });

    it("says the search was cut short when the widest index window was full", async () => {
        const harness = lunoraTest(schema as never);
        const textSearch = registry.get(key);

        registry.set(
            key,
            internalQuery.input({ limit: v.number(), text: v.string(), userId: v.string() }).query(async () => {
                return { filled: true, messages: [] };
            }),
        );

        try {
            const current = await harness.run(async (context: any) => {
                await withMemory(context);

                return insertThread(context, { title: "Today" });
            });

            expect(await searchIn(harness, { query: "Lisbon", threadId: current })).toStrictEqual({ hits: [], truncated: true });
        } finally {
            registry.set(key, textSearch);
            harness.close();
        }
    });
});
