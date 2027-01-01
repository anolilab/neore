/**
 * Sub-agent roles against the real schema: the settings a dispatch resolves (the user's, a project's overrides), and
 * the role an admitted run keeps on its row.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { MODEL_REGISTRY, requiresPaidPlan } from "@neore/ai/models";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { asksForOtherModel } from "./delegation-model";
import { admitSubAgentRun, resolveRunRole } from "./functions";
import { getRoleCatalogForRun } from "./role-settings";
import { isRoleModelAllowed } from "./roles";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let userId: string;

const insertUser = async () =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

const insertThread = async (fields: Record<string, unknown> = {}) =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId, ...fields }))) as string;

const setUserRoles = async (subAgentRoles: Record<string, unknown>) =>
    await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { subAgentRoles, userId }));

const insertProject = async (subAgentRoles: Record<string, unknown>) =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("projects", { createdAt: 0, subAgentRoles, title: "P", userId }))) as string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    userId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("resolveRunRole", () => {
    it("launches a role with the user's model", async () => {
        await setUserRoles({ review: { instructions: "Check auth.", model: DEFAULT_CHAT_MODEL } });
        const parentThreadId = await insertThread();

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "review"))).toStrictEqual({
            role: { instructions: "Check auth.", model: DEFAULT_CHAT_MODEL, name: "review" },
        });
    });

    it("refuses a role the user never gave a model", async () => {
        const parentThreadId = await insertThread();

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "security"))).toStrictEqual({
            error: expect.stringContaining("security role has no model"),
        });
    });

    it("applies the parent thread's project overrides, field by field", async () => {
        await setUserRoles({ review: { instructions: "Check auth.", model: "no-such-model" } });
        const projectId = await insertProject({ review: { model: DEFAULT_CHAT_MODEL, reasoningEffort: 90 } });
        const parentThreadId = await insertThread({ projectId });

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "review"))).toStrictEqual({
            role: { instructions: "Check auth.", model: DEFAULT_CHAT_MODEL, name: "review", reasoningEffort: 90 },
        });
    });

    it("refuses a paid-plan model for a user without the plan or a key, before anything is charged", async () => {
        const paid = MODEL_REGISTRY.find((model) => requiresPaidPlan(model) && isRoleModelAllowed(model.id));

        expect(paid).toBeDefined();

        await setUserRoles({ review: { model: paid!.id } });
        const parentThreadId = await insertThread();

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "review"))).toStrictEqual({
            error: expect.stringContaining("needs a Pro plan"),
        });
    });

    it("refuses a model that cannot run sub-agents rather than switching to another", async () => {
        await setUserRoles({ review: { model: "no-such-model" } });
        const parentThreadId = await insertThread();

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "review"))).toStrictEqual({
            error: expect.stringContaining("(no-such-model) cannot run sub-agents"),
        });
    });

    it("gives a worker on a computer the role's instructions, whatever its model", async () => {
        await setUserRoles({ review: { instructions: "Check auth.", model: "no-such-model" }, security: { instructions: "Name the threat." } });
        const parentThreadId = await insertThread();
        const resolveOnHost = async (role: "review" | "security") =>
            await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, role, true));

        expect(await resolveOnHost("review")).toStrictEqual({ role: { instructions: "Check auth.", model: "no-such-model", name: "review" } });
        expect(await resolveOnHost("security")).toStrictEqual({ role: { instructions: "Name the threat.", name: "security" } });
    });
});

describe("a role in another user's project", () => {
    it("marks the owner's instructions as the owner's, and the member's own as the member's", async () => {
        const ownerId = await insertUser();
        const organizationId = "org-1";

        await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId }));
        await setUserRoles({
            review: { instructions: "Mine.", model: DEFAULT_CHAT_MODEL },
            security: { instructions: "Also mine.", model: DEFAULT_CHAT_MODEL },
        });
        const projectId = (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("projects", {
                    createdAt: 0,
                    organizationId,
                    subAgentRoles: { review: { instructions: "The owner's." } },
                    title: "P",
                    userId: ownerId,
                }),
        )) as string;
        const parentThreadId = await insertThread({ projectId });
        const resolve = async (role: "review" | "security", onHost = false) =>
            await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, role, onHost));

        expect(await resolve("review")).toMatchObject({ role: { instructions: "The owner's.", instructionsBy: "projectOwner" } });
        expect(await resolve("review", true)).toMatchObject({ role: { instructions: "The owner's.", instructionsBy: "projectOwner" } });
        expect(((await resolve("security")) as { role: Record<string, unknown> }).role).not.toHaveProperty("instructionsBy");
    });
});

describe("a role whose instructions were written from a sign-in not the owner's own", () => {
    it("carries the mark to the run with the instructions it was set for, from the user or the project", async () => {
        await setUserRoles({
            research: { instructions: "Theirs.", instructionsByOthers: true, model: DEFAULT_CHAT_MODEL },
            review: { instructions: "Theirs.", instructionsByOthers: true, model: DEFAULT_CHAT_MODEL },
            security: { instructions: "Mine.", model: DEFAULT_CHAT_MODEL },
        });
        const projectId = await insertProject({
            research: { model: DEFAULT_CHAT_MODEL },
            review: { instructions: "The project's own." },
            security: { instructions: "The project's, by others." },
        });

        // A project keeps the mark beside its roles, not in them: `projects` is a `.global()` table whose role shape stays as it was.
        await harness.run(async (ctx: any) => await ctx.db.patch("projects", projectId, { subAgentRolesByOthers: ["security"] }));
        const parentThreadId = await insertThread({ projectId });
        const resolve = async (role: "research" | "review" | "security", onHost = false) =>
            await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, role, onHost));

        expect(await resolve("research")).toStrictEqual({
            role: { instructions: "Theirs.", instructionsByOthers: true, model: DEFAULT_CHAT_MODEL, name: "research" },
        });
        expect(await resolve("review")).toStrictEqual({ role: { instructions: "The project's own.", model: DEFAULT_CHAT_MODEL, name: "review" } });
        expect(await resolve("security", true)).toStrictEqual({
            role: { instructions: "The project's, by others.", instructionsByOthers: true, model: DEFAULT_CHAT_MODEL, name: "security" },
        });
    });
});

describe("a delegation below the lead", () => {
    const insertChild = async (parentThreadId: string) => {
        const childThreadId = await insertThread();

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("subAgentRuns", {
                    childThreadId,
                    createdAt: 0,
                    depth: 1,
                    parentThreadId,
                    status: "running",
                    task: "t",
                    updatedAt: 0,
                    userId,
                }),
        );

        return childThreadId;
    };

    it("takes the lead's project overrides, for the role it names and the catalog it reads", async () => {
        await setUserRoles({ review: { model: "no-such-model" } });
        const projectId = await insertProject({ review: { model: DEFAULT_CHAT_MODEL, reasoningEffort: 90 } });
        const grandchild = await insertChild(await insertChild(await insertThread({ projectId })));

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId: grandchild, userId }, "review"))).toStrictEqual({
            role: { model: DEFAULT_CHAT_MODEL, name: "review", reasoningEffort: 90 },
        });
        expect(await harness.query(async (ctx: any) => await ctx.runQuery(getRoleCatalogForRun, { threadId: grandchild, userId }))).toContain("- review");
    });
});

describe("resolveRunRole with a custom endpoint", () => {
    const setEndpoints = async (customAIProviders: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { customAIProviders, userId }));

    it.each([
        ["one the user does not have", {}, "not one of your enabled custom endpoints"],
        ["a switched-off one", { mine: { enabled: false, endpoint: "https://llm.example.com", type: "openai" } }, "not one of your enabled custom endpoints"],
        ["one the browser runs", { mine: { enabled: true, endpoint: "http://127.0.0.1:11434", type: "local-browser" } }, "runs in your browser"],
    ])("refuses %s before anything is charged", async (_label, providers, reason) => {
        await setEndpoints(providers);
        await setUserRoles({ review: { model: "custom:mine/llama" } });
        const parentThreadId = await insertThread();

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "review"))).toStrictEqual({
            error: expect.stringContaining(reason),
        });
    });

    it("launches on the user's own enabled server-side endpoint", async () => {
        await setEndpoints({ mine: { enabled: true, endpoint: "https://llm.example.com", type: "openai" } });
        await setUserRoles({ review: { model: "custom:mine/llama" } });
        const parentThreadId = await insertThread();

        expect(await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId }, "review"))).toStrictEqual({
            role: { model: "custom:mine/llama", name: "review" },
        });
    });
});

describe("admitSubAgentRun with a role", () => {
    it("keeps the resolved role on the row", async () => {
        const parentThreadId = await insertThread();
        const role = { model: DEFAULT_CHAT_MODEL, name: "research" as const };
        const result = await harness.run(async (ctx: any) => await admitSubAgentRun(ctx, { parentThreadId, role, task: "Find it", toolCallId: "c1", userId }));

        expect(result).toMatchObject({ row: { role } });
    });
});

describe("getRoleCatalogForRun", () => {
    it("is null until a role has a model, then lists it", async () => {
        const threadId = await insertThread();
        const run = async () => await harness.query(async (ctx: any) => await ctx.runQuery(getRoleCatalogForRun, { threadId, userId }));

        expect(await run()).toBeNull();

        await setUserRoles({ test: { model: DEFAULT_CHAT_MODEL } });

        expect(await run()).toContain("- test (prefer):");
    });

    it("leaves out a role whose model this user cannot run", async () => {
        await setUserRoles({ review: { model: "custom:gone/m" }, test: { model: DEFAULT_CHAT_MODEL } });
        const threadId = await insertThread();
        const catalog = await harness.query(async (ctx: any) => await ctx.runQuery(getRoleCatalogForRun, { threadId, userId }));

        expect(catalog).toContain("- test (prefer):");
        expect(catalog).not.toContain("- review");
    });
});

describe("a role in an organization with a model list", () => {
    const ORG = "org-lists";
    const OTHER_MODEL = MODEL_REGISTRY.find((model) => model.id !== DEFAULT_CHAT_MODEL && !requiresPaidPlan(model) && isRoleModelAllowed(model.id))!;

    const setPolicy = async (document: string) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("organizationPolicies", { document, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: Date.now() }),
        );
    const join = async () =>
        await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId }));
    const resolve = async (parentThreadId: string, extra: Record<string, unknown> = {}) =>
        await harness.run(async (ctx: any) => await resolveRunRole(ctx, { parentThreadId, userId, ...extra }, "review"));

    it("refuses at admission a role whose model the organization's list does not name, and keeps one it does", async () => {
        await join();
        await setPolicy(JSON.stringify({ models: { allowed: [DEFAULT_CHAT_MODEL] }, schemaVersion: 1 }));
        await setUserRoles({ review: { model: OTHER_MODEL.id } });
        const parentThreadId = await insertThread({ organizationId: ORG });

        expect(await resolve(parentThreadId)).toStrictEqual({ error: expect.stringContaining("Your model filters exclude") });

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.userSettings.findFirst({ where: { userId } });

            await ctx.db.patch("userSettings", row._id, { subAgentRoles: { review: { model: DEFAULT_CHAT_MODEL } } });
        });

        expect(await resolve(parentThreadId)).toStrictEqual({ role: { model: DEFAULT_CHAT_MODEL, name: "review" } });
    });

    it("judges a model by the provider list as well", async () => {
        await join();
        await setPolicy(JSON.stringify({ providers: { allowed: ["no-such-provider"] }, schemaVersion: 1 }));
        await setUserRoles({ review: { model: DEFAULT_CHAT_MODEL } });

        expect(await resolve(await insertThread({ organizationId: ORG }))).toStrictEqual({ error: expect.stringContaining("Your model filters exclude") });
    });

    it("takes the organization the run started in for a chat with none of its own", async () => {
        await join();
        await setPolicy(JSON.stringify({ models: { allowed: [DEFAULT_CHAT_MODEL] }, schemaVersion: 1 }));
        await setUserRoles({ review: { model: OTHER_MODEL.id } });
        const parentThreadId = await insertThread();

        expect(await resolve(parentThreadId)).toStrictEqual({ role: { model: OTHER_MODEL.id, name: "review" } });
        expect(await resolve(parentThreadId, { organizationId: ORG })).toStrictEqual({ error: expect.stringContaining("Your model filters exclude") });
    });

    it("refuses the user's own endpoint, which no list can name", async () => {
        await join();
        await setPolicy(JSON.stringify({ models: { allowed: [DEFAULT_CHAT_MODEL] }, schemaVersion: 1 }));
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("aiUserPreferences", {
                    customAIProviders: { mine: { enabled: true, endpoint: "https://llm.example.com", type: "openai" } },
                    userId,
                }),
        );
        await setUserRoles({ review: { model: "custom:mine/llama" } });

        expect(await resolve(await insertThread({ organizationId: ORG }))).toStrictEqual({
            error: expect.stringContaining("your own endpoints cannot be used"),
        });
    });

    it("refuses when the policy cannot be read, and leaves an organization with no list as it was", async () => {
        await join();
        await setUserRoles({ review: { model: OTHER_MODEL.id } });
        const parentThreadId = await insertThread({ organizationId: ORG });

        // No policy row at all: nothing restricts.
        expect(await resolve(parentThreadId)).toStrictEqual({ role: { model: OTHER_MODEL.id, name: "review" } });

        // A policy that states no list and sets none beside it: nothing restricts.
        await setPolicy(JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }));
        expect(await resolve(parentThreadId)).toStrictEqual({ role: { model: OTHER_MODEL.id, name: "review" } });

        // A document that no longer parses and whose lists cannot be read from its text refuses.
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.organizationPolicies.findFirst({ where: { organizationId: ORG } });

            await ctx.db.patch("organizationPolicies", row._id, { document: "{not json" });
        });
        expect(await resolve(parentThreadId)).toStrictEqual({ error: expect.stringContaining("policy") });
    });

    it("reads no policy for a personal run", async () => {
        await setUserRoles({ review: { model: OTHER_MODEL.id } });
        // A stored policy of an organization the chat is not in is never read.
        await setPolicy(JSON.stringify({ models: { allowed: ["nothing"] }, schemaVersion: 1 }));

        expect(await resolve(await insertThread())).toStrictEqual({ role: { model: OTHER_MODEL.id, name: "review" } });
    });

    it("leaves a role out of the catalog that admission would refuse", async () => {
        await join();
        await setPolicy(JSON.stringify({ models: { allowed: [DEFAULT_CHAT_MODEL] }, schemaVersion: 1 }));
        await setUserRoles({ review: { model: OTHER_MODEL.id }, test: { model: DEFAULT_CHAT_MODEL } });
        const threadId = await insertThread({ organizationId: ORG });
        const catalog = await harness.query(async (ctx: any) => await ctx.runQuery(getRoleCatalogForRun, { threadId, userId }));

        expect(catalog).toContain("- test (prefer):");
        expect(catalog).not.toContain("- review");
    });
});

describe("asksForOtherModel", () => {
    const OTHER = MODEL_REGISTRY.map((model) => model.id).find((id) => id !== DEFAULT_CHAT_MODEL && isRoleModelAllowed(id)) ?? "";
    const asks = async (args: Record<string, unknown>) =>
        (await harness.query(async (ctx: any) => await ctx.runQuery(asksForOtherModel, { userId, ...args }))) as boolean;
    const insertSkill = async (preferredModel?: string) => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("skills", {
                    config: { ...(preferredModel && { preferredModel }) },
                    createdAt: 0,
                    description: "d",
                    instructions: "i",
                    name: "S",
                    slug: "helper",
                    source: { type: "editor" },
                    updatedAt: 0,
                    userId,
                }),
        );
    };

    it("asks when the role's or the skill's model is not the reply's, and not when it is", async () => {
        await setUserRoles({ review: { model: OTHER } });
        await insertSkill(OTHER);

        const threadId = await insertThread();

        expect(await asks({ parentModel: DEFAULT_CHAT_MODEL, role: "review", threadId })).toBe(true);
        expect(await asks({ parentModel: DEFAULT_CHAT_MODEL, skill: "helper", threadId })).toBe(true);
        expect(await asks({ parentModel: OTHER, role: "review", threadId })).toBe(false);
        expect(await asks({ parentModel: DEFAULT_CHAT_MODEL, threadId })).toBe(false);
    });

    it("asks when the reply's own model cannot run a sub-agent, so the default one would", async () => {
        const threadId = await insertThread();

        expect(await asks({ parentModel: "vendor/image-only", threadId })).toBe(true);
        expect(await asks({ threadId })).toBe(true);
    });

    it("does not ask once the person switched the question off", async () => {
        await harness.run(
            async (ctx: any) => await ctx.db.insert("userSettings", { askBeforeOtherModel: false, subAgentRoles: { review: { model: OTHER } }, userId }),
        );

        expect(await asks({ parentModel: DEFAULT_CHAT_MODEL, role: "review", threadId: await insertThread() })).toBe(false);
    });
});
