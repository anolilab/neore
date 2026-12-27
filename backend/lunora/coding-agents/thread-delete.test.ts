/**
 * A deleted chat takes the coding-agent runs it started: the prompt, the log, the diff and the repository they worked on. A sandbox that may
 * still run is killed by a job that carries its id. Another chat's runs, another person's, and a task's own stay.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _deletePageForThreadId } from "../agent/threads";
import schema from "../schema";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

interface RunShape {
    prSandboxId?: string;
    prStatus?: "pending";
    sandboxId?: string;
    status?: "failed" | "queued" | "running" | "succeeded";
    task?: boolean;
}

/** A chat of `userId`, and a run for it of the given shape. */
const seedRun = async (userId: string, name: string, shape: RunShape = {}, threadId?: string): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const chat = threadId ?? ((await ctx.db.insert("threads", { status: "active", title: name, userId })) as string);
        const taskId = shape.task
            ? await ctx.db.insert("tasks", {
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
              })
            : undefined;

        await ctx.db.insert("codingAgentRuns", {
            agent: "claude_code",
            createdAt: 1,
            diff: "diff --git a/secret.txt b/secret.txt",
            log: `log of ${name}`,
            openPr: false,
            prompt: `prompt of ${name}`,
            repoUrl: "https://github.com/a/b.git",
            status: shape.status ?? "succeeded",
            threadId: chat,
            updatedAt: 1,
            userId,
            ...(shape.sandboxId !== undefined && { sandboxId: shape.sandboxId }),
            ...(shape.prSandboxId !== undefined && { prSandboxId: shape.prSandboxId }),
            ...(shape.prStatus !== undefined && { prStatus: shape.prStatus }),
            ...(taskId !== undefined && { taskId }),
        });

        return chat;
    });

const prompts = async (): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("codingAgentRuns").collect();

        return rows.map((row: { prompt: string }) => row.prompt).toSorted((a: string, b: string) => a.localeCompare(b));
    });

const deleteThread = async (threadId: string): Promise<number> => {
    let cursor: string | null | undefined;

    for (let round = 1; round <= 20; round += 1) {
        const page = await harness.run(async (ctx: any) => await ctx.runMutation(_deletePageForThreadId, { cursor: cursor ?? undefined, threadId }));

        if (page.isDone) {
            return round;
        }

        cursor = page.cursor;
    }

    throw new Error("the chat's deletion did not finish in 20 pages");
};

const kills = (): string[] =>
    harness.scheduler
        .list()
        .filter((job) => job.functionPath?.includes("killRunSandbox") === true)
        .map((job) => (job.args as { sandboxId: string }).sandboxId)
        .toSorted((a, b) => a.localeCompare(b));

describe("deleting a chat that started coding-agent runs", () => {
    it("deletes its runs, whatever their state", async () => {
        const doomed = await seedRun("owner", "doomed", { status: "succeeded" });

        await seedRun("owner", "second", { status: "failed" }, doomed);
        await deleteThread(doomed);

        expect(await prompts()).toStrictEqual([]);
    });

    it("leaves the same person's other chat and another person's chat alone", async () => {
        const doomed = await seedRun("owner", "doomed");

        await seedRun("owner", "same-owner");
        await seedRun("stranger", "stranger");
        await deleteThread(doomed);

        expect(await prompts()).toStrictEqual(["prompt of same-owner", "prompt of stranger"]);
    });

    it("leaves a run that belongs to a task, which is the task's to delete", async () => {
        const doomed = await seedRun("owner", "doomed");

        await seedRun("owner", "task-run", { task: true }, doomed);
        await deleteThread(doomed);

        expect(await prompts()).toStrictEqual(["prompt of task-run"]);
    });

    it("has the sandbox of a run that may still run killed by a job that carries its id, and none for a finished one", async () => {
        const doomed = await seedRun("owner", "running", { sandboxId: "box-running", status: "running" });

        await seedRun("owner", "queued", { sandboxId: "box-queued", status: "queued" }, doomed);
        await seedRun("owner", "done", { sandboxId: "box-done", status: "succeeded" }, doomed);
        await seedRun("owner", "pushing", { prSandboxId: "box-pr", prStatus: "pending", status: "succeeded" }, doomed);
        await seedRun("owner", "pushed", { prSandboxId: "box-pr-old", status: "succeeded" }, doomed);
        await deleteThread(doomed);

        expect(kills()).toStrictEqual(["box-pr", "box-queued", "box-running"]);
    });

    it("takes more runs than one page does, over several pages", async () => {
        const doomed = await seedRun("owner", "run-0");

        for (let index = 1; index < 45; index += 1) {
            await seedRun("owner", `run-${String(index)}`, {}, doomed);
        }

        const other = await seedRun("owner", "other");

        expect(await deleteThread(doomed)).toBeGreaterThan(1);
        expect(await prompts()).toStrictEqual(["prompt of other"]);
        expect(await harness.run(async (ctx: any) => (await ctx.db.get("threads", other)) !== null)).toBe(true);
    });
});
