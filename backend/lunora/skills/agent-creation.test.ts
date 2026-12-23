/**
 * The `createAgent` tool: it always asks, never runs where nobody is, is offered only in a chat that is the person's alone, and its
 * write re-checks the account, the chat, the text and the skill rules, creating once however often an approval is redelivered.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { APPROVED_IN_THE_CHAT } from "../chat/lib/approved-in-the-chat";
import { withholdAgentProposals, withholdPrivateToolResults } from "../chat/lib/private-tool-results";
import { applyToolPermissions, isAlwaysAllowRefused, resolveToolPermission, toolPermissionKey } from "../chat/lib/tool-permissions";
import { ToolName } from "../chat/tools";
import schema from "../schema";
import { agentCreationOffered, createAgentTool, createSkillFromAgent } from "./agent-creation";
import { agentInputProblem } from "./agent-creation-input";
import { getEnabledSkillsForSystemPrompt, loadSkillForInvocation } from "./executor";
import { getToolRegistry } from "./jit-tool-loader";

const { failures, users } = vi.hoisted(() => {
    return { failures: { stats: false }, users: new Map<string, { isAnonymous?: boolean; plan?: string }>() };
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

// A create whose global rows were written before it threw, as when the stats insert fails.
vi.mock("./create-skill", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./create-skill")>();

    return {
        ...actual,
        insertSkill: async (...args: Parameters<typeof actual.insertSkill>) => {
            const skillId = await actual.insertSkill(...args);

            if (failures.stats) {
                failures.stats = false;

                throw new Error("stats down");
            }

            return skillId;
        },
    };
});

const NAME = "createAgent";
const A = "user-a";
const B = "user-b";
const FREE_LIMIT = /limited to 5/;
const descriptor = { key: toolPermissionKey("builtin", NAME), source: "builtin" as const };

let harness: ReturnType<typeof lunoraTest>;
let calls = 0;

beforeEach(() => {
    harness = lunoraTest(schema);
    users.clear();
    users.set(A, {});
    users.set(B, {});
    proposals.clear();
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

/** The proposals saved as rows: the write judges the chat from the call's row and the run's prompt. */
const proposals = new Map<string, string>();

/** Saves the person's prompt, anything the run read, and the assistant's call; answers the prompt's id. */
const saveProposal = async (threadId: string, toolCallId: string, read: unknown[] = []): Promise<string> => {
    const known = proposals.get(`${threadId}:${toolCallId}`);

    if (known !== undefined) {
        return known;
    }

    const promptId: string = await harness.run(async (ctx: any) => {
        const rows: unknown[] = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
            .collect();
        const order = rows.length + 1;
        const call = { content: [{ input: {}, toolCallId, toolName: NAME, type: "tool-call" }], role: "assistant" };
        const messages = [{ content: [{ text: "make me an agent", type: "text" }], role: "user" }, ...read, call];
        const ids: string[] = [];

        for (const [stepOrder, message] of messages.entries()) {
            ids.push(await ctx.db.insert("messages", { message, order, status: "success", stepOrder, threadId, tool: stepOrder > 0 }));
        }

        return ids[0] as string;
    });

    proposals.set(`${threadId}:${toolCallId}`, promptId);

    return promptId;
};

const create = async (args: ReturnType<typeof proposal>, read?: unknown[]): Promise<any> => {
    const promptMessageId = await saveProposal(args.threadId, args.toolCallId, read);

    return await harness.run(async (ctx: any) => await ctx.runMutation(createSkillFromAgent, { ...args, promptMessageId }));
};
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
        ["an owner-chat tool", { additionalTools: [NAME] }],
        ["a memory write tool", { additionalTools: ["remember"] }],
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
    it("creates a private, switched-off skill once, with exactly the approved text", async () => {
        const args = proposal(await seedThread(A), { additionalTools: ["webSearch"] });
        const first = await create(args);

        expect(first.status).toBe("created");
        await expect(create(args)).resolves.toEqual({ status: "already_handled" });

        const skills = await skillsOf(A);

        expect(skills).toHaveLength(1);
        expect(skills[0]).toMatchObject({ instructions: args.instructions, slug: args.slug, userId: A, visibility: "private" });
        expect(skills[0].config.additionalTools).toEqual(["webSearch"]);

        const enabled = await harness.run(async (ctx: any) => await ctx.db.userSkills.findFirst({ where: { skillId: first.skillId, userId: A } }));

        expect(enabled.enabled).toBe(false);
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
        await expect(create(proposal(threadId, { slug: "taken" }))).resolves.toMatchObject({ status: "refused" });

        for (let index = 0; index < 4; index += 1) {
            await create(proposal(threadId));
        }

        await expect(create(proposal(threadId))).rejects.toThrow(FREE_LIMIT);
    });
});

describe("an agent created from chat, while switched off", () => {
    const seeded = async () => {
        const threadId = await seedThread(A);

        await create(proposal(threadId, { slug: "helper" }));

        return threadId;
    };

    it("adds no skill text to a run, so the next agent can still be proposed", async () => {
        const threadId = await seeded();

        await expect(harness.run(async (ctx: any) => await getEnabledSkillsForSystemPrompt(ctx, A))).resolves.toEqual([]);
        await expect(create(proposal(threadId))).resolves.toMatchObject({ status: "created" });
    });

    it("tells the person to turn it on when they type its slash command, and keeps its slug taken", async () => {
        const threadId = await seeded();

        await expect(harness.run(async (ctx: any) => await loadSkillForInvocation(ctx, A, "helper"))).rejects.toThrow("Turn it on under Skills");
        await expect(create(proposal(threadId, { slug: "helper" }))).resolves.toMatchObject({ status: "refused" });
    });
});

describe("createSkillFromAgent never shadows a skill", () => {
    const seedSkill = async (fields: Record<string, unknown>): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("skills", { currentVersion: 1, description: "d", instructions: "i", name: "n", slug: "review", userId: B, ...fields }),
        );
    const createReview = async (): Promise<string> => {
        const { status } = await create(proposal(await seedThread(A), { slug: "review" }));

        return status;
    };

    it("refuses the slug of an installed skill", async () => {
        const skillId = await seedSkill({ visibility: "public" });

        await harness.run(async (ctx: any) => await ctx.db.insert("userSkills", { addedAt: 1, enabled: true, skillId, userId: A }));
        await expect(createReview()).resolves.toBe("refused");
    });

    it("refuses the slug of a skill shared with any of the person's organizations, from a personal chat too", async () => {
        await seedSkill({ organizationId: "org-1", visibility: "organization" });
        await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 1, organizationId: "org-1", role: "member", userId: A }));
        await expect(createReview()).resolves.toBe("refused");
        await expect(skillsOf(A)).resolves.toHaveLength(0);
    });
});

describe("createSkillFromAgent judges what the run read", () => {
    const result = (toolName: string) => {
        return {
            content: [{ output: { type: "text", value: "x" }, toolCallId: "r", toolName, type: "tool-result" }],
            role: "tool",
        };
    };

    it.each(["webSearch", "knowledgeSearch", "mcp_docs__search", "device_abc_read"])("refuses after a %s result", async (toolName) => {
        await expect(create(proposal(await seedThread(A)), [result(toolName)])).resolves.toMatchObject({ status: "refused" });
        await expect(skillsOf(A)).resolves.toHaveLength(0);
    });

    it("refuses after words another person wrote, and when the proposal cannot be read", async () => {
        const threadId = await seedThread(A);

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("messages", {
                message: { content: "hi", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                threadId,
                tool: false,
                userId: B,
            });
        });
        await expect(create(proposal(threadId))).resolves.toMatchObject({ status: "refused" });

        const other = await seedThread(A);
        const promptMessageId = await saveProposal(other, "seen");

        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(createSkillFromAgent, { ...proposal(other), promptMessageId })),
        ).resolves.toMatchObject({ status: "refused" });
    });
});

describe("a createAgent call in a chat that is no longer the person's alone", () => {
    it("is stored without the agent's text", async () => {
        const threadId = await seedThread(A, { isPublic: true });
        const call = { input: proposal(threadId), toolCallId: "c", toolName: NAME, type: "tool-call" };
        const [saved] = await harness.run(
            async (ctx: any) => await withholdPrivateToolResults(ctx, threadId as never, A, [{ message: { content: [call], role: "assistant" } }]),
        );

        expect((saved!.message.content[0] as { input: unknown }).input).toEqual({ description: "", instructions: "", name: "", slug: "" });
    });
});

describe("a proposed agent's text", () => {
    const rows = async (threadId: string, readerId: string | null) => {
        const call = { input: proposal(threadId), toolCallId: "c", toolName: NAME, type: "tool-call" };

        const [row] = await harness.run(
            async (ctx: any) => await withholdAgentProposals(ctx, readerId, [{ message: { content: [call], role: "assistant" }, threadId }]),
        );

        return (row!.message.content[0] as { input: { instructions: string } }).input.instructions;
    };

    it("is read by the thread's owner alone, also when it was saved before the chat was shared", async () => {
        const threadId = await seedThread(A);

        await expect(rows(threadId, A)).resolves.not.toBe("");
        await expect(rows(threadId, B)).resolves.toBe("");
        await expect(rows(threadId, null)).resolves.toBe("");
    });

    it("does not survive in a refusal's reason once the chat is shared", async () => {
        const threadId = await seedThread(A, { isPublic: true });
        const output = { type: "json", value: { reason: "The slash command /secret-slug already runs a skill.", status: "refused" } };
        const [saved] = await harness.run(
            async (ctx: any) =>
                await withholdPrivateToolResults(ctx, threadId as never, A, [
                    { message: { content: [{ output, toolCallId: "c", toolName: NAME, type: "tool-result" }], role: "tool" } },
                ]),
        );

        expect(JSON.stringify(saved)).not.toContain("secret-slug");
    });
});

describe("createAgent's extra tool names", () => {
    it("are all names a run can offer", () => {
        const offered = new Set<string>(Object.values(ToolName));

        expect(getToolRegistry().flatMap((tool) => (offered.has(tool.name) ? [] : [tool.name]))).toEqual([]);
    });
});

describe("a create that fails half way", () => {
    it("leaves no skill behind, so the same proposal can be tried again", async () => {
        const threadId = await seedThread(A);

        failures.stats = true;
        await expect(create(proposal(threadId, { slug: "half" }))).rejects.toThrow("stats down");
        await expect(skillsOf(A)).resolves.toHaveLength(0);
        await expect(create(proposal(threadId, { slug: "half" }))).resolves.toMatchObject({ status: "created" });
    });
});

describe("createAgent execute", () => {
    const context = { runTurn: { impersonated: false, systemContext: [] }, startedBy: A, threadId: "thread", userId: A };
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
        ["an impersonated session", { runTurn: { impersonated: true, systemContext: [] } }],
        ["knowledge excerpts in the prompt", { runTurn: { impersonated: false, systemContext: ["knowledge"] } }],
        ["skill text in the prompt", { runTurn: { impersonated: false, systemContext: ["skills"] } }],
        ["a turn someone else started", { startedBy: B }],
    ])("refuses %s without writing", async (_label, overrides) => {
        const { output, runMutation } = await run(overrides);

        expect(output).toMatchObject({ status: "refused" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});
