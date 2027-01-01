/**
 * The agent's hold on the owner's sidebar, against the real tables: only from a chat that is theirs alone, only their own lasting root
 * chats of the same space, never a locked one, and each move by the rules the sidebar's own actions keep.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import type { ChatMove } from "./lib/arrange-chats-input";
import { arrangeProblem, MAX_CHATS_PER_MOVE } from "./lib/arrange-chats-input";
import { withholdOwnerOnlyParts, withholdPrivateReplay } from "./lib/private-tool-results";
import { SNOOZE_NO_END } from "./lib/thread-state-logic";
import type { ArrangeResult, SidebarListing } from "./sidebar-agent";
import { WORDS_MARK_VERSION } from "../agent/others-words";
import { arrangeSidebar, describeArrangement, listSidebarChats, sidebarToolsOffered } from "./sidebar-agent";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

const OWNER = "user-owner";
const OTHER = "user-other";

let harness: ReturnType<typeof lunoraTest>;
let runChat: string;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work as never)) as T;
const chat = async (title: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title, updatedAt: 1000, userId: OWNER, ...fields }));
const rowOf = async (id: string): Promise<Record<string, unknown>> => await run(async (ctx) => await ctx.db.get("threads", id));
const list = async (args: Record<string, unknown> = {}): Promise<SidebarListing> =>
    await run(async (ctx) => await ctx.runQuery(listSidebarChats, { threadId: runChat, userId: OWNER, ...args }));
const arrange = async (moves: ChatMove[], threadId = runChat): Promise<ArrangeResult> =>
    await run(async (ctx) => await ctx.runMutation(arrangeSidebar, { moves, threadId, userId: OWNER }));

describe("the agent and the owner's sidebar", () => {
    beforeEach(async () => {
        harness = lunoraTest(schema as never);
        runChat = await chat("Tidy up my chats", { tags: ["chat"], updatedAt: 5000 });
    });

    afterEach(() => {
        harness.close();
    });

    it("lists the owner's root chats of this space by title, newest first, and leaves the rest out", async () => {
        const pinned = await chat("Invoices", { pinnedAt: 5, updatedAt: 3000 });
        const asleep = await chat("Tax return", { snoozedUntil: SNOOZE_NO_END, updatedAt: 2000 });
        const child = await chat("A branch");

        await run(async (ctx) => await ctx.db.insert("threadRelationships", { branchType: "branch", createdAt: 1, parentThreadId: pinned, threadId: child }));
        await chat("Salary", { lockedAt: 1 });
        await chat("In the trash", { deleted: true });
        await chat("Temporary", { isTemporary: true });
        await chat("At work", { organizationId: "org-1" });
        await chat("Somebody else's", { userId: OTHER });
        const archived = await chat("Old invoices", { status: "archived" });

        const listing = await list();

        expect(listing.chats).toMatchObject([
            { id: runChat, title: "Tidy up my chats" },
            { id: pinned, pinned: true, title: "Invoices" },
            { id: asleep, snoozed: "until_woken", title: "Tax return" },
        ]);
        expect(listing.chats).toHaveLength(3);
        const found = await list({ titleContains: "INVOICE" });
        const old = await list({ archived: true });

        expect(found.chats.map(({ id }) => id)).toEqual([pinned]);
        expect(old.chats).toMatchObject([{ archived: true, id: archived }]);
    });

    it.each([
        ["shared by link", { isPublic: true }],
        ["locked", { lockedAt: 1 }],
        ["a coding agent's on a computer", { runner: "host" }],
        ["a task's", { tags: ["task"] }],
        ["another person's", { userId: OTHER }],
    ])("offers nothing in a chat that is %s, and gives nothing if it became one while the card waited", async (_label, fields) => {
        const target = await chat("Invoices");

        expect(await run(async (ctx) => await ctx.runQuery(sidebarToolsOffered, { threadId: runChat, userId: OWNER }))).toBe(true);

        await run(async (ctx) => await ctx.db.patch("threads", runChat, fields));

        expect(await run(async (ctx) => await ctx.runQuery(sidebarToolsOffered, { threadId: runChat, userId: OWNER }))).toBe(false);
        expect(await list()).toEqual({ chats: [], collections: [], truncated: false, unavailable: "not_private" });
        expect(await arrange([{ chatIds: [target], move: "pin" }])).toMatchObject({ moved: 0, status: "refused" });
        expect(await rowOf(target)).not.toHaveProperty("pinnedAt");
    });

    it("says when a listed title may be another person's words: a chat that is not the owner's alone, never one that is", async () => {
        // The run's own chat is listed too: started by typing, as the other.
        await run(async (ctx) => await ctx.db.patch("threads", runChat, { wordsMarkVersion: WORDS_MARK_VERSION }));
        await chat("Own", { wordsMarkVersion: WORDS_MARK_VERSION });

        await expect(list()).resolves.not.toHaveProperty("othersTitles");

        // A collection the agent named in a chat that took in another person's words.
        const named = await run(
            async (ctx) =>
                await ctx.db.insert("threadCollections", { color: "gray", createdAt: 1, name: "Theirs", nameByOthersAt: 1, updatedAt: 1, userId: OWNER }),
        );

        await expect(list()).resolves.toMatchObject({ othersTitles: true });
        await run(async (ctx) => await ctx.db.delete("threadCollections", named));

        await chat("Renamed by a reader", { othersWordsAt: 1, wordsMarkVersion: WORDS_MARK_VERSION });

        await expect(list()).resolves.toMatchObject({ othersTitles: true });
    });

    it("says a collection's name may be another person's words when the agent named it in a chat that took some in", async () => {
        await run(async (ctx) => await ctx.db.patch("threads", runChat, { wordsMarkVersion: WORDS_MARK_VERSION }));

        const mine = await chat("Mine", { wordsMarkVersion: WORDS_MARK_VERSION });
        const other = await chat("Other", { wordsMarkVersion: WORDS_MARK_VERSION });

        await arrange([{ chatIds: [mine], move: "file", newCollection: { name: "From my own chat" } }]);
        await expect(list()).resolves.not.toHaveProperty("othersTitles");

        await run(async (ctx) => await ctx.db.patch("threads", runChat, { othersWordsAt: 1 }));
        await arrange([{ chatIds: [other], move: "file", newCollection: { name: "From a marked chat" } }]);

        const named = (await run(async (ctx) => await ctx.db.query("threadCollections").collect())) as { name: string; nameByOthersAt?: number }[];

        expect(named.map((collection) => [collection.name, collection.nameByOthersAt !== undefined])).toStrictEqual([
            ["From my own chat", false],
            ["From a marked chat", true],
        ]);
    });

    it("pins, files, snoozes and archives, and undoes each", async () => {
        const a = await chat("A");
        const b = await chat("B");
        const c = await chat("C");
        const until = new Date(Date.now() + 86_400_000).toISOString();
        const answer = await arrange([
            { chatIds: [a], move: "pin" },
            { chatIds: [a, b], move: "file", newCollection: { color: "teal", name: "Launch" } },
            { chatIds: [b], move: "snooze", until },
            { chatIds: [c], move: "archive" },
        ]);

        expect(answer).toMatchObject({ moved: 5, refused: [], status: "arranged" });

        const [collectionId = ""] = answer.createdCollectionIds;

        expect(await rowOf(a)).toMatchObject({ collectionId, pinnedAt: expect.any(Number) });
        expect(await rowOf(b)).toMatchObject({ collectionId, snoozedUntil: Date.parse(until) });
        expect(await rowOf(c)).toMatchObject({ archivedAt: expect.any(Number), status: "archived" });

        await arrange([
            { chatIds: [a], move: "unpin" },
            { chatIds: [a, b], move: "unfile" },
            { chatIds: [b], move: "wake" },
            { chatIds: [c], move: "restore" },
        ]);

        for (const id of [a, b, c]) {
            const row = await rowOf(id);

            expect(row).toMatchObject({ status: "active" });
            expect(row).not.toHaveProperty("collectionId");
            expect(row).not.toHaveProperty("pinnedAt");
            expect(row).not.toHaveProperty("snoozedUntil");
        }

        expect(await arrange([{ chatIds: [a], collectionId, move: "file" }])).toMatchObject({ moved: 1 });
    });

    it("snoozes until a pull request changes, and leaves a chat with none to wait for", async () => {
        const linked = await chat("Linked");
        const plain = await chat("Plain");

        await run(
            async (ctx) =>
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 1,
                    kind: "linked",
                    number: 7,
                    repository: "octo/hello",
                    threadId: linked,
                    title: "Fix",
                    url: "https://github.com/octo/hello/pull/7",
                    userId: OWNER,
                }),
        );

        expect(await arrange([{ chatIds: [linked, plain], move: "snooze", untilPullRequestChange: true }])).toMatchObject({
            moved: 1,
            refused: [{ chatId: plain, reason: "no_open_pull_request" }],
        });

        const { chats } = await list();

        expect(chats.find(({ id }) => id === linked)).toMatchObject({ snoozed: "until_pull_request_changes" });
        expect(await arrange([{ chatIds: [linked], move: "pin", untilPullRequestChange: true }])).toMatchObject({ status: "refused" });
    });

    it("leaves what it may not move, says why, and makes the other moves", async () => {
        const mine = await chat("Mine");
        const running = await chat("Running", { status: "running" });
        const locked = await chat("Salary", { lockedAt: 1 });
        const foreign = await chat("Somebody else's", { userId: OTHER });

        const answer = await arrange([
            { chatIds: [mine, running, locked, foreign, "no-such-id"], move: "archive" },
            { chatIds: [mine], move: "pin" },
        ]);

        expect(answer.moved).toBe(1);
        expect(answer.refused).toEqual(
            expect.arrayContaining([
                { chatId: running, move: "archive", reason: "running" },
                { chatId: locked, move: "archive", reason: "gone" },
                { chatId: foreign, move: "archive", reason: "gone" },
                { chatId: "no-such-id", move: "archive", reason: "gone" },
                { chatId: mine, move: "pin", reason: "already_archived" },
            ]),
        );
        expect(await rowOf(foreign)).toMatchObject({ status: "active" });
        expect(await rowOf(locked)).toMatchObject({ status: "active" });
    });

    it("files nothing in another person's collection, or under a name that is taken", async () => {
        const mine = await chat("Mine");
        const theirs = await run(
            async (ctx) => await ctx.db.insert("threadCollections", { color: "gray", createdAt: 1, name: "Theirs", updatedAt: 1, userId: OTHER }),
        );

        await arrange([{ chatIds: [mine], move: "file", newCollection: { name: "Launch" } }]);

        const answer = await arrange([
            { chatIds: [mine], collectionId: theirs, move: "file" },
            { chatIds: [mine], move: "file", newCollection: { name: "launch" } },
        ]);

        expect(answer).toMatchObject({ createdCollectionIds: [], moved: 0 });
        expect(answer.refused.map(({ reason }) => reason)).toEqual(["Collection not found", "A collection with this name already exists"]);
    });

    it("finds archived chats and old titles behind hundreds of newer chats", async () => {
        const archived = await chat("Old website", { status: "archived", updatedAt: 1 });
        const old = await chat("Old invoices", { updatedAt: 2 });

        await run(async (ctx) => {
            for (let index = 0; index < 405; index += 1) {
                await ctx.db.insert("threads", { status: "active", title: "Newer", updatedAt: 2000 + index, userId: OWNER });
            }
        });

        const inArchive = await list({ archived: true });
        const byTitle = await list({ titleContains: "invoices" });
        const plain = await list();

        expect(inArchive.chats.map(({ id }) => id)).toEqual([archived]);
        expect(byTitle.chats.map(({ id }) => id)).toEqual([old]);
        expect(plain).toMatchObject({ truncated: true });
        expect(plain.chats).toHaveLength(100);
    });

    it("makes no collection for chats that cannot be filed", async () => {
        const stateless = await chat("Stateless", { statelessMode: true });

        expect(await arrange([{ chatIds: [stateless], move: "file", newCollection: { name: "Launch" } }])).toMatchObject({
            createdCollectionIds: [],
            moved: 0,
            refused: [{ chatId: stateless, reason: "stateless" }],
        });
        expect(await run(async (ctx) => await ctx.db.query("threadCollections").collect())).toEqual([]);
    });

    it("keeps the titles from a person the chat is shared with later, and from no run of the owner's", async () => {
        const listed = {
            message: {
                content: [
                    {
                        output: { type: "json", value: { chats: [{ id: "c1", lastActivityAt: 1, title: "Salary talks" }], collections: [], truncated: false } },
                        toolCallId: "call-1",
                        toolName: "listChats",
                        type: "tool-result",
                    },
                ],
                role: "tool",
            },
            threadId: runChat,
        };
        const readBy = async (readerId: string): Promise<string> =>
            JSON.stringify(await run(async (ctx) => await withholdOwnerOnlyParts(ctx, readerId, [listed])));

        expect(await readBy(OWNER)).toContain("Salary talks");
        expect(await readBy(OTHER)).not.toContain("Salary talks");
        // Memory being off says nothing about the chat list.
        expect(JSON.stringify(withholdPrivateReplay([listed.message], { chat: true, memory: false }))).toContain("Salary talks");
        expect(JSON.stringify(withholdPrivateReplay([listed.message], { chat: false, memory: true }))).not.toContain("Salary talks");
    });

    it("names the chats of a call for its card, to their owner only, without a locked chat's title", async () => {
        const mine = await chat("Mine");
        const locked = await chat("Salary", { lockedAt: 1 });
        // In another space: the call would not move it, so the card does not name it.
        const atWork = await chat("At work", { organizationId: "org-1" });
        const namesFor = async (userId: string) =>
            await harness
                .withIdentity({ userId } as never)
                .query(describeArrangement as never, { chatIds: [mine, locked, "nothing", atWork], collectionIds: [], threadId: runChat } as never);

        expect(await namesFor(OWNER)).toEqual({
            chats: expect.arrayContaining([
                { id: mine, isLocked: false, title: "Mine" },
                { id: locked, isLocked: true, title: "" },
            ]),
            collections: [],
        });
        expect(await namesFor(OTHER)).toEqual({ chats: [], collections: [] });
    });
});

describe(arrangeProblem, () => {
    const move = (fields: Partial<ChatMove>): ChatMove => {
        return { chatIds: ["a"], move: "pin", ...fields };
    };

    it.each([
        ["no moves", []],
        ["no chats", [move({ chatIds: [] })]],
        ["too many chats", [move({ chatIds: Array.from({ length: MAX_CHATS_PER_MOVE + 1 }, String) })]],
        ["a file with no collection", [move({ move: "file" })]],
        ["a file with two", [move({ collectionId: "c", move: "file", newCollection: { name: "N" } })]],
        ["a pin with a collection", [move({ collectionId: "c" })]],
        ["an empty collection name", [move({ move: "file", newCollection: { name: "  " } })]],
        ["a time without an offset", [move({ move: "snooze", until: "2027-01-01T09:00:00" })]],
        ["an archive with a time", [move({ move: "archive", until: "2027-01-01T09:00:00Z" })]],
    ])("refuses %s", (_label, moves) => {
        expect(arrangeProblem(moves)).toEqual(expect.any(String));
    });

    it("takes a snooze with a time or with none", () => {
        expect(arrangeProblem([move({ move: "snooze" }), move({ move: "snooze", until: "2027-01-01T09:00:00+01:00" })])).toBeUndefined();
    });
});
