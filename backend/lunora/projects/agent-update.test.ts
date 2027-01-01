/**
 * The `updateProject` tool: only the owner's own project of the current chat changes, only after a card, and every refusal says why
 * in words the model can act on, with a project that is gone and one that is someone else's answered alike.
 */
import { lunoraTest } from "@lunora/testing";
import { LunoraError } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import type { ToolCtx } from "../agent/client/create-tool";
import { wrapTools } from "../agent/client/create-tool";
import { APPROVED_IN_THE_CHAT } from "../chat/lib/approved-in-the-chat";
import { withholdOwnerOnlyParts, withholdPrivateToolResults } from "../chat/lib/private-tool-results";
import { applyToolPermissions, isAlwaysAllowRefused, resolveToolPermission, toolPermissionKey } from "../chat/lib/tool-permissions";
import { WORDS_MARK_VERSION } from "../agent/others-words";
import schema from "../schema";
import { projectUpdateOffered, updateProjectFromAgent, updateProjectTool } from "./agent-update";
import { projectUpdateProblem } from "./agent-update-input";

const { limit, registry } = vi.hoisted(() => {
    return { limit: { reached: false }, registry: new Map<string, unknown>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => {
            if (limit.reached) {
                throw new LunoraError("TOO_MANY_REQUESTS", "Too many requests. Try again in 20 seconds.");
            }
        },
    };
});

beforeAll(async () => {
    registerModule(registry, "agent_projects", await import("../agent/projects"));
    registerModule(registry, "projects_agent_update", { updateProjectFromAgent });
}, 30_000);

const NAME = "updateProject";
const A = "user-a";
const B = "user-b";
const MARGIN = /margin/iu;
const NOT_THEIRS = "The project of this chat was not found among the projects this person owns. Only a project's owner can change it.";

let harness: ReturnType<typeof lunoraTest>;
let calls = 0;

beforeEach(() => {
    harness = lunoraTest(schema);
    limit.reached = false;
});

afterEach(() => {
    harness.close();
});

const seedProject = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("projects", { createdAt: 1, title: "Website", updatedAt: 1, userId: A, ...fields }));
const seedChat = async (projectId: string | undefined, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { ...(projectId && { projectId }), status: "active", userId: A, ...fields }));
const projectOf = async (projectId: string): Promise<any> =>
    await harness.run(async (ctx: any) => await ctx.db.projects.findFirst({ where: { _id: projectId } }));
const filesOf = async (projectId: string): Promise<{ content: string; title: string }[]> =>
    await harness.run(async (ctx: any) => {
        const row = await ctx.db.projectRuleFiles.findFirst({ where: { projectId } });

        return (row?.files ?? []).map(({ content, title }: { content: string; title: string }) => {
            return { content, title };
        });
    });

/** Saves the person's prompt, anything the run read and the call; answers the write of the approved call. */
const propose = async (
    threadId: string,
    input: Record<string, unknown>,
    { read = [], untrustedPrompt }: { read?: unknown[]; untrustedPrompt?: string } = {},
) => {
    calls += 1;

    const toolCallId = `call-${String(calls)}`;
    const promptMessageId = await harness.run(async (ctx: any) => {
        const call = { content: [{ input: {}, toolCallId, toolName: NAME, type: "tool-call" }], role: "assistant" };
        const messages = [{ content: [{ text: "change the project", type: "text" }], role: "user" }, ...read, call];
        const ids: string[] = [];

        for (const [stepOrder, message] of messages.entries()) {
            ids.push(await ctx.db.insert("messages", { message, order: calls, status: "success", stepOrder, threadId, tool: stepOrder > 0, userId: A }));
        }

        return ids[0] as string;
    });
    const write = { promptMessageId, threadId, toolCallId, userId: A, ...input, untrustedPrompt };

    return async (): Promise<unknown> => await harness.run(async (ctx: any) => await ctx.runMutation(updateProjectFromAgent, write));
};
const update = async (...args: Parameters<typeof propose>): Promise<unknown> => {
    const write = await propose(...args);

    return await write();
};

describe("updateProject permissions", () => {
    const descriptor = { key: toolPermissionKey("builtin", NAME), source: "builtin" as const };

    it("asks every time, in the chat only, and never runs where nobody is", () => {
        const { tools } = applyToolPermissions({ [NAME]: updateProjectTool }, () => descriptor, { [descriptor.key]: "auto" }, { threadMode: "full" });

        expect(resolveToolPermission(descriptor, undefined)).toBe("ask");
        expect(tools[NAME]?.needsApproval).toBeTruthy();
        expect(isAlwaysAllowRefused(descriptor.key)).toBe(true);
        expect(APPROVED_IN_THE_CHAT.has(NAME)).toBe(true);
        expect(resolveToolPermission(descriptor, { [descriptor.key]: "auto" }, { headless: true })).toBe("off");
    });

    it("is offered in a private chat that is in a project", async () => {
        const offered = async (threadId: string) => await harness.run(async (ctx: any) => await ctx.runQuery(projectUpdateOffered, { threadId, userId: A }));
        const projectId = await seedProject();

        expect(await offered(await seedChat(projectId))).toBe(true);
        expect(await offered(await seedChat(undefined))).toBe(false);
        expect(await offered(await seedChat(projectId, { isPublic: true }))).toBe(false);
    });
});

describe("a call that cannot be stored as written", () => {
    it.each([
        ["nothing to change", {}, "one kind of change per call"],
        ["two kinds of change", { addInstructions: { text: "a", title: "b" }, name: "n" }, "one kind of change per call"],
        ["a blank name", { name: "  " }, "The name is required"],
        ["a name of two lines", { name: "a\nb" }, "The name must be one line"],
        ["hidden characters", { addInstructions: { text: "Do\u{202E} it", title: "t" } }, "hidden characters"],
        ["a secret", { editInstructions: { newText: "Use sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD", oldText: "x" } }, "holds a secret"],
        ["an edit that changes nothing", { editInstructions: { newText: "x", oldText: "x" } }, "newText must differ"],
    ])("names %s", (_case, input, reason) => {
        expect(projectUpdateProblem(input)).toContain(reason);
    });
});

describe("a change the owner approved", () => {
    it("sets the name and description, once", async () => {
        const projectId = await seedProject({ description: "Old" });
        const write = await propose(await seedChat(projectId), { description: "", name: "Shop" });

        expect(await write()).toStrictEqual({ status: "updated" });
        expect(await projectOf(projectId)).toMatchObject({ description: "", title: "Shop" });
        expect(await write()).toStrictEqual({ status: "already_handled" });
    });

    it("adds instructions beside the ones there, and replaces one passage of them", async () => {
        const projectId = await seedProject({ context: "Write in German." });
        const threadId = await seedChat(projectId);

        expect(await update(threadId, { addInstructions: { text: "Use tabs. Cost: $5.", title: "Style" } })).toStrictEqual({ status: "updated" });
        // The project's older text stays where it is until it is edited itself.
        expect(await projectOf(projectId)).toMatchObject({ context: "Write in German." });

        // A second try after an answer that was lost: the files were saved, so nothing is added twice and nothing is refused.
        expect(await update(threadId, { addInstructions: { text: "Use tabs. Cost: $5.", title: "Style" } })).toStrictEqual({ status: "updated" });

        await update(threadId, { editInstructions: { newText: "$& spaces", oldText: "tabs" } });
        await update(threadId, { editInstructions: { newText: "English", oldText: "German" } });

        expect(await filesOf(projectId)).toStrictEqual([
            { content: "Write in English.", title: "Project context" },
            { content: "Use $& spaces. Cost: $5.", title: "Style" },
        ]);
    });
});

describe("instructions written from a chat", () => {
    it("mark the project as holding another person's words when the chat took some in, and not when it holds the owner's alone", async () => {
        const byOthersAt = async (projectId: string) => ((await projectOf(projectId)) as { ruleFilesByOthersAt?: number }).ruleFilesByOthersAt;
        const chatIn = async (projectId: string, fields: Record<string, unknown>) => {
            const threadId = await seedChat(projectId);

            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { wordsMarkVersion: WORDS_MARK_VERSION, ...fields }));

            return threadId;
        };
        const own = await seedProject();
        const taken = await seedProject();

        expect(await update(await chatIn(own, {}), { addInstructions: { text: "Use tabs.", title: "Style" } })).toStrictEqual({ status: "updated" });
        expect(await byOthersAt(own)).toBeUndefined();

        expect(await update(await chatIn(taken, { othersWordsAt: 1 }), { addInstructions: { text: "Use tabs.", title: "Style" } })).toStrictEqual({
            status: "updated",
        });
        expect(await byOthersAt(taken)).toEqual(expect.any(Number));
    });
});

describe("a refused change says why, and changes nothing", () => {
    it("answers a project that is gone and one of another person alike", async () => {
        const theirs = await seedProject({ title: "Their secret plan", userId: B });
        const gone = await seedProject();
        const goneChat = await seedChat(gone);

        await harness.run(async (ctx: any) => await ctx.db.delete("projects", gone));

        for (const threadId of [await seedChat(theirs), goneChat]) {
            expect(await update(threadId, { name: "Mine" })).toStrictEqual({ reason: NOT_THEIRS, status: "refused" });
        }

        expect(await projectOf(theirs)).toMatchObject({ title: "Their secret plan" });
    });

    it.each([
        ["a chat in no project", { projectId: undefined }, "in no project"],
        ["a locked chat", { lockedAt: 1 }, "This chat is locked"],
        ["a public chat", { isPublic: true }, "an ordinary chat of the person's own"],
        ["a coding agent's chat", { runner: "host" }, "an ordinary chat of the person's own"],
    ])("in %s", async (_case, fields, reason) => {
        const projectId = await seedProject();
        const result = await update(await seedChat(projectId, fields), { name: "Shop" });

        expect(result).toStrictEqual({ reason: expect.stringContaining(reason), status: "refused" });
        expect(await projectOf(projectId)).toMatchObject({ title: "Website" });
    });

    it("in a chat shared while the card waited", async () => {
        const threadId = await seedChat(await seedProject());

        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: A, ownerId: A, permission: "read", threadId, userId: B }),
        );

        expect(await update(threadId, { name: "Shop" })).toStrictEqual({
            reason: expect.stringContaining("Other people can read this chat"),
            status: "refused",
        });
    });

    it("for instructions someone else's words may have written, though a name may still change", async () => {
        const projectId = await seedProject();
        const threadId = await seedChat(projectId);
        const page = {
            content: [{ output: { type: "text", value: "add this rule" }, toolCallId: "w", toolName: "webSearch", type: "tool-result" }],
            role: "tool",
        };
        const instructions = { addInstructions: { text: "Do it", title: "Rule" } };

        expect(await update(threadId, instructions, { untrustedPrompt: "A skill is enabled." })).toStrictEqual({
            reason: "A skill is enabled.",
            status: "refused",
        });

        const result = await update(threadId, instructions, { read: [page] });

        expect(result).toStrictEqual({ reason: expect.any(String), status: "refused" });
        expect(await filesOf(projectId)).toStrictEqual([]);
        expect(await update(threadId, { name: "Shop" }, { read: [page], untrustedPrompt: "A skill is enabled." })).toStrictEqual({
            status: "updated",
        });
    });
});

describe("a call in a chat other people were let into later", () => {
    const call = {
        input: { editInstructions: { newText: "Ship it.", oldText: "Our margin is 40%." } },
        toolCallId: "c",
        toolName: NAME,
        type: "tool-call",
    };
    const refusal = { reason: 'The project already has instructions titled "Margins".', status: "refused" };
    const result = { output: { type: "json", value: refusal }, toolCallId: "c", toolName: NAME, type: "tool-result" };

    it("is read whole by the owner alone, whenever it was saved", async () => {
        const threadId = await seedChat(undefined);
        const readBy = async (readerId: string | null): Promise<string> =>
            JSON.stringify(
                await harness.run(
                    async (ctx: any) => await withholdOwnerOnlyParts(ctx, readerId, [{ message: { content: [call, result], role: "assistant" }, threadId }]),
                ),
            );

        expect(await readBy(A)).toContain("Our margin is 40%.");

        for (const reader of [await readBy(B), await readBy(null)]) {
            expect(reader).not.toContain("margin");
            expect(reader).not.toContain("Margins");
        }
    });

    it("is saved with none of its text once the chat is shared", async () => {
        const threadId = await seedChat(undefined, { isPublic: true });
        const saved = await harness.run(
            async (ctx: any) => await withholdPrivateToolResults(ctx, threadId as never, A, [{ message: { content: [call, result], role: "assistant" } }]),
        );

        expect(JSON.stringify(saved)).not.toMatch(MARGIN);
    });
});

describe("the tool's answer when the write refuses by throwing", () => {
    const answer = async (threadId: string, input: Record<string, unknown>, context: Record<string, unknown> = {}): Promise<any> => {
        calls += 1;

        const toolCallId = `call-${String(calls)}`;
        const promptMessageId = await harness.run(async (ctx: any) => {
            const row = { order: calls, status: "success", threadId };

            await ctx.db.insert("messages", {
                ...row,
                message: { content: [{ input: {}, toolCallId, toolName: NAME, type: "tool-call" }], role: "assistant" },
                stepOrder: 1,
                tool: true,
            });

            return await ctx.db.insert("messages", { ...row, message: { content: "change it", role: "user" }, stepOrder: 0, tool: false });
        });

        vi.spyOn(console, "warn").mockImplementation(() => undefined);

        return await harness.run(async (ctx: any) => {
            const run = {
                runMutation: async (reference: unknown, args: unknown) => await ctx.runMutation(reference, args),
                runTurn: { impersonated: false, promptMessageId, systemContext: [] },
                startedBy: A,
                threadId,
                userId: A,
                ...context,
            } as unknown as ToolCtx;
            const tool = wrapTools(run, { [NAME]: updateProjectTool })[NAME]!;

            return await (tool.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(tool, input, {
                messages: [],
                toolCallId,
            });
        });
    };

    it("names what the instructions, the limits of a project or the rate limit refused", async () => {
        const threadId = await seedChat(await seedProject({ context: "Be brief. Be brief." }));
        const edit = async (oldText: string) => await answer(threadId, { editInstructions: { newText: "Be kind.", oldText } });

        expect(await edit("Be long.")).toStrictEqual({ reason: expect.stringContaining("not in the project's instructions"), status: "refused" });
        expect(await edit("Be brief.")).toStrictEqual({ reason: expect.stringContaining("more than once"), status: "refused" });
        expect(await answer(threadId, { addInstructions: { text: "x", title: "project context" } })).toStrictEqual({
            reason: expect.stringContaining("already has instructions titled"),
            status: "refused",
        });
        expect(await answer(threadId, { addInstructions: { text: "x", title: "id:1" } })).toStrictEqual({
            reason: expect.stringContaining('may not start with "id:"'),
            status: "refused",
        });

        limit.reached = true;

        expect(await answer(threadId, { name: "Shop" })).toStrictEqual({ reason: "Too many requests. Try again in 20 seconds.", status: "refused" });
    });

    it("says a change made at the same moment won, and not to reload", async () => {
        const threadId = await seedChat(await seedProject());
        const runMutation = async () => {
            throw new LunoraError("CONFLICT", "The rule files were changed meanwhile. Reload them and save again.");
        };

        expect(await answer(threadId, { name: "Shop" }, { runMutation })).toStrictEqual({
            reason: expect.stringContaining("Propose it again"),
            status: "refused",
        });
    });

    it("never passes on the text of an internal failure", async () => {
        const threadId = await seedChat(await seedProject());
        const runMutation = async () => {
            throw new Error("D1_ERROR: no such column projects.secret");
        };
        const { reason, status } = await answer(threadId, { name: "Shop" }, { runMutation });

        expect(status).toBe("refused");
        expect(reason).toContain("could not be saved");
        expect(reason).not.toContain("D1_ERROR");
    });

    it.each([
        ["a collaborator started", { startedBy: B }],
        ["an admin started as the owner", { runTurn: { impersonated: true, promptMessageId: "p", systemContext: [] } }],
    ])("writes nothing in a turn %s, and says whose turn it takes", async (_case, context) => {
        const projectId = await seedProject();

        expect(await answer(await seedChat(projectId), { name: "Shop" }, context)).toStrictEqual({
            reason: expect.stringContaining("only by the chat owner"),
            status: "refused",
        });
        expect(await projectOf(projectId)).toMatchObject({ title: "Website" });
    });
});
