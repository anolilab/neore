/**
 * `drop-helper-transcripts` cannot be undone, so it is run here by the shard's own runner over a real shard (its validators and its `messages` triggers), and
 * every row it may touch is compared before and after: the one key goes, and nothing else of any row or chat changes.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { runDataMigration } from "lunorash/do";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { dropHelperTranscripts } from "./migrations";
import schema from "./schema";

type Row = Record<string, unknown>;

let harness: ReturnType<typeof lunoraTest>;
let state: DatabaseSync;

/** The SQLite handle the runner keeps its run state in, in the shape it calls. */
const stateSql = () => {
    return {
        exec: (sql: string, ...params: unknown[]) => {
            const statement = state.prepare(sql);
            const rows = statement.columns().length > 0 ? (statement.all(...(params as never[])) as Row[]) : (statement.run(...(params as never[])), []);

            return { one: () => rows[0] as Row, [Symbol.iterator]: () => rows[Symbol.iterator](), toArray: () => rows };
        },
    };
};

/** One run over the harness's shard, counting the rows it rewrites. */
const migrate = async (options: { batchSize?: number; dryRun?: boolean; maxBatches?: number } = {}) => {
    const rewritten: string[] = [];
    const result = await harness.run(async (ctx: any) => {
        const writer = Object.create(ctx.db, {
            replace: {
                value: async (table: string, id: string, document: Row, replaceOptions: unknown) => {
                    rewritten.push(id);
                    await ctx.db.replace(table, id, document, replaceOptions);
                },
            },
        });

        return await runDataMigration({ ...options, migration: dropHelperTranscripts as never, sql: stateSql() as never, writer: writer as never });
    });

    return { ...result, rewritten };
};

const rowsOf = async (table: "messages" | "threads"): Promise<Row[]> => (await harness.run(async (ctx: any) => await ctx.db.query(table).collect())) as Row[];

const byId = (rows: Row[]): Map<unknown, Row> => new Map(rows.map((row) => [row._id, row]));

const TRANSCRIPTS = [
    {
        reasoning: "thinking",
        spawnId: "task1",
        status: "completed",
        text: "child words",
        tools: [{ id: "c1", status: "completed", title: "cat .env", toolKind: "execute" }],
    },
];

/** Every other key `buildHostReply` writes beside a reply, which must all stay. */
const OTHER_NEORE = {
    billed: false,
    hostChanges: { files: [{ path: "a.ts" }] },
    hostCheck: { checks: [{ command: "pnpm test", passed: true }] },
    hostQuestions: [{ text: "Which?" }],
    hostSteers: [{ at: 0, words: "also the tests" }],
    hostSteps: { declined: 0, failed: 0, kinds: { read: 1 }, unfinished: 0 },
    hostStop: "limit",
    linkedServer: true,
    runtime: "acp-host",
    usageLimit: { resetAt: 5 },
};

let threadId: string;

const insertThreadRow = async (fields: Row = {}): Promise<string> =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "u1", ...fields }))) as string;

const insertMessage = async (fields: Row): Promise<string> =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("messages", { order: 0, status: "success", stepOrder: 1, threadId, tool: false, userId: "u1", ...fields }),
    )) as string;

/** A reply as a coding agent's turn saved it, with every column such a row can carry. */
const reply = async (providerMetadata: unknown, fields: Row = {}): Promise<string> =>
    await insertMessage({
        finishReason: "stop",
        message: { content: [{ text: "delegating", type: "text" }], role: "assistant" },
        model: "claude",
        parentMessageId: "root",
        provider: "acp-host",
        providerMetadata,
        reasoning: "own thinking",
        text: "delegating",
        ...fields,
    });

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    state = new DatabaseSync(":memory:");
    threadId = await insertThreadRow();
});

afterEach(() => {
    harness.close();
    state.close();
});

describe("dropHelperTranscripts", () => {
    it("removes that one key and changes nothing else of the row, of any other row or of a chat", async () => {
        const full = await reply({ neore: { ...OTHER_NEORE, subagentTranscripts: TRANSCRIPTS }, openai: { itemId: "x" } });
        const alone = await reply({ neore: { subagentTranscripts: TRANSCRIPTS } }, { order: 1 });
        const clean = await reply({ neore: OTHER_NEORE }, { order: 2 });
        const bare = await reply(undefined, { order: 3 });
        // The same name outside `neore` is not this key.
        const elsewhere = await reply({ other: { subagentTranscripts: TRANSCRIPTS }, subagentTranscripts: TRANSCRIPTS }, { order: 4 });
        const prompt = await insertMessage({ message: { content: "Do it", role: "user" }, order: 5, stepOrder: 0, text: "Do it" });
        const messagesBefore = byId(await rowsOf("messages"));
        const threadsBefore = await rowsOf("threads");

        const result = await migrate();

        expect(result).toMatchObject({ changed: 2, processed: 6, status: "completed" });
        expect(new Set(result.rewritten)).toStrictEqual(new Set([alone, full]));

        const after = byId(await rowsOf("messages"));

        expect(after.get(full)).toStrictEqual({ ...messagesBefore.get(full), providerMetadata: { neore: OTHER_NEORE, openai: { itemId: "x" } } });
        expect(after.get(alone)).toStrictEqual({ ...messagesBefore.get(alone), providerMetadata: { neore: {} } });

        for (const id of [clean, bare, elsewhere, prompt]) {
            expect(after.get(id)).toStrictEqual(messagesBefore.get(id));
        }

        await expect(rowsOf("threads")).resolves.toStrictEqual(threadsBefore);
    });

    it("reaches the replies of archived and trashed chats, failed replies and a copy of a reply", async () => {
        const archived = await insertThreadRow({ status: "archived" });
        const trashed = await insertThreadRow({ deleted: true });
        const metadata = { neore: { billed: false, subagentTranscripts: TRANSCRIPTS } };

        await reply(metadata, { threadId: archived });
        await reply(metadata, { threadId: trashed });
        await reply(metadata, { error: "stopped", status: "failed" });
        await reply(metadata, { copiedFromMessageId: "source", order: 1 });

        await expect(migrate()).resolves.toMatchObject({ changed: 4, status: "completed" });

        const stored = await rowsOf("messages");

        for (const row of stored) {
            expect(JSON.stringify(row)).not.toContain("subagentTranscripts");
        }
    });

    it("resumes where a stopped run left off, and a run after it changes nothing", async () => {
        for (let order = 0; order < 5; order += 1) {
            await reply({ neore: { billed: false, subagentTranscripts: TRANSCRIPTS } }, { order });
        }

        await expect(migrate({ batchSize: 2, maxBatches: 1 })).resolves.toMatchObject({ changed: 2, status: "in_progress" });
        await expect(migrate({ batchSize: 2 })).resolves.toMatchObject({ changed: 5, processed: 5, status: "completed" });

        const again = await migrate();

        expect(again.rewritten).toStrictEqual([]);
        expect(again).toMatchObject({ status: "completed" });
        // A dry run walks every row again whatever the saved state says: nothing is left to change.
        await expect(migrate({ dryRun: true })).resolves.toMatchObject({ changed: 0, processed: 5 });
    });
});
