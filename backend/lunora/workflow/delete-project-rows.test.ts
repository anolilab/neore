/**
 * Deleting a workflow takes its runs with their steps (the input and the output of each), its versions and its presence rows, in pages.
 * A run still going is stopped first, no run waiting for a place starts in its place, and a step that finishes late writes nothing.
 * Another workflow's rows stay.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import type { WorkflowNode } from "./core";
import { cancelRun, claimStep, finishStep, startRun, STEP_DEADLINE_MS, stopRunOfDeletedWorkflow, sweepRuns } from "./engine";
import type { WorkflowErasePage } from "./gdpr";
import { eraseDeletedProjectWorkflowRows, eraseWorkflowRowsOfProject } from "./gdpr";

// `member` and `user` are `.global()` tables the harness does not fill: nobody is in an organization here and the one account is open.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async () => null,
        getMembersByUserId: async () => [],
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const USER = "user-a";
const NOW = Date.UTC(2026, 11, 1, 12);

let harness: ReturnType<typeof lunoraTest>;

const node = (id: string, type: string, data: Record<string, unknown> = {}): WorkflowNode => {
    return { data: { label: id, ...data }, id, position: { x: 0, y: 0 }, type };
};

const runInternal = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));

const insertProject = async (title: string): Promise<string> =>
    await harness.run(async (ctx: any) => (await ctx.db.insert("projects", { createdAt: NOW, title, updatedAt: NOW, userId: USER })) as string);

const deleteProjectRow = async (projectId: string): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.delete("projects", projectId);
    });
};

/** A run of one step (`steps` more when asked) in `projectId` for `userId`. */
const start = async (projectId: string, userId = USER, steps = 1): Promise<string> =>
    await runInternal(startRun, {
        graph: { edges: [], nodes: Array.from({ length: steps }, (_unused, index) => node(`step-${String(index)}`, "ai")) },
        origin: "manual",
        projectId,
        userId,
    });

const counts = async (): Promise<{ executions: number; presence: number; steps: number; versions: number }> =>
    await harness.run(async (ctx: any) => {
        const executions = await ctx.db.query("workflowExecutions").collect();
        const presence = await ctx.db.query("workflowPresence").collect();
        const steps = await ctx.db.query("nodeExecutions").collect();
        const versions = await ctx.db.query("workflowVersions").collect();

        return { executions: executions.length, presence: presence.length, steps: steps.length, versions: versions.length };
    });

const statusOf = async (id: string): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const run = await ctx.db.get("workflowExecutions", id);

        return run.status as string;
    });

/** One page of the erase, as the job runs it: what it answered. */
const page = async (projectId: string): Promise<WorkflowErasePage> =>
    await harness.run(async (ctx: any) => await eraseWorkflowRowsOfProject(ctx, projectId as Id<"projects">));

/** Runs the job until it schedules no next page, as the scheduler would: the number of pages. */
const erase = async (projectId: string): Promise<number> => {
    for (let pages = 1; pages <= 300; pages += 1) {
        const again = await harness.run(async (ctx: any) => {
            let scheduled = false;

            ctx.scheduler.runAfter = async () => {
                scheduled = true;
            };
            await ctx.runMutation(eraseDeletedProjectWorkflowRows, { projectId });

            return scheduled;
        });

        if (!again) {
            return pages;
        }
    }

    throw new Error("the erase did not finish in 300 pages");
};

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("deleting a workflow", () => {
    it("deletes its runs with their steps, whoever started them, and leaves another workflow's rows", async () => {
        const doomed = await insertProject("doomed");
        const kept = await insertProject("kept");

        await start(doomed);
        await start(doomed, "user-b", 2);
        await start(kept);
        await deleteProjectRow(doomed);
        await erase(doomed);

        expect(await counts()).toMatchObject({ executions: 1, steps: 1 });
    });

    it("deletes its versions and presence rows and leaves another workflow's", async () => {
        const doomed = await insertProject("doomed");
        const kept = await insertProject("kept");

        await harness.run(async (ctx: any) => {
            for (const projectId of [doomed, kept]) {
                await ctx.db.insert("workflowVersions", { content: { edges: [], nodes: [] }, label: "v1", projectId, userId: USER });
                await ctx.db.insert("workflowPresence", {
                    lastHeartbeat: NOW,
                    projectId,
                    sessionId: `s-${projectId}`,
                    userColor: "#fff",
                    userId: USER,
                    userName: "A",
                });
            }
        });
        await deleteProjectRow(doomed);
        await erase(doomed);

        expect(await counts()).toMatchObject({ presence: 1, versions: 1 });
    });

    it("leaves a run with a step that is still running, and its place, until the step ends, and then takes its rows", async () => {
        const doomed = await insertProject("doomed");
        const id = await start(doomed, USER, 2);
        const claimId = await runInternal(claimStep, { executionId: id, nodeId: "step-0" });
        const status = async (): Promise<string> => await statusOf(id);

        expect(claimId).toBeTypeOf("string");

        await deleteProjectRow(doomed);

        // The first page stops the run: the step a worker holds keeps it `cancelling`, which still counts as one of the person's places.
        await expect(page(doomed)).resolves.toBe("more");
        await expect(status()).resolves.toBe("cancelling");

        // Nothing is taken while the step runs, and the job waits instead of asking again at once.
        await expect(page(doomed)).resolves.toBe("waiting");
        await expect(status()).resolves.toBe("cancelling");
        expect(await counts()).toMatchObject({ executions: 1, steps: 2 });

        await runInternal(finishStep, { claimId, executionId: id, nodeId: "step-0", result: { output: "late result", success: true } });
        await expect(status()).resolves.toBe("cancelled");

        await erase(doomed);

        expect(await counts()).toMatchObject({ executions: 0, steps: 0 });
    });

    it("has the sweep end a step whose worker died, and then takes the run's rows", async () => {
        const doomed = await insertProject("doomed");
        const id = await start(doomed);

        await runInternal(claimStep, { executionId: id, nodeId: "step-0" });
        await deleteProjectRow(doomed);
        await page(doomed);
        await expect(page(doomed)).resolves.toBe("waiting");

        vi.setSystemTime(NOW + STEP_DEADLINE_MS + 1000);
        await runInternal(sweepRuns, {});
        await erase(doomed);

        expect(await counts()).toMatchObject({ executions: 0, steps: 0 });
    });

    it("ends a run that is still going and cancels the steps it never came to, before its rows go", async () => {
        const doomed = await insertProject("doomed");
        const id = await start(doomed, USER, 3);

        await harness.run(async (ctx: any) => {
            const run = await ctx.db.get("workflowExecutions", id);

            await stopRunOfDeletedWorkflow(ctx, run);
        });

        const left = await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("nodeExecutions").collect();

            const run = await ctx.db.get("workflowExecutions", id);

            return { run: run.status, steps: rows.map((row: { status: string }) => row.status) };
        });

        expect(left.run).toBe("cancelled");
        expect(left.steps.every((status: string) => status === "cancelled")).toBe(true);
    });

    it("starts no run of the deleted workflow when another run ends, and starts the next one that is there", async () => {
        const doomed = await insertProject("doomed");
        const kept = await insertProject("kept");
        const open: string[] = [];

        // Three runs fill the person's places; the fourth and the fifth wait, the older one for the workflow that is then deleted.
        for (let index = 0; index < 3; index += 1) {
            open.push(await start(kept));
        }

        const waitingDoomed = await start(doomed);
        const waitingKept = await start(kept);

        await deleteProjectRow(doomed);
        await runInternal(cancelRun, { executionId: open[0]!, userId: USER });

        await expect(statusOf(waitingDoomed)).resolves.toBe("cancelled");
        await expect(statusOf(waitingKept)).resolves.toBe("running");
    });

    it("takes more runs and more steps than one page holds, over several pages", async () => {
        const doomed = await insertProject("doomed");

        for (let index = 0; index < 12; index += 1) {
            await start(doomed, `user-${String(index)}`, 3);
        }

        await start(doomed, "user-big", 100);
        await deleteProjectRow(doomed);

        expect(await erase(doomed)).toBeGreaterThan(2);
        expect(await counts()).toMatchObject({ executions: 0, steps: 0 });
    });
});
