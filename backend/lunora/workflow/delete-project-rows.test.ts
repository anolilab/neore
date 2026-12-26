/**
 * Deleting a workflow takes its runs with their steps (the input and the output of each), its versions and its presence rows, in pages.
 * A run still going is stopped first, no run waiting for a place starts in its place, and a step that finishes late writes nothing.
 * Another workflow's rows stay.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import schema from "../schema";
import type { WorkflowNode } from "./core";
import { cancelRun, claimStep, finishStep, startRun, stopRunOfDeletedWorkflow } from "./engine";
import { eraseDeletedProjectWorkflowRows } from "./gdpr";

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
        return {
            executions: (await ctx.db.query("workflowExecutions").collect()).length,
            presence: (await ctx.db.query("workflowPresence").collect()).length,
            steps: (await ctx.db.query("nodeExecutions").collect()).length,
            versions: (await ctx.db.query("workflowVersions").collect()).length,
        };
    });

/** Runs the job until it schedules no next page, as the scheduler would: the number of pages. */
const erase = async (projectId: string): Promise<number> => {
    for (let pages = 1; pages <= 50; pages += 1) {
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

    throw new Error("the erase did not finish in 50 pages");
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

    it("stops a run that is still going, and a step that finishes after that writes nothing", async () => {
        const doomed = await insertProject("doomed");
        const id = await start(doomed);
        const claimId = await runInternal(claimStep, { executionId: id, nodeId: "step-0" });

        expect(claimId).toBeTypeOf("string");

        await deleteProjectRow(doomed);
        await erase(doomed);

        await expect(
            runInternal(finishStep, { claimId, executionId: id, nodeId: "step-0", result: { output: "late result", success: true } }),
        ).resolves.toBeNull();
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

            return { run: (await ctx.db.get("workflowExecutions", id)).status, steps: rows.map((row: { status: string }) => row.status) };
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

        const status = async (id: string): Promise<string> =>
            await harness.run(async (ctx: any) => (await ctx.db.get("workflowExecutions", id)).status as string);

        await expect(status(waitingDoomed)).resolves.toBe("cancelled");
        await expect(status(waitingKept)).resolves.toBe("running");
    });

    it("takes more runs and more steps than one page holds, over several pages", async () => {
        const doomed = await insertProject("doomed");

        for (let index = 0; index < 12; index += 1) {
            await start(doomed, `user-${String(index)}`, 3);
        }

        await start(doomed, "user-big", 45);
        await deleteProjectRow(doomed);

        expect(await erase(doomed)).toBeGreaterThan(2);
        expect(await counts()).toMatchObject({ executions: 0, steps: 0 });
    });
});
