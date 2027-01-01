/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row or an answer just awaited */
/**
 * A person's own choice of skills for a project: kept beside their choice of servers, set only for a project they can read, applied to every
 * run that resolves skills through its chat (a bot's, a sub-agent child's, a task's sub-agent), and erased or copied with the project.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, isAdmin: false, userId: context.auth.userId }
                : null,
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

const { default: schema } = await import("../schema");
const { compareStrings } = await import("../lib/collections");
const { copyProjectSkillChoice, getProjectSkillChoice, setProjectSkillChoice } = await import("./skill-choice");
const { MAX_PROJECT_SKILLS, MAX_PROJECT_TOOL_CHOICES } = await import("./tool-choice-rules");
const { deleteProject } = await import("../agent/projects");
const { deleteUserSettingRows } = await import("../auth/gdpr");
const { resolveSkillsForRun } = await import("../skills/executor");
const { ownEnabledSkills } = await import("../skills/own-enabled");

const NOT_FOUND_TEXT = /not found/iu;
const TOO_MANY_TEXT = /too many/iu;
const LIMIT_TEXT = /skillIds/u;
const IMPERSONATING_TEXT = /acting as another person/iu;
const NOT_CHOSEN = "/notes is not one of the skills you chose for this project.";

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;
const insert = async (table: string, row: Row): Promise<string> => await run(async (ctx) => await ctx.db.insert(table, row));

const insertUser = async () =>
    await insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 });
const insertProject = async (fields: Row = {}) => await insert("projects", { createdAt: 0, title: "Billing", userId: ownerId, ...fields });
const insertThread = async (fields: Row = {}) => await insert("threads", { createdAt: 0, title: "t", updatedAt: 0, userId: ownerId, ...fields });

/** A skill, with the owner's `userSkills` row. */
const insertSkill = async (slug: string, { enabled = true, ...fields }: Row = {}): Promise<string> => {
    const skillId = await insert("skills", {
        description: `${slug} skill`,
        instructions: `Do ${slug}.`,
        name: slug,
        slug,
        source: { type: "editor" },
        userId: ownerId,
        ...fields,
    });

    await insert("userSkills", { addedAt: 0, enabled, skillId, userId: ownerId });

    return skillId;
};

const insertBot = async (skillSelection: Row) =>
    await insert("bots", { computerEnabled: false, createdAt: 0, instructions: "x", model: "m", name: "n", skillSelection, updatedAt: 0, userId: ownerId });

const set = async (userId: string, projectId: string, skillIds: string[] | null) =>
    await as(userId).mutation(setProjectSkillChoice as never, { projectId, skillIds } as never);
const get = async (userId: string, projectId: string) => (await as(userId).query(getProjectSkillChoice as never, { projectId } as never)) as string[] | null;
const stored = async (userId: string): Promise<Record<string, string[]> | undefined> =>
    await run(async (ctx) => (await ctx.db.userSettings.findFirst({ where: { userId } }))?.projectSkillChoices);

const resolve = async (botThreadId: string, args: Row = {}) => {
    const answer = await run(async (ctx) => await ctx.runQuery(resolveSkillsForRun, { botThreadId, userId: ownerId, ...args }));

    return {
        error: answer.error,
        invoked: answer.invocation?.skillId,
        listed: answer.enabledSkills.map((entry: { slug: string }) => entry.slug).toSorted(compareStrings),
    };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

describe("a person's choice of skills for a project", () => {
    it("is absent until chosen, keeps an empty list apart from none, and a repeat once", async () => {
        const projectId = await insertProject();

        expect(await get(ownerId, projectId)).toBeNull();

        await set(ownerId, projectId, ["a", "b", "a"]);
        expect(await get(ownerId, projectId)).toStrictEqual(["a", "b"]);

        await set(ownerId, projectId, []);
        expect(await get(ownerId, projectId)).toStrictEqual([]);

        await set(ownerId, projectId, null);
        expect(await get(ownerId, projectId)).toBeNull();
        expect(await stored(ownerId)).toStrictEqual({});
    });

    it("is refused for a project the person cannot read, which still can be reset, and while acting as another person", async () => {
        const stranger = await insertUser();
        const projectId = await insertProject();

        await expect(set(stranger, projectId, ["a"])).rejects.toThrow(NOT_FOUND_TEXT);
        await insert("userSettings", { projectSkillChoices: { [projectId]: ["a"] }, userId: stranger });
        expect(await get(stranger, projectId)).toBeNull();
        await set(stranger, projectId, null);
        expect(await stored(stranger)).toStrictEqual({});

        impersonation.by = "admin";
        await expect(set(ownerId, projectId, ["a"])).rejects.toThrow(IMPERSONATING_TEXT);
    });

    it("is each member's own in a shared project", async () => {
        const member = await insertUser();

        for (const userId of [ownerId, member]) {
            await insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId });
        }

        const projectId = await insertProject({ organizationId: "org-a" });

        await set(member, projectId, ["theirs"]);

        expect(await get(member, projectId)).toStrictEqual(["theirs"]);
        expect(await get(ownerId, projectId)).toBeNull();
    });

    it("refuses more skills than a project can name, and a project past the cap", async () => {
        const projects = await Promise.all(Array.from({ length: 9 }, async () => await insertProject()));
        const full = Object.fromEntries(
            Array.from({ length: MAX_PROJECT_TOOL_CHOICES }, (_, index) => [projects[index + 1] ?? `gone-${String(index)}`, ["a"]]),
        );
        const tooMany = Array.from({ length: MAX_PROJECT_SKILLS + 1 }, (_, index) => `s${String(index)}`);

        await expect(set(ownerId, projects[0]!, tooMany)).rejects.toThrow(LIMIT_TEXT);
        await insert("userSettings", { projectSkillChoices: full, userId: ownerId });
        await expect(set(ownerId, projects[0]!, ["a"])).rejects.toThrow(TOO_MANY_TEXT);
    });
});

describe("a run in the project", () => {
    it("lists and runs every switched-on skill with no choice, only the chosen ones with one, and none with an empty one", async () => {
        const review = await insertSkill("review");
        const notes = await insertSkill("notes");
        const projectId = await insertProject();
        const threadId = await insertThread({ projectId });

        expect(await resolve(threadId, { skillSlug: "notes" })).toEqual({ error: undefined, invoked: notes, listed: ["notes", "review"] });

        await set(ownerId, projectId, [review]);

        expect(await resolve(threadId, { skillSlug: "review" })).toEqual({ error: undefined, invoked: review, listed: ["review"] });
        expect(await resolve(threadId, { skillSlug: "notes" })).toEqual({ error: NOT_CHOSEN, invoked: undefined, listed: ["review"] });
        // A slash word that names no skill is ordinary text, as without a choice.
        expect(await resolve(threadId, { skillSlug: "etc" })).toEqual({ error: undefined, invoked: undefined, listed: ["review"] });

        await set(ownerId, projectId, []);

        expect((await resolve(threadId)).listed).toEqual([]);
    });

    it("follows the chat into and out of the project", async () => {
        const review = await insertSkill("review");
        const projectId = await insertProject();
        const threadId = await insertThread();

        await insertSkill("notes");
        await set(ownerId, projectId, [review]);
        expect((await resolve(threadId)).listed).toEqual(["notes", "review"]);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { projectId }));
        expect((await resolve(threadId)).listed).toEqual(["review"]);

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { projectId: null }));
        expect((await resolve(threadId)).listed).toEqual(["notes", "review"]);
    });

    it("keeps a chosen skill out while it is switched off, deleted or no longer shared, and keeps one that was renamed", async () => {
        const stranger = await insertUser();
        const off = await insertSkill("off", { enabled: false });
        const gone = await insertSkill("gone");
        const unshared = await insertSkill("unshared", { userId: stranger, visibility: "private" });
        const renamed = await insertSkill("old");
        const projectId = await insertProject();
        const threadId = await insertThread({ projectId });

        await set(ownerId, projectId, [off, gone, unshared, renamed]);
        await run(async (ctx) => {
            await ctx.db.delete("skills", gone);
            await ctx.db.patch("skills", renamed, { name: "New", slug: "new" });
        });

        expect((await resolve(threadId)).listed).toEqual(["new"]);
        // Chosen, but off: the reason is the switch, not the project.
        expect((await resolve(threadId, { skillSlug: "off" })).error).toContain("is not enabled");
    });

    it("runs the chosen one of two skills with the same slash name", async () => {
        const stranger = await insertUser();

        await insertSkill("review");
        const installed = await insertSkill("review", { userId: stranger, visibility: "public" });
        const projectId = await insertProject();

        await set(ownerId, projectId, [installed]);

        expect((await resolve(await insertThread({ projectId }), { skillSlug: "review" })).invoked).toBe(installed);
    });

    it("narrows a bot's own set, and never adds to it", async () => {
        const review = await insertSkill("review");
        const notes = await insertSkill("notes");
        const deploy = await insertSkill("deploy", { enabled: false });
        const extra = await insertSkill("extra", { enabled: false });
        const projectId = await insertProject();
        const shared = await insertThread({ botId: await insertBot({ exclude: [review], include: [deploy, extra], mode: "shared" }), projectId });
        const only = await insertThread({ botId: await insertBot({ exclude: [], include: [review, notes], mode: "only" }), projectId });

        await set(ownerId, projectId, [review, deploy]);

        expect(await resolve(shared, { skillSlug: "deploy" })).toEqual({ error: undefined, invoked: deploy, listed: ["deploy"] });
        expect((await resolve(shared, { skillSlug: "review" })).error).toBe("/review is not one of this bot's skills.");
        expect((await resolve(shared, { skillSlug: "notes" })).error).toBe(NOT_CHOSEN);
        expect((await resolve(only)).listed).toEqual(["review"]);
    });

    it("holds for a sub-agent by its lead's project and by its task's", async () => {
        const review = await insertSkill("review");
        const notes = await insertSkill("notes");
        const chatProject = await insertProject();
        const taskProject = await insertProject();
        const lead = await insertThread({ projectId: chatProject });
        const child = await insertThread();
        const taskId = await insert("tasks", {
            createdAt: 0,
            dependsOn: [],
            instructions: "x",
            projectId: taskProject,
            status: "todo",
            title: "t",
            updatedAt: 0,
            userId: ownerId,
        });

        await insert("threadRelationships", { branchType: "subagent", createdAt: 0, parentThreadId: lead, threadId: child, userId: ownerId });
        await set(ownerId, chatProject, [review, notes]);
        expect((await resolve(child)).listed).toEqual(["notes", "review"]);

        await set(ownerId, taskProject, [review]);
        expect(await resolve(child, { skillSlug: "notes", taskId })).toEqual({ error: NOT_CHOSEN, invoked: undefined, listed: ["review"] });
    });

    it("narrows the own skills a coding agent on a computer is told", async () => {
        const review = await insertSkill("review");

        await insertSkill("notes");

        const told = async (chosen: string[] | null) =>
            await run(async (ctx) => ((await ownEnabledSkills(ctx, ownerId, 1_000_000, chosen)) ?? []).map((skill) => skill.slug).toSorted(compareStrings));

        expect(await told(null)).toEqual(["notes", "review"]);
        expect(await told([review])).toEqual(["review"]);
        expect(await told([])).toEqual([]);
    });
});

describe("the project's end and its copy", () => {
    it("goes with the project for its owner, and with the account's settings", async () => {
        const doomed = await insertProject();
        const kept = await insertProject();

        await set(ownerId, doomed, ["a"]);
        await set(ownerId, kept, ["b"]);
        await run(async (ctx) => await ctx.runMutation(deleteProject, { projectId: doomed }));
        expect(await stored(ownerId)).toStrictEqual({ [kept]: ["b"] });

        await run(async (ctx) => {
            await deleteUserSettingRows(ctx, ownerId);
        });
        expect(await stored(ownerId)).toBeUndefined();
    });

    it("gives a copy the copier's own choice, and nothing when they made none", async () => {
        const copier = await insertUser();
        const source = await insertProject();

        await set(ownerId, source, ["a"]);
        await run(async (ctx) => {
            await copyProjectSkillChoice(ctx, ownerId, source, "copy");
            await copyProjectSkillChoice(ctx, copier, source, "copy");
        });

        expect(await stored(ownerId)).toStrictEqual({ copy: ["a"], [source]: ["a"] });
        expect(await stored(copier)).toBeUndefined();
    });
});
