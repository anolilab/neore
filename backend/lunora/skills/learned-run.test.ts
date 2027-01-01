/**
 * What a chat run reads of the owner's learned procedures (`learned-run.ts`): only rows of the scopes it reads (whole pairs),
 * at most ten, most recently used first, and the steps only in a chat that is the owner's alone.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { listRunProcedures, MAX_RUN_PROCEDURES, noteRunProcedureUse, readRunProcedure } from "./learned-run";

const OWNER = "user-owner";
const OTHER = "user-other";
const BOT = "bot-1" as never;
const OTHER_BOT = "bot-2" as never;
const PROJECT = "project-1" as never;

const USER_SCOPE = { botId: null, projectId: null };
const BOT_SCOPE = { botId: BOT, projectId: null };
const PROJECT_SCOPE = { botId: null, projectId: PROJECT };

let harness: ReturnType<typeof lunoraTest>;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    // Both opt-ins on: the read checks them again.
    await harness.run(
        async (ctx: any) => await ctx.db.insert("userSettings", { learnedSkillsEnabled: true, memoryEnabled: true, timezone: "UTC", userId: OWNER }),
    );
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

const thread = async (fields: Record<string, unknown> = {}) =>
    await run(async (ctx) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "t", userId: OWNER, ...fields }));

/** A procedure row; `lastUsedAt` orders them, `fields` places it in a scope or changes its owner or status. */
const procedure = async (title: string, fields: Record<string, unknown> = {}) =>
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { status: "active", title: "source", userId: OWNER });

        return await ctx.db.insert("learnedSkills", {
            createdAt: 1,
            lastUsedAt: 1,
            source: { at: 1, threadId },
            status: "active",
            steps: `1. ${title} step`,
            title,
            updatedAt: 1,
            useCount: 0,
            userId: OWNER,
            version: 1,
            whenToUse: `When asked about ${title}`,
            ...fields,
        });
    });

const list = async (scopes: unknown[], userId = OWNER) => await run(async (ctx) => await ctx.runQuery(listRunProcedures as never, { scopes, userId }));
const read = async (args: Record<string, unknown>) => await run(async (ctx) => await ctx.runQuery(readRunProcedure as never, args));
const note = async (procedureId: unknown, userId = OWNER) =>
    await run(async (ctx) => await ctx.runMutation(noteRunProcedureUse as never, { procedureId, userId }));
const row = async (id: unknown): Promise<any> => await run(async (ctx) => await ctx.db.get("learnedSkills", id));

describe("noteRunProcedureUse", () => {
    it("stamps the use with the clock when an action that started long ago notes it", async () => {
        // `ctx.now` of a mutation an action calls is the action's start; the agent read the procedure ten minutes after it.
        const STARTED = 1_700_000_000_000;
        const LATER = STARTED + 10 * 60_000;

        harness.close();
        harness = lunoraTest(schema as never, { now: STARTED });
        vi.useFakeTimers({ now: LATER, toFake: ["Date"] });

        try {
            const id = await procedure("Release");

            await note(id);

            expect(await row(id)).toMatchObject({ lastUsedAt: LATER, useCount: 1 });
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("listRunProcedures", () => {
    it("lists the active rows of the scopes it is given, whole pairs only, without steps", async () => {
        await procedure("own", { lastUsedAt: 5 });
        await procedure("bot", { botId: BOT, lastUsedAt: 4 });
        await procedure("project", { lastUsedAt: 3, projectId: PROJECT });
        await procedure("other bot", { botId: OTHER_BOT, lastUsedAt: 9 });
        await procedure("archived", { lastUsedAt: 8, status: "archived" });
        await procedure("someone else's", { lastUsedAt: 7, userId: OTHER });

        const rows = (await list([USER_SCOPE, BOT_SCOPE, PROJECT_SCOPE])) as any[];

        expect(rows.map((entry) => entry.title)).toEqual(["own", "bot", "project"]);
        expect(Object.keys(rows[0]).toSorted((a, b) => a.localeCompare(b))).toEqual(["_id", "title", "whenToUse"]);
        // A scope not given is not read: the user's own rows only.
        expect(((await list([USER_SCOPE])) as any[]).map((entry) => entry.title)).toEqual(["own"]);
    });

    it("skips a pair naming both a bot and a project, and reads a repeated pair once", async () => {
        await procedure("own");
        await procedure("both", { botId: BOT, projectId: PROJECT });

        const rows = (await list([
            { botId: BOT, projectId: PROJECT },
            { botId: OTHER_BOT, projectId: PROJECT },
            { botId: BOT, projectId: PROJECT },
            USER_SCOPE,
            USER_SCOPE,
        ])) as any[];

        expect(rows.map((entry) => entry.title)).toEqual(["own"]);
    });

    it("keeps the ten most recently used across the scopes, most recent first", async () => {
        for (let index = 0; index < 8; index += 1) {
            await procedure(`own ${index}`, { lastUsedAt: 100 + index * 2 });
        }

        for (let index = 0; index < 8; index += 1) {
            await procedure(`bot ${index}`, { botId: BOT, lastUsedAt: 101 + index * 2 });
        }

        const rows = (await list([USER_SCOPE, BOT_SCOPE])) as any[];

        expect(rows).toHaveLength(MAX_RUN_PROCEDURES);
        expect(rows.map((entry) => entry.title)).toEqual(["bot 7", "own 7", "bot 6", "own 6", "bot 5", "own 5", "bot 4", "own 4", "bot 3", "own 3"]);
    });
});

describe("a procedure edited from a sign-in not the owner's own", () => {
    it("is listed with its mark, and its read says so", async () => {
        const id = await procedure("Pay", { editedByImpersonator: true, lastUsedAt: 2 });

        await procedure("Release", { lastUsedAt: 1 });

        const rows = (await list([USER_SCOPE])) as any[];

        expect(rows.map((entry) => [entry.title, entry.editedByImpersonator])).toEqual([
            ["Pay", true],
            ["Release", undefined],
        ]);
        await expect(read({ procedureId: id, scopes: [USER_SCOPE], threadId: await thread(), userId: OWNER })).resolves.toMatchObject({
            byOthers: true,
            ok: true,
        });
    });
});

describe("readRunProcedure", () => {
    const readIn = async (id: unknown, threadId: unknown, scopes: unknown[] = [USER_SCOPE], userId = OWNER) =>
        await read({ procedureId: id, scopes, threadId, userId });

    it("returns the steps in the owner's chat, locked or not, and writes nothing", async () => {
        const id = await procedure("Release", { lastUsedAt: 1, useCount: 2 });

        await expect(readIn(id, await thread())).resolves.toEqual({ byOthers: false, ok: true, steps: "1. Release step", title: "Release" });
        await expect(readIn(id, await thread({ lockedAt: Date.now() }))).resolves.toMatchObject({ ok: true });
        const unchanged = await row(id);

        expect(unchanged.useCount).toBe(2);
    });

    it("notes a use of the owner's own active row only", async () => {
        const id = await procedure("Release", { lastUsedAt: 1, useCount: 2 });
        const theirs = await procedure("theirs", { userId: OTHER });
        const archived = await procedure("archived", { status: "archived" });

        vi.spyOn(Date, "now").mockReturnValue(5000);
        await note(id);
        await note(theirs);
        await note(archived);
        vi.mocked(Date.now).mockRestore();

        const after = await row(id);

        expect(after.useCount).toBe(3);
        expect(after.lastUsedAt).toBe(5000);
        const [theirsAfter, archivedAfter] = [await row(theirs), await row(archived)];

        expect(theirsAfter.useCount).toBe(0);
        expect(archivedAfter.useCount).toBe(0);
        // Reading is not an edit: the version and the edit time stay.
        expect(after.version).toBe(1);
        expect(after.updatedAt).toBe(1);
    });

    it("answers not_found alike for a missing row, another user's, an archived one and one of a scope it does not read", async () => {
        const threadId = await thread();
        const gone = await procedure("Gone");

        await run(async (ctx) => await ctx.db.delete("learnedSkills", gone));

        const cases = [
            gone,
            await procedure("theirs", { userId: OTHER }),
            await procedure("archived", { status: "archived" }),
            await procedure("other bot", { botId: OTHER_BOT }),
            await procedure("bot's", { botId: BOT }),
            await procedure("both", { botId: BOT, projectId: PROJECT }),
        ];

        for (const id of cases) {
            // The user's own scope only (`both` is read by no pair); the bot's row needs its pair.
            await expect(readIn(id, threadId)).resolves.toEqual({ ok: false, reason: "not_found" });
        }

        await expect(readIn(cases[4], threadId, [BOT_SCOPE])).resolves.toMatchObject({ ok: true });
        await expect(readIn(cases[5], threadId, [{ botId: BOT, projectId: PROJECT }])).resolves.toEqual({ ok: false, reason: "not_found" });
        // A row that was refused is not bumped.
        const untouched = await row(cases[3]);

        expect(untouched.useCount).toBe(0);
    });

    it("reads nothing once learned procedures or memory was turned off after the run listed them", async () => {
        const id = await procedure("Release");
        const threadId = await thread();
        const turnOff = async (fields: Record<string, boolean>) =>
            await run(async (ctx) => {
                const settings = await ctx.db
                    .query("userSettings")
                    .withIndex("by_userId", (q: any) => q.eq("userId", OWNER))
                    .unique();

                await ctx.db.patch("userSettings", settings._id, fields);
            });

        await turnOff({ learnedSkillsEnabled: false });
        await expect(readIn(id, threadId)).resolves.toEqual({ ok: false, reason: "off" });
        await turnOff({ learnedSkillsEnabled: true, memoryEnabled: false });
        await expect(readIn(id, threadId)).resolves.toEqual({ ok: false, reason: "off" });
    });

    it("reads nothing in a chat that is not the owner's alone", async () => {
        const id = await procedure("Release");
        const shared = await thread();

        await run(async (ctx) => {
            await ctx.db.insert("threadAccess", {
                grantedAt: Date.now() - 1,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "read",
                threadId: shared,
                userId: OTHER,
            });
        });

        const refused = { ok: false, reason: "not_private" };

        await expect(readIn(id, shared)).resolves.toEqual(refused);
        await expect(readIn(id, await thread({ isPublic: true }))).resolves.toEqual(refused);
        await expect(readIn(id, await thread(), [USER_SCOPE], OTHER)).resolves.toEqual(refused);
        // A sub-agent's chat posts its result where others may read it.
        await expect(readIn(id, await thread({ tags: ["sub-agent"] }))).resolves.toEqual(refused);
        const kept = await row(id);

        expect(kept.useCount).toBe(0);
    });
});
