/**
 * The `createAgent` tool: it always asks, never runs where nobody is, is offered only in a chat that is the person's alone, and its
 * write re-checks the account, the chat, the text and the skill rules, creating once however often an approval is redelivered.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { APPROVED_IN_THE_CHAT } from "../chat/lib/approved-in-the-chat";
import { isAccountClosedQuery } from "../organization-security/session-proof";
import { withholdOwnerOnlyParts, withholdPrivateToolResults } from "../chat/lib/private-tool-results";
import { applyToolPermissions, isAlwaysAllowRefused, resolveToolPermission, toolPermissionKey } from "../chat/lib/tool-permissions";
import { ToolName } from "../chat/tools";
import { WORDS_MARK_VERSION } from "../agent/others-words";
import schema from "../schema";
import { agentCreationOffered, createAgentTool, createSkillFromAgent } from "./agent-creation";
import { agentInputProblem } from "./agent-creation-input";
import { getEnabledSkillsForSystemPrompt, loadSkillForInvocation } from "./executor";
import { getToolRegistry } from "./jit-tool-loader";

const { failures, users, written } = vi.hoisted(() => {
    return {
        failures: { next: undefined as "claim" | "conflict" | "stats" | undefined, twin: false },
        users: new Map<string, { isAnonymous?: boolean; plan?: string }>(),
        written: { deleted: [] as [string, string][], skillId: "", twinId: undefined as string | undefined },
    };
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

vi.mock("./create-skill", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./create-skill")>();

    return {
        ...actual,
        insertSkill: async (...[ctx, owner, args, plugin, onInserted]: Parameters<typeof actual.insertSkill>) => {
            const remove = ctx.db.delete.bind(ctx.db);
            const seed = async (): Promise<string> =>
                await ctx.db.insert("skills", {
                    description: "d",
                    instructions: "i",
                    name: "n",
                    slug: args.slug,
                    source: { type: "editor" },
                    userId: owner.userId,
                } as never);

            ctx.db.delete = (async (table: never, id: never) => {
                written.deleted.push([table, id]);
                await remove(table, id);
            }) as typeof ctx.db.delete;

            if (failures.next === "conflict") {
                await seed();
            }

            const skillId = await actual.insertSkill(ctx, owner, args, plugin, (id) => {
                written.skillId = id;
                onInserted?.(id);
            });

            if (failures.twin) {
                written.twinId = await seed();
            }

            if (failures.next === "stats") {
                throw new Error("stats down");
            }

            return skillId;
        },
    };
});

vi.mock("../lib/claim-once", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/claim-once")>();

    return {
        ...actual,
        claimOnce: async (...args: Parameters<typeof actual.claimOnce>) => {
            if (failures.next === "claim") {
                throw new Error("claim down");
            }

            return await actual.claimOnce(...args);
        },
    };
});

const NAME = "createAgent";
const A = "user-a";
const B = "user-b";
const CONFLICT = /already exists/;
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
    Object.assign(failures, { next: undefined, twin: false });
    Object.assign(written, { deleted: [], skillId: "", twinId: undefined });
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
            ids.push(await ctx.db.insert("messages", { message, order, status: "success", stepOrder, threadId, tool: stepOrder > 0, userId: A }));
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
    const offered = async (threadId: string, userId = A) =>
        await harness.run(async (ctx: any) => await ctx.runQuery(agentCreationOffered, { threadId, userId }));

    it("offers only a real account in its own private chat", async () => {
        await expect(offered(await seedThread(A))).resolves.toBe(true);
        await expect(offered(await seedThread(B))).resolves.toBe(false);
        await expect(offered(await seedThread(A, { isPublic: true }))).resolves.toBe(false);
        await expect(offered(await seedThread(A, { runner: "host" }))).resolves.toBe(false);

        users.set(A, { isAnonymous: true });

        await expect(offered(await seedThread(A))).resolves.toBe(false);
    });

    it("offers a free and a paid account, and neither a guest nor an account that is gone", async () => {
        const threadId = await seedThread(A);

        users.set(A, { plan: "free" });
        await expect(offered(threadId)).resolves.toBe(true);

        users.set(A, { plan: "pro" });
        await expect(offered(threadId)).resolves.toBe(true);

        users.set(A, { isAnonymous: true });
        await expect(offered(threadId)).resolves.toBe(false);

        users.delete(A);
        await expect(offered(threadId)).resolves.toBe(false);
    });

    it("does not offer a chat someone else may read: another person's, a public one or one shared by a live grant", async () => {
        const shared = await seedThread(A);

        await expect(offered(await seedThread(B), A)).resolves.toBe(false);
        await expect(offered(await seedThread(A, { isPublic: true }))).resolves.toBe(false);
        await expect(offered(shared)).resolves.toBe(true);

        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: A, permission: "read", threadId: shared, userId: B }),
        );

        await expect(offered(shared)).resolves.toBe(false);
    });

    it("still offers a suspended account, which the run's own gate refuses", async () => {
        const threadId = await seedThread(A);

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert(
                    "user",
                    { _id: A, banned: true, createdAt: 1, email: "a@example.com", emailVerified: true, name: "A", updatedAt: 1 },
                    { allowExplicitId: true },
                ),
        );

        await expect(offered(threadId)).resolves.toBe(true);
        await expect(harness.run(async (ctx: any) => await ctx.runQuery(isAccountClosedQuery, { userId: A }))).resolves.toBe(true);
    });

    it("reads neither the directory, nor the memberships, nor the organizations", async () => {
        const threadId = await seedThread(A);

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert(
                    "user",
                    { _id: A, createdAt: 1, email: "a@example.com", emailVerified: true, name: "A", updatedAt: 1 },
                    { allowExplicitId: true },
                ),
        );
        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await offered(threadId));

        expect(result).toBe(true);
        expect(cost.byTable.scimUsers).toBeUndefined();
        expect(cost.byTable.member).toBeUndefined();
        expect(cost.byTable.organization).toBeUndefined();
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

    it("marks the skill as holding another person's words when its chat took some in, and not when the chat holds the owner's alone", async () => {
        const chatOf = async (fields: Record<string, unknown>) => {
            const threadId = await seedThread(A);

            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { wordsMarkVersion: WORDS_MARK_VERSION, ...fields }));

            return threadId;
        };
        const own = await create(proposal(await chatOf({})));
        const taken = await create(proposal(await chatOf({ othersWordsAt: 1 })));
        const skills = await skillsOf(A);
        const markOf = (skillId: string) => skills.find((skill) => skill._id === skillId)?.othersWroteAt as number | undefined;

        expect([own.status, taken.status]).toStrictEqual(["created", "created"]);
        expect(markOf(own.skillId)).toBeUndefined();
        expect(markOf(taken.skillId)).toEqual(expect.any(Number));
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
                await ctx.db.insert("skills", {
                    currentVersion: 1,
                    description: "d",
                    instructions: "i",
                    name: "n",
                    slug: "review",
                    source: { type: "editor" },
                    userId: B,
                    ...fields,
                }),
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
            async (ctx: any) => await withholdOwnerOnlyParts(ctx, readerId, [{ message: { content: [call], role: "assistant" }, threadId }]),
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

// The harness takes back every write of a mutation that threw, `.global()` ones included, which production does not. So the
// cleanup is judged by the rows it asks to delete.
describe("a create that fails", () => {
    const createFailing = async (failure: "claim" | "conflict" | "stats"): Promise<string> => {
        const threadId = await seedThread(A);

        failures.next = failure;
        await expect(create(proposal(threadId, { slug: "half" }))).rejects.toThrow(failure === "conflict" ? CONFLICT : `${failure} down`);

        return threadId;
    };

    it.each(["stats", "claim"] as const)("removes the rows it wrote when the %s write fails", async (failure) => {
        await createFailing(failure);

        expect(written.deleted).toContainEqual(["skills", written.skillId]);
        expect(written.deleted.map(([table]) => table)).toEqual(["skillStats", "skills"]);
    });

    it("deletes nothing when it wrote nothing, so a skill that already had the slug survives", async () => {
        // The person's skill appears only once the guards have run, as one a lagging read missed would.
        await createFailing("conflict");

        expect(written.deleted).toEqual([]);
    });

    it("leaves another skill with the same slug alone when its own write fails later", async () => {
        failures.twin = true;
        await createFailing("stats");

        expect(written.twinId).toBeDefined();
        expect(written.deleted).toContainEqual(["skills", written.skillId]);
        expect(written.deleted).not.toContainEqual(["skills", written.twinId]);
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
