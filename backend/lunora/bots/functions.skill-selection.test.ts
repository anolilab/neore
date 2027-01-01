/**
 * A bot's skill set and home project: checked on save, refused to an admin acting as the owner, applied to the bot's runs
 * (the listed skills and `/<slug>`) and to a new chat with the bot.
 */
import { lunoraTest } from "@lunora/testing";
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import { createThread } from "../chat/functions";
import { MAX_ENABLED_SKILLS } from "../skills/constants";
import { resolveSkillsForRun } from "../skills/executor";
import { createBot, updateBot } from "./functions";

const OWNER = "user-owner";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("../chat/functions"));
    registerModule(registry, "chat_thread_state", await import("../chat/thread-state"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "auth_functions", await import("../auth/functions"));
    registerModule(registry, "bots_functions", await import("./functions"));
    registerModule(registry, "lib_document_history", await import("../lib/document-history"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId });
const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

/** A skill of `userId`'s, with the owner's `userSkills` row when `enabled` is given. */
const skill = async (
    slug: string,
    { enabled, name = slug, userId = OWNER, visibility }: { enabled?: boolean; name?: string; userId?: string; visibility?: "public" } = {},
): Promise<string> =>
    await run(async (ctx) => {
        const skillId = await ctx.db.insert("skills", {
            description: `${slug} skill`,
            instructions: `Do ${name}.`,
            name,
            slug,
            source: { type: "editor" },
            userId,
            ...(visibility && { visibility }),
        });

        if (enabled !== undefined) {
            await ctx.db.insert("userSkills", { addedAt: 0, enabled, skillId, userId: OWNER });
        }

        return skillId;
    });

const bot = async (): Promise<string> =>
    (await as(OWNER).mutation(createBot as never, { computerEnabled: false, instructions: "x", model: DEFAULT_CHAT_MODEL, name: "n" } as never)) as string;

const update = async (botId: string, patch: Record<string, unknown>) => await as(OWNER).mutation(updateBot as never, { botId, patch } as never);

const botThread = async (botId: string): Promise<string> =>
    (await as(OWNER).mutation(createThread as never, { botId, model: DEFAULT_CHAT_MODEL } as never)) as string;

const resolve = async (args: { botThreadId?: string; skillSlug?: string; threadId?: string }) =>
    await run(async (ctx) => await ctx.runQuery(resolveSkillsForRun as never, { userId: OWNER, ...args }));

/** The listed slugs, sorted: rows written in one millisecond come back in either order (the include-first order is `skill-selection.test.ts`'s). */
const slugsOf = (answer: { enabledSkills: { slug: string }[] }): string[] =>
    answer.enabledSkills.map((entry) => entry.slug).toSorted((a, b) => a.localeCompare(b));

describe("a bot's skill set", () => {
    it("lists the shared skills less `exclude` plus `include`, or exactly `include`, while a plain chat keeps the shared list", async () => {
        const review = await skill("review", { enabled: true });
        const notes = await skill("notes", { enabled: true });
        // Off in plain chats; the bot turns it on for itself.
        const deploy = await skill("deploy", { enabled: false });
        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [notes], include: [deploy], mode: "shared" } });

        const threadId = await botThread(botId);

        expect(slugsOf(await resolve({ botThreadId: threadId }))).toEqual(["deploy", "review"]);
        expect(slugsOf(await resolve({}))).toEqual(["notes", "review"]);

        await update(botId, { skillSelection: { exclude: [], include: [review], mode: "only" } });

        expect(slugsOf(await resolve({ botThreadId: threadId }))).toEqual(["review"]);

        // Cleared, the bot lists the shared skills again.
        await update(botId, { skillSelection: null });

        expect(slugsOf(await resolve({ botThreadId: threadId }))).toEqual(["notes", "review"]);
    });

    it("runs `/<slug>` only for a skill in the set, an included one that is off in plain chats too", async () => {
        await skill("review", { enabled: true });
        const deploy = await skill("deploy", { enabled: false });
        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [], include: [deploy], mode: "only" } });

        const threadId = await botThread(botId);

        await expect(resolve({ botThreadId: threadId, skillSlug: "deploy" })).resolves.toMatchObject({
            invocation: { instructions: "Do deploy.", slug: "deploy" },
        });
        // An enabled skill outside the set is refused, never run.
        await expect(resolve({ botThreadId: threadId, skillSlug: "review" })).resolves.toMatchObject({
            error: "/review is not one of this bot's skills.",
            invocation: null,
        });
        // A slug naming no skill at all is ordinary text.
        await expect(resolve({ botThreadId: threadId, skillSlug: "etc" })).resolves.toStrictEqual({
            enabledSkills: [expect.anything()],
            invocation: null,
            othersWrote: false,
        });
        // In a plain chat the off skill stays off.
        await expect(resolve({ skillSlug: "deploy" })).resolves.toMatchObject({ error: expect.stringContaining("not enabled"), invocation: null });
    });

    it("runs `/<slug>` for a skill of the set the list's cap left out", async () => {
        const deploy = await skill("deploy", { enabled: false });

        for (let index = 0; index < MAX_ENABLED_SKILLS; index += 1) {
            await skill(`enabled-${index}`, { enabled: true });
        }

        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [], include: [deploy], mode: "shared" } });

        const threadId = await botThread(botId);
        const listed = slugsOf(await resolve({ botThreadId: threadId }));
        const cut = Array.from({ length: MAX_ENABLED_SKILLS }, (_, index) => `enabled-${index}`).find((slug) => !listed.includes(slug));

        expect(listed).toHaveLength(MAX_ENABLED_SKILLS);
        expect(cut).toBeDefined();
        await expect(resolve({ botThreadId: threadId, skillSlug: cut })).resolves.toMatchObject({ invocation: { slug: cut } });
    });

    it("lists one skill per slug, the one `/<slug>` runs", async () => {
        const own = await skill("review", { enabled: true, name: "own review" });
        // An installed public skill of someone else's with the same slug.
        const installed = await skill("review", { enabled: true, name: "installed review", userId: "someone-else", visibility: "public" });
        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [], include: [installed, own], mode: "only" } });

        const threadId = await botThread(botId);
        const answer = await resolve({ botThreadId: threadId });

        expect(answer.enabledSkills).toStrictEqual([{ description: "review skill", name: "installed review", slug: "review" }]);
        await expect(resolve({ botThreadId: threadId, skillSlug: "review" })).resolves.toMatchObject({ invocation: { instructions: "Do installed review." } });
    });

    it("keeps a test drive's draft for a message that invokes no skill of the set", async () => {
        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [], include: [], mode: "only" } });

        const threadId = await botThread(botId);

        await run(async (ctx) => {
            await ctx.db.insert("temporaryThreads", {
                expiresAt: Date.now() + 60_000,
                skillDraft: { instructions: "Draft steps.", name: "draft" },
                threadId,
                userId: OWNER,
            });
        });

        await expect(resolve({ botThreadId: threadId, threadId })).resolves.toMatchObject({ invocation: { instructions: "Draft steps.", slug: "draft" } });
        await expect(resolve({ botThreadId: threadId, skillSlug: "etc", threadId })).resolves.toMatchObject({ invocation: { slug: "draft" } });
    });

    it("narrows a sub-agent under the bot's chat after the run's row was pruned, by the child's link", async () => {
        const review = await skill("review", { enabled: true });

        await skill("notes", { enabled: true });

        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [], include: [review], mode: "only" } });

        const threadId = await botThread(botId);
        const childThreadId = await run(async (ctx) => {
            const child = await ctx.db.insert("threads", { status: "active", title: "Child", userId: OWNER });

            await ctx.db.insert("threadRelationships", {
                branchPoint: 0,
                branchType: "subagent",
                createdAt: 0,
                parentThreadId: threadId,
                threadId: child,
                userId: OWNER,
            });

            return child;
        });

        await expect(resolve({ botThreadId: childThreadId, skillSlug: "notes" })).resolves.toMatchObject({ error: "/notes is not one of this bot's skills." });
    });

    it("skips an included skill whose row was removed since the save, and lists no skill outside the set", async () => {
        await skill("review", { enabled: true });
        const deploy = await skill("deploy", { enabled: false });
        const botId = await bot();

        await update(botId, { skillSelection: { exclude: [], include: [deploy], mode: "only" } });
        await run(async (ctx) => {
            const rows: { _id: string; skillId: string }[] = await ctx.db.query("userSkills").collect();
            const link = rows.find((row) => row.skillId === deploy);

            await ctx.db.delete("userSkills", link?._id);
        });

        expect(slugsOf(await resolve({ botThreadId: await botThread(botId) }))).toEqual([]);
    });

    it("refuses a save made from a skill set or home project changed since, and keeps the stored one", async () => {
        const review = await skill("review", { enabled: true });
        const botId = await bot();
        const opened = { homeProjectId: null, skillSelection: null };

        // Another tab set the bot's skills while this editor still showed none.
        await update(botId, { skillSelection: { exclude: [], include: [review], mode: "only" } });

        await expect(as(OWNER).mutation(updateBot as never, { botId, expectedSkills: opened, patch: { skillSelection: null } } as never)).rejects.toMatchObject(
            { code: "CONFLICT" },
        );

        // Made from the stored set, in any order of its lists, it is taken.
        await expect(
            as(OWNER).mutation(
                updateBot as never,
                {
                    botId,
                    expectedSkills: { homeProjectId: null, skillSelection: { exclude: [], include: [review], mode: "only" } },
                    patch: { skillSelection: null },
                } as never,
            ),
        ).resolves.toBeDefined();
    });

    it("refuses to include a skill the owner has not added, or another user's private one, and any change by an admin acting as the owner", async () => {
        const unadded = await skill("unadded");
        const strangers = await skill("theirs", { enabled: true, userId: "someone-else" });
        const botId = await bot();

        await expect(update(botId, { skillSelection: { exclude: [], include: [unadded], mode: "only" } })).rejects.toThrow("not one you have added");
        await expect(update(botId, { skillSelection: { exclude: [], include: [strangers], mode: "only" } })).rejects.toThrow("not one you have added");

        impersonation.by = "admin-1";

        await expect(update(botId, { skillSelection: null })).rejects.toThrow("while impersonating");
        await expect(update(botId, { homeProjectId: null })).rejects.toThrow("while impersonating");
    });
});

describe("a bot's home project", () => {
    const project = async (userId: string, organizationId?: string): Promise<string> =>
        await run(
            async (ctx) =>
                await ctx.db.insert("projects", { createdAt: 0, defaultModel: "gpt-4o", title: "p", userId, ...(organizationId && { organizationId }) }),
        );
    const projectOf = async (threadId: string): Promise<unknown> => {
        const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

        return thread.projectId;
    };

    it("is where a new chat with the bot starts, unless the caller picked a project or the chat is temporary", async () => {
        const home = await project(OWNER);
        const other = await project(OWNER);
        const botId = await bot();

        await update(botId, { homeProjectId: home });

        expect(await projectOf(await botThread(botId))).toBe(home);

        const picked = (await as(OWNER).mutation(createThread as never, { botId, model: DEFAULT_CHAT_MODEL, projectId: other } as never)) as string;

        expect(await projectOf(picked)).toBe(other);

        const temporary = (await as(OWNER).mutation(createThread as never, { botId, model: DEFAULT_CHAT_MODEL, temporary: true } as never)) as string;

        expect(await projectOf(temporary)).toBeUndefined();
    });

    it("files no chat outside its organization in an organization's home project", async () => {
        const home = await project(OWNER, "org-a");
        const botId = await bot();

        await update(botId, { homeProjectId: home });

        // Started with no organization: the project's rules would run under another space's policy.
        expect(await projectOf(await botThread(botId))).toBeUndefined();
    });

    it("refuses a project the owner cannot read on save, and is passed over once they can no longer read it", async () => {
        const strangers = await project("someone-else");
        const home = await project(OWNER);
        const botId = await bot();

        await expect(update(botId, { homeProjectId: strangers })).rejects.toThrow("access denied");

        await update(botId, { homeProjectId: home });
        // The owner gave the project away since: a new chat starts in no project rather than failing.
        await run(async (ctx) => await ctx.db.patch("projects", home, { userId: "someone-else" }));

        expect(await projectOf(await botThread(botId))).toBeUndefined();
    });
});
