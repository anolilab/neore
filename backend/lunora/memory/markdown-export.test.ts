/**
 * The memory download and the messenger digest: only the caller's active rows, read a page per call up to the cap,
 * grouped and dated in the user's timezone (UTC when unset or unknown), bot memories labelled by scope.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import type { BotLabel, ExportMemoryRow } from "./export-format";
import {
    formatMemoryDigest,
    formatMemoryMarkdown,
    MEMORY_DIGEST_MAX_CHARS,
    MEMORY_EXPORT_MAX_ROWS,
    MEMORY_EXPORT_PAGE_ROWS,
    MEMORY_EXPORT_SCAN_ROWS,
} from "./export-format";
import { readBotLabels, readExportMemories, readHiddenSourceThreads, readMemoryExportPage, resolveMemoryBotLabels } from "./markdown-export";

// A twentieth of the real numbers, each the same part of the others: the limits are the same with 250 rows as with 5,000. The texts of the
// file keep the real ones.
vi.mock("./export-format", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./export-format")>()),
        MEMORY_EXPORT_MAX_ROWS: 100,
        MEMORY_EXPORT_PAGE_ROWS: 50,
        MEMORY_EXPORT_SCAN_ROWS: 250,
    };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

/** 2026-03-01 23:30 UTC: already 2 March in Berlin. */
const LATE_EVENING = Date.UTC(2026, 2, 1, 23, 30);
const NOW = Date.UTC(2026, 2, 10, 12);

const row = (fields: Partial<ExportMemoryRow> & { memory: string }): ExportMemoryRow => {
    return { lastConfirmedAt: LATE_EVENING, pinned: false, type: "preference", ...fields };
};

const NO_BOTS = new Map<string, BotLabel>();

/** The first half of an emoji with its second half cut off. */
const LONE_HIGH_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u;

describe("formatMemoryMarkdown", () => {
    it("lists pinned first, then each type in taxonomy order, with dates, source and scope on one line", () => {
        const markdown = formatMemoryMarkdown(
            [
                row({ memory: "Likes tea" }),
                row({ memory: "Name is Ada", pinned: true, source: "manual", type: "identity" }),
                row({
                    eventStart: "2026-04-02",
                    importedFrom: "chatgpt",
                    memory: "Talk in\nLisbon",
                    source: "imported",
                    type: "context",
                    validUntil: "2026-04-03",
                }),
                row({ botId: "bot-1", memory: "Prefers short answers" }),
            ],
            { bots: new Map([["bot-1", { kind: "named", name: "Helper" }]]), now: NOW, timeZone: "Europe/Berlin", truncated: false },
        );

        expect(markdown).toBe(
            [
                "# Your memories",
                "",
                "Exported 2026-03-10. 4 memories, 1 pinned. Dates are calendar days in Europe/Berlin.",
                "",
                "## Pinned (1)",
                "",
                "- Name is Ada — identity · last confirmed 2026-03-02 · added by you · all chats",
                "",
                "## Preferences (2)",
                "",
                "- Likes tea — last confirmed 2026-03-02 · learned in chat · all chats",
                "- Prefers short answers — last confirmed 2026-03-02 · learned in chat · bot “Helper”",
                "",
                "## Context (1)",
                "",
                "- Talk in Lisbon — last confirmed 2026-03-02 · event 2026-04-02 · until 2026-04-03 · imported from ChatGPT · all chats",
                "",
            ].join("\n"),
        );
    });

    it("reads days in UTC when the timezone is unset or unknown, and marks an unpinned fact past its end", () => {
        for (const timeZone of [undefined, "Mars/Olympus"]) {
            const markdown = formatMemoryMarkdown([row({ memory: "In Lisbon", validUntil: "2026-03-05" })], {
                bots: NO_BOTS,
                now: NOW,
                timeZone,
                truncated: false,
            });

            expect(markdown).toContain("Dates are calendar days in UTC.");
            expect(markdown).toContain("- In Lisbon — last confirmed 2026-03-01 · until 2026-03-05 (ended) · learned in chat · all chats");
        }
    });

    it("tells a deleted, a shared and an unknown bot apart, and says when the file is cut", () => {
        const bots = new Map<string, BotLabel>([
            ["gone", { kind: "deleted" }],
            ["old", { kind: "unknown" }],
            ["theirs", { kind: "shared" }],
        ]);
        const markdown = formatMemoryMarkdown(
            ["gone", "theirs", "old"].map((botId) => row({ botId, memory: botId })),
            { bots, now: NOW, timeZone: "UTC", truncated: true },
        );

        expect(markdown).toContain("gone — last confirmed 2026-03-01 · learned in chat · a deleted bot");
        expect(markdown).toContain("theirs — last confirmed 2026-03-01 · learned in chat · a shared chat's bot");
        expect(markdown).toContain("old — last confirmed 2026-03-01 · learned in chat · a bot");
        expect(markdown).toContain(
            `This file is cut: it holds the pinned memories and the 2000 most recently saved others among your newest 5,000 memories (by when each was saved, not last confirmed).`,
        );
        expect(markdown).toContain("the account data export in Privacy settings holds up to 5,000 memories");
    });

    it("labels each source", () => {
        const sources = ["auto", undefined, "compressed", "reflection", "manual", "imported"];
        const markdown = formatMemoryMarkdown(
            sources.map((source, index) => row({ lastConfirmedAt: LATE_EVENING - index, memory: `s${String(index)}`, ...(source && { source }) })),
            { bots: NO_BOTS, now: NOW, timeZone: "UTC", truncated: false },
        );
        const labels = markdown
            .split("\n")
            .filter((line) => line.startsWith("- s"))
            .map((line) => line.split(" · ").at(-2));

        expect(labels).toStrictEqual([
            "learned in chat",
            "learned in chat",
            "summarised from earlier memories",
            "combined from earlier memories overnight",
            "added by you",
            "imported from another assistant",
        ]);
    });
});

describe("formatMemoryDigest", () => {
    it("counts by type, lists pinned first and leaves out an unpinned fact past its end", () => {
        const digest = formatMemoryDigest(
            [
                row({ importance: 9, memory: "Likes tea" }),
                row({ memory: "Name is Ada", pinned: true, source: "manual", type: "identity" }),
                row({ importance: 10, memory: "In Lisbon", type: "context", validUntil: "2026-03-05" }),
                row({ botId: "bot-1", memory: "Prefers short answers", source: "compressed" }),
            ],
            { bots: new Map([["bot-1", { kind: "named", name: "Helper" }]]), now: NOW, timeZone: undefined, truncated: false },
        );

        expect(digest).toBe(
            [
                "4 memories (identity 1, preferences 2, context 1).",
                "",
                "📌 Name is Ada — added by you · all chats",
                // Unscored reads as importance 50, above "Likes tea" at 9.
                "• Prefers short answers — summarised from earlier memories · bot “Helper”",
                "• Likes tea — learned in chat · all chats",
                "",
                "The full list, with dates: Settings → Personalization → Memory → Download memories.",
            ].join("\n"),
        );
    });

    it("stays under the message limit and keeps the pointer to the full list", () => {
        const rows = Array.from({ length: 30 }, (_, index) => row({ memory: `${String(index)} ${"x".repeat(400)}` }));
        const digest = formatMemoryDigest(rows, { bots: NO_BOTS, now: NOW, timeZone: "UTC", truncated: true });

        expect(digest.length).toBeLessThanOrEqual(MEMORY_DIGEST_MAX_CHARS);
        expect(digest.startsWith("More than 30 memories")).toBe(true);
        expect(digest.endsWith("Download memories.")).toBe(true);
        expect(digest).toContain("…");
    });

    it("ranks an unscored memory as importance 50", () => {
        const digest = formatMemoryDigest([row({ importance: 30, lastConfirmedAt: LATE_EVENING + 1, memory: "low" }), row({ memory: "unscored" })], {
            bots: NO_BOTS,
            now: NOW,
            timeZone: "UTC",
            truncated: false,
        });

        expect(digest.indexOf("unscored")).toBeLessThan(digest.indexOf("low"));
    });

    it("cuts a long bot name and still lists the shorter entries on WeChat", () => {
        const bots = new Map<string, BotLabel>([["long", { kind: "named", name: "B".repeat(500) }]]);
        const rows = [
            row({ botId: "long", importance: 90, memory: "first" }),
            row({ importance: 80, memory: "x".repeat(400) }),
            row({ importance: 79, memory: "y".repeat(400) }),
            row({ importance: 70, memory: "short one" }),
            row({ importance: 60, memory: "short two" }),
        ];
        const digest = formatMemoryDigest(rows, { bots, maxChars: 600, now: NOW, timeZone: "UTC", truncated: false });

        expect(digest.length).toBeLessThanOrEqual(600);
        expect(digest).toContain(`• first — learned in chat · bot “${"B".repeat(39)}…”`);
        // The first long entry (cut to 200) fits; the second does not fit the room left, and the ones after it still do.
        expect(digest).toContain("x".repeat(100));
        expect(digest).not.toContain("y".repeat(100));
        expect(digest).toContain("• short one");
        expect(digest).toContain("• short two");
    });

    it("leaves out a memory whose source chat is hidden, and says so", () => {
        const rows = [
            row({ memory: "from a locked chat", sourceThreadId: "locked" }),
            row({ memory: "from an open chat", sourceThreadId: "open" }),
            row({ memory: "added by hand" }),
        ];
        const digest = formatMemoryDigest(rows, { bots: NO_BOTS, hiddenSources: new Set(["locked"]), now: NOW, timeZone: "UTC", truncated: false });

        expect(digest).not.toContain("from a locked chat");
        expect(digest).toContain("• from an open chat");
        expect(digest).toContain("• added by hand");
        expect(digest).toContain("Some memories from locked chats are hidden here.\nThe full list");
        expect(formatMemoryDigest(rows, { bots: NO_BOTS, now: NOW, timeZone: "UTC", truncated: false })).not.toContain("hidden here");
    });

    it("never cuts through an emoji at the 200- or 40-character cap", () => {
        // The emoji's two UTF-16 units straddle the cut: 198 and 38 characters before it, so the cut falls between them.
        const bots = new Map<string, BotLabel>([["bot", { kind: "named", name: `${"b".repeat(38)}😀tail` }]]);
        const digest = formatMemoryDigest([row({ botId: "bot", memory: `${"a".repeat(198)}😀tail` })], { bots, now: NOW, timeZone: "UTC", truncated: false });

        expect(digest).toContain(`• ${"a".repeat(198)}… —`);
        expect(digest).toContain(`bot “${"b".repeat(38)}…”`);
        expect(digest).not.toMatch(LONE_HIGH_SURROGATE);
    });

    it("fits a smaller platform limit, never past the digest's own", () => {
        const rows = Array.from({ length: 30 }, (_, index) => row({ memory: `${String(index)} ${"x".repeat(150)}` }));

        expect(formatMemoryDigest(rows, { bots: NO_BOTS, maxChars: 600, now: NOW, timeZone: "UTC", truncated: false }).length).toBeLessThanOrEqual(600);
        expect(formatMemoryDigest(rows, { bots: NO_BOTS, maxChars: 5000, now: NOW, timeZone: "UTC", truncated: false }).length).toBeLessThanOrEqual(
            MEMORY_DIGEST_MAX_CHARS,
        );
    });
});

const insert = async (count: number, fields: Record<string, unknown> = {}): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (let index = 0; index < count; index += 1) {
            await ctx.db.insert("memories", {
                lastConfirmedAt: index,
                memory: `m${String(index)}`,
                source: "auto",
                type: "context",
                userId: "user-1",
                ...fields,
            });
        }
    });
};

/** A `runQuery` over the harness that counts its calls. */
const runner = () => {
    const calls: number[] = [];

    return {
        calls,
        ctx: {
            runQuery: async (_reference: unknown, args: unknown) => {
                calls.push(1);

                return await harness.run(async (ctx: any) => await ctx.runQuery(readMemoryExportPage, args));
            },
        } as never,
    };
};

describe("readExportMemories", () => {
    it("reads only the caller's active rows", async () => {
        await insert(2);
        await insert(1, { userId: "user-2" });
        const superseded = await harness.run(async (ctx: any) => await ctx.db.insert("memories", { memory: "old", type: "context", userId: "user-1" }));

        await harness.run(async (ctx: any) => {
            const newer = await ctx.db.insert("memories", { memory: "new", type: "context", userId: "user-1" });

            await ctx.db.patch("memories", superseded, { supersededBy: newer });
        });

        const { ctx } = runner();
        const { rows, truncated } = await readExportMemories(ctx, "user-1");

        expect(rows.map((r) => r.memory).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["m0", "m1", "new"]);
        expect(truncated).toBe(false);
    });

    it("stops at the unpinned cap, a page per read", async () => {
        await insert(MEMORY_EXPORT_MAX_ROWS + 30);

        const { calls, ctx } = runner();
        const { rows, truncated } = await readExportMemories(ctx, "user-1");

        expect(rows).toHaveLength(MEMORY_EXPORT_MAX_ROWS);
        expect(truncated).toBe(true);
        expect(calls).toHaveLength(Math.ceil((MEMORY_EXPORT_MAX_ROWS + 30) / MEMORY_EXPORT_PAGE_ROWS));
    });

    it("stops at the scan with many pinned rows, and does not call exactly the scan cut", async () => {
        await insert(MEMORY_EXPORT_SCAN_ROWS, { pinned: true });

        const exact = await readExportMemories(runner().ctx, "user-1");

        expect(exact.rows).toHaveLength(MEMORY_EXPORT_SCAN_ROWS);
        expect(exact.truncated).toBe(false);

        await insert(10, { pinned: true });

        const { calls, ctx } = runner();
        const over = await readExportMemories(ctx, "user-1");

        expect(over.rows).toHaveLength(MEMORY_EXPORT_SCAN_ROWS);
        expect(over.truncated).toBe(true);
        // Five full pages and the one row past the scan: never more than the scan plus one.
        expect(calls).toHaveLength(MEMORY_EXPORT_SCAN_ROWS / MEMORY_EXPORT_PAGE_ROWS + 1);
    });

    it("keeps a pinned row and the newest rows past the cap, and leaves out the oldest unpinned ones", async () => {
        // Each row its own creation time, so "newest" has one answer.
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        try {
            await harness.run(async (ctx: any) => {
                for (let index = 0; index < MEMORY_EXPORT_MAX_ROWS + 30; index += 1) {
                    vi.setSystemTime(NOW + index);
                    await ctx.db.insert("memories", {
                        lastConfirmedAt: index,
                        memory: `m${String(index)}`,
                        pinned: index === 0,
                        type: "context",
                        userId: "user-1",
                    });
                }
            });
        } finally {
            vi.useRealTimers();
        }

        const { ctx } = runner();
        const { rows, truncated } = await readExportMemories(ctx, "user-1");
        const texts = new Set(rows.map((r) => r.memory));

        expect(rows).toHaveLength(MEMORY_EXPORT_MAX_ROWS + 1);
        expect(truncated).toBe(true);
        expect(rows[0]).toMatchObject({ memory: "m0", pinned: true });
        expect(texts.has(`m${String(MEMORY_EXPORT_MAX_ROWS + 29)}`)).toBe(true);
        expect(texts.has("m1")).toBe(false);
    });

    it("does not call exactly the cap cut", async () => {
        await insert(MEMORY_EXPORT_MAX_ROWS);

        const { ctx } = runner();
        const { rows, truncated } = await readExportMemories(ctx, "user-1");

        expect(rows).toHaveLength(MEMORY_EXPORT_MAX_ROWS);
        expect(truncated).toBe(false);
    });
});

describe("resolveMemoryBotLabels", () => {
    it("names only the caller's own bot, and tells a shared, a deleted and an unknown one apart", async () => {
        const labels = await harness.run(async (ctx: any) => {
            const own = await ctx.db.insert("bots", {
                computerEnabled: false,
                createdAt: 1,
                instructions: "",
                model: "m",
                name: "Helper",
                updatedAt: 1,
                userId: "user-1",
            });
            const theirs = await ctx.db.insert("bots", {
                computerEnabled: false,
                createdAt: 1,
                instructions: "",
                model: "m",
                name: "Private",
                updatedAt: 1,
                userId: "user-2",
            });

            await ctx.db.insert("botOwners", { botId: theirs, createdAt: 1, ownerId: "user-2" });
            await ctx.db.insert("botOwners", { botId: "gone-bot", createdAt: 1, deletedAt: 5, ownerId: "user-1" });

            return await ctx.runQuery(resolveMemoryBotLabels, { botIds: [own, theirs, "gone-bot", "old-bot"], userId: "user-1" });
        });

        expect(labels.map(({ kind, name }: { kind: string; name?: string }) => [kind, name])).toStrictEqual([
            ["named", "Helper"],
            ["shared", undefined],
            ["deleted", undefined],
            ["unknown", undefined],
        ]);
    });

    it("labels 300 distinct bots in one call", async () => {
        const botIds = await harness.run(async (ctx: any) => {
            const ids: string[] = [];

            for (let index = 0; index < 300; index += 1) {
                ids.push(
                    await ctx.db.insert("bots", {
                        computerEnabled: false,
                        createdAt: 1,
                        instructions: "",
                        model: "m",
                        name: `Bot ${String(index)}`,
                        updatedAt: 1,
                        userId: "user-1",
                    }),
                );
            }

            return ids;
        });
        let calls = 0;
        const ctx = {
            runQuery: async (_reference: unknown, args: unknown) => {
                calls += 1;

                return await harness.run(async (inner: any) => await inner.runQuery(resolveMemoryBotLabels, args));
            },
        } as never;

        const { labels } = await readBotLabels(
            ctx,
            "user-1",
            botIds.map((botId) => row({ botId, memory: botId })),
        );

        expect(calls).toBe(1);
        expect(labels.size).toBe(300);
        expect(labels.get(botIds[299] as string)).toStrictEqual({ kind: "named", name: "Bot 299" });
    });

    it("labels every bot 'a bot' when the label read passes the transaction's limit, and rethrows any other error", async () => {
        const failing = (code: string) =>
            ({
                runQuery: async () => {
                    throw Object.assign(new Error("read failed"), { code });
                },
            }) as never;
        const rows = [row({ botId: "bot-a", memory: "a" }), row({ botId: "bot-b", memory: "b" })];

        const cut = await readBotLabels(failing("TRANSACTION_LIMIT_EXCEEDED"), "user-1", rows);

        expect(cut.labelsCut).toBe(true);
        expect(formatMemoryMarkdown(rows, { bots: cut.labels, now: NOW, timeZone: "UTC", truncated: false })).toContain(
            "a — last confirmed 2026-03-01 · learned in chat · a bot",
        );
        await expect(readBotLabels(failing("INTERNAL"), "user-1", rows)).rejects.toThrow("read failed");
    });
});

describe("readHiddenSourceThreads", () => {
    it("hides a locked, trashed, missing or other person's chat, and keeps the owner's open one", async () => {
        const hidden = await harness.run(async (ctx: any) => {
            const thread = async (fields: Record<string, unknown>) =>
                (await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "t", updatedAt: 1, userId: "user-1", ...fields })) as string;
            const open = await thread({});
            const locked = await thread({ lockedAt: 2 });
            const trashed = await thread({ deleted: true });
            const theirs = await thread({ userId: "user-2" });
            const gone = await thread({});

            await ctx.db.delete("threads", gone);

            const result: string[] = await ctx.runQuery(readHiddenSourceThreads, { threadIds: [open, locked, trashed, theirs, gone], userId: "user-1" });

            return { expected: [locked, trashed, theirs, gone], result };
        });

        expect(hidden.result).toStrictEqual(hidden.expected);
    });
});
