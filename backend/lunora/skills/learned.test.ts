/**
 * The rules every learned-procedure write keeps: one scope, scrubbed text, an update in place of a near copy (never of a
 * locked one), the caps with least-recently-used eviction that spares locked rows, a bounded archive, and erasure.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { eraseSkillsForUser } from "./gdpr";
import { LEARNED_LIMITS, type LearnedDraft, procedureLikeness, saveLearnedSkill, scrubLearnedText } from "./learned";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    // Both opt-ins on: a save writes nothing otherwise (its own test turns them off).
    await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { learnedSkillsEnabled: true, memoryEnabled: true, userId: USER }));
});

afterEach(() => {
    harness.close();
});

const USER = "user-1";

/** A token-shaped value, built at run time so no scanner reads it as a real one. */
const TOKEN = ["gh", "p_", "Zq8LmV2xR7tYw4KpN3bC9dF6hJ1sA5gE0uIo"].join("");

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

const threadId = async (): Promise<string> => await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "t", userId: USER }));

const draft = async (title: string, overrides: Partial<LearnedDraft> = {}): Promise<LearnedDraft> => {
    return {
        source: { at: 0, threadId: (await threadId()) as never },
        steps: "1. Run the tests.\n2. Push.",
        title,
        userId: USER,
        whenToUse: `When asked to ${title.toLowerCase()}`,
        ...overrides,
    };
};

const save = async (value: LearnedDraft, now = Date.now()) => await run(async (ctx) => await saveLearnedSkill(ctx, value, now));

const rows = async (): Promise<any[]> => await run(async (ctx) => await ctx.db.query("learnedSkills").collect());

describe(scrubLearnedText, () => {
    it("redacts a secret, cuts to length, and keeps nothing that is only a secret or names a health condition", () => {
        expect(scrubLearnedText(`Deploy with token ${TOKEN} then check`, 200)).toBe("Deploy with token «redacted» then check");
        expect(scrubLearnedText("x".repeat(300), 80)).toHaveLength(80);
        expect(scrubLearnedText(TOKEN, 80)).toBeNull();
        expect(scrubLearnedText("Remind me to take my diabetes medication", 200)).toBeNull();
    });

    it("redacts a token split by an invisible character, and never ends on half a redaction marker", () => {
        const split = `${TOKEN.slice(0, 10)}\u{200B}${TOKEN.slice(10)}`;

        expect(scrubLearnedText(`Push with ${split}, then wait`, 200)).toBe("Push with «redacted», then wait");
        // A variation selector, which is not a format character, hides a token as well.
        expect(scrubLearnedText(`Push with ${TOKEN.slice(0, 10)}\u{FE0F}${TOKEN.slice(10)} and wait`, 200)).toBe("Push with «redacted» and wait");

        // The cut lands inside the marker the token became: the marker's start goes, the words before it stay.
        expect(scrubLearnedText(`Open the pull request, then push ${TOKEN}`, 36)).toBe("Open the pull request, then push");
        // An ordinary quote the cut split keeps its words.
        expect(scrubLearnedText("Reply to the client with «Bonjour, merci pour", 200)).toBe("Reply to the client with «Bonjour, merci pour");
    });

    it("cuts by code point, so an emoji on the limit is never split", () => {
        const cut = scrubLearnedText(`${"a".repeat(79)}🚀 deploy`, 80);

        expect(cut).toBe(`${"a".repeat(79)}🚀`);
    });

    it("redacts identity and account numbers, and keeps an ordinary procedure that names a key or a token", () => {
        expect(scrubLearnedText("File the form with 123-45-6789 in the second field", 200)).toBe("File the form with «redacted» in the second field");
        expect(scrubLearnedText("Pay with 4111 1111 1111 1111 at checkout", 200)).toBe("Pay with «redacted» at checkout");
        expect(scrubLearnedText("Wire it to DE89 3704 0044 0532 0130 00 today", 200)).toBe("Wire it to «redacted» today");
        expect(scrubLearnedText("Wire it to NO93 8601 1117 947 today", 200)).toBe("Wire it to «redacted» today");
        expect(scrubLearnedText("Wire it to de89370400440532013000 today", 200)).toBe("Wire it to «redacted» today");
        // A cut that leaves nothing but markers states nothing.
        expect(scrubLearnedText(`${"123-45-6789 ".repeat(8)}Deploy safely`, 80)).toBeNull();
        // A timestamp that fails the card check stays.
        expect(scrubLearnedText("Filter rows after 1700000000001", 200)).toBe("Filter rows after 1700000000001");
        expect(scrubLearnedText("Rotate the API key, then refresh the auth token", 200)).toBe("Rotate the API key, then refresh the auth token");
    });
});

describe(procedureLikeness, () => {
    it("reads a reworded copy as alike and another procedure as not", () => {
        const a = { title: "Release the web app", whenToUse: "When asked to release the web app" };

        // Six of the seven distinct words are shared: past the update threshold.
        expect(procedureLikeness(a, { title: "Release web app", whenToUse: "When asked to release the web app to production" })).toBeCloseTo(6 / 7);
        expect(procedureLikeness(a, { title: "Rotate the API key", whenToUse: "When a key leaked" })).toBeLessThan(0.6);
        // A decomposed accent reads as the composed one.
        expect(
            procedureLikeness(
                { title: "Déployer le site", whenToUse: "Pour déployer" },
                { title: "De\u{301}ployer le site", whenToUse: "Pour de\u{301}ployer" },
            ),
        ).toBe(1);
    });
});

describe(saveLearnedSkill, () => {
    it("saves nothing unless both learned procedures and memory are on", async () => {
        await run(async (ctx) => {
            const [row] = await ctx.db.query("userSettings").collect();

            await ctx.db.patch("userSettings", row._id, { memoryEnabled: false });
        });

        await expect(save(await draft("Release the web app"))).resolves.toEqual({ kind: "dropped", reason: "off" });
        expect(await rows()).toEqual([]);
    });

    it("refuses a procedure that names both a bot and a project", async () => {
        await expect(save(await draft("Release", { botId: "bot-1" as never, projectId: "project-1" as never }))).rejects.toThrow("never to both");
        expect(await rows()).toEqual([]);
    });

    it("tells a draft dropped for a health detail apart, and writes nothing while the account is being erased", async () => {
        await expect(save(await draft("Release", { steps: "Remind me to take my diabetes medication" }))).resolves.toEqual({
            kind: "dropped",
            reason: "health",
        });

        await run(
            async (ctx) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "a@example.com",
                    userId: USER,
                }),
        );

        await expect(save(await draft("Release the web app"))).resolves.toEqual({ kind: "dropped", reason: "deleting" });
        expect(await rows()).toEqual([]);
    });

    it("drops a draft whose steps are only a secret, and stores the others scrubbed", async () => {
        await expect(save(await draft("Release", { steps: TOKEN }))).resolves.toEqual({ kind: "dropped", reason: "scrubbed" });
        await expect(save(await draft("Release", { steps: `Use ${TOKEN} to push` }))).resolves.toMatchObject({ kind: "added" });

        const [row] = await rows();

        expect(row.steps).not.toContain(TOKEN);
    });

    it("updates a near copy in its scope, keeps another scope apart, and drops a draft of a locked one", async () => {
        const first = await save(await draft("Release the web app"));

        await expect(save(await draft("Release web app", { steps: "1. Tag.\n2. Push." }))).resolves.toEqual({
            id: (first as { id: string }).id,
            kind: "updated",
        });
        // The same procedure for a bot is that bot's own.
        await expect(save(await draft("Release the web app", { botId: "bot-1" as never }))).resolves.toMatchObject({ kind: "added" });

        await run(async (ctx) => await ctx.db.patch("learnedSkills", (first as { id: string }).id, { lockedAt: 1 }));

        await expect(save(await draft("Release the web app", { steps: "Something else." }))).resolves.toEqual({ kind: "dropped", reason: "locked" });

        const stored = await rows();
        const own = stored.find((row) => row._id === (first as { id: string }).id);

        expect(own).toMatchObject({ steps: "1. Tag.\n2. Push.", version: 2 });
    });

    it("updates the most alike of two near copies, even when the older one is locked", async () => {
        const older = await save(await draft("Release the web app to staging"), 1000);
        const { source } = await draft("x");
        // Written past the save's own near-copy check, as two rows saved before they read alike would be.
        const closer = await run(async (ctx) => {
            const id = await ctx.db.insert("learnedSkills", {
                createdAt: 2000,
                lastUsedAt: 2000,
                source,
                status: "active",
                steps: "s",
                title: "Release the web app today",
                updatedAt: 2000,
                useCount: 0,
                userId: USER,
                version: 1,
                whenToUse: "When asked to release the web app",
            });

            return { id };
        });

        await run(async (ctx) => await ctx.db.patch("learnedSkills", (older as { id: string }).id, { lockedAt: 1 }));

        await expect(save(await draft("Release the web app today", { whenToUse: "When asked to release the web app" }), 3000)).resolves.toEqual({
            id: (closer as { id: string }).id,
            kind: "updated",
        });
    });

    it("archives the least recently used unlocked procedure of a full scope, and saves nothing when all are locked", async () => {
        for (let index = 0; index < LEARNED_LIMITS.activePerScope; index += 1) {
            await save(await draft(`Item${index} code${index}`), 1000 + index);
        }

        const before = await rows();
        const oldest = before.find((row) => row.lastUsedAt === 1000);

        // The oldest is locked: the next oldest goes.
        await run(async (ctx) => await ctx.db.patch("learnedSkills", oldest._id, { lockedAt: 1 }));
        await expect(save(await draft("A new one entirely"), 5000)).resolves.toMatchObject({ kind: "added" });

        const after = await rows();

        expect(after.find((row) => row.lastUsedAt === 1001)).toMatchObject({ archivedReason: "evicted", status: "archived" });
        expect(after.find((row) => row._id === oldest._id)).toMatchObject({ status: "active" });

        await run(async (ctx) => {
            const all: { _id: string }[] = await ctx.db.query("learnedSkills").collect();

            for (const row of all) {
                await ctx.db.patch("learnedSkills", row._id, { lockedAt: 1 });
            }
        });

        await expect(save(await draft("Yet another unrelated thing"))).resolves.toEqual({ kind: "full" });
    });

    it("keeps at most the archive's cap of archived procedures, deleting the oldest", async () => {
        const thread = await threadId();

        await run(async (ctx) => {
            for (let index = 0; index < LEARNED_LIMITS.archivedPerUser; index += 1) {
                await ctx.db.insert("learnedSkills", {
                    archivedReason: "evicted",
                    createdAt: 0,
                    lastUsedAt: index,
                    source: { at: 0, threadId: thread },
                    status: "archived",
                    steps: "s",
                    title: `archived ${index}`,
                    updatedAt: 0,
                    useCount: 0,
                    userId: USER,
                    version: 1,
                    whenToUse: "w",
                });
            }
        });

        for (let index = 0; index <= LEARNED_LIMITS.activePerScope; index += 1) {
            await save(await draft(`Entry${index} mark${index}`), 10_000 + index);
        }

        const stored = await rows();
        const archived = stored.filter((row) => row.status === "archived");

        expect(archived).toHaveLength(LEARNED_LIMITS.archivedPerUser);
        // The oldest archived row made room for the one the cap pushed out.
        expect(archived.some((row) => row.title === "archived 0")).toBe(false);
    });

    it("never deletes a locked archived procedure to make room", async () => {
        const thread = await threadId();

        await run(async (ctx) => {
            for (let index = 0; index < LEARNED_LIMITS.archivedPerUser; index += 1) {
                await ctx.db.insert("learnedSkills", {
                    archivedReason: "owner",
                    createdAt: 0,
                    lastUsedAt: index,
                    source: { at: 0, threadId: thread },
                    status: "archived",
                    steps: "s",
                    title: `archived ${index}`,
                    updatedAt: 0,
                    useCount: 0,
                    userId: USER,
                    version: 1,
                    whenToUse: "w",
                    ...(index === 0 && { lockedAt: 1 }),
                });
            }
        });

        for (let index = 0; index <= LEARNED_LIMITS.activePerScope; index += 1) {
            await save(await draft(`Entry${index} mark${index}`), 10_000 + index);
        }

        const stored = await rows();

        expect(stored.some((row) => row.title === "archived 0")).toBe(true);
        expect(stored.some((row) => row.title === "archived 1")).toBe(false);
    });
});

describe("account erasure", () => {
    it("deletes every learned procedure of the user, active and archived", async () => {
        await save(await draft("Release the web app"));
        await run(async (ctx) => {
            const [row] = await ctx.db.query("learnedSkills").collect();

            await ctx.db.patch("learnedSkills", row._id, { status: "archived" });
        });
        await save(await draft("Rotate the key"));

        await run(async (ctx) => await eraseSkillsForUser(ctx, USER));

        expect(await rows()).toEqual([]);
    });
});
