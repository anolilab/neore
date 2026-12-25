/** What a task lets its runs use, against the real tables: what may be saved, what an edit keeps, and what a run then reads. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { createTask, updateTask } from "./functions";
import { claimRound, runProjectFor } from "./internal";
import { getTaskKnowledgeLimits, getTaskRunLimits } from "./scope";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMembersByUserId: async () => [],
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const USER = "user-a";
// A bare identity names no sign-in to place, which creating a task refuses: this caller is an API key, which is personal.
const IDENTITY = { apiKeyId: "key-1", apiKeyScopes: {}, authMethod: "api_key", userId: USER };
const LEFT_OUT = /secret|salaries/u;
const NO_FILES = { collectionIds: [], fileIds: [], ruleFileIds: [] };

let harness: ReturnType<typeof lunoraTest>;

const call = async (procedure: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.withIdentity(IDENTITY as never).mutation(procedure as never, args as never);
const save = async (fields: Record<string, unknown>): Promise<string> => {
    const { taskId } = await call(createTask, { dependsOn: [], instructions: "Read the news", title: "News", ...fields });

    return taskId;
};
const edit = async (taskId: string, fields: Record<string, unknown> = {}): Promise<unknown> => {
    await call(updateTask, { dependsOn: [], instructions: "Read the news", taskId, title: "News", ...fields });

    const task: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));

    return task.scope;
};
const file = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeFiles", { createdAt: 1, mimeType: "text/plain", name: "a.txt", size: 1, status: "indexed", userId: USER, ...fields }),
    );
const collection = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "c", updatedAt: 1, userId: USER, ...fields }));
const read = async (query: unknown, taskId: string, userId = USER): Promise<any> =>
    await harness.run(async (ctx: any) => await ctx.runQuery(query, { taskId, userId }));

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("saving what a task may use", () => {
    it("refuses a tool that does not exist, and a file, collection or skill that is not the person's", async () => {
        const theirFile = await file({ userId: "user-b" });
        const theirCollection = await collection({ userId: "user-b" });

        await expect(save({ scope: { tools: ["noSuchTool"] } })).rejects.toThrow("No built-in tool");
        await expect(save({ scope: { files: { ...NO_FILES, fileIds: [theirFile] } } })).rejects.toThrow("A file was not found");
        await expect(save({ scope: { files: { ...NO_FILES, collectionIds: [theirCollection] } } })).rejects.toThrow("A collection was not found");
        await expect(save({ scope: { skillIds: ["missing"] } })).rejects.toThrow("A skill was not found");
    });

    it("refuses limits on a task a coding agent works, which could not hold it to them", async () => {
        await expect(save({ codingAgent: { agent: "codex", repoUrl: "https://github.com/a/b" }, scope: { tools: [] } })).rejects.toThrow("cannot be limited");
    });

    it("keeps the limits on an edit that does not name them, also one whose file is gone, and removes them on `null`", async () => {
        const fileId = await file();
        const scope = { files: { ...NO_FILES, fileIds: [fileId] }, tools: ["webSearch"] };
        const taskId = await save({ scope });

        await harness.run(async (ctx: any) => await ctx.db.delete("knowledgeFiles", fileId));

        expect(await edit(taskId)).toStrictEqual(scope);
        expect(await edit(taskId, { scope })).toStrictEqual(scope);
        expect(await edit(taskId, { scope: null })).toBeUndefined();
    });
});

describe("what a run reads", () => {
    it("is the task's lists as they are now, with the files its collections hold now, and nothing for someone else", async () => {
        const collectionId = await collection();
        const inside = await file({ collectionId });
        const named = await file();
        const taskId = await save({ scope: { files: { ...NO_FILES, collectionIds: [collectionId], fileIds: [named] }, tools: ["webSearch"] } });
        const added = await file({ collectionId });
        const limits = await read(getTaskKnowledgeLimits, taskId);

        expect(limits.collectionIds).toStrictEqual([collectionId]);
        expect(new Set(limits.fileIds)).toStrictEqual(new Set([added, inside, named]));
        expect(await read(getTaskRunLimits, taskId)).toStrictEqual({ tools: ["webSearch"] });
        await expect(read(getTaskRunLimits, taskId, "user-b")).rejects.toThrow("could not be read");
    });

    it("never has a tool that runs commands while the task checks first, whatever the task allows", async () => {
        const taskId = await save({
            cronExpression: "0 9 * * *",
            precheck: { sources: [{ kind: "page", url: "https://example.com" }] },
            scope: { tools: ["shellExecution"] },
        });

        expect(await read(getTaskRunLimits, taskId)).toStrictEqual({
            tools: ["shellExecution"],
            withheld: ["shellExecution", "fileOperations", "codeExecution", "delegateToCodingAgent"],
        });
    });

    it("stays without them after the check is gone, while the task goes on in the chat that quotes what it brought", async () => {
        const taskId = await save({});
        const withheldAs = async (fields: object) => {
            await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, fields));

            const { withheld } = await read(getTaskRunLimits, taskId);

            return withheld !== undefined;
        };

        expect(await withheldAs({ lastRunThreadId: "t1", precheckThreadId: "t1", runDestination: "continue_thread" })).toBe(true);
        expect(await withheldAs({ runDestination: "new_thread" })).toBe(false);
        expect(await withheldAs({ lastRunThreadId: "t2", runDestination: "continue_thread" })).toBe(false);
    });

    it("tells an empty list, which leaves nothing, from no list", async () => {
        const none = await save({ scope: { files: NO_FILES, tools: [] } });
        const free = await save({});

        expect(await read(getTaskRunLimits, none)).toStrictEqual({ tools: [] });
        expect(await read(getTaskKnowledgeLimits, none)).toStrictEqual({ collectionIds: [], fileIds: [] });
        expect(await read(getTaskRunLimits, free)).toStrictEqual({});
        expect(await read(getTaskKnowledgeLimits, free)).toBeNull();
    });

    it("is kept on the round's own record, whatever the task says later", async () => {
        const taskId = await save({ scope: { tools: ["webSearch"] } });

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { activeCycle: "c1", status: "queued" }));

        const { runId }: any = await harness.run(async (ctx: any) => await ctx.runMutation(claimRound, { cycle: "c1", origin: "manual", round: 0, taskId }));
        const round: any = await harness.run(async (ctx: any) => await ctx.db.get("taskRuns", runId));

        expect(round.scope).toStrictEqual({ tools: ["webSearch"] });
    });

    it("holds only the project files the task names, both the ones always sent and the ones listed", async () => {
        const rule = (id: string, mode: "always" | "auto") => {
            return { content: `Text of ${id}`, description: id, id, mode, title: id };
        };
        const projectId: string = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("projects", { createdAt: 1, title: "P", updatedAt: 1, userId: USER });

            await ctx.db.insert("projectRuleFiles", {
                files: [rule("tone", "always"), rule("secret", "always"), rule("prices", "auto"), rule("salaries", "auto")],
                projectId: id,
                updatedAt: 1,
                userId: USER,
            });

            return id;
        });
        const limited = await save({ projectId, scope: { files: { ...NO_FILES, ruleFileIds: ["tone", "prices"] } } });
        const context = await harness.run(async (ctx: any) => await ctx.runQuery(runProjectFor, { taskId: limited }));

        expect(context.context).toContain("Text of tone");
        expect(context.instructions.map((listed: { id: string }) => listed.id)).toStrictEqual(["prices"]);
        expect(JSON.stringify(context)).not.toMatch(LEFT_OUT);
        // The project's team notes are no file the task named.
        expect(context.withoutTeamNotes).toBe(true);

        const none = await save({ projectId, scope: { files: NO_FILES } });

        expect(await harness.run(async (ctx: any) => await ctx.runQuery(runProjectFor, { taskId: none }))).toStrictEqual({ projectId, withoutTeamNotes: true });

        const free = await save({ projectId });

        expect(await harness.run(async (ctx: any) => await ctx.runQuery(runProjectFor, { taskId: free }))).not.toHaveProperty("withoutTeamNotes");
    });
});
