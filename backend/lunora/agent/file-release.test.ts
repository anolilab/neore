/**
 * A file is released only after the delete of the row that named it has committed, and at most once for each message.
 * Message rows are in the shard's transaction and `chatFiles.refcount` is in D1 (`.global()`): a delete that released inside its own
 * mutation kept the release when something later in that mutation threw, while the rows came back, and the retry released again.
 * The count then ended too LOW, and the unused-file sweep could take a file a branch, a copy or a gallery workflow still named.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { fileReleaseFunctions } from "../../test/file-release-functions";

import { internal } from "../_generated/internal";
import schema from "../schema";
import { deleteUserIntegrations } from "../gdpr/steps/residual-deletion-steps";
import {
    applyFileReleases,
    claimFileReleases,
    FILE_CLAIMS_PER_CALL,
    FILE_RELEASE_CLAIM_TTL_MS,
    FILE_RELEASE_SCOPE,
    FILES_RELEASED_PER_CALL,
    FILE_RELEASE_CALLS_PER_RUN,
    planRun,
    releaseChunks,
} from "./file-release";
import { changeMessageFiles, isUnusedFileDue, UNREFERENCED_FILE_GRACE_MS, UNTOUCHED_FILE_RETENTION_MS } from "./files";
import { deleteByIds, updateMessage } from "./messages";
import { _deletePageForThreadId } from "./threads";
import { _deletePageForUserId } from "./users";

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<object>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

/** The insert of a claim, and the read of the counts a release call is about to write. */
const CLAIM_INSERT = /INSERT INTO "idempotencyClaims"/u;
const FILE_COUNTS_READ = /FROM "chatFiles".* IN \(/su;

const OWNER = "user-owner";
const OTHER = "user-other";
/** Far enough past the last touch and the last release that the sweep would take any file whose count is 0. */
const SWEEP_TIME = Date.now() + UNTOUCHED_FILE_RETENTION_MS + UNREFERENCED_FILE_GRACE_MS + 1;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(async () => {
    harness = lunoraTest(schema as never, { functions: await fileReleaseFunctions() });
});

afterEach(() => {
    harness.close();
});

const run = async <R>(body: (ctx: any) => Promise<R>): Promise<R> => await harness.run(body);

interface Chat {
    fileIds: string[];
    messageIds: string[];
    threadId: string;
}

/** A chat whose messages name the given files (by label). A file is counted once for each message that names it, in every chat seeded so far. */
const seedChat = async (named: string[][], options: { files?: Map<string, string>; userId?: string } = {}): Promise<Chat & { files: Map<string, string> }> =>
    await run(async (ctx) => {
        const files = options.files ?? new Map<string, string>();
        const userId = options.userId ?? OWNER;

        const wanted = new Set(named.flat());

        for (const name of wanted) {
            if (!files.has(name)) {
                files.set(
                    name,
                    await ctx.db.insert("chatFiles", {
                        hash: `hash-${name}`,
                        lastTouchedAt: 0,
                        mediaType: "image/png",
                        refcount: 0,
                        storageId: `agent-files/${name}`,
                    }),
                );
            }

            const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: files.get(name) } });

            await ctx.db.patch("chatFiles", files.get(name), { refcount: file.refcount + named.filter((names) => names.includes(name)).length });
        }

        const threadId = await ctx.db.insert("threads", { model: "m", status: "active", title: "t", userId });
        const messageIds: string[] = [];

        for (const [order, names] of named.entries()) {
            messageIds.push(
                await ctx.db.insert("messages", {
                    fileIds: names.map((name) => files.get(name)),
                    message: { content: "see file", role: "user" },
                    order,
                    status: "success",
                    stepOrder: 0,
                    text: "see file",
                    threadId,
                    tool: false,
                    userId,
                }),
            );
        }

        return { fileIds: [...new Set(named.flat())].map((name) => files.get(name)!), files, messageIds, threadId };
    });

const refcounts = async (fileIds: string[]): Promise<number[]> =>
    await run(async (ctx) => {
        const counts: number[] = [];

        for (const fileId of fileIds) {
            counts.push(((await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: fileId } })) as { refcount: number }).refcount);
        }

        return counts;
    });

const messageCount = async (threadId: string): Promise<number> =>
    await run(async (ctx) => {
        const rows = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
            .collect();

        return rows.length;
    });

const claims = async (): Promise<{ claimedAt: number; expiresAt: number; key: string; scope: string; userId?: string }[]> =>
    await run(async (ctx) => {
        const rows = await ctx.db.query("idempotencyClaims").collect();

        return rows.filter((row: { scope: string }) => row.scope === FILE_RELEASE_SCOPE);
    });

/** What a caller sees when something after the write throws: the mutation's own rows come back, the D1 writes do not. */
const failingAfter = async (body: (ctx: any) => Promise<unknown>): Promise<void> => {
    await expect(
        run(async (ctx) => {
            await body(ctx);

            throw new Error("a later step of the same mutation failed");
        }),
    ).rejects.toThrow("a later step");
};

/** The release jobs waiting: the page schedules other jobs too. */
const releaseJobs = () => harness.scheduler.list().filter((job) => job.functionPath === "agent_file_release:releaseDeletedFiles");

/** Runs the jobs waiting, and says how many ran. */
const jobs = async (): Promise<number> => await harness.scheduler.runPending();

type Remove = (ctx: any, chat: Chat) => Promise<unknown>;

const writers: [string, Remove][] = [
    ["deleteByIds", async (ctx, chat) => await ctx.runMutation(deleteByIds, { messageIds: chat.messageIds })],
    ["a page of a chat's delete", async (ctx, chat) => await ctx.runMutation(_deletePageForThreadId, { threadId: chat.threadId })],
    [
        "a page of an account's walk",
        async (ctx, chat) =>
            await ctx.runMutation(_deletePageForUserId, { messagesCursor: null, threadInProgress: chat.threadId, threadsCursor: null, userId: OWNER }),
    ],
];

describe("a delete that fails after it removed the rows", () => {
    it.each(writers)("%s leaves the count of the rows that come back, and the retry releases once", async (_name, remove) => {
        const chat = await seedChat([["a"], ["a", "b"]]);

        await failingAfter(async (ctx) => await remove(ctx, chat));

        expect(await messageCount(chat.threadId)).toBe(2);
        expect(await refcounts(chat.fileIds)).toStrictEqual([2, 1]);
        expect(releaseJobs()).toHaveLength(0);

        await jobs();

        expect(await refcounts(chat.fileIds)).toStrictEqual([2, 1]);

        await run(async (ctx) => await remove(ctx, chat));

        expect(await messageCount(chat.threadId)).toBe(0);
        // Until the job has run the count is what the rows needed: never lower, so never swept.
        expect(await refcounts(chat.fileIds)).toStrictEqual([2, 1]);

        await jobs();

        expect(await refcounts(chat.fileIds)).toStrictEqual([0, 0]);
    });

    it("updateMessage leaves the count of the row that comes back, and the retry releases once", async () => {
        const chat = await seedChat([["a", "b"]]);
        const patch = { messageId: chat.messageIds[0], patch: { fileIds: [chat.fileIds[0]] } };

        await failingAfter(async (ctx) => await ctx.runMutation(updateMessage, patch));

        expect(await refcounts(chat.fileIds)).toStrictEqual([1, 1]);
        expect(releaseJobs()).toHaveLength(0);

        await run(async (ctx) => await ctx.runMutation(updateMessage, patch));
        await jobs();

        expect(await refcounts(chat.fileIds)).toStrictEqual([1, 0]);
    });
});

/** 100 messages of 12 files each, drawn from 480 distinct files. */
const seedWidePage = async (): Promise<Chat> =>
    await seedChat(Array.from({ length: 100 }, (_unused, index) => Array.from({ length: 12 }, (_file, file) => `f${String(index % 40)}-${String(file)}`)));

describe("the job", () => {
    it("releases once however often it runs", async () => {
        const chat = await seedChat([["a"], ["a", "b"]]);

        await run(async (ctx) => await ctx.runMutation(deleteByIds, { messageIds: chat.messageIds }));

        const [job] = releaseJobs();

        await jobs();
        expect(await refcounts(chat.fileIds)).toStrictEqual([0, 0]);

        // The same job again, as a redelivery: and a chat that names the file since, which the second run must not touch.
        await seedChat([["a"]], { files: new Map([["a", chat.fileIds[0]!]]) });

        expect(await refcounts(chat.fileIds)).toStrictEqual([1, 0]);

        await run(async (ctx) => await ctx.scheduler.runAfter(0, internal.agent.file_release.releaseDeletedFiles, job!.args as never));

        expect(await jobs()).toBe(1);

        expect(await refcounts(chat.fileIds)).toStrictEqual([1, 0]);
        expect(await claims()).toHaveLength(2);
    });

    it("keeps a claim for each message without a user, for a week", async () => {
        const chat = await seedChat([["a"], ["b"], []]);

        await run(async (ctx) => await ctx.runMutation(deleteByIds, { messageIds: chat.messageIds }));
        await jobs();

        const rows = await claims();

        const byKey = (first: string, second: string): number => first.localeCompare(second);

        expect(rows.map((row) => row.key).toSorted(byKey)).toStrictEqual(chat.messageIds.slice(0, 2).toSorted(byKey));

        for (const row of rows) {
            expect(row.userId).toBeUndefined();
            expect(row.expiresAt - row.claimedAt).toBe(FILE_RELEASE_CLAIM_TTL_MS);
        }
    });

    it("schedules no job for a page whose messages name no file", async () => {
        const chat = await seedChat([[], []]);

        await run(async (ctx) => await ctx.runMutation(deleteByIds, { messageIds: chat.messageIds }));

        expect(releaseJobs()).toHaveLength(0);
    });

    it("schedules one job for a page, not one for each message", async () => {
        const chat = await seedChat(Array.from({ length: 100 }, (_unused, index) => [`f${String(index)}`, "shared"]));

        await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: chat.threadId }));

        expect(releaseJobs()).toHaveLength(1);
    });

    /** Fails the `nth` statement that matches, once: the job dies there. */
    const dyingAt = async (match: RegExp, nth: number, body: () => Promise<unknown>): Promise<boolean> => {
        const { prepare } = DatabaseSync.prototype;
        let seen = 0;
        let fired = false;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function dying(this: DatabaseSync, sql: string) {
            const statement = prepare.call(this, sql);

            if (!match.test(sql)) {
                return statement;
            }

            for (const method of ["all", "get", "run"] as const) {
                const original = statement[method].bind(statement);

                statement[method] = ((...parameters: never[]) => {
                    seen += 1;

                    if (seen === nth && !fired) {
                        fired = true;

                        throw new Error("the job died here");
                    }

                    return original(...parameters);
                }) as never;
            }

            return statement;
        });

        try {
            await body();
        } finally {
            spy.mockRestore();
        }

        return fired;
    };

    const hour = 60 * 60 * 1000;

    /** 45 messages, each naming a file of its own and one file a second chat still names: the job takes three chunks. */
    const seedBigPage = async (): Promise<{ big: Chat; shared: string; small: Chat }> => {
        const small = await seedChat([["shared"]]);
        const big = await seedChat(
            Array.from({ length: 45 }, (_unused, index) => [`f${String(index)}`, "shared"]),
            { files: small.files },
        );

        return { big, shared: small.files.get("shared")!, small };
    };

    it("dies between two chunks, runs again, releases the rest and nothing twice", async () => {
        const { big, shared } = await seedBigPage();

        await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: big.threadId }));

        expect(releaseJobs()).toHaveLength(1);

        // The first chunk claims 19 messages (its 20 files are theirs and the shared one), so the 21st claim is in the second chunk.
        const fired = await dyingAt(CLAIM_INSERT, 21, async () => await harness.scheduler.runPending({ throwOnError: false }));

        expect(fired).toBe(true);

        const midway = await refcounts([...big.fileIds, shared]);

        // What a rerun has not done yet is counted too long, never too low: the shared file keeps its one row.
        expect(midway.at(-1)).toBeGreaterThanOrEqual(1);

        await harness.scheduler.advance(hour, { throwOnError: false });

        expect(new Set(await refcounts(big.fileIds.filter((fileId) => fileId !== shared)))).toStrictEqual(new Set([0]));
        expect(await refcounts([shared])).toStrictEqual([1]);
        expect(await claims()).toHaveLength(45);
    });

    it("dies after the claims of a chunk are taken and before its files are released: those files stay counted too long, the rest are released", async () => {
        const { big, shared } = await seedBigPage();

        await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: big.threadId }));

        // The first chunk is released; the second has its claims taken, and the job dies when it reads the counts to write.
        const fired = await dyingAt(FILE_COUNTS_READ, 2, async () => await harness.scheduler.runPending({ throwOnError: false }));

        expect(fired).toBe(true);

        await harness.scheduler.advance(hour, { throwOnError: false });

        const counts = await refcounts(big.fileIds.filter((fileId) => fileId !== shared));

        // The 19 messages of the second chunk stay counted too long; the other 26 are released, once.
        expect(counts.filter((count) => count === 0)).toHaveLength(26);
        expect(counts.filter((count) => count === 1)).toHaveLength(19);
        expect(await refcounts([shared])).toStrictEqual([20]);
    });
});

describe("a file two chats share", () => {
    it("stays counted for the chat that is kept, through the delete, a retry and the job", async () => {
        const kept = await seedChat([["shared"]]);
        const gone = await seedChat([["shared"], ["shared", "own"]], { files: kept.files });
        const [shared, own] = [kept.files.get("shared")!, kept.files.get("own")!];

        expect(await refcounts([shared, own])).toStrictEqual([3, 1]);

        await failingAfter(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: gone.threadId }));
        await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: gone.threadId }));
        await jobs();
        await jobs();

        expect(await refcounts([shared, own])).toStrictEqual([1, 0]);

        const file = await run(async (ctx) => await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: shared } }));

        expect(isUnusedFileDue(file, SWEEP_TIME)).toBe(false);
    });

    it("counts a copy made between the delete and the job", async () => {
        const chat = await seedChat([["a"]]);

        await run(async (ctx) => await ctx.runMutation(deleteByIds, { messageIds: chat.messageIds }));

        // A fork or a copy counts before its rows are written (`changeMessageFiles`), and the job still waits.
        const copy = await seedChat([[]], { files: chat.files });

        await run(async (ctx) => await changeMessageFiles(ctx, copy.threadId as never, [], [chat.fileIds[0]] as never));

        expect(await refcounts(chat.fileIds)).toStrictEqual([2]);

        await jobs();

        expect(await refcounts(chat.fileIds)).toStrictEqual([1]);
    });
});

describe("the erasure of an account whose files another account holds too", () => {
    it("releases the erased account's references once, and still finishes", async () => {
        const theirs = await seedChat([["shared"], ["shared", "mine"]]);

        await seedChat([["shared"]], { files: theirs.files, userId: OTHER });
        const [shared, mine] = [theirs.files.get("shared")!, theirs.files.get("mine")!];

        expect(await refcounts([shared, mine])).toStrictEqual([3, 1]);

        // The walk: a page of the chat's messages, then the chat is left for the later phases.
        await run(
            async (ctx) =>
                await ctx.runMutation(_deletePageForUserId, { messagesCursor: null, threadInProgress: theirs.threadId, threadsCursor: null, userId: OWNER }),
        );

        // The step that erases the account's claim rows runs before the job does; the job's claims carry no user, so they stay.
        await run(async (ctx) => await ctx.runMutation(deleteUserIntegrations, { userId: OWNER }));
        await jobs();

        expect(await refcounts([shared, mine])).toStrictEqual([1, 0]);

        // And an erasure step run again, and the job again: nothing is released twice.
        await run(async (ctx) => await ctx.runMutation(deleteUserIntegrations, { userId: OWNER }));
        await run(
            async (ctx) =>
                await ctx.scheduler.runAfter(0, internal.agent.file_release.releaseDeletedFiles, {
                    releases: theirs.messageIds.map((key, index) => {
                        return { fileIds: (index === 0 ? [shared] : [shared, mine]) as never, key };
                    }),
                }),
        );

        expect(await jobs()).toBe(1);

        expect(await refcounts([shared, mine])).toStrictEqual([1, 0]);
    });

    it("releases for a chat that is gone by the time the job runs", async () => {
        const chat = await seedChat([["a"]]);

        await run(async (ctx) => await ctx.runMutation(deleteByIds, { messageIds: chat.messageIds }));
        await run(async (ctx) => {
            await ctx.db.delete("threads", chat.threadId);
        });
        await jobs();

        expect(await refcounts(chat.fileIds)).toStrictEqual([0]);
    });
});

describe("what a delete page costs", () => {
    beforeEach(async () => {
        await warmGlobalDb(harness);
    });

    it("writes no file count in the page itself, for 100 messages with many files", async () => {
        const chat = await seedWidePage();
        const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: chat.threadId })));

        expect(cost.byTable.chatFiles ?? 0).toBe(0);
        expect(releaseJobs()).toHaveLength(1);
    });

    it("finishes a page too wide for one run across several, each within its calls, and releases every message once", async () => {
        const chat = await seedWidePage();

        await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: chat.threadId }));

        let runs = 0;

        // The page schedules other jobs too, which this suite does not register: their failures are not the question.
        while (releaseJobs().length > 0) {
            await harness.scheduler.runPending({ throwOnError: false });
            runs += 1;
        }

        // A run is a claim and a release call for each chunk of a message, and 15 of those fit its 30 calls: 100 chunks take 7 runs.
        expect(runs).toBe(7);
        expect(new Set(await refcounts(chat.fileIds))).toStrictEqual(new Set([0]));
        expect(await claims()).toHaveLength(100);
    });

    it("keeps each call of the job inside the 50 D1 statements", async () => {
        const chat = await seedWidePage();

        await run(async (ctx) => await ctx.runMutation(_deletePageForThreadId, { threadId: chat.threadId }));

        const [job] = releaseJobs();
        const { releases } = job!.args as { releases: { fileIds: string[]; key: string }[] };
        const chunks = releaseChunks(releases as never);
        let worstClaim = 0;
        let worstApply = 0;
        let calls = 0;

        for (const chunk of chunks) {
            const claimed = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(claimFileReleases, { releases: chunk })));

            worstClaim = Math.max(worstClaim, claimed.cost.global);

            for (let start = 0; start < claimed.result.length; start += FILES_RELEASED_PER_CALL) {
                const applied = await measureDb(
                    async () =>
                        await run(
                            async (ctx) => await ctx.runMutation(applyFileReleases, { counts: claimed.result.slice(start, start + FILES_RELEASED_PER_CALL) }),
                        ),
                );

                worstApply = Math.max(worstApply, applied.cost.global);
                calls += 1;
            }
        }

        expect(worstClaim).toBe(0);
        expect(worstApply).toBeLessThanOrEqual(50);
        expect(calls).toBeGreaterThan(1);
        expect(await refcounts(chat.fileIds)).toStrictEqual(chat.fileIds.map(() => 0));
    });
});

describe("planRun", () => {
    it("takes the chunks that fit the calls of one run and leaves the rest, in order, for the next", () => {
        const releases = Array.from({ length: 40 }, (_unused, index) => {
            return { fileIds: Array.from({ length: 12 }, (_file, file) => `f${String(index)}-${String(file)}`) as never, key: `m${String(index)}` };
        });
        const { rest, run: taken } = planRun(releases);

        // 12 files each, so a chunk is one message: one claim and one release call.
        expect([...taken.flat(), ...rest]).toStrictEqual(releases);
        expect(taken.length * 2).toBeLessThanOrEqual(FILE_RELEASE_CALLS_PER_RUN);
        expect(rest.length).toBeGreaterThan(0);
    });

    it("always takes the first chunk, however many calls it needs", () => {
        const big = { fileIds: Array.from({ length: 700 }, (_unused, index) => `f${String(index)}`) as never, key: "big" };
        const { rest, run: taken } = planRun([big, { fileIds: ["x"] as never, key: "small" }]);

        expect(taken).toStrictEqual([[big]]);
        expect(rest).toHaveLength(1);
    });
});

describe("releaseChunks", () => {
    const release = (key: string, files: string[]) => {
        return { fileIds: files as never, key };
    };

    it("cuts at the messages a claim call takes and at the files a release call writes", () => {
        const many = Array.from({ length: FILE_CLAIMS_PER_CALL + 1 }, (_unused, index) => release(`m${String(index)}`, ["same"]));

        expect(releaseChunks(many).map((chunk) => chunk.length)).toStrictEqual([FILE_CLAIMS_PER_CALL, 1]);

        const wide = Array.from({ length: 3 }, (_unused, index) =>
            release(
                `w${String(index)}`,
                Array.from({ length: 12 }, (_file, file) => `${String(index)}-${String(file)}`),
            ),
        );

        expect(releaseChunks(wide).map((chunk) => chunk.length)).toStrictEqual([1, 1, 1]);
    });

    it("keeps a message that alone names more files than one call writes, and loses none", () => {
        const one = release(
            "big",
            Array.from({ length: FILES_RELEASED_PER_CALL + 5 }, (_unused, index) => `f${String(index)}`),
        );

        expect(releaseChunks([release("a", ["x"]), one, release("b", ["y"])])).toStrictEqual([[release("a", ["x"])], [one], [release("b", ["y"])]]);
    });
});
