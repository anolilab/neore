/**
 * The `createAgent` tool: it always asks, never runs where nobody is, is offered only in a chat that is the person's alone, and its
 * write re-checks the account, the chat, the text and the skill rules, creating once however often an approval is redelivered.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { APPROVED_IN_THE_CHAT } from "../chat/lib/approved-in-the-chat";
import { applyToolPermissions, isAlwaysAllowRefused, resolveToolPermission, toolPermissionKey } from "../chat/lib/tool-permissions";
import schema from "../schema";
import { agentCreationOffered, createAgentTool, createSkillFromAgent } from "./agent-creation";
import { agentInputProblem } from "./agent-creation-input";

const { users } = vi.hoisted(() => {
    return { users: new Map<string, { isAnonymous?: boolean; plan?: string }>() };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            const user = users.get(userId);

            return user ? { _id: userId, ...user } : null;
        },
    };
});

const NAME = "createAgent";
const A = "user-a";
const B = "user-b";
const TAKEN_SLUG = /taken|exists|use/i;
const FREE_LIMIT = /limited to 5/;
const descriptor = { key: toolPermissionKey("builtin", NAME), source: "builtin" as const };

let harness: ReturnType<typeof lunoraTest>;
let calls = 0;

beforeEach(() => {
    harness = lunoraTest(schema);
    users.clear();
    users.set(A, {});
    users.set(B, {});
});

const seedThread = async (userId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", userId, ...fields }));

const proposal = (threadId: string, overrides: Record<string, unknown> = {}) => {
    calls += 1;

    return {
        description: "Reviews diffs",
        instructions: "Review the diff I paste.\nList bugs first.",
        name: "Code reviewer",
        slug: `code-reviewer-${String(calls)}`,
        threadId,
        toolCallId: `call-${String(calls)}`,
        userId: A,
        ...overrides,
    };
};

const create = async (args: Record<string, unknown>): Promise<any> => await harness.run(async (ctx: any) => await ctx.runMutation(createSkillFromAgent, args));
const skillsOf = async (userId: string): Promise<any[]> =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.skills.findMany({ limit: 50, where: { userId } });

        return page;
    });

describe("createAgent permissions", () => {
    it("asks by default, takes no 'always allow' and is answered in the chat only", () => {
        expect(resolveToolPermission(descriptor, undefined)).toBe("ask");
        expect(isAlwaysAllowRefused(descriptor.key)).toBe(true);
        expect(APPROVED_IN_THE_CHAT.has(NAME)).toBe(true);
    });

    it("is removed from a headless run whatever the person set", () => {
        expect(resolveToolPermission(descriptor, { [descriptor.key]: "auto" }, { headless: true })).toBe("off");
        expect(resolveToolPermission(descriptor, undefined, { headless: true, headlessApproved: new Set([NAME]), headlessCanAsk: true })).toBe("off");
    });

    it("still asks under `auto`, full mode and a timed allow", () => {
        for (const options of [{}, { threadMode: "full" as const }, { timedGrants: { [descriptor.key]: Date.now() + 3_600_000 } }]) {
            const { tools } = applyToolPermissions({ [NAME]: createAgentTool }, () => descriptor, { [descriptor.key]: "auto" }, options);
            const needsApproval = tools[NAME]?.needsApproval as (input: unknown, options: unknown) => unknown;
            const asks = typeof needsApproval === "function" ? needsApproval.call(tools[NAME], {}, { messages: [], toolCallId: "c" }) : needsApproval;

            expect(asks).toBeTruthy();
        }
    });
});

describe("agentInputProblem", () => {
    const input = { description: "d", instructions: "Do the thing well", name: "Agent", slug: "agent-x" };

    it.each([
        ["a reserved slug", { slug: "clear" }],
        ["hidden characters", { instructions: "Do the thing\u{200B}\u{202E} well" }],
        ["a secret", { instructions: "Use sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD for calls" }],
        ["a multi-line description", { description: "a\nb" }],
        ["an unknown tool", { additionalTools: ["rootShell"] }],
        ["too long instructions", { instructions: "x".repeat(10_001) }],
    ])("refuses %s", (_label, override) => {
        expect(agentInputProblem({ ...input, ...override })).toBeDefined();
    });

    it("takes a plain proposal", () => {
        expect(agentInputProblem({ ...input, additionalTools: ["webSearch"], tags: ["code"] })).toBeUndefined();
    });
});

describe("agentCreationOffered", () => {
    it("offers only a real account in its own private chat", async () => {
        const offered = async (threadId: string, userId = A) =>
            await harness.run(async (ctx: any) => await ctx.runQuery(agentCreationOffered, { threadId, userId }));

        await expect(offered(await seedThread(A))).resolves.toBe(true);
        await expect(offered(await seedThread(B))).resolves.toBe(false);
        await expect(offered(await seedThread(A, { isPublic: true }))).resolves.toBe(false);
        await expect(offered(await seedThread(A, { runner: "host" }))).resolves.toBe(false);

        users.set(A, { isAnonymous: true });

        await expect(offered(await seedThread(A))).resolves.toBe(false);
    });
});

describe("createSkillFromAgent", () => {
    it("creates a private, switched-on skill once, with exactly the approved text", async () => {
        const args = proposal(await seedThread(A), { additionalTools: ["webSearch"] });
        const first = await create(args);

        expect(first.status).toBe("created");
        await expect(create(args)).resolves.toEqual({ status: "already_handled" });

        const skills = await skillsOf(A);

        expect(skills).toHaveLength(1);
        expect(skills[0]).toMatchObject({ instructions: args.instructions, slug: args.slug, userId: A, visibility: "private" });
        expect(skills[0].config.additionalTools).toEqual(["webSearch"]);

        const enabled = await harness.run(async (ctx: any) => await ctx.db.userSkills.findFirst({ where: { skillId: first.skillId, userId: A } }));

        expect(enabled.enabled).toBe(true);
    });

    it("refuses a chat that is not the caller's alone, and an anonymous account", async () => {
        await expect(create(proposal(await seedThread(B)))).resolves.toMatchObject({ status: "refused" });
        await expect(create(proposal(await seedThread(A, { isPublic: true })))).resolves.toMatchObject({ status: "refused" });

        users.set(A, { isAnonymous: true });

        await expect(create(proposal(await seedThread(A)))).resolves.toMatchObject({ status: "refused" });
        await expect(skillsOf(A)).resolves.toHaveLength(0);
    });

    it("holds the editor's rules: a taken slug and the free-plan limit", async () => {
        const threadId = await seedThread(A);

        await create(proposal(threadId, { slug: "taken" }));
        await expect(create(proposal(threadId, { slug: "taken" }))).rejects.toThrow(TAKEN_SLUG);

        for (let index = 0; index < 4; index += 1) {
            await create(proposal(threadId));
        }

        await expect(create(proposal(threadId))).rejects.toThrow(FREE_LIMIT);
    });
});

describe("createAgent execute", () => {
    const context = { runTurn: { impersonated: false }, startedBy: A, threadId: "thread", userId: A };
    const run = async (overrides: Record<string, unknown>) => {
        const runMutation = vi.fn();
        const output = await createAgentTool.execute!.call(
            { ...createAgentTool, ctx: { ...context, ...overrides, runMutation } } as never,
            {} as never,
            { messages: [], toolCallId: "c" } as never,
        );

        return { output, runMutation };
    };

    it.each([
        ["a headless run", { headless: true }],
        ["an impersonated session", { runTurn: { impersonated: true } }],
        ["a turn someone else started", { startedBy: B }],
    ])("refuses %s without writing", async (_label, overrides) => {
        const { output, runMutation } = await run(overrides);

        expect(output).toMatchObject({ status: "refused" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
