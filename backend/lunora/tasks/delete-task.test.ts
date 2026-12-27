/**
 * Deleting a task takes what it owns: its run history and the coding-agent runs it started (prompt, log, diff), in pages when there are more
 * than one page holds, with a kill job for every sandbox that may still run. Another task's rows and another person's stay, and a round that
 * finishes late writes nothing.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { deleteTask } from "./functions";
import { eraseDeletedTaskRows } from "./gdpr";
import { completeRound } from "./internal";

// The session comes off the harness identity; the rate limiter is not under test.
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
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ apiKeyId: "key-1", apiKeyScopes: {}, authMethod: "api_key", userId } as never);

interface Seed {
    codingRuns?: { sandboxId?: string; status?: "queued" | "running" | "succeeded" }[];
    taskRuns?: number;
}

/** A task of `userId` with `taskRuns` history rows and the given coding-agent runs; the id of the task, and of its first history row. */
const seedTask = async (userId: string, name: string, { codingRuns = [], taskRuns = 1 }: Seed = {}): Promise<{ runId: string; taskId: string }> =>
    await harness.run(async (ctx: any) => {
        const taskId = (await ctx.db.insert("tasks", {
            attemptCount: 0,
            createdAt: 1,
            dependsOn: [],
            instructions: "Do it",
            maxRepairRounds: 1,
            recurring: false,
            status: "running",
            title: name,
            updatedAt: 1,
            userId,
        })) as string;
        let runId = "";

        for (let index = 0; index < taskRuns; index += 1) {
            const id = (await ctx.db.insert("taskRuns", {
                cycle: `${name}-cycle`,
                finalAnswer: `answer of ${name}`,
                origin: "manual",
                round: index,
                startedAt: index + 1,
                status: "running",
                taskId,
                userId,
            })) as string;

            runId = runId === "" ? id : runId;
        }

        for (const [index, run] of codingRuns.entries()) {
            await ctx.db.insert("codingAgentRuns", {
                agent: "claude_code",
                createdAt: 1,
                diff: "diff --git a/secret.txt b/secret.txt",
                log: "log",
                openPr: false,
                prompt: `prompt of ${name} ${String(index)}`,
                repoUrl: "https://github.com/a/b.git",
                status: run.status ?? "succeeded",
                taskId,
                updatedAt: 1,
                userId,
                ...(run.sandboxId !== undefined && { sandboxId: run.sandboxId }),
            });
        }

        return { runId, taskId };
    });

const counts = async (): Promise<{ codingRuns: string[]; taskRuns: number; tasks: string[] }> =>
    await harness.run(async (ctx: any) => {
        const tasks = await ctx.db.query("tasks").collect();
        const codingRuns = await ctx.db.query("codingAgentRuns").collect();
        const taskRuns = await ctx.db.query("taskRuns").collect();

        return {
            codingRuns: codingRuns.map((row: { prompt: string }) => row.prompt).toSorted((a: string, b: string) => a.localeCompare(b)),
            taskRuns: taskRuns.length,
            tasks: tasks.map((row: { title: string }) => row.title).toSorted((a: string, b: string) => a.localeCompare(b)),
        };
    });

const kills = (): string[] =>
    harness.scheduler
        .list()
        .filter((job) => job.functionPath?.includes("killRunSandbox") === true)
        .map((job) => (job.args as { sandboxId: string }).sandboxId)
        .toSorted((a, b) => a.localeCompare(b));

describe("deleting a task", () => {
    it("deletes the task with its run history and its coding-agent runs", async () => {
        const { taskId } = await seedTask("owner", "doomed", { codingRuns: [{}, {}], taskRuns: 3 });

        await as("owner").mutation(deleteTask as never, { taskId } as never);

        expect(await counts()).toStrictEqual({ codingRuns: [], taskRuns: 0, tasks: [] });
    });

    it("leaves another task's rows, the same person's and another person's", async () => {
        const { taskId } = await seedTask("owner", "doomed", { codingRuns: [{}], taskRuns: 2 });

        await seedTask("owner", "same-owner", { codingRuns: [{}], taskRuns: 2 });
        await seedTask("stranger", "stranger", { codingRuns: [{}], taskRuns: 2 });
        await as("owner").mutation(deleteTask as never, { taskId } as never);

        expect(await counts()).toStrictEqual({
            codingRuns: ["prompt of same-owner 0", "prompt of stranger 0"],
            taskRuns: 4,
            tasks: ["same-owner", "stranger"],
        });
    });

    it("refuses another person's task and deletes nothing", async () => {
        const { taskId } = await seedTask("owner", "kept", { codingRuns: [{}], taskRuns: 2 });

        await expect(as("stranger").mutation(deleteTask as never, { taskId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await counts()).toStrictEqual({ codingRuns: ["prompt of kept 0"], taskRuns: 2, tasks: ["kept"] });
    });

    it("has a sandbox that may still run killed by a job that carries its id, and none for a finished run", async () => {
        const { taskId } = await seedTask("owner", "doomed", {
            codingRuns: [
                { sandboxId: "box-running", status: "running" },
                { sandboxId: "box-queued", status: "queued" },
                { sandboxId: "box-done", status: "succeeded" },
            ],
        });

        await as("owner").mutation(deleteTask as never, { taskId } as never);

        expect(kills()).toStrictEqual(["box-queued", "box-running"]);
    });

    it("takes more rows than one page holds, the task at once and the rest by a job that schedules itself", async () => {
        const { taskId } = await seedTask("owner", "doomed", {
            codingRuns: Array.from({ length: 45 }, () => {
                return {};
            }),
            taskRuns: 230,
        });

        await seedTask("owner", "kept", { codingRuns: [{}], taskRuns: 3 });
        await as("owner").mutation(deleteTask as never, { taskId } as never);

        const afterDelete = await counts();

        expect(afterDelete.tasks).toStrictEqual(["kept"]);
        expect(afterDelete.taskRuns).toBeGreaterThan(3);
        expect(
            harness.scheduler
                .list()
                .filter((job) => job.functionPath?.includes("eraseDeletedTaskRows") === true)
                .map((job) => (job.args as { taskId: string }).taskId),
        ).toStrictEqual([taskId]);

        let pages = 0;
        let left = await counts();

        while (left.taskRuns > 3 || left.codingRuns.length > 1) {
            pages += 1;
            await harness.run(async (ctx: any) => await ctx.runMutation(eraseDeletedTaskRows, { taskId }));
            left = await counts();

            expect(pages).toBeLessThan(20);
        }

        expect(pages).toBeGreaterThan(1);
        expect(await counts()).toStrictEqual({ codingRuns: ["prompt of kept 0"], taskRuns: 3, tasks: ["kept"] });
    });

    it("writes nothing for a round that finishes after its task was deleted", async () => {
        const { runId, taskId } = await seedTask("owner", "doomed", { taskRuns: 1 });

        await as("owner").mutation(deleteTask as never, { taskId } as never);

        const result = await harness.run(
            async (ctx: any) => await ctx.runMutation(completeRound, { outcome: { finalAnswer: "late answer", kind: "unverified" }, runId }),
        );

        expect(result).toBeNull();
        expect(await counts()).toStrictEqual({ codingRuns: [], taskRuns: 0, tasks: [] });
    });
});
