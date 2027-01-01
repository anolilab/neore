/**
 * The lasting mark on a chat that took in words its owner did not write (`agent/others-words.ts`): set by every message write of a user
 * row the owner did not wholly type, by every opening of the chat to others and by grants, invites and guest links; never cleared; and a
 * chat reads as its owner's words alone only when it was stamped at creation and never marked.
 */
import { lunoraTest } from "@lunora/testing";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { appWrittenTextPart, guestTextPart, outsideAgentTextPart } from "../chat/lib/attached-text";
import { GOAL_CONTINUATION_AGENT } from "../chat/goals/shared";
import { TEAMMATE_STEER_GUEST_ID } from "../lib/guest-text";
import { withNotTypedMarks } from "../lib/not-typed-text";
import { holdsOnlyOwnersWords, isOthersUserRow, markLeadChain, markOthersWords, WORDS_MARK_VERSION, wordsMarkStamp } from "./others-words";
import { contextMarksChat, markOthersWordsOfRun } from "./others-words-mark";
import { createThreadAccess, createThreadInvite } from "./sharing";
import { insertThread } from "./table-writes";

const OWNER = "user-owner";
/** What writes the stamp: the helper, the patch, or the field spelled out. */
const STAMP_RE = /typedByOwner\b|wordsMarkStamp\(|stampWordsMark\(|wordsMarkVersion:/gu;
const OTHER = "user-other";

type Row = Record<string, unknown>;

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const thread = async (): Promise<Row> => (await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as Row;
const markOf = async (): Promise<unknown> => {
    const row = await thread();

    return row.othersWordsAt;
};

const insertRow = async (fields: Row): Promise<string> =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("messages", { order: 0, status: "success", stepOrder: 0, threadId, tool: false, userId: OWNER, ...fields }),
    )) as string;

const userRow = async (content: unknown, fields: Row = {}): Promise<string> => await insertRow({ message: { content, role: "user" }, ...fields });

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "T", userId: OWNER, ...wordsMarkStamp() }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

describe("a chat that holds only its owner's words", () => {
    it("is stamped and unmarked after the owner's typed prompt and the assistant's reply", async () => {
        await userRow("What I typed");
        await insertRow({ message: { content: [{ text: "A reply", type: "text" }], role: "assistant" }, order: 0, stepOrder: 1 });

        expect(await markOf()).toBeUndefined();
        expect(holdsOnlyOwnersWords(await thread())).toBe(true);
    });

    it("is not one when it was never stamped (a copy, an import, a branch, a chat from before the mark) or was stamped under an older version", () => {
        expect(holdsOnlyOwnersWords({})).toBe(false);
        expect(holdsOnlyOwnersWords({ wordsMarkVersion: WORDS_MARK_VERSION - 1 })).toBe(false);
        expect(holdsOnlyOwnersWords({ othersWordsAt: 1, wordsMarkVersion: WORDS_MARK_VERSION })).toBe(false);
    });
});

describe("a user row its owner did not wholly type marks the chat", () => {
    it.each([
        ["another author (a collaborator's send or steer)", async () => await userRow("Words", { userId: OTHER })],
        ["no author", async () => await userRow("Words", { userId: undefined })],
        ["another person's terms", async () => await userRow("Words", { maskOwner: OTHER })],
        ["a guest's note sent on", async () => await userRow([guestTextPart("A guest wrote this", "note-1")])],
        ["a teammate's steer", async () => await userRow([guestTextPart("Do it this way", TEAMMATE_STEER_GUEST_ID)], { userId: OTHER })],
        ["a task's or trigger's prompt with its event", async () => await userRow([appWrittenTextPart("Event: a stranger's issue text")])],
        ["an outside agent's text", async () => await userRow([outsideAgentTextPart("From the API")])],
        ["forwarded messages", async () => await userRow([withNotTypedMarks({ text: "> quoted", type: "text" }, { draft: "forwarded" })])],
        ["Restore to input of another's message", async () => await userRow([withNotTypedMarks({ text: "theirs", type: "text" }, { draft: "collaborator" })])],
        ["an admin acting as the owner", async () => await userRow([withNotTypedMarks({ text: "admin's words", type: "text" }, { impersonated: true })])],
        ["a goal's round", async () => await userRow("Keep going: the review says the tests still fail.", { agentName: GOAL_CONTINUATION_AGENT })],
        ["quoted lines (a quote chip, a rich paste, a page's selected text)", async () => await userRow("> Someone else wrote this\n\nWhat do you think?")],
    ])("%s", async (_name, write) => {
        await write();

        expect(await markOf()).toEqual(expect.any(Number));
        expect(holdsOnlyOwnersWords(await thread())).toBe(false);
    });

    it("when a row is rewritten into one (a pending row overwritten, an edit), not only when it is inserted", async () => {
        const id = await insertRow({ message: { content: [{ text: "pending", type: "text" }], role: "assistant" }, status: "pending" });

        expect(await markOf()).toBeUndefined();

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("messages", id, { message: { content: "Words", role: "user" }, userId: OTHER });
        });

        expect(await markOf()).toEqual(expect.any(Number));
    });

    it("judges assistant and tool rows as no one else's", () => {
        expect(isOthersUserRow({ message: { content: [], role: "assistant" }, userId: OTHER }, OWNER)).toBe(false);
        expect(isOthersUserRow({ message: { content: [], role: "tool" }, userId: OTHER }, OWNER)).toBe(false);
        expect(isOthersUserRow({ message: { content: "typed", role: "user" }, userId: OWNER }, OWNER)).toBe(false);
    });
});

describe("opening the chat to others marks it", () => {
    it.each([
        ["a public link", { isPublic: true, publicAccessToken: "token" }],
        ["an organization share", { orgSharedWith: "org-1", orgShareId: "1.x" }],
        ["a group chat", { groupChat: { mode: "parallel", participants: [] } }],
    ])("%s", async (_name, patch) => {
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, patch);
        });

        expect(await markOf()).toEqual(expect.any(Number));
    });

    it("from the insert of a chat that starts open (a messenger or outside conversation)", async () => {
        const id = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { externalThreadId: "x-1", status: "active", userId: OWNER, ...wordsMarkStamp() }),
        );

        expect(((await harness.run(async (ctx: any) => await ctx.db.get("threads", id))) as Row).othersWordsAt).toEqual(expect.any(Number));
    });

    it("by a grant to a person", async () => {
        await harness.run(
            async (ctx: any) => await ctx.runMutation(createThreadAccess, { grantedBy: OWNER, ownerId: OWNER, permission: "read", threadId, userId: OTHER }),
        );

        expect(await markOf()).toEqual(expect.any(Number));
    });

    it("by an invite, before anyone accepted it", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createThreadInvite, {
                    expiresAt: Date.now() + 60_000,
                    invitedBy: OWNER,
                    invitedEmail: "someone@example.test",
                    inviteToken: "invite-token",
                    ownerId: OWNER,
                    permission: "write",
                    threadId,
                }),
        );

        expect(await markOf()).toEqual(expect.any(Number));
    });
});

describe("the mark lasts", () => {
    it("through an unshare, the delete of the row that set it, and a later mark", async () => {
        const id = await userRow("Words", { userId: OTHER });
        const first = await markOf();

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { isPublic: true });
            await ctx.db.patch("threads", threadId, { isPublic: false });
            await ctx.db.delete("messages", id);
            await markOthersWords(ctx, threadId as never, Date.now() + 1000);
        });

        expect(await markOf()).toBe(first);
        expect(holdsOnlyOwnersWords(await thread())).toBe(false);
    });
});

describe("a sub-agent chain", () => {
    it("marks every chat above a child, up to the one the person talks in, and nothing for a chat that is no child", async () => {
        const chatOf = async () =>
            (await harness.run(
                async (ctx: any) => await ctx.db.insert("threads", { status: "active", tags: ["sub-agent"], title: "C", userId: OWNER }),
            )) as string;
        const childA = await chatOf();
        const childB = await chatOf();
        const run = async (parentThreadId: string, childThreadId: string) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("subAgentRuns", {
                        childThreadId,
                        createdAt: 1,
                        depth: 1,
                        parentThreadId,
                        status: "running",
                        task: "t",
                        updatedAt: 1,
                        userId: OWNER,
                    }),
            );

        await run(threadId, childA);
        await run(childA, childB);
        await harness.run(async (ctx: any) => await markLeadChain(ctx, threadId as never, Date.now()));
        expect(await markOf()).toBeUndefined();

        await harness.run(async (ctx: any) => await markLeadChain(ctx, childB as never, Date.now()));

        const markOfChat = async (id: string) => ((await harness.run(async (ctx: any) => await ctx.db.get("threads", id))) as Row).othersWordsAt;

        expect(await markOf()).toEqual(expect.any(Number));
        expect(await markOfChat(childA)).toEqual(expect.any(Number));
        expect(await markOfChat(childB)).toBeUndefined();
    });
});

describe("the stamp at insert", () => {
    it("is never copied from another chat's row, and is set only for a chat its owner starts by typing", async () => {
        const stampOf = async (options?: { typedByOwner?: boolean }): Promise<unknown> => {
            const row = (await harness.run(async (ctx: any) => {
                const id = await insertThread(ctx.db, { status: "active", userId: OWNER, wordsMarkVersion: WORDS_MARK_VERSION }, options);

                return await ctx.db.get("threads", id);
            })) as Row;

            return row.wordsMarkVersion;
        };

        expect(await stampOf()).toBeUndefined();
        expect(await stampOf({ typedByOwner: true })).toBe(WORDS_MARK_VERSION);
    });
});

describe("what a run puts on its system prompt", () => {
    it("marks the chat only for text a session that is not the owner's own wrote, and only the owner's own chat", async () => {
        expect(contextMarksChat(["instructions", "personalization", "memories", "teammate"])).toBe(false);
        expect(contextMarksChat(["instructions", "personalization-impersonated"])).toBe(true);
        expect(contextMarksChat(["instructions", "teammate-impersonated"])).toBe(true);

        await harness.run(async (ctx: any) => await ctx.runMutation(markOthersWordsOfRun, { threadId, userId: OTHER }));
        expect(await markOf()).toBeUndefined();

        await harness.run(async (ctx: any) => await ctx.runMutation(markOthersWordsOfRun, { threadId, userId: OWNER }));
        expect(await markOf()).toEqual(expect.any(Number));
    });

    it("marks the chat for text another member of the organization wrote, and for a resume that recorded nothing", () => {
        // The person's own project, knowledge excerpts (marked by the search itself, by whose collection a hit came from) and their own skills.
        expect(contextMarksChat(["instructions", "project", "knowledge", "skills", "skill-instructions", "learned-procedures"])).toBe(false);
        expect(contextMarksChat(["instructions", "project-shared"])).toBe(true);
        expect(contextMarksChat(["instructions", "team-notes"])).toBe(true);
        expect(contextMarksChat(["instructions", "skills", "skills-by-others"])).toBe(true);
        expect(contextMarksChat(["instructions", "unrecorded"])).toBe(true);
    });

    it("marks every chat above a sub-agent's, and nothing for a value that names no chat", async () => {
        const child = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", tags: ["sub-agent"], title: "C", userId: OWNER }),
        )) as string;

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("subAgentRuns", {
                    childThreadId: child,
                    createdAt: 1,
                    depth: 1,
                    parentThreadId: threadId,
                    status: "running",
                    task: "t",
                    updatedAt: 1,
                    userId: OWNER,
                }),
        );

        await harness.run(async (ctx: any) => await ctx.runMutation(markOthersWordsOfRun, { threadId: "not-a-chat", userId: OWNER }));
        expect(await markOf()).toBeUndefined();

        await harness.run(async (ctx: any) => await ctx.runMutation(markOthersWordsOfRun, { threadId: child, userId: OWNER }));

        const childRow = (await harness.run(async (ctx: any) => await ctx.db.get("threads", child))) as Row;

        expect(childRow.othersWordsAt).toEqual(expect.any(Number));
        expect(await markOf()).toEqual(expect.any(Number));
    });
});

/**
 * Only the chats a person starts by typing are stamped. A copy, an import, a branch, a side chat, a switch or a run that stamped itself would
 * read as clean whatever it copied, so the stamp's writers are listed here and a new one fails until it is judged.
 */
describe("who stamps", () => {
    /** Each file that stamps, and how many times: a new stamp in a listed file fails as a new file would. */
    const STAMPERS = { "agent/others-words.ts": 3, "agent/table-writes.ts": 5, "chat/functions.ts": 5, "chat/http.ts": 1, "chat/local-models.ts": 1 };
    const root = join(import.meta.dirname, "..");

    const sources = (directory: string): string[] =>
        readdirSync(directory).flatMap((name) => {
            const path = join(directory, name);

            if (statSync(path).isDirectory()) {
                return name === "_generated" || name === "node_modules" ? [] : sources(path);
            }

            return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
        });

    it("is only the composer's new chat, a chat created to type into, and a local model's first turn", () => {
        const found = Object.fromEntries(
            sources(root)
                .map((path) => [relative(root, path), readFileSync(path, "utf8").match(STAMP_RE)?.length ?? 0] as const)
                .filter(([path, count]) => count > 0 && path !== "schema.ts" && path !== "agent/validators.ts"),
        );

        expect(found).toEqual(STAMPERS);
    });
});
